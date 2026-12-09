package api

import (
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/access"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// errNeedIdentityMapping 表示当前连接要求 Fail-Closed 外部账号映射，但该员工尚未绑定外部系统账号。
var errNeedIdentityMapping = errors.New("员工尚未映射该企业系统的外部账号")

// connDeptClaim 是 ee_jwt 中下发的结构化多部门任职声明（支持主岗 + 兼岗）。
type connDeptClaim struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path,omitempty"`
	IsPrimary bool   `json:"is_primary"`
	IsLead    bool   `json:"is_lead,omitempty"`
}

// resolvedConnIdentity 是针对某个连接与员工实时解析出的完整出向身份上下文。
type resolvedConnIdentity struct {
	ExtID              string
	ExtUsername        string
	ExtDeptID          string
	Mapped             bool
	PrimaryDept        string
	PrimaryDeptID      int64
	Departments        []connDeptClaim
	CustomFields       map[string]any
	CustomFieldStrings map[string]string
}

// validateIdentityMap 校验并规范化连接上的外部账号映射配置。
func validateIdentityMap(sp *assetSpec) string {
	im := sp.IdentityMap
	if im == nil {
		return ""
	}
	im.Mode = strings.ToLower(strings.TrimSpace(im.Mode))
	im.FieldKey = strings.TrimSpace(im.FieldKey)
	im.ImpersonateHeader = strings.TrimSpace(im.ImpersonateHeader)
	if im.Mode == "" {
		im.Mode = "none"
	}
	switch im.Mode {
	case "none", "explicit", "user_field", "email", "username":
	default:
		return "外部账号映射方式只能是 none / explicit / user_field / email / username"
	}
	if im.Mode == "user_field" && im.FieldKey == "" {
		return "按员工扩展字段映射外部账号时，必须填写字段键（field_key），例如 employee_no"
	}
	if im.Mode != "user_field" {
		im.FieldKey = ""
	}
	if im.ImpersonateHeader != "" {
		if !headerNameRe.MatchString(im.ImpersonateHeader) {
			return "代理切人请求头名字不对，例如 X-Redmine-Switch-User 或 Sudo"
		}
		canon := http.CanonicalHeaderKey(im.ImpersonateHeader)
		if canon == sp.Auth.headerOf() {
			return "共享凭据和代理切人请求头不能使用同一个头（" + canon + "）"
		}
		if sp.UserAuth != nil && canon == sp.UserAuth.headerOf() {
			return "员工身份请求头和代理切人请求头不能使用同一个头（" + canon + "）"
		}
		// 配置了切人头默认强制 Fail-Closed，并禁止 username 弱匹配（防同名离职/外包账号串号）
		if im.Mode == "username" {
			return "配置代理切人请求头时禁止使用 username 弱匹配（防同名串号），请改用 explicit 平台映射表、user_field 工号字段或 email"
		}
		im.RequireMapped = true
		if im.Mode == "none" {
			im.Mode = "explicit"
		}
	}
	if im.Mode == "none" && !im.RequireMapped && im.ImpersonateHeader == "" {
		sp.IdentityMap = nil
	}
	return ""
}

// needsPerUserConn 报告该连接是否必须按员工隔离上游会话与动态请求头（含 user_auth 或 Fail-Closed / 代理切人映射）。
func (sp *assetSpec) needsPerUserConn() bool {
	if sp == nil {
		return false
	}
	if sp.UserAuth != nil {
		return true
	}
	return sp.IdentityMap != nil && (sp.IdentityMap.RequireMapped || strings.TrimSpace(sp.IdentityMap.ImpersonateHeader) != "")
}

