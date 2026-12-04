package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/access"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// SCIM 2.0（RFC 7643 / RFC 7644）企业入转调离自动同步接口。
// 供北森 / Moka / 用友 / 金蝶 HR、竹云 / 宁盾 / Authing / Okta / Entra ID 等上游系统直推：
// - 鉴权复用平台 Bearer 令牌或 API 客户端令牌（要求持有 users.manage 权限）；
// - 支持 Users CRUD + PatchOp（含 active=false 即刻停用、清除会话与连接凭据）；
// - 支持 Enterprise User 扩展属性（employeeNumber / department / costCenter）自动写入对应用户扩展字段。

const (
	scimContentType    = "application/scim+json"
	scimSchemaUser     = "urn:ietf:params:scim:schemas:core:2.0:User"
	scimSchemaEntUser  = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"
	scimSchemaList     = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
	scimSchemaError    = "urn:ietf:params:scim:api:messages:2.0:Error"
	scimSchemaPatchOp  = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
	scimSchemaGroup    = "urn:ietf:params:scim:schemas:core:2.0:Group"
	scimSchemaSPConfig = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"
)

func writeSCIM(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", scimContentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeSCIMErr(w http.ResponseWriter, status int, scimType, detail string) {
	body := map[string]any{
		"schemas": []string{scimSchemaError},
		"status":  strconv.Itoa(status),
		"detail":  detail,
	}
	if scimType != "" {
		body["scimType"] = scimType
	}
	writeSCIM(w, status, body)
}

