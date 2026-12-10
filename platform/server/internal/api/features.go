package api

import (
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func (s *Server) writeFeatureErr(w http.ResponseWriter, r *http.Request, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, "记录或目标对象不存在")
	case errors.Is(err, store.ErrFeatureInvalid), errors.Is(err, store.ErrOrganization):
		writeErr(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, store.ErrFeatureDenied):
		writeErr(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrFeatureState), errors.Is(err, store.ErrDuplicate):
		writeErr(w, http.StatusConflict, err.Error())
	default:
		s.internalErr(w, r, err)
	}
	return true
}

func (s *Server) notifyAffectedGrantUsers(r *http.Request, targetType string, targetID int64, includeDescendants bool) {
	uids, err := s.store.AffectedUsersForGrant(r.Context(), targetType, targetID, includeDescendants)
	if err != nil {
		return
	}
	if len(uids) > 0 {
		s.hub.notifyUsers(uids...)
	}
}

// ---- 总部管理接口：可控功能策略与全局多维度授权（需要 roles.manage） ----

// GET /api/admin/features
func (s *Server) handleAdminListFeatures(w http.ResponseWriter, r *http.Request) {
	policies, err := s.store.ListFeaturePolicies(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"policies": policies,
	})
}

// PUT /api/admin/features/{feature}/policy
func (s *Server) handleAdminUpdateFeaturePolicy(w http.ResponseWriter, r *http.Request) {
	feature := strings.TrimSpace(r.PathValue("feature"))
	var req struct {
		DefaultMode string `json:"default_mode"`
		Description string `json:"description"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	pol, err := s.store.UpdateFeaturePolicy(r.Context(), feature, strings.TrimSpace(req.DefaultMode), req.Description, currentUser(r).ID)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "feature_policy.update", feature, map[string]any{"default_mode": pol.DefaultMode})
	s.hub.notify()
	writeJSON(w, http.StatusOK, pol)
}

// GET /api/admin/features/grants
func (s *Server) handleAdminListFeatureGrants(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var targetID int64
	if raw := strings.TrimSpace(q.Get("target_id")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v <= 0 {
			writeErr(w, http.StatusBadRequest, "target_id 无效")
			return
		}
		targetID = v
	}
	items, err := s.store.ListFeatureGrants(r.Context(), strings.TrimSpace(q.Get("feature")), strings.TrimSpace(q.Get("target_type")), targetID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grants": items})
}

// POST /api/admin/features/grants
func (s *Server) handleAdminCreateFeatureGrant(w http.ResponseWriter, r *http.Request) {
	var req store.FeatureGrant
	if !readJSON(w, r, &req) {
		return
	}
	actor := currentUser(r)
	if req.TargetType == "user" && req.TargetID == actor.ID && s.adminPolicy(r.Context()).NoSelfGrant {
		writeErr(w, http.StatusForbidden, "已开启防自授约束，不能直接为自己授予或变更个人功能权限")
		return
	}
	item, err := s.store.CreateFeatureGrant(r.Context(), req, actor.ID)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "feature_grant.create", item.Feature, map[string]any{
		"grant_id":     item.ID,
		"target_type":  item.TargetType,
		"target_id":    item.TargetID,
		"effect":       item.Effect,
		"bound_scope":  item.BoundScopeType,
		"bound_id":     item.BoundScopeID,
		"expires_at":   item.ExpiresAt,
	})
	s.notifyAffectedGrantUsers(r, item.TargetType, item.TargetID, item.IncludeDescendants)
	s.notifyDirectFeatureGrant(r.Context(), item, actor)
	writeJSON(w, http.StatusCreated, item)
}

// DELETE /api/admin/features/grants/{id}
func (s *Server) handleAdminRevokeFeatureGrant(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	existing, err := s.store.GetFeatureGrant(r.Context(), id)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	if err := s.store.RevokeFeatureGrant(r.Context(), id, currentUser(r).ID); s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "feature_grant.revoke", existing.Feature, map[string]any{
		"grant_id":    id,
		"target_type": existing.TargetType,
		"target_id":   existing.TargetID,
	})
	s.notifyAffectedGrantUsers(r, existing.TargetType, existing.TargetID, existing.IncludeDescendants)
	w.WriteHeader(http.StatusNoContent)
}

// ---- 总部管理接口：一级权限下放（Scoped Admin Grants，需要 roles.manage） ----

// GET /api/admin/scoped-admins
func (s *Server) handleAdminListScopedAdmins(w http.ResponseWriter, r *http.Request) {
	var uid int64
	if raw := strings.TrimSpace(r.URL.Query().Get("user_id")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v <= 0 {
			writeErr(w, http.StatusBadRequest, "user_id 无效")
			return
		}
		uid = v
	}
	items, err := s.store.LoadScopedAdminGrants(r.Context(), uid)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"scoped_admins": items})
}

// POST /api/admin/scoped-admins
func (s *Server) handleAdminCreateScopedAdmin(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		store.ScopedAdminGrant
		CanApproveRequests *bool `json:"can_approve_requests"`
	}
	if !readJSON(w, r, &payload) {
		return
	}
	req := payload.ScopedAdminGrant
	if payload.CanApproveRequests == nil {
		req.CanApproveRequests = true
	} else {
		req.CanApproveRequests = *payload.CanApproveRequests
	}
	actor := currentUser(r)
	if req.UserID == actor.ID && s.adminPolicy(r.Context()).NoSelfGrant {
		writeErr(w, http.StatusForbidden, "已开启防自授约束，不能将一级管理权限下放给自己")
		return
	}
	item, err := s.store.CreateScopedAdminGrant(r.Context(), req, actor.ID)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "scoped_admin.grant", itoa64(item.UserID), map[string]any{
		"grant_id":            item.ID,
		"scope_type":          item.ScopeType,
		"scope_id":            item.ScopeID,
		"include_descendants": item.IncludeDescendants,
		"delegated_features":  item.DelegatedFeatures,
	})
	s.hub.notifyUsers(item.UserID)
	writeJSON(w, http.StatusCreated, item)
}

// DELETE /api/admin/scoped-admins/{id}
func (s *Server) handleAdminRevokeScopedAdmin(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	uid, err := s.store.RevokeScopedAdminGrant(r.Context(), id, currentUser(r).ID)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "scoped_admin.revoke", itoa64(uid), map[string]any{"grant_id": id})
	s.hub.notifyUsers(uid)
	w.WriteHeader(http.StatusNoContent)
}

// ---- 功能权限申请：总部审核 & 员工自助 ----

// GET /api/admin/feature-requests
func (s *Server) handleAdminListFeatureRequests(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var uid int64
	if raw := strings.TrimSpace(q.Get("user_id")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v <= 0 {
			writeErr(w, http.StatusBadRequest, "user_id 无效")
			return
		}
		uid = v
	}
	items, err := s.store.ListFeatureRequests(r.Context(), uid, strings.TrimSpace(q.Get("status")), "", 0, false, nil)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": items})
}

// POST /api/admin/feature-requests/{id}
func (s *Server) handleAdminDecideFeatureRequest(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Action             string `json:"action"` // approve | reject
		Note               string `json:"note"`
		Days               *int   `json:"days"`
		BoundScopeType     string `json:"bound_scope_type"`
		BoundScopeID       int64  `json:"bound_scope_id"`
		IncludeDescendants bool   `json:"include_descendants"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Action = strings.ToLower(strings.TrimSpace(req.Action))
	if req.Action != "approve" && req.Action != "reject" {
		writeErr(w, http.StatusBadRequest, "action 必须是 approve 或 reject")
		return
	}
	fr, err := s.store.DecideFeatureRequest(
		r.Context(), id, currentUser(r).ID, req.Action == "approve",
		req.Note, req.Days, req.BoundScopeType, req.BoundScopeID, req.IncludeDescendants,
	)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "feature_request.decide", fr.Feature, map[string]any{
		"request_id": fr.ID,
		"user_id":    fr.UserID,
		"action":     req.Action,
		"grant_id":   fr.GrantID,
	})
	if fr.Status == "approved" {
		s.hub.notifyUsers(fr.UserID)
	}
	s.notifyFeatureRequestDecided(r.Context(), fr, currentUser(r))
	writeJSON(w, http.StatusOK, fr)
}

