package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/access"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/extension"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 扩展字段和按字段的访问规则（docs/access-control.md §4～§5）。
//
// 字段与规则的定义、维护接口在这里；判断在各个出口上按规则执行。
// 值得一提的是用户这一侧：用户字段加部门、用户名、角色三个内置属性，登录信息里带着，
// 改了之后下一次请求就生效。

const (
	auditFieldCreate = "field.create"
	auditFieldUpdate = "field.update"
	auditFieldDelete = "field.delete"
	auditFieldValue  = "field.value"
	auditRuleCreate  = "access_rule.create"
	auditRuleUpdate  = "access_rule.update"
	auditRuleDelete  = "access_rule.delete"
)

// accessConfig 读当前的字段和规则。
func (s *Server) accessConfig(ctx context.Context) (*access.Config, error) {
	fields, err := s.store.ListFields(ctx)
	if err != nil {
		return nil, err
	}
	rules, err := s.store.ListAccessRules(ctx)
	if err != nil {
		return nil, err
	}
	return &access.Config{Fields: fields, Rules: rules}, nil
}

// valuesOf 把一个对象存着的字段值换成「键 → 值」。
func valuesOf(c *access.Config, object string, list []store.FieldValue) access.Values {
	byID := map[int64]string{}
	for _, f := range c.Fields {
		if f.Object == object {
			byID[f.ID] = f.Key
		}
	}
	out := access.Values{}
	for _, fv := range list {
		if k, ok := byID[fv.FieldID]; ok {
			out[k] = fv.Value
		}
	}
	return out
}

// userValues 是这个人在规则里用的属性：用户字段，加上部门、用户名、角色三个内置属性。
func (s *Server) userValues(ctx context.Context, c *access.Config, u *store.User, a *rbac.Access) (access.Values, error) {
	list, err := s.store.ObjectFieldValues(ctx, access.ObjectUser, u.ID)
	if err != nil {
		return nil, err
	}
	vals := valuesOf(c, access.ObjectUser, list)
	if u.Department != "" {
		vals[access.UserDepartment] = u.Department
	}
	vals[access.UserUsername] = u.Username
	if a != nil {
		vals[access.UserRoles] = append([]string{}, a.RoleCodes...)
	}
	return vals, nil
}

// ---- 管理接口：字段 ----

type fieldItem struct {
	access.Field
	// 有多少个对象填了值；被几条规则用到
	Values int      `json:"values"`
	Rules  []string `json:"rules"`
}

// GET /api/admin/fields：全部字段和规则。
func (s *Server) handleListFields(w http.ResponseWriter, r *http.Request) {
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items := make([]fieldItem, len(c.Fields))
	for i, f := range c.Fields {
		n, _ := s.store.CountFieldValues(r.Context(), f.ID)
		items[i] = fieldItem{Field: f, Values: n, Rules: rulesUsing(c, f)}
	}
	writeJSON(w, http.StatusOK, map[string]any{"fields": items, "rules": c.Rules, "builtins": access.UserBuiltins})
}

func rulesUsing(c *access.Config, f access.Field) []string {
	out := []string{}
	for _, r := range c.Rules {
		if (f.Object == access.ObjectDocument && r.DocField == f.Key) || (f.Object == access.ObjectUser && r.UserField == f.Key) {
			out = append(out, r.Name)
		}
	}
	return out
}

// POST /api/admin/fields
func (s *Server) handleCreateField(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	var f access.Field
	if !readJSON(w, r, &f) {
		return
	}
	f.ID, f.Source = 0, ""
	if msg := access.ValidateField(&f); msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	if strings.Contains(f.Key, ".") || strings.Contains(f.Key, "/") {
		writeErr(w, http.StatusBadRequest, "手工建的字段键里不能有 . 和 /（这是扩展带进来的字段用的）")
		return
	}
	if err := s.store.CreateField(r.Context(), &f, currentUser(r).ID); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "已经有同名的字段了")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditFieldCreate, f.Object+"."+f.Key, map[string]any{"type": f.Type, "access": f.Access})
	writeJSON(w, http.StatusCreated, f)
}

