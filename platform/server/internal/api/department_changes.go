package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func (s *Server) handleDepartmentChangePreview(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req store.DepartmentChangeRequest
	if !readJSON(w, r, &req) {
		return
	}
	pre, err := s.store.PreviewDepartmentChange(r.Context(), id, currentUser(r).ID, req)
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, pre)
}
func (s *Server) handleDepartmentChange(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	user := currentUser(r)
	pre, err := s.store.ApplyDepartmentChange(r.Context(), id, user.ID, req.Token, store.ChangeAuthority{Access: currentAccess(r), NoSelfGrant: s.adminPolicy(r.Context()).NoSelfGrant}, s.auditRecord(r, user, "", "", nil))
	if errors.Is(err, store.ErrDepartmentChangeForbidden) {
		writeErr(w, http.StatusForbidden, err.Error())
		return
	}
	if errors.Is(err, store.ErrStaleDepartmentChange) {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.hub.notify()
	writeJSON(w, http.StatusOK, pre)
}
func (s *Server) handleDepartmentChangeHistory(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var department, before int64
	for key, dst := range map[string]*int64{"department_id": &department, "before": &before} {
		if raw := q.Get(key); raw != "" {
			n, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || n < 0 {
				writeErr(w, http.StatusBadRequest, "部门或分页参数无效")
				return
			}
			*dst = n
		}
	}
	items, err := s.store.DepartmentChangeHistory(r.Context(), department, before)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}
