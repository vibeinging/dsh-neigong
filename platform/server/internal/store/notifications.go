package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

const (
	NotifyKindFeatureRequestPending  = "feature_request.pending"
	NotifyKindFeatureRequestApproved = "feature_request.approved"
	NotifyKindFeatureRequestRejected = "feature_request.rejected"
	NotifyKindFeatureGrantAssigned   = "feature_grant.assigned"
)

type UserNotification struct {
	ID           int64           `json:"id"`
	UserID       int64           `json:"user_id"`
	Kind         string          `json:"kind"`
	Title        string          `json:"title"`
	Body         string          `json:"body"`
	ActionTarget string          `json:"action_target,omitempty"`
	RefType      string          `json:"ref_type,omitempty"`
	RefID        int64           `json:"ref_id,omitempty"`
	Payload      json.RawMessage `json:"payload,omitempty"`
	ReadAt       *time.Time      `json:"read_at,omitempty"`
	CreatedAt    time.Time       `json:"created_at"`
}

type CreateNotificationInput struct {
	UserID       int64
	Kind         string
	Title        string
	Body         string
	ActionTarget string
	RefType      string
	RefID        int64
	Payload      any
}

// CreateUserNotifications 批量写入用户站内提醒，自动去重同一批次中的重复 user_id。
func (s *Store) CreateUserNotifications(ctx context.Context, inputs []CreateNotificationInput) ([]UserNotification, error) {
	if len(inputs) == 0 {
		return nil, nil
	}
	seenUser := map[int64]bool{}
	out := make([]UserNotification, 0, len(inputs))
	for _, in := range inputs {
		if in.UserID <= 0 || strings.TrimSpace(in.Title) == "" || seenUser[in.UserID] {
			continue
		}
		seenUser[in.UserID] = true
		payloadRaw := []byte("{}")
		if in.Payload != nil {
			if raw, err := json.Marshal(in.Payload); err == nil && len(raw) > 0 {
				payloadRaw = raw
			}
		}
		var item UserNotification
		var readAt sql.NullTime
		err := s.db.QueryRowContext(ctx, `
			INSERT INTO user_notifications (user_id, kind, title, body, action_target, ref_type, ref_id, payload)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
			RETURNING id, user_id, kind, title, body, action_target, ref_type, ref_id, payload, read_at, created_at`,
			in.UserID, strings.TrimSpace(in.Kind), strings.TrimSpace(in.Title), strings.TrimSpace(in.Body),
			strings.TrimSpace(in.ActionTarget), strings.TrimSpace(in.RefType), in.RefID, string(payloadRaw),
		).Scan(
			&item.ID, &item.UserID, &item.Kind, &item.Title, &item.Body,
			&item.ActionTarget, &item.RefType, &item.RefID, &item.Payload,
			&readAt, &item.CreatedAt,
		)
		if err != nil {
			return nil, err
		}
		if readAt.Valid {
			t := readAt.Time
			item.ReadAt = &t
		}
		out = append(out, item)
	}
	return out, nil
}

// ListUserNotifications 返回指定用户的通知列表与未读总数。
func (s *Store) ListUserNotifications(ctx context.Context, userID int64, unreadOnly bool, limit int) ([]UserNotification, int, error) {
	if userID <= 0 {
		return []UserNotification{}, 0, nil
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	var unreadCount int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM user_notifications WHERE user_id = $1 AND read_at IS NULL`, userID).Scan(&unreadCount); err != nil {
		return nil, 0, err
	}
	where := `user_id = $1`
	if unreadOnly {
		where += ` AND read_at IS NULL`
	}
	rows, err := s.db.QueryContext(ctx, fmt.Sprintf(`
		SELECT id, user_id, kind, title, body, action_target, ref_type, ref_id, payload, read_at, created_at
		FROM user_notifications
		WHERE %s
		ORDER BY created_at DESC, id DESC
		LIMIT $2`, where), userID, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items := []UserNotification{}
	for rows.Next() {
		var item UserNotification
		var readAt sql.NullTime
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.Kind, &item.Title, &item.Body,
			&item.ActionTarget, &item.RefType, &item.RefID, &item.Payload,
			&readAt, &item.CreatedAt,
		); err != nil {
			return nil, 0, err
		}
		if readAt.Valid {
			t := readAt.Time
			item.ReadAt = &t
		}
		items = append(items, item)
	}
	return items, unreadCount, rows.Err()
}

// MarkUserNotificationsRead 将指定通知或该用户全部未读通知标记为已读。
func (s *Store) MarkUserNotificationsRead(ctx context.Context, userID int64, ids []int64, markAll bool) (int64, error) {
	if userID <= 0 {
		return 0, nil
	}
	if markAll {
		res, err := s.db.ExecContext(ctx, `UPDATE user_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, userID)
		if err != nil {
			return 0, err
		}
		n, _ := res.RowsAffected()
		return n, nil
	}
	clean := make([]int64, 0, len(ids))
	for _, id := range ids {
		if id > 0 {
			clean = append(clean, id)
		}
	}
	if len(clean) == 0 {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `UPDATE user_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2::bigint[])`, userID, clean)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// MarkNotificationsReadByRef 当某条待审申请被审批或撤回时，自动清除关联的未读待审提醒。
