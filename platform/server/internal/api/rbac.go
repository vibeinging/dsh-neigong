package api

import (
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

var (
	roleCodeRe = regexp.MustCompile(`^[a-z][a-z0-9_.-]{1,63}$`)
	permCodeRe = regexp.MustCompile(`^[a-z][a-z0-9_.:-]{1,63}$`)
)

func dedupe[T comparable](xs []T) []T {
	seen := map[T]bool{}
	out := []T{}
	for _, x := range xs {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

func errMsg(err error) string {
	_, msg, _ := strings.Cut(err.Error(), ": ")
	return msg
}

// subset 判断 target 的权限是否都在 actor 手里。
func subset(actor *rbac.Access, perms []string) bool {
	if actor.Super {
		return true
	}
	for _, p := range perms {
		if !actor.Perms[p] {
			return false
		}
	}
	return true
}

// outranks：actor 是超级管理员，或目标不是超级管理员且管理类权限是 actor 的子集。
// 仅比对 rbac.IsAdminPerm 权限点，避免员工获授功能权限（如 creative.use、registry.publish）后
// 反过来锁死没有对应功能权限的 HR/SCIM 管理员。
func outranks(actor, target *rbac.Access) bool {
	if actor.Super {
		return true
	}
	if target.Super {
		return false
	}
	for p, on := range target.Perms {
		if !on || !rbac.IsAdminPerm(p) {
			continue
		}
		if !actor.Perms[p] {
			return false
		}
	}
	return true
}

// checkGrantable 校验当前用户能否把这些角色授予别人：角色必须存在；
// 超级管理员角色只有超级管理员能授；其它角色的权限必须是自己权限的子集。
func (s *Server) checkGrantable(r *http.Request, roleIDs []int64) (string, bool) {
	actor := currentAccess(r)
	for _, id := range roleIDs {
		role, err := s.store.GetRole(r.Context(), id)
		if err != nil {
			return "角色不存在：" + itoa64(id), false
		}
		if role.IsSuper && !actor.Super {
			return "只有超级管理员能授予「" + role.Name + "」", false
		}
		if !subset(actor, role.Permissions) {
			return "不能授予超出自己权限的角色「" + role.Name + "」", false
		}
	}
	return "", true
}

// ---- 用户的角色 ----

type setRolesReq struct {
	RoleIDs []int64 `json:"role_ids"`
}

func (s *Server) handleSetUserRoles(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req setRolesReq
	if !readJSON(w, r, &req) {
		return
	}
	if _, err := s.store.GetUser(r.Context(), id); err != nil {
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "用户不存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	target, err := s.store.UserAccess(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !outranks(currentAccess(r), target) {
		writeErr(w, http.StatusForbidden, "不能修改权限比自己大的用户")
		return
	}
	ids := dedupe(req.RoleIDs)
	if msg, ok := s.checkGrantable(r, ids); !ok {
		writeErr(w, http.StatusForbidden, msg)
		return
	}
	// 管理约束：不能给自己授权、互斥角色、双人批准（admin_policy.go）
	policy := s.adminPolicy(r.Context())
	msg, grantsAdmin, err := s.roleChangeProblem(r.Context(), policy, currentUser(r).ID, id, target, ids)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if msg != "" {
		writeErr(w, http.StatusForbidden, msg)
		return
	}
	if grantsAdmin && policy.dual(DualRolesAssign) {
		c, err := s.submitRolesChange(r, id, ids)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"change_request": c, "message": "开了双人批准：授管理角色要另一位管理员在「变更请求」里批准后才生效"})
		return
	}
	if err := s.store.SetUserRoles(r.Context(), id, ids); err != nil {
		if errors.Is(err, store.ErrLastSuperUser) {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		s.internalErr(w, r, err)
		return
	}
	refs, err := s.store.UserRoleRefs(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditUserRoles, s.usernameOf(r, id), map[string]any{"id": id, "roles": roleNames(refs[id])})
	s.hub.notify()
	writeJSON(w, http.StatusOK, map[string]any{"roles": nonNil(refs[id])})
}

// ---- 权限点 ----

func (s *Server) handleListPermissions(w http.ResponseWriter, r *http.Request) {
	ps, err := s.store.ListPermissions(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"permissions": nonNil(ps)})
}

type permissionReq struct {
	Code        string `json:"code"`
	Name        string `json:"name"`
	Group       string `json:"group"`
	Description string `json:"description"`
}

func (s *Server) handleCreatePermission(w http.ResponseWriter, r *http.Request) {
	var req permissionReq
	if !readJSON(w, r, &req) {
		return
	}
	p := &store.Permission{
		Code:        strings.TrimSpace(req.Code),
		Name:        strings.TrimSpace(req.Name),
		Group:       strings.TrimSpace(req.Group),
		Description: strings.TrimSpace(req.Description),
	}
	if !permCodeRe.MatchString(p.Code) {
		writeErr(w, http.StatusBadRequest, "权限点代码以小写字母开头，只含小写字母、数字和 . _ : -，2 到 64 个字符")
		return
	}
	if p.Name == "" || len([]rune(p.Name)) > 128 {
		writeErr(w, http.StatusBadRequest, "名称不能为空，且不超过 128 个字符")
		return
	}
	if p.Group == "" {
		p.Group = "自定义"
	}
	if err := s.store.CreatePermission(r.Context(), p); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "权限点代码已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditPermissionCreate, p.Code, map[string]any{"name": p.Name})
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleDeletePermission(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if err := s.store.DeletePermission(r.Context(), code); err != nil {
		switch {
		case notFound(err):
			writeErr(w, http.StatusNotFound, "权限点不存在")
		case errors.Is(err, store.ErrInUse):
			writeErr(w, http.StatusConflict, errMsg(err))
		default:
			s.internalErr(w, r, err)
		}
		return
	}
	s.audit(r, auditPermissionDelete, code, nil)
	w.WriteHeader(http.StatusNoContent)
}

// ---- 角色 ----

func (s *Server) handleListRoles(w http.ResponseWriter, r *http.Request) {
	roles, err := s.store.ListRoles(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"roles": nonNil(roles)})
}

// validPermissions 去重并确认权限点都存在，同时不允许授予自己没有的权限。
func (s *Server) validPermissions(w http.ResponseWriter, r *http.Request, codes []string) ([]string, bool) {
	codes = dedupe(codes)
	all, err := s.store.ListPermissions(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return nil, false
	}
	known := map[string]bool{}
	for _, p := range all {
		known[p.Code] = true
	}
	for _, c := range codes {
		if !known[c] {
			writeErr(w, http.StatusBadRequest, "权限点不存在："+c)
			return nil, false
		}
	}
	if !subset(currentAccess(r), codes) {
		writeErr(w, http.StatusForbidden, "不能授予自己没有的权限")
		return nil, false
	}
	return codes, true
}

type createRoleReq struct {
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Permissions []string `json:"permissions"`
}

func (s *Server) handleCreateRole(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	var req createRoleReq
	if !readJSON(w, r, &req) {
		return
	}
	role := &store.Role{Code: strings.TrimSpace(req.Code), Name: strings.TrimSpace(req.Name), Description: strings.TrimSpace(req.Description)}
	if !roleCodeRe.MatchString(role.Code) {
		writeErr(w, http.StatusBadRequest, "角色代码以小写字母开头，只含小写字母、数字和 . _ -，2 到 64 个字符")
		return
	}
	if role.Name == "" || len([]rune(role.Name)) > 128 {
		writeErr(w, http.StatusBadRequest, "名称不能为空，且不超过 128 个字符")
		return
	}
	perms, ok := s.validPermissions(w, r, req.Permissions)
	if !ok {
		return
	}
	role.Permissions = perms
	if err := s.store.CreateRole(r.Context(), role); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "角色代码已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRoleCreate, role.Name, map[string]any{"id": role.ID, "code": role.Code, "permissions": role.Permissions})
	writeJSON(w, http.StatusCreated, role)
}

type updateRoleReq struct {
	Name        *string   `json:"name"`
	Description *string   `json:"description"`
	Permissions *[]string `json:"permissions"`
}

func (s *Server) handleUpdateRole(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req updateRoleReq
	if !readJSON(w, r, &req) {
		return
	}
	role, err := s.store.GetRole(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "角色不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	actor := currentAccess(r)
	if role.IsSuper && !actor.Super {
		writeErr(w, http.StatusForbidden, "只有超级管理员能修改超级管理员角色")
		return
	}
	// 改一个自己权限覆盖不了的角色，等于替别人做决定，同样拒绝
	if !subset(actor, role.Permissions) {
		writeErr(w, http.StatusForbidden, "这个角色有你没有的权限，不能修改")
		return
	}
	p := store.RolePatch{}
	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" || len([]rune(n)) > 128 {
			writeErr(w, http.StatusBadRequest, "名称不能为空，且不超过 128 个字符")
			return
		}
		p.Name = &n
	}
	if req.Description != nil {
		d := strings.TrimSpace(*req.Description)
		p.Description = &d
	}
	if req.Permissions != nil {
		if role.IsSuper {
			writeErr(w, http.StatusBadRequest, "超级管理员自动拥有全部权限，不需要单独配置")
			return
		}
		perms, ok := s.validPermissions(w, r, *req.Permissions)
		if !ok {
			return
		}
		if len(addedAdminPerms(role.Permissions, perms)) > 0 {
			policy := s.adminPolicy(r.Context())
			if policy.NoSelfGrant && slices.Contains(actor.RoleIDs, role.ID) {
				writeErr(w, http.StatusForbidden, "不能给自己持有的角色新增管理权限点")
				return
			}
			if policy.dual(DualRolesAssign) {
				held, err := s.roleHeldOrMapped(r.Context(), role.ID)
				if err != nil {
					s.internalErr(w, r, err)
					return
				}
				if held {
					writeErr(w, http.StatusConflict, "开了双人批准：该角色已有人持有或被目录组映射引用，不能直接新增管理权限点")
					return
				}
			}
		}
		p.Permissions = perms
	}
	if err := s.store.UpdateRole(r.Context(), id, p); err != nil {
		s.internalErr(w, r, err)
		return
	}
	updated, err := s.store.GetRole(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRoleUpdate, updated.Name, map[string]any{"id": id, "code": updated.Code, "permissions": updated.Permissions})
	s.hub.notify()
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteRole(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	role, err := s.store.GetRole(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "角色不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !subset(currentAccess(r), role.Permissions) {
		writeErr(w, http.StatusForbidden, "这个角色有你没有的权限，不能删除")
		return
	}
	if err := s.store.DeleteRole(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrInUse) {
			writeErr(w, http.StatusConflict, errMsg(err))
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRoleDelete, role.Name, map[string]any{"id": id, "code": role.Code})
	s.hub.notify()
	w.WriteHeader(http.StatusNoContent)
}

// ---- 菜单 ----

func consolePageAllowed(a *rbac.Access, page rbac.Menu) bool {
	switch page.PageKey {
	case "admin-users":
		return a.Has(rbac.UsersView, rbac.UsersManage, rbac.QuotasManage, rbac.RolesManage)
	case "admin-departments":
		return a.Has(rbac.UsersManage, rbac.RolesManage)
	case "admin-review", "admin-plugins":
		return a.Has(rbac.PluginsManage) || departmentReviewer(a)
	case "admin-roles":
		return a.Has(rbac.RolesManage, rbac.FieldsManage)
	case "admin-distribution":
		return enterpriseAdmin(a)
	default:
		return a.Has(page.Permission)
	}
}

// 所有账号共享同一套产品菜单，接口另外检查操作权限。
func consoleMenus(a *rbac.Access) []store.Menu {
	out := []store.Menu{}
	var id int64
	row := func(m rbac.Menu, parent *int64, position int) store.Menu {
		id++
		return store.Menu{ID: id, ParentID: parent, Kind: m.Kind, Title: m.Title, Path: m.Path, PageKey: m.PageKey, Icon: m.Icon, Permission: m.Permission, Visible: true, Sort: position}
	}
	for index, entry := range rbac.DefaultMenus {
		top := row(entry, nil, index)
		if entry.Kind == "page" {
			if consolePageAllowed(a, entry) {
				out = append(out, top)
			}
			continue
		}
		var children []store.Menu
		for j, page := range entry.Children {
			leaf := row(page, &top.ID, j)
			if consolePageAllowed(a, page) {
				children = append(children, leaf)
			}
		}
		if len(children) > 0 {
			out = append(out, top)
			out = append(out, children...)
		}
	}
	return out
}

func (s *Server) handleMyMenus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"menus": consoleMenus(currentAccess(r))})
}

func itoa64(n int64) string { return strconv.FormatInt(n, 10) }

// usernameOf 用于审计日志里的对象名；查不到时退回 id。
func (s *Server) usernameOf(r *http.Request, id int64) string {
	if u, err := s.store.GetUser(r.Context(), id); err == nil {
		return u.Username
	}
	return "#" + itoa64(id)
}

func roleNames(refs []store.RoleRef) []string {
	out := []string{}
	for _, r := range refs {
		out = append(out, r.Name)
	}
	return out
}