// authenticateSCIM 使用标准 Bearer 令牌验证调用方是否具备 SCIM 同步权限：
// 要求令牌显式包含 config 范围（或处于管理模式）且归属账号持有 users.manage，
// 确保普通员工笔记本设备令牌（哪怕是管理员的日常设备）绝不能直接调用 SCIM 同步接口。
func (s *Server) authenticateSCIM(w http.ResponseWriter, r *http.Request) (*store.User, *rbac.Access, bool) {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || strings.TrimSpace(tok) == "" {
		writeSCIMErr(w, http.StatusUnauthorized, "", "缺少 Bearer 访问令牌")
		return nil, nil, false
	}
	p, err := s.resolveBearer(r.Context(), strings.TrimSpace(tok), clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
	if err != nil {
		if _, isBE := err.(bearerError); isBE {
			writeSCIMErr(w, http.StatusUnauthorized, "", "SCIM 令牌无效或已过期")
			return nil, nil, false
		}
		writeSCIMErr(w, http.StatusInternalServerError, "", "鉴权失败")
		return nil, nil, false
	}
	effAccess := p.Access
	if p.Scopes.Has(rbac.ScopeConfig) && p.Account != nil {
		effAccess = p.Account
	}
	if effAccess == nil || !effAccess.Has(rbac.UsersManage) {
		writeSCIMErr(w, http.StatusForbidden, "", "该令牌缺少 SCIM 同步权限（需带 config 范围且账号具备 users.manage）")
		return nil, nil, false
	}
	return p.User, effAccess, true
}

type scimEmail struct {
	Value   string `json:"value"`
	Primary bool   `json:"primary,omitempty"`
}

type scimName struct {
	Formatted string `json:"formatted,omitempty"`
}

type scimEnterpriseExt struct {
	EmployeeNumber string `json:"employeeNumber,omitempty"`
	Department     string `json:"department,omitempty"`
	CostCenter     string `json:"costCenter,omitempty"`
}

type scimUserResource struct {
	Schemas     []string           `json:"schemas"`
	ID          string             `json:"id,omitempty"`
	ExternalID  string             `json:"externalId,omitempty"`
	UserName    string             `json:"userName"`
	DisplayName string             `json:"displayName,omitempty"`
	Name        *scimName          `json:"name,omitempty"`
	Active      *bool              `json:"active,omitempty"`
	Emails      []scimEmail        `json:"emails,omitempty"`
	Enterprise  *scimEnterpriseExt `json:"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User,omitempty"`
	Meta        map[string]any     `json:"meta,omitempty"`
}

func (s *Server) toSCIMUser(ctx context.Context, u *store.User) scimUserResource {
	active := !u.Disabled
	extID := u.ExternalDN
	if idents, err := s.store.ListUserIdentities(ctx, u.ID); err == nil {
		for _, id := range idents {
			if id.Provider == "scim" {
				extID = id.ExternalID
				break
			}
		}
	}
	_, strFields, _ := s.userCustomFieldMap(ctx, u.ID)
	ent := &scimEnterpriseExt{
		Department:     u.Department,
		EmployeeNumber: strFields["employee_no"],
		CostCenter:     strFields["cost_center"],
	}
	res := scimUserResource{
		Schemas:     []string{scimSchemaUser, scimSchemaEntUser},
		ID:          strconv.FormatInt(u.ID, 10),
		ExternalID:  extID,
		UserName:    u.Username,
		DisplayName: displayOf(u),
		Name:        &scimName{Formatted: displayOf(u)},
		Active:      &active,
		Enterprise:  ent,
		Meta: map[string]any{
			"resourceType": "User",
			"created":      u.CreatedAt.UTC().Format("2006-01-02T15:04:05Z"),
		},
	}
	if u.Email != "" {
		res.Emails = []scimEmail{{Value: u.Email, Primary: true}}
	}
	return res
}

// syncSCIMCustomFields 把 SCIM Enterprise 扩展字段同步写入已定义的用户扩展字段（如 employee_no / cost_center）。
func (s *Server) syncSCIMCustomFields(ctx context.Context, userID int64, ent *scimEnterpriseExt) {
	if ent == nil {
		return
	}
	c, err := s.accessConfig(ctx)
	if err != nil {
		return
	}
	pairs := map[string]string{
		"employee_no": strings.TrimSpace(ent.EmployeeNumber),
		"cost_center": strings.TrimSpace(ent.CostCenter),
	}
	for k, v := range pairs {
		if v == "" {
			continue
		}
		f := c.Field(access.ObjectUser, k)
		if f == nil {
			continue
		}
		cleaned, msg := access.CleanValue(f, v)
		if msg == "" {
			_, _ = s.store.SetSyncedFieldValue(ctx, access.ObjectUser, userID, f.ID, cleaned, true)
		}
	}
}

// GET /scim/v2/ServiceProviderConfig
func (s *Server) handleSCIMConfig(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.authenticateSCIM(w, r); !ok {
		return
	}
	writeSCIM(w, http.StatusOK, map[string]any{
		"schemas":               []string{scimSchemaSPConfig},
		"patch":                 map[string]bool{"supported": true},
		"bulk":                  map[string]any{"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
		"filter":                map[string]any{"supported": true, "maxResults": 200},
		"changePassword":        map[string]bool{"supported": false},
		"sort":                  map[string]bool{"supported": false},
		"etag":                  map[string]bool{"supported": false},
		"authenticationSchemes": []map[string]any{{"type": "oauthbearertoken", "name": "Bearer Token", "description": "DSH Neigong Bearer / API Client Token with users.manage"}},
	})
}

var scimFilterRe = regexp.MustCompile(`(?i)^\s*(userName|externalId|emails\.value)\s+eq\s+"([^"]*)"\s*$`)

// GET /scim/v2/Users
func (s *Server) handleSCIMListUsers(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.authenticateSCIM(w, r); !ok {
		return
	}
	users, err := s.store.ListUsers(r.Context())
	if err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "查询用户失败")
		return
	}
	filter := strings.TrimSpace(r.URL.Query().Get("filter"))
	var matched []*store.User
	if filter != "" {
		m := scimFilterRe.FindStringSubmatch(filter)
		if m == nil {
			writeSCIMErr(w, http.StatusBadRequest, "invalidFilter", "目前支持 userName eq \"...\" / externalId eq \"...\" / emails.value eq \"...\"")
			return
		}
		attr, val := strings.ToLower(m[1]), m[2]
		if attr == "externalid" {
			if u, err := s.store.FindUserByExternalIdentity(r.Context(), "scim", "", val); err == nil && u != nil {
				matched = append(matched, u)
			}
		} else {
			for _, u := range users {
				if u.AccountType != store.AccountHuman {
					continue
				}
				if (attr == "username" && strings.EqualFold(u.Username, val)) ||
					(attr == "emails.value" && strings.EqualFold(u.Email, val)) {
					matched = append(matched, u)
				}
			}
		}
	} else {
		for _, u := range users {
			if u.AccountType == store.AccountHuman {
				matched = append(matched, u)
			}
		}
	}
	startIdx, _ := strconv.Atoi(r.URL.Query().Get("startIndex"))
	if startIdx < 1 {
		startIdx = 1
	}
	count, _ := strconv.Atoi(r.URL.Query().Get("count"))
	if count <= 0 || count > 200 {
		count = 100
	}
	total := len(matched)
	end := min(startIdx-1+count, total)
	resources := []scimUserResource{}
	if startIdx-1 < total {
		for _, u := range matched[startIdx-1 : end] {
			resources = append(resources, s.toSCIMUser(r.Context(), u))
		}
	}
	writeSCIM(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaList},
		"totalResults": total,
		"startIndex":   startIdx,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}