// GET /api/me/feature-requests
func (s *Server) handleMyFeatureRequests(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListFeatureRequests(r.Context(), currentUser(r).ID, "", "", 0, false, nil)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": items})
}

// POST /api/me/feature-requests
func (s *Server) handleCreateMyFeatureRequest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Feature       string `json:"feature"`
		ScopeType     string `json:"scope_type"`
		ScopeID       int64  `json:"scope_id"`
		Reason        string `json:"reason"`
		RequestedDays int    `json:"requested_days"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	item, err := s.store.CreateFeatureRequest(
		r.Context(), currentUser(r).ID,
		strings.TrimSpace(req.Feature), strings.TrimSpace(req.ScopeType), req.ScopeID,
		req.Reason, req.RequestedDays,
	)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "feature_request.create", item.Feature, map[string]any{
		"request_id": item.ID,
		"scope_type": item.ScopeType,
		"scope_id":   item.ScopeID,
	})
	s.notifyFeatureRequestSubmitted(r.Context(), item)
	writeJSON(w, http.StatusCreated, item)
}

// DELETE /api/me/feature-requests/{id}
func (s *Server) handleCancelMyFeatureRequest(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	existing, _ := s.store.GetFeatureRequest(r.Context(), id)
	if err := s.store.CancelFeatureRequest(r.Context(), id, currentUser(r).ID); s.writeFeatureErr(w, r, err) {
		return
	}
	_ = s.store.MarkNotificationsReadByRef(r.Context(), "feature_request", id, store.NotifyKindFeatureRequestPending)
	if existing != nil {
		if approverIDs, err := s.store.ApproverUserIDsForFeatureRequest(r.Context(), existing); err == nil && len(approverIDs) > 0 {
			s.hub.notifyUsers(approverIDs...)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- 应用内一级管理下放台（/api/scoped/*，仅限完整网页会话或 DSH 桌面端交互令牌） ----

type scopedScopeSummary struct {
	ScopeType          string   `json:"scope_type"`
	ScopeID            int64    `json:"scope_id"`
	ScopeName          string   `json:"scope_name"`
	IncludeDescendants bool     `json:"include_descendants"`
	DelegatedFeatures  []string `json:"delegated_features"`
	CanApproveRequests bool     `json:"can_approve_requests"`
	PendingRequests    int      `json:"pending_requests"`
}

func allControllableFeatureCodes() []string {
	feats := rbac.ControllableFeatures()
	out := make([]string, 0, len(feats))
	for _, f := range feats {
		out = append(out, f.Code)
	}
	return out
}

// GET /api/scoped/my-scopes
func (s *Server) handleScopedMyScopes(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	acc := currentAccess(r)
	u := currentUser(r)
	policies, err := s.store.ListFeaturePolicies(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if acc.Super || acc.Has(rbac.RolesManage) {
		allFeats := allControllableFeatureCodes()
		depts, err := s.store.OrganizationDepartments(ctx)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		projects, err := s.store.ActiveProjects(ctx)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		pendingReqs, _ := s.store.ListFeatureRequests(ctx, 0, "pending", "", 0, false, nil)
		scopes := make([]scopedScopeSummary, 0, len(depts)+len(projects))
		for _, d := range depts {
			deptReqs, _ := s.store.ListFeatureRequests(ctx, 0, "pending", "department", d.ID, true, nil)
			scopes = append(scopes, scopedScopeSummary{
				ScopeType: "department", ScopeID: d.ID, ScopeName: d.Name,
				IncludeDescendants: true, DelegatedFeatures: allFeats, CanApproveRequests: true,
				PendingRequests: len(deptReqs),
			})
		}
		for _, p := range projects {
			projReqs, _ := s.store.ListFeatureRequests(ctx, 0, "pending", "project", p.ID, false, nil)
			scopes = append(scopes, scopedScopeSummary{
				ScopeType: "project", ScopeID: p.ID, ScopeName: p.Name,
				DelegatedFeatures: allFeats, CanApproveRequests: true,
				PendingRequests: len(projReqs),
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"is_hq":         true,
			"scopes":        scopes,
			"policies":      policies,
			"pending_total": len(pendingReqs),
		})
		return
	}

	grants, err := s.store.LoadScopedAdminGrants(ctx, u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if len(grants) == 0 {
		writeErr(w, http.StatusForbidden, "当前账号没有被下放的团队功能权限管理资格")
		return
	}
	scopes := make([]scopedScopeSummary, 0, len(grants))
	allowedSet := map[string]bool{}
	seenPending := map[int64]bool{}
	for _, sg := range grants {
		pendingCount := 0
		if sg.CanApproveRequests {
			reqs, _ := s.store.ListFeatureRequests(ctx, 0, "pending", sg.ScopeType, sg.ScopeID, sg.IncludeDescendants, sg.DelegatedFeatures)
			pendingCount = len(reqs)
			for _, req := range reqs {
				seenPending[req.ID] = true
			}
		}
		for _, f := range sg.DelegatedFeatures {
			allowedSet[f] = true
		}
		scopes = append(scopes, scopedScopeSummary{
			ScopeType:          sg.ScopeType,
			ScopeID:            sg.ScopeID,
			ScopeName:          sg.ScopeName,
			IncludeDescendants: sg.IncludeDescendants,
			DelegatedFeatures:  sg.DelegatedFeatures,
			CanApproveRequests: sg.CanApproveRequests,
			PendingRequests:    pendingCount,
		})
	}
	pendingTotal := len(seenPending)
	filteredPols := make([]store.FeaturePolicy, 0, len(allowedSet))
	for _, pol := range policies {
		if allowedSet[pol.Feature] {
			filteredPols = append(filteredPols, pol)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"is_hq":         false,
		"scopes":        scopes,
		"policies":      filteredPols,
		"pending_total": pendingTotal,
	})
}

// GET /api/scoped/members?scope_type=department|project&scope_id=123
func (s *Server) handleScopedMembers(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	scopeType := strings.TrimSpace(q.Get("scope_type"))
	scopeID, err := strconv.ParseInt(strings.TrimSpace(q.Get("scope_id")), 10, 64)
	if (scopeType != "department" && scopeType != "project") || err != nil || scopeID <= 0 {
		writeErr(w, http.StatusBadRequest, "请提供有效的 scope_type 与 scope_id")
		return
	}
	acc := currentAccess(r)
	u := currentUser(r)
	isHQ := acc.Super || acc.Has(rbac.RolesManage)
	var features []string
	var includeDesc bool
	if isHQ {
		features = allControllableFeatureCodes()
		includeDesc = q.Get("include_descendants") == "true" || q.Get("include_descendants") == "1"
	} else {
		sg, err := s.store.MatchScopedAdminGrant(r.Context(), u.ID, scopeType, scopeID, "", false)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if sg == nil {
			writeErr(w, http.StatusForbidden, "你没有该部门或项目组的功能权限管理资格")
			return
		}
		features = sg.DelegatedFeatures
		includeDesc = sg.IncludeDescendants
	}

	members, err := s.store.ListScopedMembers(r.Context(), scopeType, scopeID, includeDesc, features)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	scopeGrants, err := s.store.ListGrantsForScope(r.Context(), scopeType, scopeID, includeDesc)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scope_type":          scopeType,
		"scope_id":            scopeID,
		"include_descendants": includeDesc,
		"features":            features,
		"members":             members,
		"grants":              scopeGrants,
	})
}

// POST /api/scoped/grants
func (s *Server) handleScopedCreateGrant(w http.ResponseWriter, r *http.Request) {
	var req store.FeatureGrant
	if !readJSON(w, r, &req) {
		return
	}
	acc := currentAccess(r)
	u := currentUser(r)
	isHQ := acc.Super || acc.Has(rbac.RolesManage)
	if isHQ {
		if req.TargetType == "user" && req.TargetID == u.ID && s.adminPolicy(r.Context()).NoSelfGrant {
			writeErr(w, http.StatusForbidden, "已开启防自授约束，不能为自己授予功能权限")
			return
		}
	} else {
		if req.TargetType == "global_role" {
			writeErr(w, http.StatusForbidden, "一级权限下放管理员无权修改全局角色权限")
			return
		}
		if req.TargetType == "user" && req.TargetID == u.ID {
			writeErr(w, http.StatusForbidden, "不能在权限下放台为自己授予功能权限")
			return
		}
		sg, err := s.store.CanScopedAdminTouchGrant(r.Context(), u.ID, req)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if sg == nil {
			writeErr(w, http.StatusForbidden, "超出你被下放的功能权限或组织范围")
			return
		}
		if req.TargetType == "user" {
			if req.BoundScopeType != "" && req.BoundScopeType != sg.ScopeType {
				writeErr(w, http.StatusForbidden, "不能绑定到非本人管辖的组织维度")
				return
			}
			if req.BoundScopeType == "" {
				req.BoundScopeType = sg.ScopeType
				req.BoundScopeID = sg.ScopeID
				req.IncludeDescendants = sg.IncludeDescendants
			} else {
				if req.BoundScopeID <= 0 {
					req.BoundScopeID = sg.ScopeID
				}
				req.IncludeDescendants = req.IncludeDescendants && sg.IncludeDescendants
			}
		}
		if req.TargetType == "department" && !sg.IncludeDescendants {
			req.IncludeDescendants = false
		}
	}

	item, err := s.store.CreateFeatureGrant(r.Context(), req, u.ID)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "scoped.feature_grant.create", item.Feature, map[string]any{
		"grant_id":    item.ID,
		"target_type": item.TargetType,
		"target_id":   item.TargetID,
		"effect":      item.Effect,
		"bound_scope": item.BoundScopeType,
		"bound_id":    item.BoundScopeID,
	})
	s.notifyAffectedGrantUsers(r, item.TargetType, item.TargetID, item.IncludeDescendants)
	s.notifyDirectFeatureGrant(r.Context(), item, u)
	writeJSON(w, http.StatusCreated, item)
}

// DELETE /api/scoped/grants/{id}
func (s *Server) handleScopedRevokeGrant(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	existing, err := s.store.GetFeatureGrant(r.Context(), id)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	acc := currentAccess(r)
	u := currentUser(r)
	if !acc.Super && !acc.Has(rbac.RolesManage) {
		sg, err := s.store.CanScopedAdminTouchGrant(r.Context(), u.ID, *existing)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if sg == nil {
			writeErr(w, http.StatusForbidden, "无权收回总部直接授予或其他团队范围的授权")
			return
		}
	}
	if err := s.store.RevokeFeatureGrant(r.Context(), id, u.ID); s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "scoped.feature_grant.revoke", existing.Feature, map[string]any{
		"grant_id":    id,
		"target_type": existing.TargetType,
		"target_id":   existing.TargetID,
	})
	s.notifyAffectedGrantUsers(r, existing.TargetType, existing.TargetID, existing.IncludeDescendants)
	w.WriteHeader(http.StatusNoContent)
}

// GET /api/scoped/requests
func (s *Server) handleScopedListRequests(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	status := strings.TrimSpace(q.Get("status"))
	scopeType := strings.TrimSpace(q.Get("scope_type"))
	rawScopeID := strings.TrimSpace(q.Get("scope_id"))
	var scopeID int64
	if scopeType != "" || rawScopeID != "" {
		id, err := strconv.ParseInt(rawScopeID, 10, 64)
		if (scopeType != "department" && scopeType != "project") || err != nil || id <= 0 {
			writeErr(w, http.StatusBadRequest, "请提供有效的 scope_type 与 scope_id")
			return
		}
		scopeID = id
	}
	acc := currentAccess(r)
	u := currentUser(r)
	if acc.Super || acc.Has(rbac.RolesManage) {
		items, err := s.store.ListFeatureRequests(r.Context(), 0, status, scopeType, scopeID, scopeType == "department", nil)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"requests": items})
		return
	}

	grants, err := s.store.LoadScopedAdminGrants(r.Context(), u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if len(grants) == 0 {
		writeErr(w, http.StatusForbidden, "没有团队审批权限")
		return
	}
	seen := map[int64]bool{}
	merged := []store.FeatureRequest{}
	appendUnique := func(items []store.FeatureRequest) {
		for _, item := range items {
			if !seen[item.ID] {
				seen[item.ID] = true
				merged = append(merged, item)
			}
		}
	}
	if scopeType != "" && scopeID > 0 {
		matchedDirect := false
		for _, sg := range grants {
			if !sg.CanApproveRequests || sg.ScopeType != scopeType || sg.ScopeID != scopeID {
				continue
			}
			matchedDirect = true
			items, err := s.store.ListFeatureRequests(r.Context(), 0, status, sg.ScopeType, sg.ScopeID, sg.IncludeDescendants, sg.DelegatedFeatures)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			appendUnique(items)
		}
		if !matchedDirect && scopeType == "department" {
			allowedFeats := []string{}
			for _, f := range allControllableFeatureCodes() {
				sg, err := s.store.MatchScopedAdminGrant(r.Context(), u.ID, scopeType, scopeID, f, true)
				if err != nil {
					s.internalErr(w, r, err)
					return
				}
				if sg != nil {
					allowedFeats = append(allowedFeats, f)
				}
			}
			if len(allowedFeats) > 0 {
				items, err := s.store.ListFeatureRequests(r.Context(), 0, status, scopeType, scopeID, true, allowedFeats)
				if err != nil {
					s.internalErr(w, r, err)
					return
				}
				appendUnique(items)
			}
		}
	} else {
		for _, sg := range grants {
			if !sg.CanApproveRequests {
				continue
			}
			items, err := s.store.ListFeatureRequests(r.Context(), 0, status, sg.ScopeType, sg.ScopeID, sg.IncludeDescendants, sg.DelegatedFeatures)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			appendUnique(items)
		}
	}
	slices.SortFunc(merged, func(a, b store.FeatureRequest) int {
		if (a.Status == "pending") != (b.Status == "pending") {
			if a.Status == "pending" {
				return -1
			}
			return 1
		}
		return int(b.ID - a.ID)
	})
	writeJSON(w, http.StatusOK, map[string]any{"requests": merged})
}

// POST /api/scoped/requests/{id}
func (s *Server) handleScopedDecideRequest(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	fr, err := s.store.GetFeatureRequest(r.Context(), id)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	var req struct {
		Action string `json:"action"` // approve | reject
		Note   string `json:"note"`
		Days   *int   `json:"days"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Action = strings.ToLower(strings.TrimSpace(req.Action))
	if req.Action != "approve" && req.Action != "reject" {
		writeErr(w, http.StatusBadRequest, "action 必须是 approve 或 reject")
		return
	}
	acc := currentAccess(r)
	u := currentUser(r)
	boundType, boundID, includeDesc := fr.ScopeType, fr.ScopeID, false
	if !acc.Super && !acc.Has(rbac.RolesManage) {
		sg, err := s.store.MatchScopedAdminGrant(r.Context(), u.ID, fr.ScopeType, fr.ScopeID, fr.Feature, true)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if sg == nil {
			writeErr(w, http.StatusForbidden, "你没有该申请所属范围或功能点的审批权限")
			return
		}
		boundType = sg.ScopeType
		boundID = sg.ScopeID
		includeDesc = sg.IncludeDescendants
	}
	updated, err := s.store.DecideFeatureRequest(
		r.Context(), id, u.ID, req.Action == "approve",
		req.Note, req.Days, boundType, boundID, includeDesc,
	)
	if s.writeFeatureErr(w, r, err) {
		return
	}
	s.audit(r, "scoped.feature_request.decide", updated.Feature, map[string]any{
		"request_id": updated.ID,
		"user_id":    updated.UserID,
		"action":     req.Action,
		"grant_id":   updated.GrantID,
		"bound_type": boundType,
		"bound_id":   boundID,
	})
	if updated.Status == "approved" {
		s.hub.notifyUsers(updated.UserID)
	}
	s.notifyFeatureRequestDecided(r.Context(), updated, u)
	writeJSON(w, http.StatusOK, updated)
}