// connUserHeaders 统一拼装按人出向请求头（user_auth + Fail-Closed 外部账号校验 + 代理切人头），供 OpenAPI 与 MCP 共同复用。
func (s *Server) connUserHeaders(ctx context.Context, a *store.Asset, sp *assetSpec, v viewer, base string) (http.Header, *resolvedConnIdentity, error) {
	resolved, err := s.resolveConnIdentity(ctx, a, sp, v)
	if err != nil {
		return nil, nil, err
	}
	h, err := s.userAuthHeader(ctx, a, sp, v, base)
	if err != nil {
		return nil, nil, err
	}
	if sp != nil && sp.IdentityMap != nil && sp.IdentityMap.ImpersonateHeader != "" {
		if resolved == nil || strings.TrimSpace(resolved.ExtID) == "" {
			return nil, nil, errNeedIdentityMapping
		}
		h.Del(sp.IdentityMap.ImpersonateHeader)
		h.Set(sp.IdentityMap.ImpersonateHeader, resolved.ExtID)
	}
	return h, resolved, nil
}

// userCustomFieldMap 载入某个员工的全部扩展字段值（原始值用于 ee_jwt，字符串值用于模板变量）。
func (s *Server) userCustomFieldMap(ctx context.Context, userID int64) (map[string]any, map[string]string, error) {
	if s.store == nil || userID <= 0 {
		return nil, nil, nil
	}
	defs, err := s.store.ListFields(ctx)
	if err != nil {
		return nil, nil, err
	}
	keyByID := make(map[int64]string, len(defs))
	for _, f := range defs {
		if f.Object == access.ObjectUser {
			keyByID[f.ID] = f.Key
		}
	}
	if len(keyByID) == 0 {
		return map[string]any{}, map[string]string{}, nil
	}
	vals, err := s.store.ObjectFieldValues(ctx, access.ObjectUser, userID)
	if err != nil {
		return nil, nil, err
	}
	raw := make(map[string]any, len(vals))
	str := make(map[string]string, len(vals))
	for _, fv := range vals {
		k, ok := keyByID[fv.FieldID]
		if !ok || fv.Value == nil {
			continue
		}
		raw[k] = fv.Value
		str[k] = formatFieldTemplateValue(fv.Value)
	}
	return raw, str, nil
}

func formatFieldTemplateValue(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []string:
		return strings.Join(x, ",")
	case []any:
		parts := make([]string, 0, len(x))
		for _, it := range x {
			if s, ok := it.(string); ok && s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, ",")
	case float64:
		return strings.TrimSuffix(strings.TrimRight(fmt.Sprintf("%f", x), "0"), ".")
	case int64:
		return strconv.FormatInt(x, 10)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}

