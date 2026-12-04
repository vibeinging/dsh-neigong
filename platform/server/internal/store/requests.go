package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// ---- 权限申请：连接、技能、微应用 ----
//
// 表名沿用最早的 connection_requests（迁移 0019 加了 kind、app_id、note）。
// kind 为 connection / skill / app 时 asset_id 指能力。

const (
	RequestConnection = "connection"
	RequestSkill      = "skill"
	RequestApp        = "app"
)

// AccessRequest 是一条申请，带上目标与应用的名称，方便直接显示。
type AccessRequest struct {
	ID         int64      `json:"id"`
	Kind       string     `json:"kind"`
	UserID     int64      `json:"user_id"`
	Username   string     `json:"username"`
	UserName   string     `json:"user_name"`
	Department string     `json:"department"`
	AssetID    int64      `json:"asset_id"`
	Slug       string     `json:"slug"`
	Title      string     `json:"title"`
	AppID      int64      `json:"app_id"`
	AppSlug    string     `json:"app_slug"`
	AppTitle   string     `json:"app_title"`
	Reason     string     `json:"reason"`
	Status     string     `json:"status"`
	Note       string     `json:"note"`
	HandledBy  *int64     `json:"handled_by"`
	HandledAt  *time.Time `json:"handled_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

// 目标的标识和名称从能力表里取；目标被删了就是空的。
const accessRequestSelect = `SELECT r.id, r.kind, r.user_id, u.username, u.display_name, u.department, r.asset_id,
	COALESCE(a.slug, ''),
	COALESCE(a.title, ''),
	r.app_id, COALESCE(p.slug, ''), COALESCE(p.title, ''), r.reason, r.status, r.note, r.handled_by, r.handled_at, r.created_at
	FROM connection_requests r
	JOIN users u ON u.id = r.user_id
	LEFT JOIN assets a ON a.id = r.asset_id
	LEFT JOIN assets p ON p.id = r.app_id AND r.app_id > 0`

func scanAccessRequests(rows *sql.Rows) ([]*AccessRequest, error) {
	defer rows.Close()
	out := []*AccessRequest{}
	for rows.Next() {
		var c AccessRequest
		var by sql.NullInt64
		var at sql.NullTime
		if err := rows.Scan(&c.ID, &c.Kind, &c.UserID, &c.Username, &c.UserName, &c.Department, &c.AssetID, &c.Slug, &c.Title,
			&c.AppID, &c.AppSlug, &c.AppTitle, &c.Reason, &c.Status, &c.Note, &by, &at, &c.CreatedAt); err != nil {
			return nil, err
		}
		if by.Valid {
			c.HandledBy = &by.Int64
		}
		if at.Valid {
			c.HandledAt = &at.Time
		}
		out = append(out, &c)
	}
	return out, rows.Err()
}

// CreateAccessRequest 登记申请；同一人对同一目标已有待处理的申请时返回它，不重复建
// （带了应用而原来那条没带时，补上应用）。
func (s *Store) CreateAccessRequest(ctx context.Context, userID int64, kind string, targetID, appID int64, reason string) (id int64, existed bool, err error) {
	err = s.db.QueryRowContext(ctx,
		"SELECT id FROM connection_requests WHERE user_id = $1 AND kind = $2 AND asset_id = $3 AND status = 'pending' ORDER BY id DESC LIMIT 1",
		userID, kind, targetID).Scan(&id)
	if err == nil {
		if appID > 0 {
			_, err = s.db.ExecContext(ctx, "UPDATE connection_requests SET app_id = $1 WHERE id = $2 AND app_id = 0", appID, id)
		}
		return id, true, err
	}
	if err != sql.ErrNoRows {
		return 0, false, err
	}
	err = s.db.QueryRowContext(ctx,
		"INSERT INTO connection_requests (user_id, kind, asset_id, app_id, reason, status, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6) RETURNING id",
		userID, kind, targetID, appID, truncateRunes(reason, 500), now()).Scan(&id)
	return id, false, err
}

// UserAccessRequests 是这个人提交过的申请，新的在前。
func (s *Store) UserAccessRequests(ctx context.Context, userID int64, limit int) ([]*AccessRequest, error) {
	rows, err := s.db.QueryContext(ctx, accessRequestSelect+" WHERE r.user_id = $1 ORDER BY r.id DESC LIMIT $2", userID, limit)
	if err != nil {
		return nil, err
	}
	return scanAccessRequests(rows)
}

// PendingAccessTargets lists outstanding requests without the history page size limit.
func (s *Store) PendingAccessTargets(ctx context.Context, userID int64, kind string) (map[int64]bool, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT asset_id FROM connection_requests WHERE user_id = $1 AND kind = $2 AND status = 'pending'", userID, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[int64]bool{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		result[id] = true
	}
	return result, rows.Err()
}

// PendingAccessRequests 是待处理的申请，早的在前；kinds 为空表示全部类型。
func (s *Store) PendingAccessRequests(ctx context.Context, limit int, kinds ...string) ([]*AccessRequest, error) {
	q, args := accessRequestSelect+" WHERE r.status = 'pending'", []any{}
	if len(kinds) > 0 {
		q += " AND r.kind IN (" + placeholders(len(kinds), len(args)+1) + ")"
		for _, k := range kinds {
			args = append(args, k)
		}
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, q+fmt.Sprintf(" ORDER BY r.id LIMIT $%d", len(args)), args...)
	if err != nil {
		return nil, err
	}
	return scanAccessRequests(rows)
}

// CountPendingAccessRequests 数待处理的申请；kinds 为空表示全部类型。
func (s *Store) CountPendingAccessRequests(ctx context.Context, kinds ...string) (int, error) {
	q, args := "SELECT COUNT(*) FROM connection_requests WHERE status = 'pending'", []any{}
	if len(kinds) > 0 {
		q += " AND kind IN (" + placeholders(len(kinds), len(args)+1) + ")"
		for _, k := range kinds {
			args = append(args, k)
		}
	}
	var n int
	err := s.db.QueryRowContext(ctx, q, args...).Scan(&n)
	return n, err
}

// GetAccessRequest 取一条申请；不存在返回 ErrNotFound。
func (s *Store) GetAccessRequest(ctx context.Context, id int64) (*AccessRequest, error) {
	rows, err := s.db.QueryContext(ctx, accessRequestSelect+" WHERE r.id = $1", id)
	if err != nil {
		return nil, err
	}
	out, err := scanAccessRequests(rows)
	if err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, ErrNotFound
	}
	return out[0], nil
}

// GetPendingAccessRequest 取一条待处理的申请；不存在或已处理返回 ErrNotFound。
func (s *Store) GetPendingAccessRequest(ctx context.Context, id int64) (*AccessRequest, error) {
	c, err := s.GetAccessRequest(ctx, id)
	if err != nil {
		return nil, err
	}
	if c.Status != "pending" {
		return nil, ErrNotFound
	}
	return c, nil
}

// ResolveAccessRequest 把待处理的申请标为已通过 / 已驳回；已处理过的返回 ErrNotFound（并发处理只有一次成功）。
func (s *Store) ResolveAccessRequest(ctx context.Context, id int64, status string, by int64, note string) error {
	res, err := s.db.ExecContext(ctx,
		"UPDATE connection_requests SET status = $1, handled_by = $2, handled_at = $3, note = $4 WHERE id = $5 AND status = 'pending'",
		status, by, now(), truncateRunes(note, 500), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