// PATCH /api/admin/fields/{id} {label, options, access}：类型和键定了不能改；被规则用到的字段不能关掉访问控制、不能删选项。
func (s *Server) handlePatchField(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	old, err := s.store.GetField(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "没有这个字段")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req struct {
		Label   *string   `json:"label"`
		Options *[]string `json:"options"`
		Access  *bool     `json:"access"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	f := *old
	if req.Label != nil {
		f.Label = *req.Label
	}
	if req.Options != nil {
		f.Options = *req.Options
	}
	if req.Access != nil {
		f.Access = *req.Access
	}
	if msg := access.ValidateField(&f); msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if used := rulesUsing(c, *old); len(used) > 0 {
		if !f.Access {
			writeErr(w, http.StatusConflict, "规则「"+strings.Join(used, "、")+"」用着这个字段，不能关掉访问控制；先停用或删掉这些规则")
			return
		}
		for _, o := range old.Options {
			if !slices.Contains(f.Options, o) {
				writeErr(w, http.StatusConflict, "规则用着这个字段，不能删掉选项「"+o+"」：删掉之后填了这个值的对象会突然变成谁都看不到或谁都看得到")
				return
			}
		}
		if old.Type == access.TypeLevel && !slices.Equal(old.Options, f.Options[:min(len(f.Options), len(old.Options))]) {
			writeErr(w, http.StatusConflict, "规则用着这个等级字段，调整已有等级的顺序要先用 dsh-neigong config plan 看影响范围，再通过配置变更提交")
			return
		}
	}
	if err := s.store.UpdateField(r.Context(), &f); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditFieldUpdate, f.Object+"."+f.Key, map[string]any{"options": f.Options, "access": f.Access})
	writeJSON(w, http.StatusOK, f)
}

// DELETE /api/admin/fields/{id}：被规则用到的字段不能删。
func (s *Server) handleDeleteField(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	f, err := s.store.GetField(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "没有这个字段")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if used := rulesUsing(c, *f); len(used) > 0 {
		writeErr(w, http.StatusConflict, "规则「"+strings.Join(used, "、")+"」用着这个字段，先删掉这些规则")
		return
	}
	if err := s.store.DeleteField(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditFieldDelete, f.Object+"."+f.Key, nil)
	w.WriteHeader(http.StatusNoContent)
}

// ---- 管理接口：规则 ----

// POST /api/admin/access-rules
func (s *Server) handleCreateRule(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	var req access.Rule
	if !readJSON(w, r, &req) {
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	req.ID = 0
	if msg := c.ValidateRule(&req); msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	if err := s.store.CreateAccessRule(r.Context(), &req, currentUser(r).ID); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "已经有同名的规则了")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRuleCreate, req.Name, map[string]any{"rule": req})
	s.hub.notify()
	writeJSON(w, http.StatusCreated, req)
}

// PUT /api/admin/access-rules/{id}
func (s *Server) handleUpdateRule(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if _, err := s.store.GetAccessRule(r.Context(), id); notFound(err) {
		writeErr(w, http.StatusNotFound, "没有这条规则")
		return
	} else if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req access.Rule
	if !readJSON(w, r, &req) {
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	req.ID = id
	if msg := c.ValidateRule(&req); msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	if err := s.store.UpdateAccessRule(r.Context(), &req); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "已经有同名的规则了")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRuleUpdate, req.Name, map[string]any{"rule": req})
	s.hub.notify()
	writeJSON(w, http.StatusOK, req)
}

// DELETE /api/admin/access-rules/{id}
func (s *Server) handleDeleteRule(w http.ResponseWriter, r *http.Request) {
	if !s.guardDual(w, r) {
		return
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	rule, err := s.store.GetAccessRule(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "没有这条规则")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if err := s.store.DeleteAccessRule(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditRuleDelete, rule.Name, nil)
	s.hub.notify()
	w.WriteHeader(http.StatusNoContent)
}

// ---- 字段值 ----

// objectFields 是一个对象的字段和值，给页面显示和编辑。
type objectFieldView struct {
	access.Field
	Value any `json:"value"`
	// 当前这个人能不能改
	Editable bool `json:"editable"`
}

func (s *Server) objectFieldViews(ctx context.Context, c *access.Config, object string, id int64, canEdit, canManage bool) ([]objectFieldView, error) {
	list, err := s.store.ObjectFieldValues(ctx, object, id)
	if err != nil {
		return nil, err
	}
	vals := valuesOf(c, object, list)
	out := []objectFieldView{}
	for _, f := range c.Fields {
		if f.Object != object {
			continue
		}
		out = append(out, objectFieldView{Field: f, Value: vals[f.Key], Editable: canManage || (canEdit && !f.Access)})
	}
	return out, nil
}

// fieldObject 解析对象与权限：用于访问控制的字段只有 fields.manage 能改。
func (s *Server) fieldObject(w http.ResponseWriter, r *http.Request) (object string, id int64, canEdit bool, ok bool) {
	object = r.PathValue("object")
	id, err := strconv.ParseInt(r.PathValue("oid"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "对象 id 不对")
		return "", 0, false, false
	}
	v := viewerOf(r)
	switch object {
	case access.ObjectUser:
		if !v.access.Has(rbac.UsersView, rbac.FieldsManage) && id != v.user.ID {
			writeErr(w, http.StatusNotFound, "用户不存在")
			return "", 0, false, false
		}
		if _, err := s.store.GetUser(r.Context(), id); err != nil {
			writeErr(w, http.StatusNotFound, "用户不存在")
			return "", 0, false, false
		}
		// 自己不能改自己的属性（docs/access-control.md §3.2「不能给自己授权」对字段同样适用）
		return object, id, v.access.Has(rbac.UsersManage) && id != v.user.ID, true
	}
	writeErr(w, http.StatusBadRequest, "对象只能是 user")
	return "", 0, false, false
}

// GET /api/fields/{object}/{oid}：一个对象的字段和值。
func (s *Server) handleObjectFields(w http.ResponseWriter, r *http.Request) {
	object, id, canEdit, ok := s.fieldObject(w, r)
	if !ok {
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	canManage := viewerOf(r).access.Has(rbac.FieldsManage) && !(object == access.ObjectUser && id == currentUser(r).ID && !s.selfGrantAllowed(r.Context()))
	views, err := s.objectFieldViews(r.Context(), c, object, id, canEdit, canManage)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"fields": views})
}

// PUT /api/fields/{object}/{oid} {values: {键: 值}}：改字段值。值为 null 表示清空。
func (s *Server) handleSetObjectFields(w http.ResponseWriter, r *http.Request) {
	object, id, canEdit, ok := s.fieldObject(w, r)
	if !ok {
		return
	}
	var req struct {
		Values map[string]any `json:"values"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	c, err := s.accessConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	v := viewerOf(r)
	canManage := v.access.Has(rbac.FieldsManage)
	if object == access.ObjectUser && id == v.user.ID && !s.selfGrantAllowed(r.Context()) {
		writeErr(w, http.StatusForbidden, "不能改自己的属性：请另一位管理员来改")
		return
	}
	type change struct {
		f *access.Field
		v any
	}
	var changes []change
	for key, raw := range req.Values {
		f := c.Field(object, key)
		if f == nil {
			writeErr(w, http.StatusBadRequest, "没有字段 "+key)
			return
		}
		if f.Access && !canManage {
			writeErr(w, http.StatusForbidden, "「"+f.Label+"」用于访问控制，只有有「管理字段和访问规则」权限的人能改")
			return
		}
		if !f.Access && !canEdit && !canManage {
			writeErr(w, http.StatusForbidden, "你不能改这个对象的字段")
			return
		}
		val, msg := access.CleanValue(f, raw)
		if msg != "" {
			writeErr(w, http.StatusBadRequest, msg)
			return
		}
		changes = append(changes, change{f, val})
	}
	for _, ch := range changes {
		if _, err := s.store.SetFieldValue(r.Context(), object, id, ch.f.ID, ch.v, true, v.user.ID); err != nil {
			s.internalErr(w, r, err)
			return
		}
		s.audit(r, auditFieldValue, fmt.Sprintf("%s:%d", object, id), map[string]any{"field": ch.f.Key, "value": ch.v, "access": ch.f.Access})
	}
	s.hub.notify()
	views, err := s.objectFieldViews(r.Context(), c, object, id, canEdit, canManage)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"fields": views})
}