// resolveConnIdentity 解析当前员工对指定企业连接的出向外部账号、结构化主兼岗部门与自定义字段。
// 若连接启用了 Fail-Closed（require_mapped 或 impersonate_header）且无法映射出非空外部账号，直接返回 errNeedIdentityMapping。
func (s *Server) resolveConnIdentity(ctx context.Context, a *store.Asset, sp *assetSpec, v viewer) (*resolvedConnIdentity, error) {
	res := &resolvedConnIdentity{
		Departments:        []connDeptClaim{},
		CustomFields:       map[string]any{},
		CustomFieldStrings: map[string]string{},
	}
	if v.user == nil {
		return res, nil
	}
	res.PrimaryDept = v.user.Department

	// 1. 解析多级部门树中的主岗 / 兼岗精确名称与 ID（避免飞书多部门拼接串导致老 ERP 匹配失败）
	if s.store != nil && v.access != nil && len(v.access.Appointments) > 0 {
		depts, err := s.store.OrganizationDepartments(ctx)
		if err == nil {
			byID := make(map[int64]store.Department, len(depts))
			for _, d := range depts {
				byID[d.ID] = d
			}
			paths := store.DepartmentPaths(depts)
			for _, ap := range v.access.Appointments {
				d, ok := byID[ap.DepartmentID]
				if !ok {
					continue
				}
				res.Departments = append(res.Departments, connDeptClaim{
					ID:        d.ID,
					Name:      d.Name,
					Path:      paths[d.ID],
					IsPrimary: ap.IsPrimary,
					IsLead:    ap.IsLead,
				})
				if ap.IsPrimary {
					res.PrimaryDept = d.Name
					res.PrimaryDeptID = d.ID
				}
			}
			if res.PrimaryDeptID == 0 && len(res.Departments) > 0 {
				res.PrimaryDept = res.Departments[0].Name
				res.PrimaryDeptID = res.Departments[0].ID
			}
		}
	}

	// 2. 载入员工扩展字段（工号、成本中心、密级等）
	if rawFields, strFields, err := s.userCustomFieldMap(ctx, v.user.ID); err == nil {
		if rawFields != nil {
			res.CustomFields = rawFields
		}
		if strFields != nil {
			res.CustomFieldStrings = strFields
		}
	}

	// 3. 解析该连接对应的外部账号：平台显式映射表优先，其次按连接配置的 mode 推导
	if s.store != nil && a != nil && a.ID > 0 {
		if ci, err := s.store.GetConnectionIdentity(ctx, a.ID, v.user.ID); err == nil && ci != nil {
			res.ExtID = ci.ExternalUserID
			res.ExtUsername = ci.ExternalUsername
			res.ExtDeptID = ci.ExternalDeptID
			res.Mapped = ci.ExternalUserID != ""
		} else if err != nil && !errors.Is(err, store.ErrNotFound) {
			return nil, err
		}
	}
	if !res.Mapped && sp != nil && sp.IdentityMap != nil {
		switch sp.IdentityMap.Mode {
		case "user_field":
			if val := strings.TrimSpace(res.CustomFieldStrings[sp.IdentityMap.FieldKey]); val != "" {
				res.ExtID = val
				res.Mapped = true
			}
		case "email":
			if val := strings.TrimSpace(v.user.Email); val != "" {
				res.ExtID = val
				res.Mapped = true
			}
		case "username":
			if val := strings.TrimSpace(v.user.Username); val != "" {
				res.ExtID = val
				res.Mapped = true
			}
		}
	}

	// 4. Fail-Closed 门禁：要求强映射或配置切人头时，缺映射直接阻断
	if sp != nil && sp.IdentityMap != nil && (sp.IdentityMap.RequireMapped || sp.IdentityMap.ImpersonateHeader != "") {
		if strings.TrimSpace(res.ExtID) == "" {
			return nil, errNeedIdentityMapping
		}
	}
	return res, nil
}

// resolveUserVars 把解析出的完整员工上下文转为模板变量 map，供 body_lock / query_lock / 动态签名使用。
func (s *Server) resolveUserVars(ctx context.Context, a *store.Asset, sp *assetSpec, v viewer) (map[string]string, *resolvedConnIdentity, error) {
	resolved, err := s.resolveConnIdentity(ctx, a, sp, v)
	if err != nil {
		return nil, nil, err
	}
	uv := userVars(v)
	if resolved != nil {
		if resolved.PrimaryDept != "" {
			uv["primary_dept"] = resolved.PrimaryDept
		}
		if resolved.PrimaryDeptID > 0 {
			uv["primary_dept_id"] = strconv.FormatInt(resolved.PrimaryDeptID, 10)
		}
		uv["ext_id"] = resolved.ExtID
		uv["ext_username"] = resolved.ExtUsername
		uv["ext_dept_id"] = resolved.ExtDeptID
		for k, val := range resolved.CustomFieldStrings {
			uv["field."+k] = val
		}
	}
	return uv, resolved, nil
}

// ---- 管理接口：连接外部账号映射（user_connection_identities） ----

