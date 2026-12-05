package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

type DemoTrialCode struct {
	Code        string     `json:"code"`
	Label       string     `json:"label"`
	BudgetFen   int64      `json:"budget_fen"`
	UserID      *int64     `json:"user_id,omitempty"`
	Username    string     `json:"username,omitempty"`
	UsedCostFen float64    `json:"used_cost_fen"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	Revoked     bool       `json:"revoked"`
	CreatedAt   time.Time  `json:"created_at"`
	RedeemedAt  *time.Time `json:"redeemed_at,omitempty"`
}

func NormalizeTrialCode(code string) string {
	return strings.ToUpper(strings.TrimSpace(code))
}

func (s *Store) CreateDemoTrialCode(ctx context.Context, code, label string, budgetFen int64, expiresAt *time.Time) (*DemoTrialCode, error) {
	code = NormalizeTrialCode(code)
	label = strings.TrimSpace(label)
	if budgetFen < 0 {
		budgetFen = 0
	}
	t := now()
	var exp sql.NullTime
	if expiresAt != nil {
		exp = sql.NullTime{Time: expiresAt.UTC(), Valid: true}
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO demo_trial_codes (code, label, budget_fen, expires_at, revoked, created_at)
		 VALUES ($1, $2, $3, $4, FALSE, $5)`,
		code, label, budgetFen, exp, t,
	)
	if err != nil {
		if isDuplicate(err) {
			return nil, ErrDuplicate
		}
		return nil, err
	}
	return &DemoTrialCode{
		Code:      code,
		Label:     label,
		BudgetFen: budgetFen,
		ExpiresAt: expiresAt,
		Revoked:   false,
		CreatedAt: t,
	}, nil
}

