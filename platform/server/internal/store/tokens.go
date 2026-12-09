package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"
)

type AccessToken struct {
	ID                int64      `json:"id"`
	UserID            int64      `json:"user_id"`
	Username          string     `json:"username"`
	Department        string     `json:"department"`
	AccountType       string     `json:"account_type"`
	Name              string     `json:"name"`
	Prefix            string     `json:"prefix"`
	TokenHash         string     `json:"-"`
	Source            string     `json:"source"`
	Scopes            []string   `json:"scopes"`
	MonthlyTokenLimit *int64     `json:"monthly_token_limit"`
	AllowedModels     []string   `json:"allowed_models"`
	ExpiresAt         *time.Time `json:"expires_at"`
	SlidingDays       *int       `json:"sliding_days"`
	AdminUntil        *time.Time `json:"admin_until"`
	ClientName        string     `json:"client_name"`
	ClientOS          string     `json:"client_os"`
	ClientVersion     string     `json:"client_version"`
	LastUsedAt        *time.Time `json:"last_used_at"`
	LastClient        string     `json:"last_client"`
	LastHost          string     `json:"last_host"`
	LastIP            string     `json:"last_ip"`
	RevokedAt         *time.Time `json:"revoked_at"`
	CreatedBy         int64      `json:"created_by"`
	CreatedAt         time.Time  `json:"created_at"`
	// 签发给哪类客户端：dsh（Agent 终端的接入应用）/ third_party。签发时确定，请求头伪造不了
	ClientKind string `json:"client_kind"`
	// 这枚令牌是哪个 API 客户端的记账行；其它令牌为 nil
	APIClientID *int64 `json:"api_client_id,omitempty"`
	// 刷新令牌最晚能续到什么时候；为空表示这枚令牌不会自动续期
	RefreshExpiresAt *time.Time `json:"refresh_expires_at"`
}

// 令牌签发给哪类客户端。写操作确认靠它判断调用方是不是 Agent 终端。
const (
	ClientKindDSH        = "dsh"
	ClientKindThirdParty = "third_party"

	// SourceClient 是 API 客户端的记账行：本身不能当令牌用，用量与审计挂在它上面
	SourceClient = "client"
)

// NormalizeClientKind 把不认识的值一律当作 third_party：拿不准的调用方不该被当成 Agent 终端。
func NormalizeClientKind(kind string) string {
	if kind == ClientKindDSH {
		return ClientKindDSH
	}
	return ClientKindThirdParty
}

const accessTokenColumns = `t.id, t.user_id, t.name, t.prefix, t.token_hash, t.source, t.scopes, t.monthly_token_limit,
	t.allowed_models, t.expires_at, t.sliding_days, t.admin_until, t.client_name, t.client_os, t.client_version,
	t.last_used_at, t.last_client, t.last_host, t.last_ip, t.revoked_at, t.created_by, t.created_at,
	t.client_kind, t.api_client_id, t.refresh_expires_at`