// GET /api/admin/connections/{id}/identities
func (s *Server) handleListConnIdentities(w http.ResponseWriter, r *http.Request) {
	a, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	items, err := s.store.ListConnectionIdentities(r.Context(), a.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

type connIdentityReq struct {
	ExternalUserID   string `json:"external_user_id"`
	ExternalUsername string `json:"external_username"`
	ExternalDeptID   string `json:"external_dept_id"`
}

// PUT /api/admin/connections/{id}/identities/{user}
func (s *Server) handlePutConnIdentity(w http.ResponseWriter, r *http.Request) {
	a, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	uid, err := strconv.ParseInt(r.PathValue("user"), 10, 64)
	if err != nil || uid <= 0 {
		writeErr(w, http.StatusBadRequest, "用户 id 不对")
		return
	}
	u, err := s.store.GetUser(r.Context(), uid)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "员工不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req connIdentityReq
	if !readJSON(w, r, &req) {
		return
	}
	req.ExternalUserID = strings.TrimSpace(req.ExternalUserID)
	if req.ExternalUserID == "" || len(req.ExternalUserID) > 191 || strings.ContainsAny(req.ExternalUserID, "\r\n") {
		writeErr(w, http.StatusBadRequest, "外部账号 ID 必填，最多 191 个字符且不能换行")
		return
	}
	by := currentUser(r).ID
	item := store.ConnectionIdentity{
		AssetID:          a.ID,
		UserID:           u.ID,
		ExternalUserID:   req.ExternalUserID,
		ExternalUsername: strings.TrimSpace(req.ExternalUsername),
		ExternalDeptID:   strings.TrimSpace(req.ExternalDeptID),
		Source:           "manual",
		UpdatedBy:        &by,
	}
	if err := s.store.UpsertConnectionIdentity(r.Context(), item); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "该外部账号 ID 在当前连接下已绑定给其他员工，禁止多人共用同一外部账号")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.dropUserConnClient(a.ID, u.ID)
	s.audit(r, "connection.identity_set", a.Slug, map[string]any{
		"user_id":          u.ID,
		"username":         u.Username,
		"external_user_id": item.ExternalUserID,
		"external_dept_id": item.ExternalDeptID,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type bulkConnIdentityRow struct {
	UserID           int64  `json:"user_id,omitempty"`
	Username         string `json:"username,omitempty"`
	Email            string `json:"email,omitempty"`
	ExternalUserID   string `json:"external_user_id"`
	ExternalUsername string `json:"external_username,omitempty"`
	ExternalDeptID   string `json:"external_dept_id,omitempty"`
}

// POST /api/admin/connections/{id}/identities/bulk
// 支持 JSON 数组 items 或 CSV 文本 csv（列：username,external_user_id[,external_username[,external_dept_id]]）批量导入。
func (s *Server) handleBulkConnIdentities(w http.ResponseWriter, r *http.Request) {
	a, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	var req struct {
		Items []bulkConnIdentityRow `json:"items"`
		CSV   string                `json:"csv"`
	}
	if !readJSONLimit(w, r, &req, 2<<20) {
		return
	}
	rows := req.Items
	if strings.TrimSpace(req.CSV) != "" {
		parsed, err := parseBulkIdentityCSV(req.CSV)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "CSV 解析失败："+err.Error())
			return
		}
		rows = append(rows, parsed...)
	}
	if len(rows) == 0 {
		writeErr(w, http.StatusBadRequest, "请提供要导入的外部账号映射记录（items 或 csv）")
		return
	}
	if len(rows) > 5000 {
		writeErr(w, http.StatusBadRequest, "单次最多导入 5000 条映射记录")
		return
	}
	users, err := s.store.ListUsers(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	byID := make(map[int64]*store.User, len(users))
	byName := make(map[string]*store.User, len(users))
	byEmail := make(map[string]*store.User, len(users))
	for _, u := range users {
		byID[u.ID] = u
		byName[strings.ToLower(u.Username)] = u
		if u.Email != "" {
			byEmail[strings.ToLower(u.Email)] = u
		}
	}
	by := currentUser(r).ID
	upserted := 0
	var errs []string
	for idx, row := range rows {
		var u *store.User
		switch {
		case row.UserID > 0:
			u = byID[row.UserID]
		case strings.TrimSpace(row.Username) != "":
			u = byName[strings.ToLower(strings.TrimSpace(row.Username))]
		case strings.TrimSpace(row.Email) != "":
			u = byEmail[strings.ToLower(strings.TrimSpace(row.Email))]
		}
		if u == nil {
			errs = append(errs, fmt.Sprintf("第 %d 行：找不到员工（%s%s）", idx+1, row.Username, row.Email))
			continue
		}
		extID := strings.TrimSpace(row.ExternalUserID)
		if extID == "" || len(extID) > 191 || strings.ContainsAny(extID, "\r\n") {
			errs = append(errs, fmt.Sprintf("第 %d 行（%s）：外部账号 ID 不合法", idx+1, u.Username))
			continue
		}
		item := store.ConnectionIdentity{
			AssetID:          a.ID,
			UserID:           u.ID,
			ExternalUserID:   extID,
			ExternalUsername: strings.TrimSpace(row.ExternalUsername),
			ExternalDeptID:   strings.TrimSpace(row.ExternalDeptID),
			Source:           "bulk",
			UpdatedBy:        &by,
		}
		if err := s.store.UpsertConnectionIdentity(r.Context(), item); err != nil {
			if errors.Is(err, store.ErrDuplicate) {
				errs = append(errs, fmt.Sprintf("第 %d 行（%s）：外部账号 %s 已被其他员工占用", idx+1, u.Username, extID))
			} else {
				errs = append(errs, fmt.Sprintf("第 %d 行（%s）：%v", idx+1, u.Username, err))
			}
			continue
		}
		s.dropUserConnClient(a.ID, u.ID)
		upserted++
	}
	s.audit(r, "connection.identity_bulk", a.Slug, map[string]any{"upserted": upserted, "failed": len(errs)})
	writeJSON(w, http.StatusOK, map[string]any{"upserted": upserted, "errors": errs})
}

func parseBulkIdentityCSV(raw string) ([]bulkConnIdentityRow, error) {
	rd := csv.NewReader(strings.NewReader(raw))
	rd.FieldsPerRecord = -1
	rd.TrimLeadingSpace = true
	records, err := rd.ReadAll()
	if err != nil {
		return nil, err
	}
	var out []bulkConnIdentityRow
	for i, rec := range records {
		if len(rec) < 2 {
			continue
		}
		c0, c1 := strings.TrimSpace(rec[0]), strings.TrimSpace(rec[1])
		if i == 0 && (strings.EqualFold(c0, "username") || strings.EqualFold(c0, "email") || c0 == "用户名") {
			continue
		}
		if c0 == "" && c1 == "" {
			continue
		}
		row := bulkConnIdentityRow{ExternalUserID: c1}
		if strings.Contains(c0, "@") {
			row.Email = c0
		} else {
			row.Username = c0
		}
		if len(rec) >= 3 {
			row.ExternalUsername = strings.TrimSpace(rec[2])
		}
		if len(rec) >= 4 {
			row.ExternalDeptID = strings.TrimSpace(rec[3])
		}
		out = append(out, row)
	}
	return out, nil
}

// DELETE /api/admin/connections/{id}/identities/{user}
func (s *Server) handleDeleteConnIdentity(w http.ResponseWriter, r *http.Request) {
	a, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	uid, err := strconv.ParseInt(r.PathValue("user"), 10, 64)
	if err != nil || uid <= 0 {
		writeErr(w, http.StatusBadRequest, "用户 id 不对")
		return
	}
	gone, err := s.store.DeleteConnectionIdentity(r.Context(), a.ID, uid)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !gone {
		writeErr(w, http.StatusNotFound, "该员工在此连接下没有外部账号映射")
		return
	}
	s.dropUserConnClient(a.ID, uid)
	s.audit(r, "connection.identity_delete", a.Slug, map[string]any{"user_id": uid})
	w.WriteHeader(http.StatusNoContent)
}

// ---- 管理接口：一人多外部身份源绑定（user_identities） ----

var allowedIdentityProviders = []string{"ldap", "oidc", "feishu", "dingtalk", "wecom", "scim"}

// GET /api/admin/users/{id}/identities
func (s *Server) handleListUserIdentities(w http.ResponseWriter, r *http.Request) {
	uid, ok := pathID(w, r)
	if !ok {
		return
	}
	if _, err := s.store.GetUser(r.Context(), uid); notFound(err) {
		writeErr(w, http.StatusNotFound, "用户不存在")
		return
	} else if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items, err := s.store.ListUserIdentities(r.Context(), uid)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"identities": items})
}

// POST /api/admin/users/{id}/identities
func (s *Server) handleAddUserIdentity(w http.ResponseWriter, r *http.Request) {
	uid, ok := pathID(w, r)
	if !ok {
		return
	}
	u, err := s.store.GetUser(r.Context(), uid)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "用户不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req struct {
		Provider   string `json:"provider"`
		Issuer     string `json:"issuer"`
		ExternalID string `json:"external_id"`
		Username   string `json:"username"`
		Email      string `json:"email"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Provider = strings.ToLower(strings.TrimSpace(req.Provider))
	req.Issuer = strings.TrimSpace(req.Issuer)
	req.ExternalID = strings.TrimSpace(req.ExternalID)
	if !slices.Contains(allowedIdentityProviders, req.Provider) {
		writeErr(w, http.StatusBadRequest, "身份源只能是 "+strings.Join(allowedIdentityProviders, " / "))
		return
	}
	if req.ExternalID == "" || len(req.ExternalID) > 255 {
		writeErr(w, http.StatusBadRequest, "外部身份标识（external_id）必填，最长 255 个字符")
		return
	}
	ident := &store.UserIdentity{
		UserID:     u.ID,
		Provider:   req.Provider,
		Issuer:     req.Issuer,
		ExternalID: req.ExternalID,
		Username:   strings.TrimSpace(req.Username),
		Email:      strings.TrimSpace(req.Email),
	}
	if err := s.store.UpsertUserIdentity(r.Context(), ident); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "该外部身份已绑定到其他账号")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, "user.identity_bind", u.Username, map[string]any{"provider": ident.Provider, "issuer": ident.Issuer, "external_id": ident.ExternalID})
	writeJSON(w, http.StatusCreated, ident)
}

// DELETE /api/admin/users/{id}/identities/{identId}
func (s *Server) handleDeleteUserIdentity(w http.ResponseWriter, r *http.Request) {
	uid, ok := pathID(w, r)
	if !ok {
		return
	}
	identID, err := strconv.ParseInt(r.PathValue("identId"), 10, 64)
	if err != nil || identID <= 0 {
		writeErr(w, http.StatusBadRequest, "绑定记录 id 不对")
		return
	}
	gone, err := s.store.DeleteUserIdentity(r.Context(), uid, identID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !gone {
		writeErr(w, http.StatusNotFound, "绑定记录不存在")
		return
	}
	s.audit(r, "user.identity_unbind", itoa64(uid), map[string]any{"identity_id": identID})
	w.WriteHeader(http.StatusNoContent)
}

// ---- 管理接口：转岗权限残留复核与一键收权 ----

// GET /api/admin/users/{id}/transfer-audit
func (s *Server) handleUserTransferAudit(w http.ResponseWriter, r *http.Request) {
	uid, ok := pathID(w, r)
	if !ok {
		return
	}
	leftovers, err := s.store.ListTransferLeftovers(r.Context(), uid)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "用户不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, leftovers)
}

// POST /api/admin/users/{id}/transfer-cleanup
func (s *Server) handleUserTransferCleanup(w http.ResponseWriter, r *http.Request) {
	uid, ok := pathID(w, r)
	if !ok {
		return
	}
	target, err := s.store.UserAccess(r.Context(), uid)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "用户不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !outranks(currentAccess(r), target) {
		writeErr(w, http.StatusForbidden, "不能操作权限比自己大的用户")
		return
	}
	var req struct {
		AssetIDs           []int64 `json:"asset_ids"`
		CredentialAssetIDs []int64 `json:"credential_asset_ids"`
		IdentityAssetIDs   []int64 `json:"identity_asset_ids"`
		FeatureGrantIDs    []int64 `json:"feature_grant_ids"`
		All                bool    `json:"all"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	assetIDs := dedupe(req.AssetIDs)
	credIDs := dedupe(req.CredentialAssetIDs)
	identIDs := dedupe(req.IdentityAssetIDs)
	featIDs := dedupe(req.FeatureGrantIDs)
	if req.All {
		leftovers, err := s.store.ListTransferLeftovers(r.Context(), uid)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		for _, a := range leftovers.Assets {
			assetIDs = append(assetIDs, a.AssetID)
		}
		for _, c := range leftovers.Credentials {
			credIDs = append(credIDs, c.AssetID)
		}
		for _, id := range leftovers.Identities {
			identIDs = append(identIDs, id.AssetID)
		}
		for _, fg := range leftovers.Features {
			featIDs = append(featIDs, fg.GrantID)
		}
		assetIDs = dedupe(assetIDs)
		credIDs = dedupe(credIDs)
		identIDs = dedupe(identIDs)
		featIDs = dedupe(featIDs)
	}
	// 撤回跨部门单独放行资产需要 users.manage 或 plugins.manage；撤回个人连接凭据与外部账号映射需要 users.manage 或 connections.manage
	if len(assetIDs) > 0 && !currentAccess(r).Has(rbac.UsersManage, rbac.PluginsManage) {
		writeErr(w, http.StatusForbidden, "收回遗留资产放行需要「管理员工与部门」或「管理应用商城」权限")
		return
	}
	if (len(credIDs) > 0 || len(identIDs) > 0) && !currentAccess(r).Has(rbac.UsersManage, rbac.ConnectionsManage) {
		writeErr(w, http.StatusForbidden, "清理遗留连接凭据与外部账号映射需要「管理员工与部门」或「管理企业连接」权限")
		return
	}
	if len(featIDs) > 0 && !currentAccess(r).Has(rbac.UsersManage, rbac.RolesManage) {
		writeErr(w, http.StatusForbidden, "清理遗留个人功能授权需要「管理员工与部门」或「管理角色与权限」权限")
		return
	}
	revAssets, revCreds, revIdents, err := s.store.RevokeTransferLeftovers(r.Context(), uid, assetIDs, credIDs, identIDs)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	revFeatures := 0
	for _, gid := range featIDs {
		g, gerr := s.store.GetFeatureGrant(r.Context(), gid)
		if gerr == nil && g.TargetType == "user" && g.TargetID == uid {
			if rerr := s.store.RevokeFeatureGrant(r.Context(), gid, currentUser(r).ID); rerr == nil {
				revFeatures++
			}
		}
	}
	for _, cid := range dedupe(append(append([]int64{}, credIDs...), identIDs...)) {
		s.dropUserConnClient(cid, uid)
	}
	s.audit(r, "user.transfer_cleanup", s.usernameByID(r.Context(), uid), map[string]any{
		"user_id":              uid,
		"revoked_assets":       revAssets,
		"revoked_credentials":  revCreds,
		"revoked_identities":   revIdents,
		"revoked_features":     revFeatures,
		"asset_ids":            assetIDs,
		"credential_asset_ids": credIDs,
		"identity_asset_ids":   identIDs,
		"feature_grant_ids":    featIDs,
	})
	if revFeatures > 0 {
		s.hub.notifyUsers(uid)
	} else {
		s.hub.notify()
	}
	leftovers, _ := s.store.ListTransferLeftovers(r.Context(), uid)
	writeJSON(w, http.StatusOK, map[string]any{
		"revoked_assets":      revAssets,
		"revoked_credentials": revCreds,
		"revoked_identities":  revIdents,
		"revoked_features":    revFeatures,
		"remaining":           leftovers,
	})
}
