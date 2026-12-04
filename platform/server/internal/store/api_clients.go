package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// API 客户端（client_credentials）：企业系统、CI、自研 Agent 各一对 client_id / client_secret，
// 用凭据换短期访问令牌。以归属账号的身份调用，范围是「客户端申请的」∩「归属账号此刻有的」。
//
// 每个客户端在 access_tokens 里有一行稳定的记账行（SourceClient）：额度、用量、审计都挂在它上面，
// 所以令牌列表、按令牌统计、月额度都不会因为换了几次令牌而碎掉。记账行本身的哈希不是任何令牌的哈希，不能用来认证。
// 换出来的短期令牌存在 api_client_secrets，同一客户端可以同时有多枚。

type APIClient struct {
	ID         int64  `json:"id"`
	ClientID   string `json:"client_id"`
	Name       string `json:"name"`
	OwnerID    int64  `json:"owner_user_id"`
	Username   string `json:"username"`
	Department string `json:"department"`
	Account    string `json:"account_type"`
	Scopes     []string
	// 月额度与模型白名单，与令牌行同义
	MonthlyTokenLimit *int64
	AllowedModels     []string
	AccessTokenID     int64      `json:"access_token_id"`
	CreatedBy         int64      `json:"created_by"`
	DisabledAt        *time.Time `json:"disabled_at"`
	LastUsedAt        *time.Time `json:"last_used_at"`
	LastIP            string     `json:"last_ip"`
	CreatedAt         time.Time  `json:"created_at"`
	SecretHash        string     `json:"-"`
}

const apiClientColumns = `c.id, c.client_id, c.secret_hash, c.name, c.owner_user_id, c.scopes, c.monthly_token_limit,
	c.allowed_models, c.access_token_id, c.created_by, c.disabled_at, c.last_used_at, c.last_ip, c.created_at`