// ---- explain / simulate（docs/agent-dev.md §5.2）----
//
// 知识库移除后没有「谁能看哪篇文档」可判，这两个接口改讲用户这一侧：
// 一个人在规则里会被看到的属性值，以及每条生效规则的用户侧字段有没有填。

type explainReq struct {
	// 用户名或 id
	User string `json:"user"`
	// 要试算的配置（还没应用的）；不给用当前的
	Config *access.Config `json:"config"`
}

type explainStep struct {
	Stage  string `json:"stage"`
	Result string `json:"result"`
	Reason string `json:"reason"`
}

// findUser 按用户名或 id 找人。
func (s *Server) findUser(ctx context.Context, who string) (*store.User, error) {
	if id, err := strconv.ParseInt(who, 10, 64); err == nil {
		return s.store.GetUser(ctx, id)
	}
	return s.store.GetUserByUsername(ctx, who)
}

// userSteps 列出这个人在每条生效规则用户侧的属性值；字段没填的标 warn。
func userSteps(c *access.Config, vals access.Values) []explainStep {
	out := []explainStep{}
	for _, r := range c.Rules {
		if !r.Enabled {
			continue
		}
		key := r.UserField
		reason := "内置属性 " + key + " = " + strings.Join(vals.Strings(key), "、")
		if f := c.Field(access.ObjectUser, key); f != nil {
			if _, filled := vals[key]; filled {
				reason = f.Label + "（" + key + "）= " + strings.Join(vals.Strings(key), "、")
			} else {
				reason = f.Label + "（" + key + "）没有填"
			}
		} else if _, filled := vals[key]; !filled {
			out = append(out, explainStep{Stage: "字段规则「" + r.Name + "」", Result: "warn", Reason: reason})
			continue
		}
		out = append(out, explainStep{Stage: "字段规则「" + r.Name + "」", Result: "ok", Reason: reason})
	}
	return out
}