func (s *Store) GetDemoTrialCode(ctx context.Context, code string) (*DemoTrialCode, error) {
	code = NormalizeTrialCode(code)
	var tc DemoTrialCode
	var userID sql.NullInt64
	var username sql.NullString
	var exp, redeemed sql.NullTime
	err := s.db.QueryRowContext(ctx,
		`SELECT c.code, c.label, c.budget_fen, c.user_id, COALESCE(u.username, ''),
		        COALESCE((SELECT SUM(cost_fen) FROM usage_logs ul WHERE ul.user_id = c.user_id), 0),
		        c.expires_at, c.revoked, c.created_at, c.redeemed_at
		 FROM demo_trial_codes c
		 LEFT JOIN users u ON u.id = c.user_id
		 WHERE c.code = $1`, code,
	).Scan(&tc.Code, &tc.Label, &tc.BudgetFen, &userID, &username, &tc.UsedCostFen, &exp, &tc.Revoked, &tc.CreatedAt, &redeemed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if userID.Valid {
		v := userID.Int64
		tc.UserID = &v
	}
	tc.Username = username.String
	if exp.Valid {
		v := exp.Time
		tc.ExpiresAt = &v
	}
	if redeemed.Valid {
		v := redeemed.Time
		tc.RedeemedAt = &v
	}
	return &tc, nil
}

func (s *Store) ListDemoTrialCodes(ctx context.Context) ([]DemoTrialCode, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT c.code, c.label, c.budget_fen, c.user_id, COALESCE(u.username, ''),
		        COALESCE((SELECT SUM(cost_fen) FROM usage_logs ul WHERE ul.user_id = c.user_id), 0),
		        c.expires_at, c.revoked, c.created_at, c.redeemed_at
		 FROM demo_trial_codes c
		 LEFT JOIN users u ON u.id = c.user_id
		 ORDER BY c.created_at DESC`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]DemoTrialCode, 0)
	for rows.Next() {
		var tc DemoTrialCode
		var userID sql.NullInt64
		var username sql.NullString
		var exp, redeemed sql.NullTime
		if err := rows.Scan(&tc.Code, &tc.Label, &tc.BudgetFen, &userID, &username, &tc.UsedCostFen, &exp, &tc.Revoked, &tc.CreatedAt, &redeemed); err != nil {
			return nil, err
		}
		if userID.Valid {
			v := userID.Int64
			tc.UserID = &v
		}
		tc.Username = username.String
		if exp.Valid {
			v := exp.Time
			tc.ExpiresAt = &v
		}
		if redeemed.Valid {
			v := redeemed.Time
			tc.RedeemedAt = &v
		}
		out = append(out, tc)
	}
	return out, rows.Err()
}

// BindDemoTrialCodeUser 原子将体验码绑定到首次创建的专属员工账号；若并发已被其他请求绑定，则返回已有 user_id。
func (s *Store) BindDemoTrialCodeUser(ctx context.Context, code string, userID int64) (int64, bool, error) {
	code = NormalizeTrialCode(code)
	res, err := s.db.ExecContext(ctx,
		`UPDATE demo_trial_codes SET user_id = $1, redeemed_at = COALESCE(redeemed_at, $2)
		 WHERE code = $3 AND user_id IS NULL`,
		userID, now(), code,
	)
	if err != nil {
		return 0, false, err
	}
	n, _ := res.RowsAffected()
	if n > 0 {
		return userID, true, nil
	}
	tc, err := s.GetDemoTrialCode(ctx, code)
	if err != nil {
		return 0, false, err
	}
	if tc.UserID != nil {
		return *tc.UserID, false, nil
	}
	return 0, false, ErrNotFound
}

// UpdateDemoTrialCode 更新体验码的预算、备注或吊销状态，并同步至已绑定的专属员工账号。
func (s *Store) UpdateDemoTrialCode(ctx context.Context, code string, budgetFen *int64, revoked *bool, label *string) (*DemoTrialCode, error) {
	code = NormalizeTrialCode(code)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var curBudget int64
	var curRevoked bool
	var curLabel string
	var userID sql.NullInt64
	if err := tx.QueryRowContext(ctx,
		`SELECT label, budget_fen, revoked, user_id FROM demo_trial_codes WHERE code = $1 FOR UPDATE`, code,
	).Scan(&curLabel, &curBudget, &curRevoked, &userID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if budgetFen != nil {
		curBudget = *budgetFen
	}
	if revoked != nil {
		curRevoked = *revoked
	}
	if label != nil {
		curLabel = strings.TrimSpace(*label)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE demo_trial_codes SET label = $1, budget_fen = $2, revoked = $3 WHERE code = $4`,
		curLabel, curBudget, curRevoked, code,
	); err != nil {
		return nil, err
	}
	if userID.Valid {
		if _, err := tx.ExecContext(ctx,
			`UPDATE users SET monthly_cost_limit_fen = $1, disabled = $2, updated_at = $3 WHERE id = $4`,
			curBudget, curRevoked, now(), userID.Int64,
		); err != nil {
			return nil, err
		}
		if curRevoked {
			if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = $1`, userID.Int64); err != nil {
				return nil, err
			}
			rows, err := tx.QueryContext(ctx,
				`UPDATE access_tokens SET revoked_at = $1 WHERE user_id = $2 AND source = 'device' AND revoked_at IS NULL RETURNING id`,
				now(), userID.Int64,
			)
			if err != nil {
				return nil, err
			}
			var revokedIDs []int64
			for rows.Next() {
				var tid int64
				if err := rows.Scan(&tid); err != nil {
					rows.Close()
					return nil, err
				}
				revokedIDs = append(revokedIDs, tid)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return nil, err
			}
			if err := revokeRefreshTokens(ctx, tx, now(), revokedIDs); err != nil {
				return nil, err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetDemoTrialCode(ctx, code)
}

// CountDemoTrialCodesByPrefixSince 统计某前缀的自动签发体验码在指定时间后的新增数量（用于群口令全站每日防刷上限）。
func (s *Store) CountDemoTrialCodesByPrefixSince(ctx context.Context, prefix string, since time.Time) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM demo_trial_codes WHERE code LIKE $1 AND created_at >= $2`,
		prefix+"%", since.UTC(),
	).Scan(&n)
	return n, err
}