func scimPickEmail(emails []scimEmail) string {
	for _, e := range emails {
		if e.Primary && strings.TrimSpace(e.Value) != "" {
			return strings.TrimSpace(e.Value)
		}
	}
	if len(emails) > 0 {
		return strings.TrimSpace(emails[0].Value)
	}
	return ""
}

// scimAuthSource 推导 SCIM 建号时的登录来源：
// 支持可选查询参数 ?auth_source=ldap|oidc|local 显式指定；否则按平台当前启用的企业身份源自动判定（仅启 LDAP 则落 ldap，否则落 oidc）。
func (s *Server) scimAuthSource(r *http.Request) (string, bool) {
	if explicit := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("auth_source"))); explicit != "" {
		switch explicit {
		case store.AuthLDAP, store.AuthOIDC, store.AuthLocal:
			return explicit, true
		default:
			return "", false
		}
	}
	_, oidcOn := s.oidcEnabled(r.Context())
	ldapOn := s.ldapEnabled(r.Context())
	if ldapOn && !oidcOn {
		return store.AuthLDAP, true
	}
	return store.AuthOIDC, true
}

// POST /scim/v2/Users
func (s *Server) handleSCIMCreateUser(w http.ResponseWriter, r *http.Request) {
	actor, _, ok := s.authenticateSCIM(w, r)
	if !ok {
		return
	}
	authSource, okSource := s.scimAuthSource(r)
	if !okSource {
		writeSCIMErr(w, http.StatusBadRequest, "invalidValue", "auth_source 仅支持 oidc / ldap / local")
		return
	}
	var req scimUserResource
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeSCIMErr(w, http.StatusBadRequest, "invalidSyntax", "请求体不是合法 JSON")
		return
	}
	uname := oidcUsername(req.UserName)
	if uname == "" {
		writeSCIMErr(w, http.StatusBadRequest, "invalidValue", "userName 不合法")
		return
	}
	extID := strings.TrimSpace(req.ExternalID)
	if extID != "" {
		if existing, err := s.store.FindUserByExternalIdentity(r.Context(), "scim", "", extID); err == nil && existing != nil {
			writeSCIMErr(w, http.StatusConflict, "uniqueness", "externalId 已绑定其他用户")
			return
		}
	}
	display := strings.TrimSpace(req.DisplayName)
	if display == "" && req.Name != nil {
		display = strings.TrimSpace(req.Name.Formatted)
	}
	if display == "" {
		display = uname
	}
	dept := ""
	if req.Enterprise != nil {
		dept = strings.TrimSpace(req.Enterprise.Department)
	}
	email := scimPickEmail(req.Emails)
	disabled := req.Active != nil && !*req.Active
	zero := int64(0)
	u := &store.User{
		Username:          uname,
		DisplayName:       display,
		Department:        "",
		Email:             email,
		Disabled:          disabled,
		AuthSource:        authSource,
		ExternalDN:        extID,
		MonthlyTokenLimit: &zero,
	}
	if err := s.store.CreateUser(r.Context(), u); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeSCIMErr(w, http.StatusConflict, "uniqueness", "用户名已存在")
			return
		}
		writeSCIMErr(w, http.StatusInternalServerError, "", "创建用户失败")
		return
	}
	if dept != "" {
		if err := s.store.SyncUserPrimaryDepartment(r.Context(), u.ID, dept); err != nil {
			writeSCIMErr(w, http.StatusInternalServerError, "", "同步部门失败")
			return
		}
	}
	if member, err := s.store.GetRoleByCode(r.Context(), rbac.RoleMember); err == nil && member != nil {
		_ = s.store.SetUserRoles(r.Context(), u.ID, []int64{member.ID})
	}
	if extID != "" {
		_ = s.store.UpsertUserIdentity(r.Context(), &store.UserIdentity{
			UserID:     u.ID,
			Provider:   "scim",
			ExternalID: extID,
			Username:   u.Username,
			Email:      u.Email,
		})
	}
	s.syncSCIMCustomFields(r.Context(), u.ID, req.Enterprise)
	s.auditAs(r, actor, "scim.user_create", u.Username, map[string]any{"user_id": u.ID, "external_id": extID, "department": dept, "auth_source": authSource})
	s.hub.notify()
	created, err := s.store.GetUser(r.Context(), u.ID)
	if err != nil {
		created = u
	}
	writeSCIM(w, http.StatusCreated, s.toSCIMUser(r.Context(), created))
}

