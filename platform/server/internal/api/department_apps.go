package api

import (
	"errors"
	"net/http"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 创建和导入都先校验任职，写入事务内再次确认任职仍然有效。
func setDepartmentOwner(w http.ResponseWriter, v viewer, a *store.Asset, wanted int64) bool {
	for _, assignment := range v.access.Appointments {
		if assignment.DepartmentID == wanted || (wanted == 0 && assignment.IsPrimary) {
			a.OwnerDepartmentID = assignment.DepartmentID
			a.OwnerKind = "dept"
			a.Scope = (store.Scope{DepartmentRules: []store.DepartmentRule{{DepartmentID: assignment.DepartmentID}}}).Normalize()
			return true
		}
	}
	writeErr(w, http.StatusForbidden, "请选择自己的任职部门；还没有部门时，请先联系管理员分配主岗")
	return false
}

func writeDepartmentAppError(w http.ResponseWriter, err error) bool {
	switch {
	case errors.Is(err, store.ErrDepartmentMember), errors.Is(err, store.ErrDepartmentReviewer):
		writeErr(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrDepartmentState):
		writeErr(w, http.StatusConflict, err.Error())
	case errors.Is(err, store.ErrDepartmentRule):
		writeErr(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, "部门应用不存在")
	default:
		return false
	}
	return true
}

func (s *Server) handleDepartmentAppSubmit(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Version int `json:"version"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Version <= 0 {
		writeErr(w, http.StatusBadRequest, "请选择要提交的版本")
		return
	}
	if err := s.store.SubmitDepartmentApp(r.Context(), id, req.Version, currentUser(r).ID); err != nil {
		if !writeDepartmentAppError(w, err) {
			s.internalErr(w, r, err)
		}
		return
	}
	s.audit(r, auditAssetVersion, appAuditTarget(id), map[string]any{"id": id, "version": req.Version, "status": store.StatusPending})
	s.hub.notify()
	writeJSON(w, http.StatusOK, map[string]any{"status": store.StatusPending, "version": req.Version})
}

func (s *Server) handleDepartmentAppQueue(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.DepartmentReviewQueue(r.Context(), currentUser(r).ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleDepartmentAppReview(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Version int                    `json:"version"`
		Approve *bool                  `json:"approve"`
		Note    string                 `json:"note"`
		Rules   []store.DepartmentRule `json:"department_rules"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Version <= 0 || req.Approve == nil {
		writeErr(w, http.StatusBadRequest, "请选择版本及审核结果")
		return
	}
	req.Note = strings.TrimSpace(req.Note)
	if !*req.Approve && req.Note == "" {
		writeErr(w, http.StatusBadRequest, "驳回需要填写原因")
		return
	}
	if !limitRunes(req.Note, 1000) {
		writeErr(w, http.StatusBadRequest, "审核意见最多 1000 字")
		return
	}
	status, action := store.StatusRejected, auditReviewReject
	if *req.Approve {
		status, action = store.StatusPublished, auditReviewApprove
	}
	record := s.auditRecord(r, currentUser(r), action, appAuditTarget(id), map[string]any{"id": id, "version": req.Version, "note": req.Note, "department_rules": req.Rules})
	if err := s.store.ReviewDepartmentApp(r.Context(), id, req.Version, currentUser(r).ID, *req.Approve, req.Note, req.Rules, record); err != nil {
		if !writeDepartmentAppError(w, err) {
			s.internalErr(w, r, err)
		}
		return
	}
	s.hub.notify()
	writeJSON(w, http.StatusOK, map[string]any{"status": status, "version": req.Version})
}
