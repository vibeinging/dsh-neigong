package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

var ErrDuplicate = errors.New("duplicate")

type User struct {
	ID          int64     `json:"id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	Department  string    `json:"department"`
	Disabled    bool      `json:"disabled"`
	CreatedAt   time.Time `json:"created_at"`
	// 额度挂在用户上，同一用户的全部 key 共享。
	// nil = 不限；0 = 未分配（不能调用）；>0 = 每月 token 上限。
	MonthlyTokenLimit *int64 `json:"monthly_token_limit"`
	// 每月费用上限（单位：分，CNY）。nil = 不限；0 = 禁止产生模型费用；>0 = 每月费用上限（分）。
	MonthlyCostLimitFen *int64     `json:"monthly_cost_limit_fen"`
	AllowedModels       []string   `json:"allowed_models"`
	QuotaExpiresAt      *time.Time `json:"quota_expires_at"`
	// 本月（UTC）已用 token 与估算费用（分），列表查询时填充。
	MonthTokens  int64   `json:"month_tokens"`
	MonthCostFen float64 `json:"month_cost_fen"`
	// 角色摘要，列表与 me 接口填充。
	Roles []RoleRef `json:"roles"`
	// local：本地密码 / ldap：由企业目录认证（本地不存密码，资料在每次登录时同步）
	AuthSource     string     `json:"auth_source"`
	Email          string     `json:"email"`
	ExternalDN     string     `json:"external_dn,omitempty"`
	ExternalIssuer string     `json:"-"`
	LastLoginAt    *time.Time `json:"last_login_at"`
	AccountType    string     `json:"account_type"`
	OwnerID        *int64     `json:"owner_id"`
	PasswordHash   string     `json:"-"`
}

const (
	AuthLocal = "local"
	AuthLDAP  = "ldap"
	AuthOIDC  = "oidc"

	AccountHuman = "human"
	AccountBot   = "bot"
)

// userColumns 让同一份列清单能同时用于单表查询和带别名的 JOIN。
func userColumns(alias string) string {
	cols := []string{
		"id", "username", "display_name", "department", "disabled", "created_at",
		"password_hash", "monthly_token_limit", "monthly_cost_limit_fen", "allowed_models", "quota_expires_at",
		"auth_source", "email", "external_dn", "external_issuer", "last_login_at", "account_type", "owner_id",
	}
	if alias != "" {
		for i := range cols {
			cols[i] = alias + cols[i]
		}
	}
	return strings.Join(cols, ", ")
}

func scanUser(row interface{ Scan(...any) error }, extra ...any) (*User, error) {
	var u User
	var limit, costLimit, owner sql.NullInt64
	var models sql.NullString
	var expires, lastLogin sql.NullTime
	var dn sql.NullString
	dest := []any{
		&u.ID, &u.Username, &u.DisplayName, &u.Department, &u.Disabled, &u.CreatedAt,
		&u.PasswordHash, &limit, &costLimit, &models, &expires,
		&u.AuthSource, &u.Email, &dn, &u.ExternalIssuer, &lastLogin, &u.AccountType, &owner,
	}
	err := row.Scan(append(dest, extra...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if limit.Valid {
		v := limit.Int64
		u.MonthlyTokenLimit = &v
	}
	if costLimit.Valid {
		v := costLimit.Int64
		u.MonthlyCostLimitFen = &v
	}
	if models.Valid && models.String != "" {
		if err := json.Unmarshal([]byte(models.String), &u.AllowedModels); err != nil {
			return nil, err
		}
	}
	if expires.Valid {
		v := expires.Time
		u.QuotaExpiresAt = &v
	}
	u.ExternalDN = dn.String
	if lastLogin.Valid {
		v := lastLogin.Time
		u.LastLoginAt = &v
	}
	if owner.Valid {
		u.OwnerID = &owner.Int64
	}
	return &u, nil
}

// isDuplicate 判断 PG 的唯一约束冲突（SQLState 23505 unique_violation）。
func isDuplicate(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (s *Store) CountUsers(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM users").Scan(&n)
	return n, err
}

func (s *Store) CreateUser(ctx context.Context, u *User) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := createUser(ctx, tx, u); err != nil {
		return err
	}
	return tx.Commit()
}

// CreateUserWithRoles commits the account and either its roles or the pending
// request for those roles together.
func (s *Store) CreateUserWithRoles(ctx context.Context, u *User, roleIDs []int64, pending func(int64) *ChangeRequest) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := createUser(ctx, tx, u); err != nil {
		return err
	}
	if pending != nil {
		if err := createChangeRequest(ctx, tx, pending(u.ID)); err != nil {
			return err
		}
	} else if err := insertUserRoles(ctx, tx, u.ID, roleIDs); err != nil {
		return err
	}
	return tx.Commit()
}

func createUser(ctx context.Context, db *sql.Tx, u *User) error {
	u.Department = strings.TrimSpace(u.Department)
	if u.Department != "" {
		if err := lockDepartmentTree(ctx, db); err != nil {
			return err
		}
	}
	if err := insertUser(ctx, db, u); err != nil {
		return err
	}
	if u.Department != "" {
		return syncLegacyAppointment(ctx, db, u.ID, u.Department)
	}
	return nil
}

func insertUser(ctx context.Context, db *sql.Tx, u *User) error {
	t := now()
	if u.AuthSource == "" {
		u.AuthSource = AuthLocal
	}
	if u.AccountType == "" {
		u.AccountType = AccountHuman
	}
	err := db.QueryRowContext(ctx,
		`INSERT INTO users (username, display_name, department, password_hash, disabled, created_at, updated_at, monthly_token_limit, monthly_cost_limit_fen,
		                    auth_source, email, external_dn, external_issuer, account_type, owner_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
		 RETURNING id`,
		u.Username, u.DisplayName, u.Department, u.PasswordHash, u.Disabled, t, t, u.MonthlyTokenLimit, u.MonthlyCostLimitFen,
		u.AuthSource, u.Email, nullStr(u.ExternalDN), u.ExternalIssuer, u.AccountType, u.OwnerID).Scan(&u.ID)
	if isDuplicate(err) {
		return ErrDuplicate
	}
	if err != nil {
		return err
	}
	u.CreatedAt = t
	return nil
}

func (s *Store) GetUser(ctx context.Context, id int64) (*User, error) {
	return scanUser(s.db.QueryRowContext(ctx, "SELECT "+userColumns("")+" FROM users WHERE id = $1", id))
}

func (s *Store) GetUserByUsername(ctx context.Context, username string) (*User, error) {
	return scanUser(s.db.QueryRowContext(ctx, "SELECT "+userColumns("")+" FROM users WHERE username = $1", username))
}

func (s *Store) GetUserByOIDCIdentity(ctx context.Context, issuer, subject string) (*User, error) {
	if issuer == "" || subject == "" {
		return nil, ErrNotFound
	}
	return scanUser(s.db.QueryRowContext(ctx,
		"SELECT "+userColumns("")+" FROM users WHERE auth_source = 'oidc' AND external_issuer = $1 AND external_dn = $2", issuer, subject))
}

// BindOIDCIdentity only binds a still-unbound account. Two first logins must
// not overwrite each other's binding after reading the same username.
func (s *Store) BindOIDCIdentity(ctx context.Context, userID int64, issuer, subject string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE users SET external_issuer = $1, external_dn = $2, updated_at = $3
		WHERE id = $4 AND auth_source = 'oidc' AND disabled = FALSE
		AND (external_dn IS NULL OR (external_issuer = $1 AND external_dn = $2))`, issuer, subject, now(), userID)
	if isDuplicate(err) {
		return ErrDuplicate
	}
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ListUsers(ctx context.Context) ([]*User, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+userColumns("u.")+`,
			(SELECT COALESCE(SUM(l.total_tokens), 0) FROM usage_logs l WHERE l.user_id = u.id AND l.created_at >= $1),
			(SELECT COALESCE(SUM(l.cost_fen), 0) FROM usage_logs l WHERE l.user_id = u.id AND l.created_at >= $1)
		 FROM users u ORDER BY u.id`, MonthStart(now()))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*User
	for rows.Next() {
		var month int64
		var monthCost float64
		u, err := scanUser(rows, &month, &monthCost)
		if err != nil {
			return nil, err
		}
		u.MonthTokens = month
		u.MonthCostFen = monthCost
		out = append(out, u)
	}
	return out, rows.Err()
}

