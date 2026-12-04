package api

import (
	"errors"
	"net/http"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func (s *Server) handleCollaboration(w http.ResponseWriter, r *http.Request) {
	data, err := s.store.Collaboration(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func (s *Server) handleSaveProject(w http.ResponseWriter, r *http.Request) {
	var p store.OrgProject
	if !readJSON(w, r, &p) {
		return
	}
	p.ID = 0
	if r.Method == http.MethodPut {
		id, ok := pathID(w, r)
		if !ok {
			return
		}
		p.ID = id
	}
	var roles []int64
	for _, member := range p.Members {
		roles = append(roles, member.RoleIDs...)
	}
	if msg, ok := s.checkGrantable(r, dedupe(roles)); !ok {
		writeErr(w, http.StatusForbidden, msg)
		return
	}
	var protectedUser int64
	if s.adminPolicy(r.Context()).NoSelfGrant {
		protectedUser = currentUser(r).ID
	}
	if err := s.store.SaveProject(r.Context(), &p, protectedUser); err != nil {
		if errors.Is(err, store.ErrProjectSelfGrant) {
			writeErr(w, http.StatusForbidden, err.Error())
			return
		}
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "organization.project.save", "project", map[string]any{"id": p.ID, "archived": p.Archived, "members": len(p.Members)})
	s.hub.notify()
	status := http.StatusOK
	if r.Method == http.MethodPost {
		status = http.StatusCreated
	}
	writeJSON(w, status, p)
}

func (s *Server) handleSetReporting(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		ManagerID        *int64   `json:"manager_id"`
		DottedManagerIDs *[]int64 `json:"dotted_manager_ids"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.DottedManagerIDs == nil {
		writeErr(w, http.StatusBadRequest, "请填写虚线汇报名单，清空时传空列表")
		return
	}
	if err := s.store.SetReporting(r.Context(), id, req.ManagerID, *req.DottedManagerIDs); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "organization.reporting.save", "user", map[string]any{"id": id, "manager_id": req.ManagerID, "dotted_manager_ids": *req.DottedManagerIDs})
	writeJSON(w, http.StatusOK, req)
}

func (s *Server) handleCreateDelegation(w http.ResponseWriter, r *http.Request) {
	var d store.Delegation
	if !readJSON(w, r, &d) {
		return
	}
	if d.DelegateUserID == currentUser(r).ID && s.adminPolicy(r.Context()).NoSelfGrant {
		writeErr(w, http.StatusForbidden, "当前管理规则要求由另一位管理员授予代理")
		return
	}
	if err := s.store.CreateReviewDelegation(r.Context(), &d); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "organization.review_delegate.create", "department", map[string]any{"id": d.ID, "department_id": d.DepartmentID, "source_user_id": d.SourceUserID, "delegate_user_id": d.DelegateUserID, "starts_at": d.StartsAt, "ends_at": d.EndsAt})
	s.hub.notify()
	writeJSON(w, http.StatusCreated, d)
}

func (s *Server) handleDeleteDelegation(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.store.RevokeReviewDelegation(r.Context(), id); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "organization.review_delegate.revoke", "department", map[string]any{"id": id})
	s.hub.notify()
	w.WriteHeader(http.StatusNoContent)
}