func (s *Server) loadSCIMUser(w http.ResponseWriter, r *http.Request) (*store.User, bool) {
	rawID := r.PathValue("id")
	uid, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || uid <= 0 {
		writeSCIMErr(w, http.StatusNotFound, "", "用户不存在")
		return nil, false
	}
	u, err := s.store.GetUser(r.Context(), uid)
	if notFound(err) {
		writeSCIMErr(w, http.StatusNotFound, "", "用户不存在")
		return nil, false
	}
	if err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "读取用户失败")
		return nil, false
	}
	return u, true
}

// GET /scim/v2/Users/{id}
func (s *Server) handleSCIMGetUser(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.authenticateSCIM(w, r); !ok {
		return
	}
	u, ok := s.loadSCIMUser(w, r)
	if !ok {
		return
	}
	writeSCIM(w, http.StatusOK, s.toSCIMUser(r.Context(), u))
}

// PUT /scim/v2/Users/{id}
func (s *Server) handleSCIMReplaceUser(w http.ResponseWriter, r *http.Request) {
	actor, actorAcc, ok := s.authenticateSCIM(w, r)
	if !ok {
		return
	}
	u, ok := s.loadSCIMUser(w, r)
	if !ok {
		return
	}
	targetAcc, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil || !outranks(actorAcc, targetAcc) {
		writeSCIMErr(w, http.StatusForbidden, "", "不能修改权限比当前令牌更高的用户")
		return
	}
	var req scimUserResource
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeSCIMErr(w, http.StatusBadRequest, "invalidSyntax", "请求体不是合法 JSON")
		return
	}
	patch := store.UserPatch{}
	if d := strings.TrimSpace(req.DisplayName); d != "" {
		patch.DisplayName = &d
	}
	if email := scimPickEmail(req.Emails); email != "" {
		patch.Email = &email
	}
	var syncDept string
	if req.Enterprise != nil && strings.TrimSpace(req.Enterprise.Department) != "" {
		syncDept = strings.TrimSpace(req.Enterprise.Department)
	}
	wasDisabled := u.Disabled
	if req.Active != nil {
		dis := !*req.Active
		patch.Disabled = &dis
	}
	if err := s.store.UpdateUser(r.Context(), u.ID, patch); err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "更新用户失败")
		return
	}
	if syncDept != "" {
		if err := s.store.SyncUserPrimaryDepartment(r.Context(), u.ID, syncDept); err != nil {
			writeSCIMErr(w, http.StatusInternalServerError, "", "同步部门失败")
			return
		}
	}
	if extID := strings.TrimSpace(req.ExternalID); extID != "" {
		if err := s.store.UpsertUserIdentity(r.Context(), &store.UserIdentity{
			UserID:     u.ID,
			Provider:   "scim",
			ExternalID: extID,
			Username:   u.Username,
			Email:      scimPickEmail(req.Emails),
		}); errors.Is(err, store.ErrDuplicate) {
			writeSCIMErr(w, http.StatusConflict, "uniqueness", "externalId 已绑定其他用户")
			return
		}
	}
	s.syncSCIMCustomFields(r.Context(), u.ID, req.Enterprise)
	if patch.Disabled != nil && *patch.Disabled && !wasDisabled {
		_ = s.store.DeleteUserSessions(r.Context(), u.ID)
		s.purgeUserCredentials(r.Context(), u.ID)
		s.auditAs(r, actor, "scim.user_disable", u.Username, map[string]any{"user_id": u.ID})
	} else {
		s.auditAs(r, actor, "scim.user_update", u.Username, map[string]any{"user_id": u.ID, "department": syncDept})
	}
	s.hub.notify()
	updated, _ := s.store.GetUser(r.Context(), u.ID)
	writeSCIM(w, http.StatusOK, s.toSCIMUser(r.Context(), updated))
}