func scanAPIClient(row interface{ Scan(...any) error }, joined ...any) (*APIClient, error) {
	var c APIClient
	var limit sql.NullInt64
	var models, scopes sql.NullString
	var disabled, used sql.NullTime
	err := row.Scan(append([]any{
		&c.ID, &c.ClientID, &c.SecretHash, &c.Name, &c.OwnerID, &scopes, &limit,
		&models, &c.AccessTokenID, &c.CreatedBy, &disabled, &used, &c.LastIP, &c.CreatedAt,
	}, joined...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if len(joined) == 3 {
		c.Username, c.Department, c.Account = *joined[0].(*string), *joined[1].(*string), *joined[2].(*string)
	}
	if limit.Valid {
		c.MonthlyTokenLimit = &limit.Int64
	}
	if models.Valid && models.String != "" {
		if err := json.Unmarshal([]byte(models.String), &c.AllowedModels); err != nil {
			return nil, err
		}
	}
	if scopes.Valid && scopes.String != "" {
		c.Scopes = strings.Split(scopes.String, ",")
	}
	if disabled.Valid {
		c.DisabledAt = &disabled.Time
	}
	if used.Valid {
		c.LastUsedAt = &used.Time
	}
	return &c, nil
}

const apiClientJoin = ` FROM api_clients c JOIN users u ON u.id = c.owner_user_id`

// CreateAPIClient 登记一个客户端，并在同一个事务里建它的记账行。
// token 是记账行（SourceClient），tokenHash 必须不是任何令牌的哈希。
func (s *Store) CreateAPIClient(ctx context.Context, c *APIClient, token *AccessToken, tokenHash string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	token.Source = SourceClient
	token.ClientKind = ClientKindThirdParty
	if err := createAccessToken(ctx, tx, token, tokenHash); err != nil {
		return err
	}
	var models any
	if len(c.AllowedModels) > 0 {
		b, _ := json.Marshal(c.AllowedModels)
		models = string(b)
	}
	c.AccessTokenID = token.ID
	c.CreatedAt = now()
	err = tx.QueryRowContext(ctx, `INSERT INTO api_clients
		(client_id, secret_hash, name, owner_user_id, scopes, monthly_token_limit, allowed_models, access_token_id, created_by, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
		c.ClientID, c.SecretHash, c.Name, c.OwnerID, strings.Join(c.Scopes, ","), c.MonthlyTokenLimit,
		models, token.ID, c.CreatedBy, c.CreatedAt).Scan(&c.ID)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE access_tokens SET api_client_id = $1 WHERE id = $2", c.ID, token.ID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) APIClientByID(ctx context.Context, id int64) (*APIClient, error) {
	return scanAPIClient(s.db.QueryRowContext(ctx,
		"SELECT "+apiClientColumns+", u.username, u.department, u.account_type"+apiClientJoin+" WHERE c.id = $1", id),
		new(string), new(string), new(string))
}

func (s *Store) APIClientByClientID(ctx context.Context, clientID string) (*APIClient, error) {
	return scanAPIClient(s.db.QueryRowContext(ctx,
		"SELECT "+apiClientColumns+", u.username, u.department, u.account_type"+apiClientJoin+" WHERE c.client_id = $1", clientID),
		new(string), new(string), new(string))
}

func (s *Store) ListAPIClients(ctx context.Context) ([]*APIClient, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT "+apiClientColumns+", u.username, u.department, u.account_type"+apiClientJoin+" ORDER BY c.id DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*APIClient
	for rows.Next() {
		c, err := scanAPIClient(rows, new(string), new(string), new(string))
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// disableAPIClientsOf 停用记账行在这些访问令牌里的客户端（在调用方的事务里）。
func disableAPIClientsOf(ctx context.Context, db execContext, t time.Time, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := db.ExecContext(ctx,
		"UPDATE api_clients SET disabled_at = $1 WHERE disabled_at IS NULL AND access_token_id = ANY($2)", t, ids)
	return err
}

// DisableAPIClient 停用一个客户端：吊销它的记账行，换出去的短期令牌随之全部失效。
// 短期令牌的记录留着不删（一小时就过期，后台会清）：这样它们再来时能明确回「已吊销」，而不是笼统的「无效」。
func (s *Store) DisableAPIClient(ctx context.Context, id int64) error {
	c, err := s.APIClientByID(ctx, id)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t := now()
	res, err := tx.ExecContext(ctx, "UPDATE api_clients SET disabled_at = $1 WHERE id = $2 AND disabled_at IS NULL", t, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil // 已经停用
	}
	if _, err := tx.ExecContext(ctx,
		"UPDATE access_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", t, c.AccessTokenID); err != nil {
		return err
	}
	return tx.Commit()
}

// RotateAPIClientSecret 换一个 client_secret；旧 secret 立刻失效，已经换出去的访问令牌不受影响。
func (s *Store) RotateAPIClientSecret(ctx context.Context, id int64, secretHash string) error {
	res, err := s.db.ExecContext(ctx, "UPDATE api_clients SET secret_hash = $1 WHERE id = $2 AND disabled_at IS NULL", secretHash, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// InsertClientSecret 记一枚换出去的短期令牌。
func (s *Store) InsertClientSecret(ctx context.Context, clientID int64, secretHash string, expires time.Time, ip string) error {
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO api_client_secrets (api_client_id, secret_hash, expires_at, created_ip, created_at) VALUES ($1, $2, $3, $4, $5)",
		clientID, secretHash, expires, ip, now())
	return err
}

func (s *Store) TouchAPIClient(ctx context.Context, id int64, ip string) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE api_clients SET last_used_at = $1, last_ip = $2 WHERE id = $3 AND $2 <> ''", now(), ip, id)
	return err
}

// ClientMonthUsage 是每个 API 客户端本月已用的 token 数，键是客户端 id。列表一次查全，不用逐个问。
func (s *Store) ClientMonthUsage(ctx context.Context) (map[int64]int64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT t.api_client_id, COALESCE(SUM(u.total_tokens), 0)
		FROM access_tokens t JOIN usage_logs u ON u.token_id = t.id
		WHERE t.api_client_id IS NOT NULL AND u.created_at >= $1 GROUP BY t.api_client_id`, MonthStart(now()))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]int64{}
	for rows.Next() {
		var id, n int64
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}

// ClientSecret 是一枚换出去的短期令牌，连同它属于哪个客户端、哪一行记账令牌。
// 查的时候不看是否过期、是否停用，由调用方决定回「过期」还是「无效」。
type ClientSecret struct {
	ID         int64
	APIClient  *APIClient
	Token      *AccessToken
	ExpiresAt  time.Time
	LastUsedAt *time.Time
}

func (s *Store) ClientSecretByHash(ctx context.Context, hash string) (*ClientSecret, error) {
	var id int64
	var expires sql.NullTime
	var used sql.NullTime
	err := s.db.QueryRowContext(ctx,
		"SELECT id, expires_at, last_used_at FROM api_client_secrets WHERE secret_hash = $1", hash).Scan(&id, &expires, &used)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	c, err := scanAPIClient(s.db.QueryRowContext(ctx,
		"SELECT "+apiClientColumns+", u.username, u.department, u.account_type"+apiClientJoin+" WHERE c.id = $1", id),
		new(string), new(string), new(string))
	if err != nil {
		return nil, err
	}
	t, err := scanAccessToken(s.db.QueryRowContext(ctx,
		`SELECT `+accessTokenColumns+`, u.username, u.department, u.account_type
		 FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = $1`, c.AccessTokenID),
		new(string), new(string), new(string))
	if err != nil {
		return nil, err
	}
	var usedTime *time.Time
	if used.Valid {
		usedTime = &used.Time
	}
	return &ClientSecret{ID: id, APIClient: c, Token: t, ExpiresAt: expires.Time, LastUsedAt: usedTime}, nil
}

// TouchClientSecret 更新一枚短期令牌最近的使用时间，至多每分钟一次。
func (s *Store) TouchClientSecret(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE api_client_secrets SET last_used_at = $1 WHERE id = $2 AND (last_used_at IS NULL OR last_used_at < $3)",
		now(), id, now().Add(-time.Minute))
	return err
}

// DeleteExpiredClientSecrets 清掉过期的短期令牌；后台定时调用。
func (s *Store) DeleteExpiredClientSecrets(ctx context.Context, before time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM api_client_secrets WHERE expires_at <= $1", before)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
