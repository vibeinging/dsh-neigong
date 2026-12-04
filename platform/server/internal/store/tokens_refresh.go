package store

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"time"
)

// 刷新令牌：OAuth 风格的一次性轮换 + 复用检测。
//
// 与上游不同，轮换不新建访问令牌，而是原地换掉令牌行的哈希——额度、用量、审计都按令牌行归集，
// 新建一行等于每次刷新把额度清零。所以一枚刷新令牌始终指向同一行访问令牌：
//   - 只存 sha256，明文只在签发和轮换的响应里出现一次；
//   - 旧刷新令牌再次出现 = 复用：吊销这枚访问令牌和它名下全部刷新令牌，并记下 reuse_detected_at；
//   - 开了宽限时，轮换后短时间内用同一枚旧令牌重试，原样返回上次的响应（successor_sealed），
//     免得客户端丢了响应就被当成泄漏。
var (
	// ErrRefreshInvalid 表示这枚刷新令牌不可用（不存在 / 已吊销 / 令牌或账号已停用）。
	// 调用方对外一律返回 invalid_grant，不区分原因，免得被用来探测令牌。
	ErrRefreshInvalid = errors.New("refresh token 不可用")
	// ErrRefreshExpired 表示刷新令牌或它所属的令牌族已经过期。
	ErrRefreshExpired = errors.New("refresh token 已过期")
	// ErrRefreshScope 表示请求里带的 scope 超出了这枚令牌已有的范围。
	ErrRefreshScope = errors.New("请求的 scope 超出了令牌的范围")
)

type RefreshToken struct {
	ID              int64
	AccessTokenID   int64
	UserID          int64
	SecretHash      string
	IssuedAt        time.Time
	ExpiresAt       time.Time
	FamilyExpiresAt time.Time
	RotatedAt       *time.Time
	RevokedAt       *time.Time
	ReuseDetectedAt *time.Time
	CreatedIP       string
	SuccessorSealed []byte
}

const refreshTokenColumns = `id, access_token_id, user_id, secret_hash, issued_at, expires_at, family_expires_at,
	rotated_at, revoked_at, reuse_detected_at, created_ip, successor_sealed`

