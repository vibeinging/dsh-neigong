package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

// ---- 分发给员工的 API key ----

type APIKey struct {
	ID                int64      `json:"id"`
	UserID            int64      `json:"user_id"`
	Username          string     `json:"username"`
	Name              string     `json:"name"`
	Prefix            string     `json:"prefix"`
	MonthlyTokenLimit *int64     `json:"monthly_token_limit"`
	AllowedModels     []string   `json:"allowed_models"`
	ExpiresAt         *time.Time `json:"expires_at"`
	RevokedAt         *time.Time `json:"revoked_at"`
	LastUsedAt        *time.Time `json:"last_used_at"`
	CreatedBy         int64      `json:"created_by"`
	CreatedAt         time.Time  `json:"created_at"`
	// 本月（UTC）已用 token，列表查询时填充。
	MonthTokens int64 `json:"month_tokens"`
}

const keyCols = `k.id, k.user_id, u.username, k.name, k.prefix, k.monthly_token_limit, k.allowed_models,
	k.expires_at, k.revoked_at, k.last_used_at, k.created_by, k.created_at`

func scanKey(row interface{ Scan(...any) error }, extra ...any) (*APIKey, error) {
	var k APIKey
	var limit sql.NullInt64
	var models sql.NullString
	var expires, revoked, lastUsed sql.NullTime
	dest := []any{&k.ID, &k.UserID, &k.Username, &k.Name, &k.Prefix, &limit, &models, &expires, &revoked, &lastUsed, &k.CreatedBy, &k.CreatedAt}
	err := row.Scan(append(dest, extra...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if limit.Valid {
		k.MonthlyTokenLimit = &limit.Int64
	}
	if models.Valid && models.String != "" {
		if err := json.Unmarshal([]byte(models.String), &k.AllowedModels); err != nil {
			return nil, err
		}
	}
	if expires.Valid {
		k.ExpiresAt = &expires.Time
	}
	if revoked.Valid {
		k.RevokedAt = &revoked.Time
	}
	if lastUsed.Valid {
		k.LastUsedAt = &lastUsed.Time
	}
	return &k, nil
}

func (s *Store) CreateAPIKey(ctx context.Context, k *APIKey, keyHash string) error {
	var models any
	if len(k.AllowedModels) > 0 {
		b, _ := json.Marshal(k.AllowedModels)
		models = string(b)
	}
	t := now()
	err := s.db.QueryRowContext(ctx,
		`INSERT INTO api_keys (user_id, name, prefix, key_hash, monthly_token_limit, allowed_models, expires_at, created_by, created_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 RETURNING id`,
		k.UserID, k.Name, k.Prefix, keyHash, k.MonthlyTokenLimit, models, k.ExpiresAt, k.CreatedBy, t).Scan(&k.ID)
	if err != nil {
		return err
	}
	k.CreatedAt = t
	return nil
}

// UserQuota 是 key 所属用户的额度。网关鉴权时随 key 一起带出，避免二次查询。
type UserQuota struct {
	MonthlyTokenLimit   *int64     `json:"monthly_token_limit"`
	MonthlyCostLimitFen *int64     `json:"monthly_cost_limit_fen"`
	AllowedModels       []string   `json:"allowed_models"`
	QuotaExpiresAt      *time.Time `json:"quota_expires_at"`
}

// ActiveKeyByHash 用于网关鉴权：未吊销、未过期、所属用户未禁用。
func (s *Store) ActiveKeyByHash(ctx context.Context, keyHash string) (*APIKey, *UserQuota, error) {
	t := now()
	var limit, costLimit sql.NullInt64
	var models sql.NullString
	var expires sql.NullTime
	k, err := scanKey(s.db.QueryRowContext(ctx,
		`SELECT `+keyCols+`, u.monthly_token_limit, u.monthly_cost_limit_fen, u.allowed_models, u.quota_expires_at
		 FROM api_keys k JOIN users u ON u.id = k.user_id
		 WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > $2) AND u.disabled = FALSE`,
		keyHash, t), &limit, &costLimit, &models, &expires)
	if err != nil {
		return nil, nil, err
	}
	q := &UserQuota{}
	if limit.Valid {
		v := limit.Int64
		q.MonthlyTokenLimit = &v
	}
	if costLimit.Valid {
		v := costLimit.Int64
		q.MonthlyCostLimitFen = &v
	}
	if models.Valid && models.String != "" {
		if err := json.Unmarshal([]byte(models.String), &q.AllowedModels); err != nil {
			return nil, nil, err
		}
	}
	if expires.Valid {
		v := expires.Time
		q.QuotaExpiresAt = &v
	}
	return k, q, nil
}

// CountActiveKeys 统计用户当前可用的 key 数，用于限制自助创建的数量。
func (s *Store) CountActiveKeys(ctx context.Context, userID int64) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)",
		userID, now()).Scan(&n)
	return n, err
}