// prepareConfig 检查一份试算用的配置：字段要合法，规则要对得上字段。字段的 id 按键对上现有的（值是按 id 存的）。
func (s *Server) prepareConfig(ctx context.Context, c *access.Config) (*access.Config, string) {
	if c == nil {
		return nil, ""
	}
	cur, err := s.store.ListFields(ctx)
	if err != nil {
		return nil, err.Error()
	}
	for i := range c.Fields {
		f := &c.Fields[i]
		if msg := access.ValidateField(f); msg != "" {
			return nil, "字段 " + f.Key + "：" + msg
		}
		f.ID = 0
		for _, old := range cur {
			if old.Object == f.Object && old.Key == f.Key {
				f.ID = old.ID
			}
		}
	}
	for i := range c.Rules {
		if msg := c.ValidateRule(&c.Rules[i]); msg != "" {
			return nil, "规则「" + c.Rules[i].Name + "」：" + msg
		}
	}
	return c, ""
}

// explainAccess 解释一个人的属性值：账号状态、每条生效规则的用户侧。
func (s *Server) explainAccess(ctx context.Context, c *access.Config, u *store.User) ([]explainStep, error) {
	if c == nil {
		var err error
		if c, err = s.accessConfig(ctx); err != nil {
			return nil, err
		}
	}
	a, err := s.store.UserAccess(ctx, u.ID)
	if err != nil {
		return nil, err
	}
	if u.Disabled {
		return []explainStep{{Stage: "账号", Result: "deny", Reason: "账号已停用"}}, nil
	}
	vals, err := s.userValues(ctx, c, u, a)
	if err != nil {
		return nil, err
	}
	steps := []explainStep{{Stage: "账号", Result: "ok", Reason: "账号启用中"}}
	attrs := []string{}
	for _, f := range c.Fields {
		if f.Object != access.ObjectUser {
			continue
		}
		if v := strings.Join(vals.Strings(f.Key), "、"); v != "" {
			attrs = append(attrs, f.Label+"="+v)
		}
	}
	for _, b := range access.UserBuiltins {
		attrs = append(attrs, b+"="+strings.Join(vals.Strings(b), "、"))
	}
	steps = append(steps, explainStep{Stage: "用户属性", Result: "ok", Reason: strings.Join(attrs, "；")})
	steps = append(steps, userSteps(c, vals)...)
	return steps, nil
}

