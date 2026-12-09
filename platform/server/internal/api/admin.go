package api

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

var usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

// ---- 用户 ----

func (s *Server) handleListUsers(w http.ResponseWriter, r *http.Request) {
	users, err := s.store.ListUsers(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	refs, err := s.store.UserRoleRefs(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	for _, u := range users {
		u.Roles = nonNil(refs[u.ID])
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": nonNil(users)})
}

type createUserReq struct {
	Username     string `json:"username"`
	Password     string `json:"password"`
	DisplayName  string `json:"display_name"`
	Department   string `json:"department"`
	DepartmentID *int64 `json:"department_id"`
	// 不传时给默认的「员工」角色；传 [] 表示不分配任何角色。
	RoleIDs           *[]int64      `json:"role_ids"`
	MonthlyTokenLimit nullableInt64 `json:"monthly_token_limit"`
	// local（默认）/ ldap：预先建好的目录账号，不设密码，首次登录时由目录验证并补全资料
	AuthSource  string `json:"auth_source"`
	Email       string `json:"email"`
	AccountType string `json:"account_type"`
	OwnerID     *int64 `json:"owner_id"`
}

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	var req createUserReq
	if !readJSON(w, r, &req) {
		return
	}
	req.Username = strings.ToLower(strings.TrimSpace(req.Username))
	if !usernameRe.MatchString(req.Username) {
		writeErr(w, http.StatusBadRequest, "用户名只能包含小写字母、数字和 . _ -，2 到 64 个字符")
		return
	}
	var roleIDs []int64
	if req.RoleIDs != nil {
		roleIDs = *req.RoleIDs
	} else {
		member, err := s.store.GetRoleByCode(r.Context(), rbac.RoleMember)
		if err != nil && !notFound(err) {
			s.internalErr(w, r, err)
			return
		}
		if member != nil {
			roleIDs = []int64{member.ID}
		}
	}
	// 分配角色属于「管理角色」的权限；只有用户管理权限时只能用默认角色
	if req.RoleIDs != nil && !currentAccess(r).Has(rbac.RolesManage) {
		writeErr(w, http.StatusForbidden, "分配角色需要「管理角色与权限」权限")
		return
	}
	// 默认角色是系统约定，不算「授予」；显式指定的角色要过防提权、互斥角色与双人批准检查
	if req.RoleIDs != nil {
		if msg, ok := s.checkGrantable(r, roleIDs); !ok {
			writeErr(w, http.StatusForbidden, msg)
			return
		}
		policy := s.adminPolicy(r.Context())
		msg, grantsAdmin, err := s.roleChangeProblem(r.Context(), policy, currentUser(r).ID, 0, &rbac.Access{}, dedupe(roleIDs))
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if msg == "" && grantsAdmin && policy.dual(DualRolesAssign) {
			msg = "开了双人批准：建账号时不能直接给管理角色。先建账号，再在用户列表里给他分配角色，由另一位管理员批准后生效"
		}
		if msg != "" {
			writeErr(w, http.StatusForbidden, msg)
			return
		}
	}
	if req.AccountType == "" {
		req.AccountType = store.AccountHuman
	}
	if req.AccountType != store.AccountHuman && req.AccountType != store.AccountBot {
		writeErr(w, http.StatusBadRequest, "account_type 只能是 human 或 bot")
		return
	}
	if req.AccountType == store.AccountBot && (req.AuthSource != "" && req.AuthSource != store.AuthLocal || req.Password != "") {
		writeErr(w, http.StatusBadRequest, "机器人账号不能设置密码或 LDAP 登录")
		return
	}
	var hash string
	if req.AccountType == store.AccountHuman {
		switch req.AuthSource {
		case "", store.AuthLocal:
			req.AuthSource = store.AuthLocal
			h, err := HashPassword(req.Password)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			hash = h
		case store.AuthLDAP, store.AuthOIDC:
			if req.Password != "" {
				writeErr(w, http.StatusBadRequest, "LDAP / OIDC 账号不设本地密码")
				return
			}
		default:
			writeErr(w, http.StatusBadRequest, "auth_source 只能是 local、ldap 或 oidc")
			return
		}
	}
	// 新用户默认 0：管理员分配额度后才能调用模型。显式传 null 表示不限额。
	limit := int64(0)
	if req.MonthlyTokenLimit.Set {
		if req.MonthlyTokenLimit.Value != nil && *req.MonthlyTokenLimit.Value < 0 {
			writeErr(w, http.StatusBadRequest, "monthly_token_limit 不能为负数")
			return
		}
		if req.MonthlyTokenLimit.Value != nil {
			limit = *req.MonthlyTokenLimit.Value
		}
	}
	var initialDeptID int64
	if req.DepartmentID != nil && *req.DepartmentID > 0 {
		if req.AccountType == store.AccountBot {
			writeErr(w, http.StatusBadRequest, "机器人账号不支持分配部门任职")
			return
		}
		depts, err := s.store.OrganizationDepartments(r.Context())
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		found := false
		for _, d := range depts {
			if d.ID == *req.DepartmentID {
				initialDeptID = d.ID
				req.Department = d.Name
				found = true
				break
			}
		}
		if !found {
			writeErr(w, http.StatusBadRequest, "所选初始部门不存在或已归档")
			return
		}
	}
	u := &store.User{
		Username:          req.Username,
		DisplayName:       strings.TrimSpace(req.DisplayName),
		Department:        strings.TrimSpace(req.Department),
		Email:             strings.TrimSpace(req.Email),
		PasswordHash:      hash,
		MonthlyTokenLimit: &limit,
		AuthSource:        req.AuthSource,
		AccountType:       req.AccountType,
		OwnerID:           req.OwnerID,
	}
	if initialDeptID > 0 {
		// 先不走按名称模糊匹配，创建后直接写入精确 department_id 主岗
		u.Department = ""
	}
	if req.MonthlyTokenLimit.Set && req.MonthlyTokenLimit.Value == nil {
		u.MonthlyTokenLimit = nil
	}
	roleIDs = dedupe(roleIDs)
	policy := s.adminPolicy(r.Context())
	msg, grantsAdmin, err := s.roleChangeProblem(r.Context(), policy, currentUser(r).ID, 0, &rbac.Access{}, roleIDs)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if msg != "" {
		writeErr(w, http.StatusForbidden, msg)
		return
	}
	var change *store.ChangeRequest
	var pending func(int64) *store.ChangeRequest
	if grantsAdmin && policy.dual(DualRolesAssign) {
		pending = func(id int64) *store.ChangeRequest {
			change = newRolesChange(id, u.Username, currentUser(r).ID, roleIDs)
			return change
		}
	}
	if err := s.store.CreateUserWithRoles(r.Context(), u, roleIDs, pending); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "用户名已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	if initialDeptID > 0 {
		if err := s.store.SetAppointments(r.Context(), u.ID, []rbac.Appointment{{DepartmentID: initialDeptID, IsPrimary: true}}); err != nil {
			s.organizationError(w, r, err)
			return
		}
		u.Department = strings.TrimSpace(req.Department)
	}
	action := auditUserCreate
	if u.AccountType == store.AccountBot {
		action = "user.create_bot"
	}
	detail := map[string]any{"id": u.ID, "source": u.AuthSource, "owner_id": u.OwnerID}
	if change != nil {
		detail["change_request_id"] = change.ID
		s.audit(r, action, u.Username, detail)
		s.audit(r, "change_request.create", itoa64(change.ID), map[string]any{"kind": change.Kind, "title": change.Title})
		writeJSON(w, http.StatusAccepted, map[string]any{"user": u, "change_request": change})
		return
	}
	detail["roles"] = roleIDs
	s.audit(r, action, u.Username, detail)
	writeJSON(w, http.StatusCreated, u)
}

type updateUserReq struct {
	DisplayName *string `json:"display_name"`
	Department  *string `json:"department"`
	Disabled    *bool   `json:"disabled"`
	Password    *string `json:"password"`
	// 解除 OIDC 账号绑定的 sub：统一登录里重建了账号时用，下次登录重新绑定
	UnbindIdentity bool `json:"unbind_identity"`
}

func (s *Server) handleUpdateUser(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req updateUserReq
	if !readJSON(w, r, &req) {
		return
	}
	me := currentUser(r)
	if id == me.ID && req.Disabled != nil && *req.Disabled {
		writeErr(w, http.StatusBadRequest, "不能禁用自己")
		return
	}
	if id == me.ID && req.UnbindIdentity {
		writeErr(w, http.StatusBadRequest, "不能解除自己的身份绑定")
		return
	}
	target, err := s.store.UserAccess(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 不能动权限比自己大的人，否则禁用、重置密码或解除身份绑定就能变相夺权
	if (req.Disabled != nil || req.Password != nil || req.UnbindIdentity) && !outranks(currentAccess(r), target) {
		writeErr(w, http.StatusForbidden, "不能禁用、重置密码或解除权限比自己大的用户的身份绑定")
		return
	}
	p := store.UserPatch{DisplayName: req.DisplayName, Department: req.Department, Disabled: req.Disabled}
	if req.Password != nil {
		u, err := s.store.GetUser(r.Context(), id)
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "用户不存在")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if u.AccountType == store.AccountBot {
			writeErr(w, http.StatusBadRequest, "机器人账号不能设置密码")
			return
		}
		if u.AuthSource == store.AuthLDAP || u.AuthSource == store.AuthOIDC {
			writeErr(w, http.StatusBadRequest, "LDAP / OIDC 账号的密码由企业目录或统一登录管理，不能在这里重置")
			return
		}
		hash, err := HashPassword(*req.Password)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		p.PasswordHash = &hash
	}
	if req.UnbindIdentity {
		if u, err := s.store.GetUser(r.Context(), id); err != nil || u.AuthSource != store.AuthOIDC {
			writeErr(w, http.StatusBadRequest, "只有企业统一登录（OIDC）的账号有身份绑定可以解除")
			return
		}
		none := ""
		p.ExternalDN = &none
	}
	if err := s.store.UpdateUser(r.Context(), id, p); err != nil {
		if errors.Is(err, store.ErrLastSuperUser) {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "用户不存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	if req.UnbindIdentity {
		_ = s.store.DeleteUserIdentitiesByProvider(r.Context(), id, "oidc", "feishu")
	}
	if req.Disabled != nil && *req.Disabled {
		// 停用的员工按人存的连接凭据一起删掉（docs/plugins.md §7.6）
		s.purgeUserCredentials(r.Context(), id)
		// 离职/停用同时从所有资产的维护人里移除（资产归属与版本历史不受影响，
		// docs/design/2026-11-16-asset-ownership.md）；失败只记日志，不阻断停用
		if err := s.store.StripMaintainer(r.Context(), id); err != nil {
			s.log.Warn("移除维护人失败", "user_id", id, "err", err)
		}
		s.hub.notify()
	}
	u, err := s.store.GetUser(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	detail := map[string]any{"id": id}
	if req.Disabled != nil {
		detail["disabled"] = *req.Disabled
	}
	if req.Password != nil {
		detail["password_reset"] = true
	}
	if req.UnbindIdentity {
		detail["identity_unbound"] = true
	}
	if req.DisplayName != nil || req.Department != nil {
		detail["profile"] = true
	}
	s.audit(r, auditUserUpdate, u.Username, detail)
	s.hub.notify()
	writeJSON(w, http.StatusOK, u)
}

// ---- 代发 key（员工也可以在自己的「我的 API key」里自助创建）----

func (s *Server) handleListKeys(w http.ResponseWriter, r *http.Request) {
	keys, err := s.store.ListAPIKeys(r.Context(), 0)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"keys": nonNil(keys)})
}

type issueKeyReq struct {
	UserID    int64      `json:"user_id"`
	Name      string     `json:"name"`
	ExpiresAt *time.Time `json:"expires_at"`
}

const keyPrefix = "sk-ent-"

func (s *Server) handleIssueKey(w http.ResponseWriter, r *http.Request) {
	var req issueKeyReq
	if !readJSON(w, r, &req) {
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeErr(w, http.StatusBadRequest, "name 不能为空")
		return
	}
	if req.ExpiresAt != nil && !req.ExpiresAt.After(time.Now()) {
		writeErr(w, http.StatusBadRequest, "expires_at 必须是将来的时间")
		return
	}
	owner, err := s.store.GetUser(r.Context(), req.UserID)
	if notFound(err) {
		writeErr(w, http.StatusBadRequest, "user_id 对应的用户不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if owner.Disabled {
		writeErr(w, http.StatusBadRequest, "该用户已被禁用")
		return
	}

	plain := keyPrefix + secret.Token()
	k := &store.APIKey{
		UserID:    owner.ID,
		Username:  owner.Username,
		Name:      req.Name,
		Prefix:    plain[:len(keyPrefix)+6],
		ExpiresAt: req.ExpiresAt,
		CreatedBy: currentUser(r).ID,
	}
	if k.ExpiresAt != nil {
		t := k.ExpiresAt.UTC()
		k.ExpiresAt = &t
	}
	if err := s.store.CreateAPIKey(r.Context(), k, secret.Hash(plain)); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditKeyCreate, owner.Username, map[string]any{"id": k.ID, "name": k.Name, "prefix": k.Prefix, "self": false})
	// 明文只在这里返回一次
	writeJSON(w, http.StatusCreated, map[string]any{"key": plain, "api_key": k})
}

func (s *Server) handleRevokeKey(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	k, _ := s.store.GetAPIKey(r.Context(), id)
	if err := s.store.RevokeAPIKey(r.Context(), id); err != nil {
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "key 不存在或已吊销")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	if k != nil {
		s.audit(r, auditKeyRevoke, k.Username, map[string]any{"id": id, "name": k.Name, "prefix": k.Prefix, "self": false})
	}
	w.WriteHeader(http.StatusNoContent)
}

// nonNil 让空列表序列化成 [] 而不是 null。
func nonNil[T any](xs []T) []T {
	if xs == nil {
		return []T{}
	}
	return xs
}