func (s *Store) MarkNotificationsReadByRef(ctx context.Context, refType string, refID int64, kind string) error {
	if strings.TrimSpace(refType) == "" || refID <= 0 {
		return nil
	}
	if strings.TrimSpace(kind) != "" {
		_, err := s.db.ExecContext(ctx, `
			UPDATE user_notifications
			SET read_at = now()
			WHERE ref_type = $1 AND ref_id = $2 AND kind = $3 AND read_at IS NULL`,
			refType, refID, kind)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE user_notifications
		SET read_at = now()
		WHERE ref_type = $1 AND ref_id = $2 AND read_at IS NULL`,
		refType, refID)
	return err
}

// ApproverUserIDsForFeatureRequest 返回有权审批该功能申请的所有在职人类账号 ID（不含申请人本人）。
func (s *Store) ApproverUserIDsForFeatureRequest(ctx context.Context, fr *FeatureRequest) ([]int64, error) {
	if fr == nil {
		return nil, nil
	}
	seen := map[int64]bool{}
	out := []int64{}
	add := func(uid int64) {
		if uid <= 0 || uid == fr.UserID || seen[uid] {
			return
		}
		seen[uid] = true
		out = append(out, uid)
	}

	if fr.ScopeType != "" && fr.ScopeID > 0 {
		allGrants, err := s.LoadScopedAdminGrants(ctx, 0)
		if err == nil {
			_, _, parents, pErr := s.cachedFeatureSnapshot(ctx)
			if pErr == nil {
				for _, sg := range allGrants {
					if !sg.CanApproveRequests || sg.ScopeType != fr.ScopeType {
						continue
					}
					if !slices.Contains(sg.DelegatedFeatures, fr.Feature) {
						continue
					}
					if sg.ScopeType == "project" && sg.ScopeID == fr.ScopeID {
						add(sg.UserID)
					} else if sg.ScopeType == "department" && deptInSubtree(parents, sg.ScopeID, fr.ScopeID, sg.IncludeDescendants) {
						add(sg.UserID)
					}
				}
			}
		}
	}

	users, err := s.ListUsers(ctx)
	if err == nil {
		for _, u := range users {
			if u.Disabled || u.AccountType != AccountHuman || u.ID == fr.UserID {
				continue
			}
			acc, aErr := s.UserAccess(ctx, u.ID)
			if aErr == nil && (acc.Super || acc.Has(rbac.RolesManage)) {
				add(u.ID)
			}
		}
	}
	return out, nil
}

// CountPendingScopedApprovals 统计某账号当前有权审批的待审功能申请总数（按申请 ID 去重）。
func (s *Store) CountPendingScopedApprovals(ctx context.Context, userID int64, isHQ bool) (int, error) {
	if userID <= 0 {
		return 0, nil
	}
	if isHQ {
		reqs, err := s.ListFeatureRequests(ctx, 0, "pending", "", 0, false, nil)
		if err != nil {
			return 0, err
		}
		return len(reqs), nil
	}
	grants, err := s.LoadScopedAdminGrants(ctx, userID)
	if err != nil {
		return 0, err
	}
	seen := map[int64]bool{}
	for _, sg := range grants {
		if !sg.CanApproveRequests {
			continue
		}
		reqs, err := s.ListFeatureRequests(ctx, 0, "pending", sg.ScopeType, sg.ScopeID, sg.IncludeDescendants, sg.DelegatedFeatures)
		if err != nil {
			return 0, err
		}
		for _, req := range reqs {
			seen[req.ID] = true
		}
	}
	return len(seen), nil
}
