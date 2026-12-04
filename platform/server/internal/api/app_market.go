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

type marketRow struct {
	Kind         string       `json:"kind"`
	Name         string       `json:"name"`
	Title        string       `json:"title"`
	Owner        string       `json:"owner"`
	Status       string       `json:"status"`
	Pending      int          `json:"pending"`
	Version      string       `json:"version"`
	Delivery     string       `json:"delivery"`
	Scope        store.Scope  `json:"scope"`
	DepartmentID int64        `json:"department_id,omitempty"`
	ID           int64        `json:"id,omitempty"`
	CanReview    bool         `json:"can_review"`
	Package      *catalogItem `json:"package,omitempty"`
}

func reviewsDepartment(v viewer, department int64) bool {
	if slices.Contains(v.access.DelegatedReviewDepartments, department) {
		return true
	}
	for _, job := range v.access.Appointments {
		if job.DepartmentID == department && job.CanReview {
			return true
		}
	}
	return false
}

// 目录按管理员选择的单段任职预览。真实员工可同时有多段任职，审核表单另有实名示例。
func (s *Server) marketAudience(w http.ResponseWriter, r *http.Request) (*viewer, bool) {
	q := r.URL.Query()
	department, project := q.Get("department_id"), q.Get("project_id")
	if department == "" && project == "" {
		if q.Get("role_id") != "" || q.Get("permission") != "" {
			writeErr(w, 400, "请先选择部门或项目组")
			return nil, false
		}
		return nil, true
	}
	if department != "" && project != "" {
		writeErr(w, 400, "每次预览请选择一个范围")
		return nil, false
	}
	var job rbac.Appointment
	var membership rbac.ProjectMembership
	target := &viewer{user: &store.User{}, access: &rbac.Access{}}
	if project != "" {
		id, parseErr := strconv.ParseInt(project, 10, 64)
		projects, err := s.store.ActiveProjects(r.Context())
		if err != nil {
			s.internalErr(w, r, err)
			return nil, false
		}
		if parseErr != nil || !slices.ContainsFunc(projects, func(p store.ProjectRef) bool { return p.ID == id }) {
			writeErr(w, 400, "项目组不存在或已结束")
			return nil, false
		}
		membership.ProjectID = id
	} else {
		depts, err := s.store.OrganizationDepartments(r.Context())
		if err != nil {
			s.internalErr(w, r, err)
			return nil, false
		}
		byID := map[int64]store.Department{}
		for _, d := range depts {
			byID[d.ID] = d
		}
		id, err := strconv.ParseInt(department, 10, 64)
		dept, ok := byID[id]
		if err != nil || !ok {
			writeErr(w, 400, "目标部门不存在")
			return nil, false
		}
		target.user.Department = dept.Name
		job = rbac.Appointment{DepartmentID: id, IsPrimary: true}
		for parent := dept.ParentID; parent != nil; {
			job.AncestorIDs = append(job.AncestorIDs, *parent)
			parent = byID[*parent].ParentID
		}
	}
	if raw := q.Get("role_id"); raw != "" {
		roleID, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			writeErr(w, 400, "角色无效")
			return nil, false
		}
		role, err := s.store.GetRole(r.Context(), roleID)
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 400, "角色不存在")
			return nil, false
		}
		if err != nil {
			s.internalErr(w, r, err)
			return nil, false
		}
		if role.IsSuper {
			writeErr(w, 400, "请选择部门角色")
			return nil, false
		}
		job.RoleIDs = []int64{roleID}
		job.Permissions = append(job.Permissions, role.Permissions...)
	}
	if perm := q.Get("permission"); perm != "" {
		job.Permissions = append(job.Permissions, perm)
	}
	if membership.ProjectID != 0 {
		membership.RoleIDs, membership.Permissions = job.RoleIDs, job.Permissions
		target.access.Projects = []rbac.ProjectMembership{membership}
	} else {
		target.access.Appointments = []rbac.Appointment{job}
	}
	return target, true
}

