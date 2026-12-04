package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func (s *Server) organizationError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, store.ErrOrganization):
		writeErr(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, store.ErrDuplicate):
		writeErr(w, http.StatusConflict, "同一上级下已有这个名称的部门")
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, "部门或员工不存在")
	default:
		s.internalErr(w, r, err)
	}
}

func (s *Server) handleOrgDirectory(w http.ResponseWriter, r *http.Request) {
	access := currentAccess(r)
	if !access.Has(rbac.PortalView, rbac.RegistryPublish, rbac.UsersView, rbac.UsersManage, rbac.RolesManage, rbac.PluginsManage) && !departmentReviewer(access) {
		writeErr(w, http.StatusForbidden, "没有查看组织目录的权限")
		return
	}
	depts, err := s.store.OrganizationDepartments(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	roles, err := s.store.ListRoles(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	type roleOption struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	}
	choices := []roleOption{}
	for _, role := range roles {
		if !role.IsSuper {
			choices = append(choices, roleOption{role.ID, role.Name})
		}
	}
	perms, err := s.store.ListPermissions(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	type permOption struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	options := []permOption{}
	for _, p := range perms {
		options = append(options, permOption{p.Code, p.Name})
	}
	projects, err := s.store.ActiveProjects(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects, "departments": depts, "appointments": currentAccess(r).Appointments, "roles": choices, "permissions": options})
}

func (s *Server) handleOrgCreateDepartment(w http.ResponseWriter, r *http.Request) {
	s.saveDepartment(w, r, 0)
}

func (s *Server) handleOrgUpdateDepartment(w http.ResponseWriter, r *http.Request) {
	if id, ok := pathID(w, r); ok {
		s.saveDepartment(w, r, id)
	}
}

func (s *Server) saveDepartment(w http.ResponseWriter, r *http.Request, id int64) {
	var req struct {
		Name     string          `json:"name"`
		ParentID json.RawMessage `json:"parent_id"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := store.Department{ID: id, Name: req.Name}
	if len(req.ParentID) == 0 && id != 0 {
		writeErr(w, http.StatusBadRequest, "请指定上级部门，顶层部门可填 null")
		return
	}
	if len(req.ParentID) > 0 && json.Unmarshal(req.ParentID, &d.ParentID) != nil {
		writeErr(w, http.StatusBadRequest, "上级部门 ID 无效")
		return
	}
	if err := s.store.SaveDepartment(r.Context(), &d); err != nil {
		s.organizationError(w, r, err)
		return
	}
	status := http.StatusOK
	if id == 0 {
		status = http.StatusCreated
	}
	s.audit(r, "department.save", itoa64(d.ID), map[string]any{"name": d.Name, "parent_id": d.ParentID})
	s.hub.notify()
	writeJSON(w, status, d)
}

func (s *Server) handleOrgUserAppointments(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if _, err := s.store.GetUser(r.Context(), id); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.writeAppointments(w, r, id)
}

func (s *Server) writeAppointments(w http.ResponseWriter, r *http.Request, id int64) {
	items, err := s.store.UserAppointments(r.Context(), id, false)
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	resp := map[string]any{"appointments": items}
	if leftovers, err := s.store.ListTransferLeftovers(r.Context(), id); err == nil {
		resp["transfer_leftovers"] = leftovers
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleOrgSetAppointments(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Appointments *[]rbac.Appointment `json:"appointments"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Appointments == nil {
		writeErr(w, http.StatusBadRequest, "请填写任职列表，清空时传空列表")
		return
	}
	if id == currentUser(r).ID && s.adminPolicy(r.Context()).NoSelfGrant {
		writeErr(w, http.StatusForbidden, "当前管理规则要求由另一位管理员修改你的任职")
		return
	}
	target, err := s.store.UserAccess(r.Context(), id)
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	if !outranks(currentAccess(r), target) {
		writeErr(w, http.StatusForbidden, "不能修改权限比自己大的用户")
		return
	}
	// 仅持有 users.manage 时，可以维护成员的部门归属、主兼岗、岗位名称、任期与部门负责人，
	// 但修改部门内角色（role_ids）或应用审核权（can_review）仍须具备 roles.manage。
	if !currentAccess(r).Has(rbac.RolesManage) {
		existing, err := s.store.UserAppointments(r.Context(), id, false)
		if err != nil {
			s.organizationError(w, r, err)
			return
		}
		byDept := make(map[int64]rbac.Appointment, len(existing))
		for _, cur := range existing {
			byDept[cur.DepartmentID] = cur
		}
		for _, next := range *req.Appointments {
			cur, existed := byDept[next.DepartmentID]
			nextRoles := dedupe(next.RoleIDs)
			slices.Sort(nextRoles)
			if !existed {
				if next.CanReview || len(nextRoles) > 0 {
					writeErr(w, http.StatusForbidden, "授予部门角色或审核权需要「管理角色与权限」权限")
					return
				}
				continue
			}
			curRoles := dedupe(cur.RoleIDs)
			slices.Sort(curRoles)
			if next.CanReview != cur.CanReview || !slices.Equal(nextRoles, curRoles) {
				writeErr(w, http.StatusForbidden, "修改部门角色或审核权需要「管理角色与权限」权限")
				return
			}
		}
		for _, cur := range existing {
			kept := slices.ContainsFunc(*req.Appointments, func(next rbac.Appointment) bool { return next.DepartmentID == cur.DepartmentID })
			if !kept && (cur.CanReview || len(cur.RoleIDs) > 0) {
				writeErr(w, http.StatusForbidden, "移除带部门角色或审核权的任职需要「管理角色与权限」权限")
				return
			}
		}
	}
	var roleIDs []int64
	for _, a := range *req.Appointments {
		roleIDs = append(roleIDs, a.RoleIDs...)
	}
	if len(roleIDs) > 0 {
		if msg, ok := s.checkGrantable(r, dedupe(roleIDs)); !ok {
			writeErr(w, http.StatusForbidden, msg)
			return
		}
	}
	if err := s.store.SetAppointments(r.Context(), id, *req.Appointments); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "user.appointments", itoa64(id), map[string]any{"appointments": *req.Appointments})
	s.hub.notify()
	s.writeAppointments(w, r, id)
}
