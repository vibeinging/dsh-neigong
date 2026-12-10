package api

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func featureDisplayName(code string) string {
	if def, ok := rbac.PermissionByCode(code); ok && strings.TrimSpace(def.Name) != "" {
		return def.Name
	}
	return code
}

func formatRequestedDays(days int) string {
	if days <= 0 {
		return "长期有效"
	}
	return fmt.Sprintf("%d 天", days)
}

func displayLabelOf(displayName, username string, userID int64) string {
	if s := strings.TrimSpace(displayName); s != "" {
		return s
	}
	if s := strings.TrimSpace(username); s != "" {
		return s
	}
	return fmt.Sprintf("用户 #%d", userID)
}

// GET /api/me/notifications?unread_only=1&limit=20
func (s *Server) handleMyNotifications(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	acc := currentAccess(r)
	q := r.URL.Query()
	unreadOnly := q.Get("unread_only") == "1" || strings.EqualFold(q.Get("unread_only"), "true")
	limit := 20
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	items, unreadCount, err := s.store.ListUserNotifications(r.Context(), u.ID, unreadOnly, limit)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	isHQ := acc != nil && (acc.Super || acc.Has(rbac.RolesManage))
	pendingApprovals, _ := s.store.CountPendingScopedApprovals(r.Context(), u.ID, isHQ)
	writeJSON(w, http.StatusOK, map[string]any{
		"unread_count":      unreadCount,
		"pending_approvals": pendingApprovals,
		"notifications":     items,
	})
}

// POST /api/me/notifications/read
func (s *Server) handleMarkMyNotificationsRead(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		IDs []int64 `json:"ids"`
		All bool    `json:"all"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	marked, err := s.store.MarkUserNotificationsRead(r.Context(), u.ID, req.IDs, req.All)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if marked > 0 {
		s.hub.notifyUsers(u.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "marked": marked})
}

// emitNotifications 写入站内提醒并通过 SSE 实时唤醒目标用户的在线桌面端。
func (s *Server) emitNotifications(ctx context.Context, inputs []store.CreateNotificationInput) {
	if len(inputs) == 0 {
		return
	}
	created, err := s.store.CreateUserNotifications(ctx, inputs)
	if err != nil {
		s.log.Warn("写入用户提醒失败", "err", err)
		return
	}
	if len(created) == 0 {
		return
	}
	userIDs := make([]int64, 0, len(created))
	for _, item := range created {
		userIDs = append(userIDs, item.UserID)
	}
	s.hub.notifyUsers(userIDs...)
}

func (s *Server) notifyFeatureRequestSubmitted(ctx context.Context, fr *store.FeatureRequest) {
	if fr == nil {
		return
	}
	approverIDs, err := s.store.ApproverUserIDsForFeatureRequest(ctx, fr)
	if err != nil || len(approverIDs) == 0 {
		return
	}
	applicant := displayLabelOf(fr.DisplayName, fr.Username, fr.UserID)
	featName := featureDisplayName(fr.Feature)
	scopePrefix := ""
	if strings.TrimSpace(fr.ScopeName) != "" {
		scopePrefix = fr.ScopeName + " · "
	}
	title := fmt.Sprintf("%s 申请开通「%s」", applicant, featName)
	body := fmt.Sprintf("%s理由：%s（申请时长：%s）", scopePrefix, fr.Reason, formatRequestedDays(fr.RequestedDays))
	inputs := make([]store.CreateNotificationInput, 0, len(approverIDs))
	for _, uid := range approverIDs {
		inputs = append(inputs, store.CreateNotificationInput{
			UserID:       uid,
			Kind:         store.NotifyKindFeatureRequestPending,
			Title:        title,
			Body:         body,
			ActionTarget: "team_permissions:requests",
			RefType:      "feature_request",
			RefID:        fr.ID,
			Payload: map[string]any{
				"request_id":     fr.ID,
				"applicant_id":   fr.UserID,
				"applicant_name": applicant,
				"feature":        fr.Feature,
				"feature_name":   featName,
				"scope_type":     fr.ScopeType,
				"scope_id":       fr.ScopeID,
				"scope_name":     fr.ScopeName,
				"requested_days": fr.RequestedDays,
			},
		})
	}
	s.emitNotifications(ctx, inputs)
}

func (s *Server) notifyFeatureRequestDecided(ctx context.Context, fr *store.FeatureRequest, reviewer *store.User) {
	if fr == nil {
		return
	}
	_ = s.store.MarkNotificationsReadByRef(ctx, "feature_request", fr.ID, store.NotifyKindFeatureRequestPending)
	if approverIDs, err := s.store.ApproverUserIDsForFeatureRequest(ctx, fr); err == nil && len(approverIDs) > 0 {
		s.hub.notifyUsers(approverIDs...)
	}

	featName := featureDisplayName(fr.Feature)
	reviewerLabel := ""
	if reviewer != nil {
		reviewerLabel = displayLabelOf(reviewer.DisplayName, reviewer.Username, reviewer.ID)
	}
	kind := store.NotifyKindFeatureRequestRejected
	title := fmt.Sprintf("「%s」权限申请未通过", featName)
	actionTarget := "workbench"
	body := "您的功能权限申请已被驳回"
	if fr.Status == "approved" {
		kind = store.NotifyKindFeatureRequestApproved
		title = fmt.Sprintf("「%s」权限申请已通过", featName)
		if fr.Feature == rbac.CreativeUse {
			actionTarget = "creative"
		}
		body = "功能权限已实时生效，可直接开始使用"
	}
	if reviewerLabel != "" {
		body = reviewerLabel + "已处理：" + body
	}
	if note := strings.TrimSpace(fr.ReviewNote); note != "" {
		body += "（备注：" + note + "）"
	}
	s.emitNotifications(ctx, []store.CreateNotificationInput{{
		UserID:       fr.UserID,
		Kind:         kind,
		Title:        title,
		Body:         body,
		ActionTarget: actionTarget,
		RefType:      "feature_request",
		RefID:        fr.ID,
		Payload: map[string]any{
			"request_id":   fr.ID,
			"feature":      fr.Feature,
			"feature_name": featName,
			"status":       fr.Status,
			"review_note":  fr.ReviewNote,
		},
	}})
}

func (s *Server) notifyDirectFeatureGrant(ctx context.Context, g *store.FeatureGrant, actor *store.User) {
	if g == nil || g.TargetType != "user" || g.TargetID <= 0 || g.Effect != "allow" {
		return
	}
	if actor != nil && actor.ID == g.TargetID {
		return
	}
	featName := featureDisplayName(g.Feature)
	actorLabel := "团队管理员"
	if actor != nil {
		actorLabel = displayLabelOf(actor.DisplayName, actor.Username, actor.ID)
	}
	actionTarget := "workbench"
	if g.Feature == rbac.CreativeUse {
		actionTarget = "creative"
	}
	body := fmt.Sprintf("%s已为您开通「%s」，桌面端权限已自动生效。", actorLabel, featName)
	if r := strings.TrimSpace(g.Reason); r != "" {
		body += "（说明：" + r + "）"
	}
	s.emitNotifications(ctx, []store.CreateNotificationInput{{
		UserID:       g.TargetID,
		Kind:         store.NotifyKindFeatureGrantAssigned,
		Title:        fmt.Sprintf("已开通「%s」权限", featName),
		Body:         body,
		ActionTarget: actionTarget,
		RefType:      "feature_grant",
		RefID:        g.ID,
		Payload: map[string]any{
			"grant_id":     g.ID,
			"feature":      g.Feature,
			"feature_name": featName,
		},
	}})
}