// PATCH /scim/v2/Users/{id}（支持标准 SCIM PatchOp：active / displayName / emails / department / employeeNumber）
func (s *Server) handleSCIMPatchUser(w http.ResponseWriter, r *http.Request) {
	actor, actorAcc, ok := s.authenticateSCIM(w, r)
	if !ok {
		return
	}
	u, ok := s.loadSCIMUser(w, r)
	if !ok {
		return
	}
	targetAcc, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil || !outranks(actorAcc, targetAcc) {
		writeSCIMErr(w, http.StatusForbidden, "", "不能修改权限比当前令牌更高的用户")
		return
	}
	var req struct {
		Schemas    []string `json:"schemas"`
		Operations []struct {
			Op    string `json:"op"`
			Path  string `json:"path"`
			Value any    `json:"value"`
		} `json:"Operations"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeSCIMErr(w, http.StatusBadRequest, "invalidSyntax", "请求体不是合法 JSON")
		return
	}
	patch := store.UserPatch{}
	ent := &scimEnterpriseExt{}
	applyAttr := func(path string, val any) {
		lp := strings.ToLower(strings.TrimSpace(path))
		switch {
		case lp == "active":
			if b, ok := val.(bool); ok {
				dis := !b
				patch.Disabled = &dis
			}
		case lp == "displayname":
			if sv, ok := val.(string); ok {
				sv = strings.TrimSpace(sv)
				patch.DisplayName = &sv
			}
		case lp == "department" || strings.HasSuffix(lp, ":department"):
			if sv, ok := val.(string); ok {
				sv = strings.TrimSpace(sv)
				ent.Department = sv
			}
		case strings.HasSuffix(lp, "employeenumber"):
			if sv, ok := val.(string); ok {
				ent.EmployeeNumber = strings.TrimSpace(sv)
			}
		case strings.HasSuffix(lp, "costcenter"):
			if sv, ok := val.(string); ok {
				ent.CostCenter = strings.TrimSpace(sv)
			}
		case lp == "emails" || strings.HasPrefix(lp, "emails"):
			if sv, ok := val.(string); ok && strings.TrimSpace(sv) != "" {
				em := strings.TrimSpace(sv)
				patch.Email = &em
			}
		}
	}
	for _, op := range req.Operations {
		lop := strings.ToLower(strings.TrimSpace(op.Op))
		if lop != "replace" && lop != "add" {
			continue
		}
		if strings.TrimSpace(op.Path) == "" {
			if m, ok := op.Value.(map[string]any); ok {
				for k, v := range m {
					if nested, ok := v.(map[string]any); ok && strings.Contains(strings.ToLower(k), "enterprise") {
						for nk, nv := range nested {
							applyAttr(k+":"+nk, nv)
						}
					} else {
						applyAttr(k, v)
					}
				}
			}
			continue
		}
		applyAttr(op.Path, op.Value)
	}
	wasDisabled := u.Disabled
	if err := s.store.UpdateUser(r.Context(), u.ID, patch); err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "更新用户失败")
		return
	}
	if ent.Department != "" {
		if err := s.store.SyncUserPrimaryDepartment(r.Context(), u.ID, ent.Department); err != nil {
			writeSCIMErr(w, http.StatusInternalServerError, "", "同步部门失败")
			return
		}
	}
	s.syncSCIMCustomFields(r.Context(), u.ID, ent)
	if patch.Disabled != nil && *patch.Disabled && !wasDisabled {
		_ = s.store.DeleteUserSessions(r.Context(), u.ID)
		s.purgeUserCredentials(r.Context(), u.ID)
		s.auditAs(r, actor, "scim.user_disable", u.Username, map[string]any{"user_id": u.ID})
	} else {
		s.auditAs(r, actor, "scim.user_patch", u.Username, map[string]any{"user_id": u.ID})
	}
	s.hub.notify()
	updated, _ := s.store.GetUser(r.Context(), u.ID)
	writeSCIM(w, http.StatusOK, s.toSCIMUser(r.Context(), updated))
}

// DELETE /scim/v2/Users/{id}（安全离职：停用账号、吊销会话、清除个人连接凭据，保留审计留痕）
func (s *Server) handleSCIMDeleteUser(w http.ResponseWriter, r *http.Request) {
	actor, actorAcc, ok := s.authenticateSCIM(w, r)
	if !ok {
		return
	}
	u, ok := s.loadSCIMUser(w, r)
	if !ok {
		return
	}
	targetAcc, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil || !outranks(actorAcc, targetAcc) {
		writeSCIMErr(w, http.StatusForbidden, "", "不能停用权限比当前令牌更高的用户")
		return
	}
	yes := true
	if err := s.store.UpdateUser(r.Context(), u.ID, store.UserPatch{Disabled: &yes}); err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "停用用户失败")
		return
	}
	_ = s.store.DeleteUserSessions(r.Context(), u.ID)
	s.purgeUserCredentials(r.Context(), u.ID)
	s.auditAs(r, actor, "scim.user_disable", u.Username, map[string]any{"user_id": u.ID, "via": "delete"})
	s.hub.notify()
	w.WriteHeader(http.StatusNoContent)
}

// GET /scim/v2/Groups（将企业部门树以只读 SCIM Groups 暴露，便于上游 IDaaS 校验组织映射）
func (s *Server) handleSCIMListGroups(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.authenticateSCIM(w, r); !ok {
		return
	}
	depts, err := s.store.OrganizationDepartments(r.Context())
	if err != nil {
		writeSCIMErr(w, http.StatusInternalServerError, "", "查询部门失败")
		return
	}
	paths := store.DepartmentPaths(depts)
	resources := make([]map[string]any, 0, len(depts))
	for _, d := range depts {
		name := paths[d.ID]
		if name == "" {
			name = d.Name
		}
		resources = append(resources, map[string]any{
			"schemas":     []string{scimSchemaGroup},
			"id":          strconv.FormatInt(d.ID, 10),
			"displayName": name,
			"meta":        map[string]any{"resourceType": "Group"},
		})
	}
	writeSCIM(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaList},
		"totalResults": len(resources),
		"startIndex":   1,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}