// POST /api/admin/access/explain {user, config?}
func (s *Server) handleExplain(w http.ResponseWriter, r *http.Request) {
	var req explainReq
	if !readJSON(w, r, &req) {
		return
	}
	ctx := r.Context()
	c, msg := s.prepareConfig(ctx, req.Config)
	if msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	u, err := s.findUser(ctx, req.User)
	if err != nil {
		writeErr(w, http.StatusNotFound, "没有这个用户")
		return
	}
	steps, err := s.explainAccess(ctx, c, u)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": u.Username, "steps": steps})
}

// POST /api/admin/access/simulate {users: [...], config?}：一张「每个人的用户侧属性」的表。
func (s *Server) handleSimulate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Users  []string       `json:"users"`
		Config *access.Config `json:"config"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	ctx := r.Context()
	c, msg := s.prepareConfig(ctx, req.Config)
	if msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	if len(req.Users) == 0 || len(req.Users) > 50 {
		writeErr(w, http.StatusBadRequest, "users 要给 1～50 个用户名")
		return
	}
	rows := []map[string]any{}
	for _, who := range req.Users {
		u, err := s.findUser(ctx, who)
		if err != nil {
			rows = append(rows, map[string]any{"user": who, "error": "没有这个用户"})
			continue
		}
		steps, err := s.explainAccess(ctx, c, u)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		attrs := ""
		warn := ""
		for _, st := range steps {
			if st.Stage == "用户属性" {
				attrs = st.Reason
			}
			if st.Result == "warn" {
				warn = st.Reason
			}
		}
		rows = append(rows, map[string]any{"user": u.Username, "disabled": u.Disabled, "attrs": attrs, "warn": warn})
	}
	writeJSON(w, http.StatusOK, map[string]any{"rows": rows})
}

// ---- 扩展带进来的字段（docs/access-control.md §6.0）----

// extFieldKey 是扩展带进来的字段在 dsh-neigong 里的键：扩展 id + 键，不会和手工建的、别的扩展建的冲突。
func extFieldKey(extID, key string) string { return extID + "." + key }

// installExtFields 装扩展时建好它带的字段。已经有的不动（升级时管理员可能改过名字和选项）。返回新建的字段键。
func (s *Server) installExtFields(ctx context.Context, m *extension.Manifest, by int64) ([]string, error) {
	if len(m.Fields) == 0 {
		return nil, nil
	}
	existing, err := s.store.ListFields(ctx)
	if err != nil {
		return nil, err
	}
	var created []string
	for _, ef := range m.Fields {
		key := extFieldKey(m.ID, ef.Key)
		if slices.ContainsFunc(existing, func(f access.Field) bool { return f.Object == ef.Object && f.Key == key }) {
			continue
		}
		f := access.Field{Object: ef.Object, Key: key, Label: ef.Label.Any(), Type: ef.Type, Options: ef.Options, Access: ef.Access, Source: m.ID}
		if msg := access.ValidateField(&f); msg != "" {
			return created, fmt.Errorf("扩展的字段 %s：%s", ef.Key, msg)
		}
		if err := s.store.CreateField(ctx, &f, by); err != nil && !errors.Is(err, store.ErrDuplicate) {
			return created, err
		}
		created = append(created, key)
	}
	return created, nil
}