func scanAccessToken(row interface{ Scan(...any) error }, joined ...any) (*AccessToken, error) {
	var t AccessToken
	var limit sql.NullInt64
	var models, scopes sql.NullString
	var expires, adminUntil, used, revoked, refreshExpires sql.NullTime
	var sliding sql.NullInt32
	var apiClient sql.NullInt64
	err := row.Scan(append([]any{
		&t.ID, &t.UserID, &t.Name, &t.Prefix, &t.TokenHash, &t.Source, &scopes, &limit,
		&models, &expires, &sliding, &adminUntil, &t.ClientName, &t.ClientOS, &t.ClientVersion,
		&used, &t.LastClient, &t.LastHost, &t.LastIP, &revoked, &t.CreatedBy, &t.CreatedAt,
		&t.ClientKind, &apiClient, &refreshExpires,
	}, joined...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if len(joined) == 3 {
		t.Username = *joined[0].(*string)
		t.Department = *joined[1].(*string)
		t.AccountType = *joined[2].(*string)
	}
	if limit.Valid {
		t.MonthlyTokenLimit = &limit.Int64
	}
	if models.Valid && models.String != "" {
		if err := json.Unmarshal([]byte(models.String), &t.AllowedModels); err != nil {
			return nil, err
		}
	}
	if scopes.Valid && scopes.String != "" {
		t.Scopes = strings.Split(scopes.String, ",")
	}
	if expires.Valid {
		t.ExpiresAt = &expires.Time
	}
	if sliding.Valid {
		v := int(sliding.Int32)
		t.SlidingDays = &v
	}
	if adminUntil.Valid {
		t.AdminUntil = &adminUntil.Time
	}
	if used.Valid {
		t.LastUsedAt = &used.Time
	}
	if revoked.Valid {
		t.RevokedAt = &revoked.Time
	}
	if apiClient.Valid {
		t.APIClientID = &apiClient.Int64
	}
	if refreshExpires.Valid {
		t.RefreshExpiresAt = &refreshExpires.Time
	}
	t.ClientKind = NormalizeClientKind(t.ClientKind)
	return &t, nil
}

type execContext interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func createAccessToken(ctx context.Context, db execContext, t *AccessToken, hash string) error {
	var models any
	if len(t.AllowedModels) > 0 {
		b, _ := json.Marshal(t.AllowedModels)
		models = string(b)
	}
	t.TokenHash = hash
	t.CreatedAt = now()
	t.ClientKind = NormalizeClientKind(t.ClientKind)
	err := db.QueryRowContext(ctx, `INSERT INTO access_tokens (user_id, name, prefix, token_hash, source, scopes, monthly_token_limit,
		allowed_models, expires_at, sliding_days, admin_until, client_name, client_os, client_version,
		last_used_at, last_ip, revoked_at, created_by, created_at, client_kind, api_client_id, refresh_expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
		RETURNING id`,
		t.UserID, t.Name, t.Prefix, hash, t.Source, strings.Join(t.Scopes, ","), t.MonthlyTokenLimit,
		models, t.ExpiresAt, t.SlidingDays, t.AdminUntil, t.ClientName, t.ClientOS, t.ClientVersion,
		t.LastUsedAt, t.LastIP, t.RevokedAt, t.CreatedBy, t.CreatedAt,
		t.ClientKind, t.APIClientID, t.RefreshExpiresAt).Scan(&t.ID)
	return err
}

func (s *Store) CreateAccessToken(ctx context.Context, t *AccessToken, hash string) error {
	return createAccessToken(ctx, s.db, t, hash)
}

func (s *Store) ActiveAccessToken(ctx context.Context, hash string) (*AccessToken, error) {
	return scanAccessToken(s.db.QueryRowContext(ctx,
		`SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		 FROM access_tokens t JOIN users u ON u.id = t.user_id
		 WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > $2) AND u.disabled = FALSE`,
		hash, now()), new(string), new(string), new(string))
}

func (s *Store) AccessTokenByHash(ctx context.Context, hash string) (*AccessToken, error) {
	return scanAccessToken(s.db.QueryRowContext(ctx,
		`SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		 FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`, hash), new(string), new(string), new(string))
}

// AccessTokenByID 按 id 取令牌（含已吊销、已过期），带出持有者的用户名、部门与账号类型。
func (s *Store) AccessTokenByID(ctx context.Context, id int64) (*AccessToken, error) {
	return scanAccessToken(s.db.QueryRowContext(ctx,
		`SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		 FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = $1`, id), new(string), new(string), new(string))
}

func (s *Store) TouchAccessToken(ctx context.Context, id int64, ip string, clientHost ...string) error {
	t := now()
	client, host := "", ""
	if len(clientHost) > 0 {
		client = clientHost[0]
	}
	if len(clientHost) > 1 {
		host = clientHost[1]
	}
	cutoff := t.Add(-time.Minute)
	// 登录检查可以更新在线信息，令牌的到期时间由 RenewAccessToken 处理；客户端或宿主版本变化时立即写库，不等待 1 分钟节流。
	_, err := s.db.ExecContext(ctx, `UPDATE access_tokens SET
		last_ip = CASE WHEN $1 <> '' AND (last_ip = '' OR last_used_at IS NULL OR last_used_at < $6) THEN $1 ELSE last_ip END,
		last_client = CASE WHEN $2 <> '' AND (last_client <> $2 OR last_used_at IS NULL OR last_used_at < $6) THEN $2 ELSE last_client END,
		last_host = CASE WHEN $3 <> '' AND (last_host <> $3 OR last_used_at IS NULL OR last_used_at < $6) THEN $3 ELSE last_host END,
		last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < $6 OR ($2 <> '' AND last_client <> $2) OR ($3 <> '' AND last_host <> $3) THEN $4 ELSE last_used_at END
		WHERE id = $5 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $4)
		AND (last_used_at IS NULL OR last_used_at < $6 OR (last_ip = '' AND $1 <> '') OR ($2 <> '' AND last_client <> $2) OR ($3 <> '' AND last_host <> $3))`, ip, client, host, t, id, cutoff)
	return err
}

// RenewAccessToken slides the expiry after real use, at most once a minute.
func (s *Store) RenewAccessToken(ctx context.Context, id int64) error {
	t := now()
	_, err := s.db.ExecContext(ctx, `UPDATE access_tokens
		SET expires_at = $1::timestamptz + sliding_days * INTERVAL '1 day'
		WHERE id = $2 AND revoked_at IS NULL AND sliding_days IS NOT NULL
		AND (expires_at IS NULL OR (expires_at > $1 AND
			expires_at < $1::timestamptz + sliding_days * INTERVAL '1 day' - INTERVAL '1 minute'))`, t, id)
	return err
}

func (s *Store) ListActiveAgentClients(ctx context.Context, userID int64, since time.Time) ([]*AccessToken, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+accessTokenColumns+` FROM access_tokens t
		WHERE t.user_id = $1 AND t.revoked_at IS NULL AND t.last_used_at >= $2 AND t.last_client LIKE 'dsh-enterprise-connect/%'
		ORDER BY t.last_used_at DESC LIMIT 50`, userID, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*AccessToken
	for rows.Next() {
		item, err := scanAccessToken(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) ListAllAgentClients(ctx context.Context, since time.Time) ([]*AccessToken, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		FROM access_tokens t JOIN users u ON u.id = t.user_id
		WHERE t.revoked_at IS NULL AND u.disabled = FALSE
		AND (COALESCE(t.refresh_expires_at, t.expires_at) IS NULL OR COALESCE(t.refresh_expires_at, t.expires_at) > $2)
		AND t.last_used_at >= $1 AND t.last_client LIKE 'dsh-enterprise-connect/%'
		ORDER BY t.last_used_at DESC, t.id DESC LIMIT 500`, since, now())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*AccessToken
	for rows.Next() {
		var u, d, at string
		item, err := scanAccessToken(rows, &u, &d, &at)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ListUserTokens 是一个人自己签出来的令牌。API 客户端的记账行不算（它不能当令牌用，在客户端管理里管）。
func (s *Store) ListUserTokens(ctx context.Context, userID int64) ([]*AccessToken, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		 FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.user_id = $1 AND t.source <> $2 ORDER BY t.id DESC`, userID, SourceClient)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanAccessTokens(rows)
}

type TokenFilter struct {
	UserID     *int64
	Department *string
	Source     *string
	ClientName *string
	Revoked    *bool
}

func (s *Store) ListTokens(ctx context.Context, f TokenFilter) ([]*AccessToken, error) {
	q := `SELECT ` + accessTokenColumns + `, u.username, u.department, u.account_type
		FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE 1 = 1`
	var args []any
	add := func(cond string, v any) {
		args = append(args, v)
		q += " AND " + cond + " = $" + strconv.Itoa(len(args))
	}
	if f.UserID != nil {
		add("t.user_id", *f.UserID)
	}
	if f.Department != nil {
		add("u.department", *f.Department)
	}
	if f.Source != nil {
		add("t.source", *f.Source)
	}
	if f.ClientName != nil {
		add("t.client_name", *f.ClientName)
	}
	if f.Revoked != nil {
		if *f.Revoked {
			q += " AND t.revoked_at IS NOT NULL"
		} else {
			q += " AND t.revoked_at IS NULL"
		}
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY t.id DESC", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanAccessTokens(rows)
}

func scanAccessTokens(rows *sql.Rows) ([]*AccessToken, error) {
	var out []*AccessToken
	for rows.Next() {
		t, err := scanAccessToken(rows, new(string), new(string), new(string))
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// RevokeToken 吊销一枚令牌，连同它的全部刷新令牌；API 客户端的记账行被吊销时客户端一并停用。
// 不吊销刷新令牌的话，刷新能把令牌续回来。
func (s *Store) RevokeToken(ctx context.Context, id int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t := now()
	res, err := tx.ExecContext(ctx, "UPDATE access_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", t, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if err := revokeRefreshTokens(ctx, tx, t, []int64{id}); err != nil {
		return err
	}
	if err := disableAPIClientsOf(ctx, tx, t, []int64{id}); err != nil {
		return err
	}
	return tx.Commit()
}

// revokeRefreshTokens 吊销这些访问令牌名下还没吊销的刷新令牌。
func revokeRefreshTokens(ctx context.Context, db execContext, t time.Time, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := db.ExecContext(ctx, "UPDATE token_refresh_tokens SET revoked_at = $1 WHERE revoked_at IS NULL AND access_token_id = ANY($2)", t, ids)
	return err
}

type TokenRevokeFilter struct {
	UserID     *int64
	ClientName *string
	Department *string
	// BotOnly 只吊销机器人账号的令牌（部门令牌管理员只能管本部门的机器人）
	BotOnly bool
}

// Empty 表示没有任何筛选条件；调用方必须拒绝，否则会吊销全部令牌。
func (f TokenRevokeFilter) Empty() bool {
	return f.UserID == nil && f.ClientName == nil && f.Department == nil
}

func (s *Store) RevokeTokensBy(ctx context.Context, f TokenRevokeFilter) (int64, error) {
	if f.Empty() {
		return 0, errors.New("吊销令牌必须带筛选条件")
	}
	// PG 的 UPDATE 不支持 JOIN：users 上的条件放进 EXISTS 子查询。
	t := now()
	q := "UPDATE access_tokens t SET revoked_at = $1 WHERE t.revoked_at IS NULL"
	args := []any{t}
	add := func(cond string, v any) {
		args = append(args, v)
		returnIdx := len(args)
		q += " AND " + cond + " = $" + strconv.Itoa(returnIdx)
	}
	if f.UserID != nil {
		add("t.user_id", *f.UserID)
	}
	if f.ClientName != nil {
		add("t.client_name", *f.ClientName)
	}
	var userConds []string
	if f.Department != nil {
		args = append(args, *f.Department)
		userConds = append(userConds, "u.department = $"+strconv.Itoa(len(args)))
	}
	if f.BotOnly {
		args = append(args, AccountBot)
		userConds = append(userConds, "u.account_type = $"+strconv.Itoa(len(args)))
	}
	if len(userConds) > 0 {
		q += " AND EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND " + strings.Join(userConds, " AND ") + ")"
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	// 先看这次吊销了哪些行，再连带吊销它们的刷新令牌、停用对应的 API 客户端
	rows, err := tx.QueryContext(ctx, q+" RETURNING t.id", args...)
	if err != nil {
		return 0, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if err := revokeRefreshTokens(ctx, tx, t, ids); err != nil {
		return 0, err
	}
	if err := disableAPIClientsOf(ctx, tx, t, ids); err != nil {
		return 0, err
	}
	return int64(len(ids)), tx.Commit()
}

func (s *Store) TokenMonthUsage(ctx context.Context, id int64) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(total_tokens), 0) FROM usage_logs WHERE token_id = $1 AND created_at >= $2",
		id, MonthStart(now())).Scan(&n)
	return n, err
}

// ---- 管理模式 ----

// ElevateToken 开启管理模式：补上 admin 范围（若还没有），admin_until 设为到期时间。
func (s *Store) ElevateToken(ctx context.Context, id int64, until time.Time) error {
	t, err := s.AccessTokenByID(ctx, id)
	if err != nil {
		return err
	}
	scopes := t.Scopes
	if !slices.Contains(scopes, "admin") {
		scopes = append(append([]string{}, scopes...), "admin")
	}
	res, err := s.db.ExecContext(ctx, "UPDATE access_tokens SET scopes = $1, admin_until = $2 WHERE id = $3 AND revoked_at IS NULL",
		strings.Join(scopes, ","), until.UTC(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// EndElevation 提前结束管理模式。
func (s *Store) EndElevation(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "UPDATE access_tokens SET admin_until = NULL WHERE id = $1", id)
	return err
}

// NextElevationExpiry 是还在管理模式的令牌里最早的到期时间；没有则返回 nil。
func (s *Store) NextElevationExpiry(ctx context.Context) (*time.Time, error) {
	var t sql.NullTime
	err := s.db.QueryRowContext(ctx, "SELECT MIN(admin_until) FROM access_tokens WHERE admin_until IS NOT NULL AND revoked_at IS NULL").Scan(&t)
	if err != nil || !t.Valid {
		return nil, err
	}
	return &t.Time, nil
}

// ExpireElevations 清掉已经到期的管理模式并返回这些令牌（调用方写审计、通知 Agent 终端）。
func (s *Store) ExpireElevations(ctx context.Context) ([]*AccessToken, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+accessTokenColumns+" FROM access_tokens t WHERE t.admin_until IS NOT NULL AND t.admin_until <= $1 AND t.revoked_at IS NULL", now())
	if err != nil {
		return nil, err
	}
	var out []*AccessToken
	for rows.Next() {
		t, err := scanAccessToken(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, t)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, t := range out {
		if _, err := s.db.ExecContext(ctx, "UPDATE access_tokens SET admin_until = NULL WHERE id = $1 AND admin_until <= $2", t.ID, now()); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// CountTokensBy 是 RevokeTokensBy 会动到的令牌数，用于吊销前的预览。
func (s *Store) CountTokensBy(ctx context.Context, f TokenRevokeFilter) (int64, error) {
	if f.Empty() {
		return 0, errors.New("必须带筛选条件")
	}
	q := "SELECT COUNT(*) FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.revoked_at IS NULL"
	var args []any
	add := func(cond string, v any) {
		args = append(args, v)
		q += " AND " + cond + " = $" + strconv.Itoa(len(args))
	}
	if f.UserID != nil {
		add("t.user_id", *f.UserID)
	}
	if f.ClientName != nil {
		add("t.client_name", *f.ClientName)
	}
	if f.Department != nil {
		add("u.department", *f.Department)
	}
	if f.BotOnly {
		add("u.account_type", AccountBot)
	}
	var n int64
	err := s.db.QueryRowContext(ctx, q, args...).Scan(&n)
	return n, err
}