func (s *Server) handleAppMarket(w http.ResponseWriter, r *http.Request) {
	v := viewerOf(r)
	manage := v.access.Has(rbac.PluginsManage)
	if !manage && !departmentReviewer(v.access) {
		writeErr(w, 403, "需要应用管理或部门应用审核权限")
		return
	}
	target, ok := s.marketAudience(w, r)
	if !ok {
		return
	}
	assets, err := s.store.ListAssets(r.Context(), store.KindApp)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	latest, err := s.store.LastDepartmentVersionStates(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	rows := []marketRow{}
	for _, a := range assets {
		reviewer := reviewsDepartment(v, a.OwnerDepartmentID)
		if a.OwnerDepartmentID == 0 || (!manage && !reviewer) || (target != nil && !available(*target, a)) {
			continue
		}
		row := marketRow{Kind: "app", Name: a.Slug, Title: a.Title, ID: a.ID, Owner: a.OwnerDept, DepartmentID: a.OwnerDepartmentID, Status: latest[a.ID], Pending: a.Pending, Delivery: a.Delivery, Scope: a.Scope, CanReview: reviewer}
		if a.LiveVersion > 0 {
			row.Status = store.StatusPublished
			row.Version = strconv.Itoa(a.LiveVersion)
		}
		if a.Status == store.AssetUnpublished {
			row.Status = store.StatusUnpublished
		}
		rows = append(rows, row)
	}
	if manage {
		packages, _, err := s.catalog(r, true)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		policies, err := s.store.PluginPolicies(r.Context())
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		for _, p := range packages {
			policy, ok := policies[p.Name]
			if !ok {
				policy = store.DefaultPluginPolicy(p.Name)
			}
			if target != nil && (p.Status != store.StatusPublished || !target.inScope(policy.Scope)) {
				continue
			}
			version := ""
			if p.Status == store.StatusPublished {
				version = p.Version
			}
			owner := p.OwnerName
			if owner == "" {
				owner = p.Owner
			}
			if owner == "" {
				owner = p.Author
			}
			rows = append(rows, marketRow{Kind: "plugin", Name: p.Name, Title: p.Title, Owner: owner, Status: p.Status, Pending: p.Pending, Version: version, Delivery: policy.Delivery, Scope: policy.Scope, Package: p})
		}
	}
	writeJSON(w, 200, map[string]any{"items": rows})
}

func (s *Server) handleDepartmentAudiencePreview(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Rules      []store.DepartmentRule `json:"department_rules"`
		Department int64                  `json:"department_id"`
		Project    int64                  `json:"project_id"`
		Search     string                 `json:"search"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	samples, err := s.store.DepartmentAudience(r.Context(), id, currentUser(r).ID, req.Department, req.Project, req.Search, req.Rules)
	if err != nil {
		if !writeDepartmentAppError(w, err) {
			s.internalErr(w, r, err)
		}
		return
	}
	writeJSON(w, 200, map[string]any{"employees": samples})
}

func appAuditTarget(id int64) string { return "app:" + strconv.FormatInt(id, 10) }

func (s *Server) handleDepartmentAvailability(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Action  string                 `json:"action"`
		Version int                    `json:"version"`
		Note    string                 `json:"note"`
		Rules   []store.DepartmentRule `json:"department_rules"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	restore := req.Action == "restore"
	req.Note = strings.TrimSpace(req.Note)
	if (!restore && req.Action != "unpublish") || req.Version <= 0 || (!restore && req.Note == "") || !limitRunes(req.Note, 1000) {
		writeErr(w, 400, "请选择线上版本；下架须填写原因，最多 1000 字")
		return
	}
	action := "app." + req.Action
	record := s.auditRecord(r, currentUser(r), action, appAuditTarget(id), map[string]any{"version": req.Version, "note": req.Note, "department_rules": req.Rules})
	err := s.store.ChangeDepartmentAvailability(r.Context(), id, req.Version, currentUser(r).ID, restore, req.Rules, record)
	if err != nil {
		if !writeDepartmentAppError(w, err) {
			s.internalErr(w, r, err)
		}
		return
	}
	s.hub.notify()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDepartmentAppHistory(w http.ResponseWriter, r *http.Request) {
	a, ok := s.loadAsset(w, r)
	if !ok {
		return
	}
	v := viewerOf(r)
	if a.OwnerDepartmentID == 0 || (!v.access.Has(rbac.PluginsManage) && !reviewsDepartment(v, a.OwnerDepartmentID)) {
		writeErr(w, 403, "无权查看该应用的上架记录")
		return
	}
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	records, err := s.store.ListAudit(r.Context(), store.AuditFilter{Target: appAuditTarget(a.ID), Before: before, Limit: 50})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	type entry struct {
		ID      int64  `json:"id"`
		Action  string `json:"action"`
		Actor   string `json:"actor"`
		At      any    `json:"created_at"`
		Note    any    `json:"note"`
		Version any    `json:"version"`
		Source  any    `json:"source_department,omitempty"`
		Target  any    `json:"target_department,omitempty"`
	}
	out := []entry{}
	for _, log := range records {
		out = append(out, entry{ID: log.ID, Action: log.Action, Actor: log.ActorName, At: log.CreatedAt,
			Note: log.Detail["note"], Version: log.Detail["version"],
			Source: log.Detail["source_department"], Target: log.Detail["target_department"]})
	}
	writeJSON(w, 200, map[string]any{"items": out})
}