func scanRefreshToken(row interface{ Scan(...any) error }) (*RefreshToken, error) {
	var rt RefreshToken
	var rotated, revoked, reuse sql.NullTime
	var sealed []byte
	err := row.Scan(&rt.ID, &rt.AccessTokenID, &rt.UserID, &rt.SecretHash, &rt.IssuedAt, &rt.ExpiresAt, &rt.FamilyExpiresAt,
		&rotated, &revoked, &reuse, &rt.CreatedIP, &sealed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if rotated.Valid {
		rt.RotatedAt = &rotated.Time
	}
	if revoked.Valid {
		rt.RevokedAt = &revoked.Time
	}
	if reuse.Valid {
		rt.ReuseDetectedAt = &reuse.Time
	}
	rt.SuccessorSealed = sealed
	return &rt, nil
}

// RefreshTokenByHash 按哈希取一枚刷新令牌，不看状态（自省用）。
func (s *Store) RefreshTokenByHash(ctx context.Context, hash string) (*RefreshToken, error) {
	return scanRefreshToken(s.db.QueryRowContext(ctx,
		"SELECT "+refreshTokenColumns+" FROM token_refresh_tokens WHERE secret_hash = $1", hash))
}

// insertRefreshToken 在调用方的事务里写入一枚刷新令牌。
func insertRefreshToken(ctx context.Context, db execContext, rt *RefreshToken) error {
	rt.IssuedAt = now()
	_, err := db.ExecContext(ctx, `INSERT INTO token_refresh_tokens
		(access_token_id, user_id, secret_hash, issued_at, expires_at, family_expires_at, created_ip)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		rt.AccessTokenID, rt.UserID, rt.SecretHash, rt.IssuedAt, rt.ExpiresAt, rt.FamilyExpiresAt, rt.CreatedIP)
	return err
}

// CreateRefreshToken 给一枚访问令牌配上刷新令牌（测试与将来的管理工具用；设备登录走 ApproveDevice 的事务）。
func (s *Store) CreateRefreshToken(ctx context.Context, rt *RefreshToken) error {
	return insertRefreshToken(ctx, s.db, rt)
}

// RefreshGrant 是一次刷新要写库的全部内容。明文令牌在 API 层生成，这里只收哈希；
// SealSuccessor 在轮换成功的事务里被调用，把这次的响应加密后存到旧行上，供宽限期重试。
type RefreshGrant struct {
	// 客户端交来的刷新令牌的 sha256
	OldHash string
	IP      string
	// 新访问令牌的哈希与展示前缀
	NewAccessHash   string
	NewAccessPrefix string
	// 新刷新令牌的 sha256
	NewRefreshHash string
	// 访问令牌有效多久
	AccessTTL time.Duration
	// 刷新令牌有效多久（每轮换一次重新计时，但不会超过令牌族的绝对上限）
	RefreshTTL time.Duration
	// 轮换宽限：大于 0 时，旧令牌在轮换后这么久内重试会原样返回上次响应
	Grace time.Duration
	// 为 nil 或 Grace 为 0 时不保存重放密文
	SealSuccessor func(RefreshRotation) ([]byte, error)
	// 客户端按 OAuth 写法带的 scope；只能是这枚令牌已有范围的子集，令牌的范围本身不变
	RequestedScopes []string
}

// RefreshRotation 是一次刷新的结果。三种结果互斥：Replayed（宽限期重试）、Reused（复用，已吊销整族）、
// 都为 false 时是正常轮换。
type RefreshRotation struct {
	Replayed     bool
	ReplaySealed []byte
	// 这次轮换保存的重放密文（没开宽限时为空）。首次成功的响应也用它，保证与重试逐字节一致
	SuccessorSealed []byte
	Reused          bool

	AccessTokenID  int64
	OldRefreshID   int64
	UserID         int64
	ClientKind     string
	ClientName     string
	Scopes         []string
	AccessExpires  time.Time
	RefreshExpires time.Time
}

// RotateRefreshToken 在一个事务里完成一次刷新：
//
//   - 旧令牌不存在 / 已吊销 / 访问令牌或账号已停用 → ErrRefreshInvalid；
//   - 旧令牌或令牌族已过期 → ErrRefreshExpired；
//   - 旧令牌已经轮换过：宽限期内重试 → Replayed（不写库）；否则按复用处理，吊销整族并返回 Reused；
//   - 正常：占用旧行 → 原地换掉访问令牌的哈希 → 写入新刷新令牌 → 可选保存重放密文。
//
// 开头的 SELECT … FOR UPDATE 加上 rotated_at 的条件更新，保证并发刷新只有一次成功。
func (s *Store) RotateRefreshToken(ctx context.Context, g RefreshGrant) (*RefreshRotation, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	old, err := scanRefreshToken(tx.QueryRowContext(ctx,
		"SELECT "+refreshTokenColumns+" FROM token_refresh_tokens WHERE secret_hash = $1 FOR UPDATE", g.OldHash))
	if errors.Is(err, ErrNotFound) {
		return nil, ErrRefreshInvalid
	}
	if err != nil {
		return nil, err
	}
	t := now()
	switch {
	case old.RevokedAt != nil:
		return nil, ErrRefreshInvalid
	case old.RotatedAt != nil:
		if g.Grace > 0 && t.Sub(*old.RotatedAt) <= g.Grace && len(old.SuccessorSealed) > 0 {
			return &RefreshRotation{Replayed: true, ReplaySealed: old.SuccessorSealed}, nil
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE token_refresh_tokens SET reuse_detected_at = $1 WHERE id = $2 AND reuse_detected_at IS NULL", t, old.ID); err != nil {
			return nil, err
		}
		// 泄漏的旧令牌又出现了：合法客户端手里的新一代也一并作废，整族吊销，逼双方重新登录
		if _, err := tx.ExecContext(ctx,
			"UPDATE access_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", t, old.AccessTokenID); err != nil {
			return nil, err
		}
		if err := revokeRefreshTokens(ctx, tx, t, []int64{old.AccessTokenID}); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return &RefreshRotation{Reused: true, AccessTokenID: old.AccessTokenID, OldRefreshID: old.ID, UserID: old.UserID}, nil
	}
	if !old.ExpiresAt.After(t) || !old.FamilyExpiresAt.After(t) {
		return nil, ErrRefreshExpired
	}
	base, err := scanAccessToken(tx.QueryRowContext(ctx,
		"SELECT "+accessTokenColumns+" FROM access_tokens t WHERE t.id = $1 FOR UPDATE", old.AccessTokenID))
	if errors.Is(err, ErrNotFound) {
		return nil, ErrRefreshInvalid
	}
	if err != nil {
		return nil, err
	}
	// 吊销访问令牌时已经连带吊销了刷新令牌；这里再核一次，不依赖调用方都走 RevokeToken
	if base.RevokedAt != nil || base.RefreshExpiresAt == nil {
		return nil, ErrRefreshInvalid
	}
	var disabled bool
	err = tx.QueryRowContext(ctx, "SELECT disabled FROM users WHERE id = $1", base.UserID).Scan(&disabled)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrRefreshInvalid
	}
	if err != nil {
		return nil, err
	}
	if disabled {
		return nil, ErrRefreshInvalid
	}
	// 在事务里、锁住之后再核对范围：带了一个没有的 scope 就整笔不换，旧令牌原样留着
	for _, scope := range g.RequestedScopes {
		if !slices.Contains(base.Scopes, scope) {
			return nil, ErrRefreshScope
		}
	}

	if g.AccessTTL <= 0 {
		g.AccessTTL = time.Hour
	}
	if g.RefreshTTL <= 0 {
		g.RefreshTTL = 7 * 24 * time.Hour
	}
	accessExpires := t.Add(g.AccessTTL)
	refreshExpires := t.Add(g.RefreshTTL)
	if refreshExpires.After(old.FamilyExpiresAt) {
		refreshExpires = old.FamilyExpiresAt
	}
	if !refreshExpires.After(t) {
		return nil, ErrRefreshExpired
	}

	// 先占用旧行：并发请求即使绕过行锁，也会在这里失败
	res, err := tx.ExecContext(ctx,
		"UPDATE token_refresh_tokens SET rotated_at = $1 WHERE id = $2 AND rotated_at IS NULL AND revoked_at IS NULL", t, old.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, ErrRefreshInvalid
	}
	// 原地换哈希：令牌行还是同一行。管理模式不延续——要继续用管理权限得本人重新开启
	res, err = tx.ExecContext(ctx, `UPDATE access_tokens SET token_hash = $1, prefix = $2, expires_at = $3, refresh_expires_at = $4,
		admin_until = NULL, last_used_at = $5 WHERE id = $6 AND revoked_at IS NULL`,
		g.NewAccessHash, g.NewAccessPrefix, accessExpires, refreshExpires, t, base.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, ErrRefreshInvalid
	}
	next := &RefreshToken{
		AccessTokenID: base.ID, UserID: base.UserID, SecretHash: g.NewRefreshHash,
		ExpiresAt: refreshExpires, FamilyExpiresAt: old.FamilyExpiresAt, CreatedIP: g.IP,
	}
	if err := insertRefreshToken(ctx, tx, next); err != nil {
		return nil, err
	}
	result := &RefreshRotation{
		AccessTokenID: base.ID, OldRefreshID: old.ID, UserID: base.UserID,
		ClientKind: base.ClientKind, ClientName: base.ClientName, Scopes: base.Scopes,
		AccessExpires: accessExpires, RefreshExpires: refreshExpires,
	}
	if g.Grace > 0 && g.SealSuccessor != nil {
		sealed, err := g.SealSuccessor(*result)
		if err != nil {
			return nil, err
		}
		if len(sealed) > 0 {
			if _, err := tx.ExecContext(ctx,
				"UPDATE token_refresh_tokens SET successor_sealed = $1 WHERE id = $2", sealed, old.ID); err != nil {
				return nil, err
			}
			result.SuccessorSealed = sealed
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return result, nil
}

// ClearRefreshSuccessors 清掉轮换宽限已过的重放密文；后台定时调用。
func (s *Store) ClearRefreshSuccessors(ctx context.Context, before time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		"UPDATE token_refresh_tokens SET successor_sealed = NULL WHERE successor_sealed IS NOT NULL AND rotated_at < $1", before)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// DeleteExpiredRefreshTokens 清掉已经过期、不可能再用到的刷新令牌。访问令牌的记录不受影响。
func (s *Store) DeleteExpiredRefreshTokens(ctx context.Context, before time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM token_refresh_tokens WHERE family_expires_at <= $1", before)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