// UserPatch 里为 nil 的字段不修改。
type UserPatch struct {
	DisplayName  *string
	Department   *string
	Disabled     *bool
	PasswordHash *string
	Email        *string
	ExternalDN   *string
}

func (s *Store) UpdateUser(ctx context.Context, id int64, p UserPatch) error {
	disabling := p.Disabled != nil && *p.Disabled
	resetIdentity := p.PasswordHash != nil || (p.ExternalDN != nil && *p.ExternalDN == "")
	if !disabling && !resetIdentity && p.Department == nil {
		return updateUser(ctx, s.db, id, p)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var previousDepartment string
	if p.Department != nil {
		if err := lockDepartmentTree(ctx, tx); err != nil {
			return err
		}
		var managed bool
		err := tx.QueryRowContext(ctx, "SELECT department,appointments_managed FROM users WHERE id=$1 FOR UPDATE", id).Scan(&previousDepartment, &managed)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		name := strings.TrimSpace(*p.Department)
		p.Department = &name
		if managed || name == previousDepartment {
			p.Department = nil
		}
	}
	if disabling {
		if err := lockSuperUserChanges(ctx, tx); err != nil {
			return err
		}
		if err := s.guardSuperUserRemoval(ctx, tx, id); err != nil {
			return err
		}
	}
	if err := updateUser(ctx, tx, id, p); err != nil {
		return err
	}
	if p.Department != nil {
		if err := syncLegacyAppointment(ctx, tx, id, *p.Department); err != nil {
			return err
		}
	}
	if !disabling && !resetIdentity {
		return tx.Commit()
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE user_id = $1", id); err != nil {
		return err
	}
	// 停用或改密码：作废这个人的设备登录，连同它们的刷新令牌（否则刷新能把登录续回来）
	rows, err := tx.QueryContext(ctx, "UPDATE access_tokens SET revoked_at = $1 WHERE user_id = $2 AND source = 'device' AND revoked_at IS NULL RETURNING id", now(), id)
	if err != nil {
		return err
	}
	var revoked []int64
	for rows.Next() {
		var tokenID int64
		if err := rows.Scan(&tokenID); err != nil {
			rows.Close()
			return err
		}
		revoked = append(revoked, tokenID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if err := revokeRefreshTokens(ctx, tx, now(), revoked); err != nil {
		return err
	}
	return tx.Commit()
}

func updateUser(ctx context.Context, db queryExecer, id int64, p UserPatch) error {
	sets := []string{"updated_at = $1"}
	args := []any{now()}
	add := func(col string, v any) {
		sets = append(sets, col+" = $"+strconv.Itoa(len(args)+1))
		args = append(args, v)
	}
	if p.DisplayName != nil {
		add("display_name", *p.DisplayName)
	}
	if p.Department != nil {
		add("department", *p.Department)
	}
	if p.Disabled != nil {
		add("disabled", *p.Disabled)
	}
	if p.PasswordHash != nil {
		add("password_hash", *p.PasswordHash)
	}
	if p.Email != nil {
		add("email", *p.Email)
	}
	if p.ExternalDN != nil {
		add("external_dn", nullStr(*p.ExternalDN))
		if *p.ExternalDN == "" {
			add("external_issuer", "")
		}
	}
	args = append(args, id)
	res, err := db.ExecContext(ctx, "UPDATE users SET "+strings.Join(sets, ", ")+" WHERE id = $"+strconv.Itoa(len(args)), args...)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// TouchLogin 记录最近一次登录时间。
func (s *Store) TouchLogin(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "UPDATE users SET last_login_at = $1 WHERE id = $2", now(), id)
	return err
}

// ListUsersBySource 列出某种认证来源的、未禁用的用户（目录同步用）。
func (s *Store) ListUsersBySource(ctx context.Context, source string) ([]*User, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+userColumns("")+" FROM users WHERE auth_source = $1 AND disabled = FALSE ORDER BY id", source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*User
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UserQuotaPatch 是整份额度的替换值：nil 表示不限（额度）/ 永不过期（有效期），
// 空列表表示允许全部模型。调用方负责把「未填」翻译成对应的 nil。
type UserQuotaPatch struct {
	MonthlyTokenLimit   *int64
	MonthlyCostLimitFen *int64
	AllowedModels       []string
	QuotaExpiresAt      *time.Time
}

func (s *Store) SetUserQuota(ctx context.Context, id int64, q UserQuotaPatch) error {
	var models any
	if len(q.AllowedModels) > 0 {
		b, _ := json.Marshal(q.AllowedModels)
		models = string(b)
	}
	res, err := s.db.ExecContext(ctx,
		"UPDATE users SET monthly_token_limit = $1, monthly_cost_limit_fen = $2, allowed_models = $3, quota_expires_at = $4, updated_at = $5 WHERE id = $6",
		q.MonthlyTokenLimit, q.MonthlyCostLimitFen, models, q.QuotaExpiresAt, now(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ---- 会话 ----

func (s *Store) CreateSession(ctx context.Context, tokenHash string, userID int64, ttl time.Duration) error {
	return s.createSession(ctx, tokenHash, userID, ttl, false)
}

// CreateLimitedSession 建一个只带员工权限的会话（从 Agent 终端凭设备令牌打开网页时用）。
func (s *Store) CreateLimitedSession(ctx context.Context, tokenHash string, userID int64, ttl time.Duration) error {
	return s.createSession(ctx, tokenHash, userID, ttl, true)
}

func (s *Store) createSession(ctx context.Context, tokenHash string, userID int64, ttl time.Duration, limited bool) error {
	t := now()
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO sessions (token_hash, user_id, expires_at, created_at, limited) VALUES ($1, $2, $3, $4, $5)",
		tokenHash, userID, t.Add(ttl), t, limited)
	return err
}

// SessionUser 返回未过期会话对应的、未被禁用的人类账号；机器人只能用令牌访问。
func (s *Store) SessionUser(ctx context.Context, tokenHash string) (*User, error) {
	u, _, err := s.SessionInfo(ctx, tokenHash)
	return u, err
}

// SessionRecord 返回未过期会话的用户、是否受限，以及创建与到期时间（用于滑动续期）。
type SessionRecord struct {
	User      *User
	Limited   bool
	CreatedAt time.Time
	ExpiresAt time.Time
}

// SessionInfo 同 SessionUser，并返回会话是否只带员工权限。
func (s *Store) SessionInfo(ctx context.Context, tokenHash string) (*User, bool, error) {
	rec, err := s.SessionDetails(ctx, tokenHash)
	if err != nil {
		return nil, false, err
	}
	return rec.User, rec.Limited, nil
}

// SessionDetails 查询未过期会话详情（含创建时间与到期时间，供活跃会话滑动续期使用）。
func (s *Store) SessionDetails(ctx context.Context, tokenHash string) (*SessionRecord, error) {
	var limited bool
	var createdAt, expiresAt time.Time
	u, err := scanUser(s.db.QueryRowContext(ctx,
		`SELECT `+userColumns("u.")+`, s.limited, s.created_at, s.expires_at
		 FROM sessions s JOIN users u ON u.id = s.user_id
		 WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.disabled = FALSE AND u.account_type = 'human'`, tokenHash, now()), &limited, &createdAt, &expiresAt)
	if err != nil {
		return nil, err
	}
	return &SessionRecord{User: u, Limited: limited, CreatedAt: createdAt, ExpiresAt: expiresAt}, nil
}

// RenewSession 延长未过期会话的到期时间。
func (s *Store) RenewSession(ctx context.Context, tokenHash string, expiresAt time.Time) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE sessions SET expires_at = $1 WHERE token_hash = $2 AND expires_at > $3 AND expires_at < $1",
		expiresAt, tokenHash, now())
	return err
}

func (s *Store) DeleteSession(ctx context.Context, tokenHash string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE token_hash = $1", tokenHash)
	return err
}

func (s *Store) DeleteUserSessions(ctx context.Context, userID int64) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE user_id = $1", userID)
	return err
}

func (s *Store) DeleteExpiredSessions(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE expires_at <= $1", now())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