func (s *Store) GetAPIKey(ctx context.Context, id int64) (*APIKey, error) {
	return scanKey(s.db.QueryRowContext(ctx,
		`SELECT `+keyCols+` FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.id = $1`, id))
}

// ListAPIKeys 列出 key 并附上本月用量；userID 为 0 时列出全部。
func (s *Store) ListAPIKeys(ctx context.Context, userID int64) ([]*APIKey, error) {
	q := `SELECT ` + keyCols + `,
		(SELECT COALESCE(SUM(l.total_tokens), 0) FROM usage_logs l WHERE l.api_key_id = k.id AND l.created_at >= $1)
		FROM api_keys k JOIN users u ON u.id = k.user_id`
	args := []any{MonthStart(now())}
	if userID != 0 {
		args = append(args, userID)
		q += " WHERE k.user_id = $" + strconv.Itoa(len(args))
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY k.id DESC", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*APIKey
	for rows.Next() {
		var month int64
		k, err := scanKey(rows, &month)
		if err != nil {
			return nil, err
		}
		k.MonthTokens = month
		out = append(out, k)
	}
	return out, rows.Err()
}

func (s *Store) RevokeAPIKey(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, "UPDATE api_keys SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", now(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) TouchAPIKey(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "UPDATE api_keys SET last_used_at = $1 WHERE id = $2", now(), id)
	return err
}

// ---- 用量 ----

type Usage struct {
	APIKeyID   int64
	UserID     int64
	ProviderID int64
	TokenID    int64
	// 这次调用来自哪个 API 客户端；0 表示不是
	APIClientID      int64
	Model            string
	PromptTokens     int
	CompletionTokens int
	ReasoningTokens  int
	CachedTokens     int
	TotalTokens      int
	CostFen          float64
	StatusCode       int
	LatencyMS        int
}

func (s *Store) RecordUsage(ctx context.Context, u Usage) error {
	return s.RecordUsageAndRelease(ctx, u, 0)
}

// RecordUsageAndRelease 在同一事务中写入本次用量并释放对应的并发配额预占，消除释放与入账之间的竞态窗口。
func (s *Store) RecordUsageAndRelease(ctx context.Context, u Usage, reservationID int64) error {
	var tokenID, clientID any
	if u.TokenID > 0 {
		tokenID = u.TokenID
	}
	if u.APIClientID > 0 {
		clientID = u.APIClientID
	}
	if reservationID <= 0 {
		_, err := s.db.ExecContext(ctx,
			`INSERT INTO usage_logs (api_key_id, user_id, provider_id, model, prompt_tokens, completion_tokens, total_tokens, status_code, latency_ms, created_at, token_id, api_client_id, reasoning_tokens, cached_tokens, cost_fen)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
			u.APIKeyID, u.UserID, u.ProviderID, u.Model, u.PromptTokens, u.CompletionTokens, u.TotalTokens, u.StatusCode, u.LatencyMS, now(), tokenID, clientID, u.ReasoningTokens, u.CachedTokens, u.CostFen)
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO usage_logs (api_key_id, user_id, provider_id, model, prompt_tokens, completion_tokens, total_tokens, status_code, latency_ms, created_at, token_id, api_client_id, reasoning_tokens, cached_tokens, cost_fen)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
		u.APIKeyID, u.UserID, u.ProviderID, u.Model, u.PromptTokens, u.CompletionTokens, u.TotalTokens, u.StatusCode, u.LatencyMS, now(), tokenID, clientID, u.ReasoningTokens, u.CachedTokens, u.CostFen); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM quota_reservations WHERE id = $1`, reservationID); err != nil {
		return err
	}
	return tx.Commit()
}

var (
	ErrUserQuotaExceeded  = errors.New("user monthly quota exceeded")
	ErrUserCostExceeded   = errors.New("user monthly cost limit exceeded")
	ErrTokenQuotaExceeded = errors.New("token monthly quota exceeded")
)

type QuotaReservationRequest struct {
	UserID           int64
	TokenID          int64
	UserLimit        *int64
	UserCostLimitFen *int64
	// LifetimeCost 为 true 时按账号全生命周期累计费用卡控（用于体验站专属体验码，不跨月清零）。
	LifetimeCost   bool
	TokenLimit     *int64
	Reserve        int64
	ReserveCostFen float64
	TTL            time.Duration
}

func quotaAdvisoryKey(scope string, id int64) int64 {
	sum := sha256.Sum256([]byte(scope + ":" + strconv.FormatInt(id, 10)))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// ReserveQuota 原子校验账号与令牌的月度剩余额度（token 与费用，已入账 + 未过期的在途预占）并登记本次预占，
// 防止接近月度上限时多个并发请求同时通过准入检查而突破额度。
func (s *Store) ReserveQuota(ctx context.Context, req QuotaReservationRequest) (int64, error) {
	if req.UserLimit == nil && req.UserCostLimitFen == nil && req.TokenLimit == nil {
		return 0, nil
	}
	reserve := req.Reserve
	if reserve < 1 {
		reserve = 1
	}
	reserveCost := req.ReserveCostFen
	if reserveCost < 0 {
		reserveCost = 0
	}
	ttl := req.TTL
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()

	// 固定加锁顺序（先账号后令牌），避免跨连接死锁。
	if req.UserLimit != nil || req.UserCostLimitFen != nil {
		if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", quotaAdvisoryKey("quota-user", req.UserID)); err != nil {
			return 0, err
		}
	}
	if req.TokenLimit != nil && req.TokenID > 0 {
		if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", quotaAdvisoryKey("quota-token", req.TokenID)); err != nil {
			return 0, err
		}
	}

	t := now()
	mStart := MonthStart(t)

	if req.UserLimit != nil {
		var used, reserved int64
		if err := tx.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(total_tokens), 0) FROM usage_logs WHERE user_id = $1 AND created_at >= $2",
			req.UserID, mStart).Scan(&used); err != nil {
			return 0, err
		}
		if err := tx.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(tokens), 0) FROM quota_reservations WHERE user_id = $1 AND expires_at > $2",
			req.UserID, t).Scan(&reserved); err != nil {
			return 0, err
		}
		limit := *req.UserLimit
		if used+reserved >= limit || (reserved > 0 && used+reserved+reserve > limit) {
			return 0, ErrUserQuotaExceeded
		}
	}

	if req.UserCostLimitFen != nil {
		limitFen := float64(*req.UserCostLimitFen)
		if limitFen <= 0 {
			return 0, ErrUserCostExceeded
		}
		var usedCost, reservedCost float64
		if req.LifetimeCost {
			if err := tx.QueryRowContext(ctx,
				"SELECT COALESCE(SUM(cost_fen), 0) FROM usage_logs WHERE user_id = $1",
				req.UserID).Scan(&usedCost); err != nil {
				return 0, err
			}
		} else {
			if err := tx.QueryRowContext(ctx,
				"SELECT COALESCE(SUM(cost_fen), 0) FROM usage_logs WHERE user_id = $1 AND created_at >= $2",
				req.UserID, mStart).Scan(&usedCost); err != nil {
				return 0, err
			}
		}
		if err := tx.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(cost_fen), 0) FROM quota_reservations WHERE user_id = $1 AND expires_at > $2",
			req.UserID, t).Scan(&reservedCost); err != nil {
			return 0, err
		}
		if usedCost+reservedCost >= limitFen || (reservedCost > 0 && usedCost+reservedCost+reserveCost > limitFen) {
			return 0, ErrUserCostExceeded
		}
	}

	if req.TokenLimit != nil && req.TokenID > 0 {
		var used, reserved int64
		if err := tx.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(total_tokens), 0) FROM usage_logs WHERE token_id = $1 AND created_at >= $2",
			req.TokenID, mStart).Scan(&used); err != nil {
			return 0, err
		}
		if err := tx.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(tokens), 0) FROM quota_reservations WHERE token_id = $1 AND expires_at > $2",
			req.TokenID, t).Scan(&reserved); err != nil {
			return 0, err
		}
		limit := *req.TokenLimit
		if used+reserved >= limit || (reserved > 0 && used+reserved+reserve > limit) {
			return 0, ErrTokenQuotaExceeded
		}
	}

	var id int64
	if err := tx.QueryRowContext(ctx,
		`INSERT INTO quota_reservations (user_id, token_id, tokens, cost_fen, expires_at, created_at)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
		req.UserID, req.TokenID, reserve, reserveCost, t.Add(ttl), t).Scan(&id); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
}

func (s *Store) ReleaseQuotaReservation(ctx context.Context, id int64) error {
	if id <= 0 {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM quota_reservations WHERE id = $1`, id)
	return err
}

func (s *Store) DeleteExpiredQuotaReservations(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM quota_reservations WHERE expires_at <= $1`, now())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Store) MonthTokensByUser(ctx context.Context, userID int64) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(total_tokens), 0) FROM usage_logs WHERE user_id = $1 AND created_at >= $2",
		userID, MonthStart(now())).Scan(&n)
	return n, err
}

func (s *Store) MonthCostByUser(ctx context.Context, userID int64) (float64, error) {
	var cost float64
	err := s.db.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(cost_fen), 0) FROM usage_logs WHERE user_id = $1 AND created_at >= $2",
		userID, MonthStart(now())).Scan(&cost)
	return cost, err
}

func (s *Store) LifetimeCostByUser(ctx context.Context, userID int64) (float64, error) {
	var cost float64
	err := s.db.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(cost_fen), 0) FROM usage_logs WHERE user_id = $1",
		userID).Scan(&cost)
	return cost, err
}

// MonthStart 返回 t 所在月份的第一天零点（UTC）。配额按 UTC 自然月重置。
func MonthStart(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
}
