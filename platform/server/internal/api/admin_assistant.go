package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	adminAssistantSettingKey   = "admin_assistant"
	adminAssistantConfirmTTL   = 10 * time.Minute
	adminAssistantFileTTL      = 30 * time.Minute
	adminAssistantMaxRounds    = 6
	adminAssistantHistoryLimit = 40
	adminAssistantMaxMessage   = 16000
	adminAssistantDefaultDays  = 90
)

type assistantFileKey struct {
	userID    int64
	sessionID int64
}

type stagedAppFile struct {
	raw       json.RawMessage
	fileName  string
	title     string
	slug      string
	summary   string
	expiresAt time.Time
}

type assistantFileCache struct {
	mu    sync.Mutex
	items map[assistantFileKey]stagedAppFile
}

func (c *assistantFileCache) put(userID, sessionID int64, item stagedAppFile) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = map[assistantFileKey]stagedAppFile{}
	}
	now := time.Now()
	for k, v := range c.items {
		if now.After(v.expiresAt) {
			delete(c.items, k)
		}
	}
	item.expiresAt = now.Add(adminAssistantFileTTL)
	c.items[assistantFileKey{userID: userID, sessionID: sessionID}] = item
}

func (c *assistantFileCache) get(userID, sessionID int64) (stagedAppFile, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		return stagedAppFile{}, false
	}
	item, ok := c.items[assistantFileKey{userID: userID, sessionID: sessionID}]
	if !ok || time.Now().After(item.expiresAt) {
		delete(c.items, assistantFileKey{userID: userID, sessionID: sessionID})
		return stagedAppFile{}, false
	}
	return item, true
}

func summarizeAppFile(raw json.RawMessage, fileName string) (stagedAppFile, string) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return stagedAppFile{}, "应用文件内容为空"
	}
	var parsed map[string]any
	if err := json.Unmarshal(trimmed, &parsed); err != nil || parsed == nil {
		return stagedAppFile{}, "应用文件不是合法的 JSON 对象"
	}
	var f appFile
	if err := json.Unmarshal(trimmed, &f); err != nil || f.App.Spec == nil {
		return stagedAppFile{}, "应用文件缺少 app 或 spec 字段，请上传导出的应用 JSON 文件"
	}
	if f.Format != appFileFormat && f.Format != legacyAppFileFormat {
		return stagedAppFile{}, "不是 dsh-neigong 导出的应用文件"
	}
	if f.Version != 1 {
		return stagedAppFile{}, fmt.Sprintf("应用文件格式版本 %d 不支持", f.Version)
	}
	title := strings.TrimSpace(f.App.Spec.Title)
	slug := strings.TrimSpace(f.App.Slug)
	if title == "" {
		title = slug
	}
	if title == "" {
		title = "未命名应用"
	}
	parts := []string{}
	if len(f.Skills) > 0 {
		parts = append(parts, fmt.Sprintf("%d 个技能", len(f.Skills)))
	}
	if len(f.Connections) > 0 {
		parts = append(parts, fmt.Sprintf("%d 个连接", len(f.Connections)))
	}
	if len(f.Requires) > 0 {
		parts = append(parts, fmt.Sprintf("%d 个扩展依赖", len(f.Requires)))
	}
	if f.App.Spec.Workbench != nil {
		parts = append(parts, "含工作台")
	}
	if len(f.App.Spec.Tables) > 0 {
		parts = append(parts, fmt.Sprintf("%d 张数据表", len(f.App.Spec.Tables)))
	}
	label := clipRunes(strings.TrimSpace(fileName), 80)
	if label == "" {
		label = "app.json"
	}
	summary := fmt.Sprintf("标题「%s」", clipRunes(title, 64))
	if slug != "" {
		summary += fmt.Sprintf("，标识 %s", slug)
	}
	if len(parts) > 0 {
		summary += "，" + strings.Join(parts, "、")
	}
	cp := make(json.RawMessage, len(trimmed))
	copy(cp, trimmed)
	return stagedAppFile{
		raw:      cp,
		fileName: label,
		title:    title,
		slug:     slug,
		summary:  summary,
	}, ""
}

func extractAppFileSummaryFromAny(v any) (title, slug string, ok bool) {
	m, isMap := v.(map[string]any)
	if !isMap {
		return "", "", false
	}
	app, _ := m["app"].(map[string]any)
	if app == nil {
		return "", "", false
	}
	slug, _ = app["slug"].(string)
	if sp, _ := app["spec"].(map[string]any); sp != nil {
		title, _ = sp["title"].(string)
	}
	if strings.TrimSpace(title) == "" {
		title = slug
	}
	return strings.TrimSpace(title), strings.TrimSpace(slug), true
}

// sanitizeConfirmationForClient 在返回前端或审计回放时把确认单里的大 JSON 文件字段替换成紧凑摘要，
// 不修改数据库里带哈希校验的原始 args_json。
func sanitizeConfirmationForClient(c store.AdminChatConfirmation) store.AdminChatConfirmation {
	if len(c.ArgsJSON) == 0 || c.ToolName != "ent_hub" || c.Action != "import_app" {
		return c
	}
	var m map[string]any
	if err := json.Unmarshal(c.ArgsJSON, &m); err != nil {
		return c
	}
	if rawFile, exists := m["file"]; exists {
		if title, slug, ok := extractAppFileSummaryFromAny(rawFile); ok {
			label := title
			if slug != "" && slug != title {
				label = fmt.Sprintf("%s（%s）", title, slug)
			}
			m["file"] = label
		} else {
			m["file"] = "[应用导出文件]"
		}
		if b, err := json.Marshal(m); err == nil {
			c.ArgsJSON = b
		}
	}
	return c
}

func sanitizeConfirmationsForClient(list []store.AdminChatConfirmation) []store.AdminChatConfirmation {
	if len(list) == 0 {
		return list
	}
	out := make([]store.AdminChatConfirmation, len(list))
	for i, c := range list {
		out[i] = sanitizeConfirmationForClient(c)
	}
	return out
}

// adminAssistantConfig 保存在 settings 表的独立 admin_assistant 行（普通员工不可读）。
// 默认使用内置纯 API 引擎（零外部进程、零命令行工具），同时预留对接安全受控 dsh server 的配置位。
type adminAssistantConfig struct {
	Enabled            bool   `json:"enabled"`
	Engine             string `json:"engine"` // "builtin" | "dsh_server"
	Model              string `json:"model"`
	RetentionDays      int    `json:"retention_days"`
	DshServerURL       string `json:"dsh_server_url"`
	DshServerTokenEnc  []byte `json:"dsh_server_token_enc,omitempty"`
	DshServerTokenHint string `json:"dsh_server_token_hint,omitempty"`
}

func defaultAdminAssistantConfig() adminAssistantConfig {
	return adminAssistantConfig{
		Enabled:       true,
		Engine:        "builtin",
		RetentionDays: adminAssistantDefaultDays,
	}
}

func (s *Server) loadAdminAssistantConfig(ctx context.Context) (adminAssistantConfig, error) {
	cfg := defaultAdminAssistantConfig()
	_, err := s.store.GetSettingJSON(ctx, adminAssistantSettingKey, &cfg)
	if err != nil {
		return cfg, err
	}
	if cfg.Engine != "builtin" && cfg.Engine != "dsh_server" {
		cfg.Engine = "builtin"
	}
	if cfg.RetentionDays < 0 {
		cfg.RetentionDays = 0
	}
	if cfg.RetentionDays > 3650 {
		cfg.RetentionDays = 3650
	}
	return cfg, nil
}

// adminAssistantAllowedTools 白名单：仅开放纯 API 管理工具，绝不开放任何本地命令、文件系统或高危递归接口。
var adminAssistantAllowedTools = map[string]bool{
	"ent_users":             true,
	"ent_org":               true,
	"ent_invites":           true,
	"ent_roles":             true,
	"ent_models":            true,
	"ent_admin_tokens":      true,
	"ent_review":            true,
	"ent_hub":               true,
	"ent_hub_admin":         true,
	"ent_connections_admin": true,
	"ent_registry":          true,
	"ent_settings":          true,
	"ent_proactive":         true,
	"ent_audit":             true,
	"ent_stats":             true,
}

func adminAssistantPrincipal(u *store.User, a *rbac.Access) *Principal {
	return &Principal{
		User:   u,
		Access: a,
		Scopes: ScopeSet{
			rbac.ScopeAgent:  true,
			rbac.ScopeAdmin:  true,
			rbac.ScopeModels: true,
			rbac.ScopeHub:    true,
		},
		Client:    "admin-assistant",
		AdminLive: true,
		CanAdmin:  rbac.HasAdminPerms(a),
		Account:   a,
	}
}

type assistantToolMeta struct {
	Name        string                `json:"name"`
	Description string                `json:"description"`
	Actions     []assistantActionMeta `json:"actions"`
}

type assistantActionMeta struct {
	Action  string `json:"action"`
	Effect  string `json:"effect"`
	Summary string `json:"summary"`
}

// adminAssistantVisibleTools 按当前管理员实时 RBAC 权限过滤出纯 API 工具列表（彻底排除 Local 与非管理白名单工具）。
func (s *Server) adminAssistantVisibleTools(p *Principal) ([]*agentTool, map[string][]*agentAction) {
	var tools []*agentTool
	actionsByTool := map[string][]*agentAction{}
	for _, t := range s.agentTools {
		if !adminAssistantAllowedTools[t.name] {
			continue
		}
		var acts []*agentAction
		for _, a := range t.actions {
			if a.spec.Local {
				continue
			}
			// 公开演示站：管理后台 AI 助手保持只读查询与零预算体验，不向模型暴露任何写/高危工具
			if s.opts.DemoSite != nil && a.spec.Effect != effRead {
				continue
			}
			// 管理后台只导入和管理应用，不从零新建应用
			if t.name == "ent_hub" && a.spec.Action == "create" {
				continue
			}
			if !a.usable(p) {
				continue
			}
			acts = append(acts, a)
		}
		if len(acts) > 0 {
			tools = append(tools, t)
			actionsByTool[t.name] = acts
		}
	}
	return tools, actionsByTool
}

// openAIToolDefs 生成 OpenAI Function Calling 工具定义。
// 关键安全设计：绝不向模型暴露 confirm 参数——所有写/高危操作一律服务端挂起并由人工在前端点击确认。
func openAIToolDefs(tools []*agentTool, actionsByTool map[string][]*agentAction) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		acts := actionsByTool[t.name]
		if len(acts) == 0 {
			continue
		}
		var desc strings.Builder
		desc.WriteString(t.doc)
		desc.WriteString("\n用 action 选择操作：")
		names := make([]string, 0, len(acts))
		props := map[string]any{}
		for _, a := range acts {
			sp := a.spec
			names = append(names, sp.Action)
			var req, opt []string
			for _, pr := range sp.Params {
				if _, ok := props[pr.Name]; !ok {
					props[pr.Name] = paramSchema(pr)
				}
				// 对话里已附加应用文件时，import_check / import_app 的 file 由服务端自动注入，不强求模型重复输出
				if t.name == "ent_hub" && (sp.Action == "import_app" || sp.Action == "import_check") && pr.Name == "file" {
					opt = append(opt, pr.Name+"(若用户已附加应用文件则自动注入，无需重复传)")
					continue
				}
				if pr.Required {
					req = append(req, pr.Name)
				} else {
					opt = append(opt, pr.Name)
				}
			}
			tag := "只读"
			if sp.Effect == effWrite {
				tag = "写操作·需人工确认"
			} else if sp.Effect == effDanger {
				tag = "高危操作·需人工确认"
			}
			fmt.Fprintf(&desc, "\n- %s [%s]：%s", sp.Action, tag, sp.Summary)
			if len(req) > 0 {
				desc.WriteString("；必填 " + strings.Join(req, ","))
			}
			if len(opt) > 0 {
				desc.WriteString("；可选 " + strings.Join(opt, ","))
			}
		}
		props["action"] = map[string]any{"type": "string", "enum": names}
		out = append(out, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        t.name,
				"description": desc.String(),
				"parameters": map[string]any{
					"type":       "object",
					"properties": props,
					"required":   []string{"action"},
				},
			},
		})
	}
	return out
}

func (s *Server) resolveAssistantModel(ctx context.Context, cfg adminAssistantConfig, requested string) (string, []store.PublicModel, error) {
	models, err := s.store.PublicModels(ctx)
	if err != nil {
		return "", nil, err
	}
	hasModel := func(name string) bool {
		return name != "" && slices.ContainsFunc(models, func(m store.PublicModel) bool { return m.Name == name })
	}
	if hasModel(requested) {
		return requested, models, nil
	}
	if hasModel(cfg.Model) {
		return cfg.Model, models, nil
	}
	if appSet, err := s.appSettings(ctx); err == nil && hasModel(appSet.Connect.DefaultModel) {
		return appSet.Connect.DefaultModel, models, nil
	}
	if len(models) > 0 {
		return models[0].Name, models, nil
	}
	return "", models, nil
}

var lastAssistantPruneUnix atomic.Int64

func (s *Server) maybePruneAdminChats(ctx context.Context, retentionDays int) {
	if retentionDays <= 0 {
		return
	}
	nowUnix := time.Now().Unix()
	prev := lastAssistantPruneUnix.Load()
	if nowUnix-prev < 3600 {
		return
	}
	if !lastAssistantPruneUnix.CompareAndSwap(prev, nowUnix) {
		return
	}
	go func() {
		pctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := s.store.PruneAdminChatSessions(pctx, retentionDays); err != nil {
			s.log.Warn("清理过期管理助手会话失败", "err", err)
		}
	}()
}

// ---- 状态与配置（含预留受控 dsh server 绑定） ----

func (s *Server) handleAdminAssistantStatus(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.loadAdminAssistantConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	defaultModel, models, err := s.resolveAssistantModel(r.Context(), cfg, "")
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	p := adminAssistantPrincipal(currentUser(r), currentAccess(r))
	tools, actionsByTool := s.adminAssistantVisibleTools(p)
	toolMetas := make([]assistantToolMeta, 0, len(tools))
	for _, t := range tools {
		acts := make([]assistantActionMeta, 0, len(actionsByTool[t.name]))
		for _, a := range actionsByTool[t.name] {
			acts = append(acts, assistantActionMeta{
				Action:  a.spec.Action,
				Effect:  string(a.spec.Effect),
				Summary: a.spec.Summary,
			})
		}
		toolMetas = append(toolMetas, assistantToolMeta{
			Name:        t.name,
			Description: t.doc,
			Actions:     acts,
		})
	}
	avail := make([]map[string]string, 0, len(models))
	for _, m := range models {
		avail = append(avail, map[string]string{"id": m.Name, "display_name": m.DisplayName})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":               cfg.Enabled,
		"engine":                cfg.Engine,
		"configured_model":      cfg.Model,
		"default_model":         defaultModel,
		"retention_days":        cfg.RetentionDays,
		"dsh_server_url":        cfg.DshServerURL,
		"dsh_server_has_token":  len(cfg.DshServerTokenEnc) > 0,
		"dsh_server_token_hint": cfg.DshServerTokenHint,
		"can_configure":         currentAccess(r).Has(rbac.SettingsManage),
		"available_models":      avail,
		"tools":                 toolMetas,
	})
}

type adminAssistantConfigReq struct {
	Enabled             *bool   `json:"enabled"`
	Engine              *string `json:"engine"`
	Model               *string `json:"model"`
	RetentionDays       *int    `json:"retention_days"`
	DshServerURL        *string `json:"dsh_server_url"`
	DshServerToken      *string `json:"dsh_server_token"`
	ClearDshServerToken bool    `json:"clear_dsh_server_token"`
}

func (s *Server) handleAdminAssistantConfig(w http.ResponseWriter, r *http.Request) {
	var req adminAssistantConfigReq
	if !readJSON(w, r, &req) {
		return
	}
	cfg, err := s.loadAdminAssistantConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if req.Enabled != nil {
		cfg.Enabled = *req.Enabled
	}
	if req.Engine != nil {
		eng := strings.TrimSpace(*req.Engine)
		if eng != "builtin" && eng != "dsh_server" {
			writeErr(w, http.StatusBadRequest, "engine 只能是 builtin 或 dsh_server")
			return
		}
		cfg.Engine = eng
	}
	if req.Model != nil {
		cfg.Model = strings.TrimSpace(*req.Model)
	}
	if req.RetentionDays != nil {
		if *req.RetentionDays < 0 || *req.RetentionDays > 3650 {
			writeErr(w, http.StatusBadRequest, "retention_days 须在 0 到 3650 之间（0 表示不自动清理）")
			return
		}
		cfg.RetentionDays = *req.RetentionDays
	}
	if req.DshServerURL != nil {
		raw := strings.TrimSpace(*req.DshServerURL)
		if raw == "" {
			cfg.DshServerURL = ""
		} else {
			u, ok := validBaseURL(raw)
			if !ok {
				writeErr(w, http.StatusBadRequest, "dsh_server_url 必须是合法的 http(s) 地址")
				return
			}
			cfg.DshServerURL = u
		}
	}
	if req.ClearDshServerToken {
		cfg.DshServerTokenEnc = nil
		cfg.DshServerTokenHint = ""
	} else if req.DshServerToken != nil && strings.TrimSpace(*req.DshServerToken) != "" {
		tok := strings.TrimSpace(*req.DshServerToken)
		enc, err := s.box.Seal([]byte(tok))
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		cfg.DshServerTokenEnc = enc
		cfg.DshServerTokenHint = secret.Hint(tok)
	}
	if cfg.Engine == "dsh_server" && cfg.DshServerURL == "" {
		writeErr(w, http.StatusBadRequest, "启用外部受控 dsh server 引擎前，请先填写 dsh_server_url")
		return
	}
	if err := s.store.PutSettingJSON(r.Context(), adminAssistantSettingKey, cfg, currentUser(r).ID); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditSettingsUpdate, "admin_assistant", map[string]any{
		"enabled":        cfg.Enabled,
		"engine":         cfg.Engine,
		"model":          cfg.Model,
		"retention_days": cfg.RetentionDays,
		"dsh_server_url": cfg.DshServerURL,
	})
	s.handleAdminAssistantStatus(w, r)
}

func (s *Server) handleAdminAssistantDshTest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL   string `json:"dsh_server_url"`
		Token string `json:"dsh_server_token"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	cfg, err := s.loadAdminAssistantConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	target := strings.TrimSpace(req.URL)
	if target == "" {
		target = cfg.DshServerURL
	}
	base, ok := validBaseURL(target)
	if !ok {
		writeErr(w, http.StatusBadRequest, "请填写合法的 http(s) 地址")
		return
	}
	tok := strings.TrimSpace(req.Token)
	if tok == "" && len(cfg.DshServerTokenEnc) > 0 {
		if plain, err := s.box.Open(cfg.DshServerTokenEnc); err == nil {
			tok = string(plain)
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	probeURL := base + "/healthz"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "请求地址不合法")
		return
	}
	if tok != "" {
		httpReq.Header.Set("Authorization", "Bearer "+tok)
	}
	start := time.Now()
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         false,
			"latency_ms": time.Since(start).Milliseconds(),
			"message":    "连接失败：" + err.Error(),
		})
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         resp.StatusCode >= 200 && resp.StatusCode < 400,
		"status":     resp.StatusCode,
		"latency_ms": time.Since(start).Milliseconds(),
		"message":    fmt.Sprintf("HTTP %d", resp.StatusCode),
	})
}

// ---- 会话管理（强租户隔离：只能读写 currentUser 自己的会话） ----

func (s *Server) handleAdminAssistantListSessions(w http.ResponseWriter, r *http.Request) {
	sessions, err := s.store.ListAdminChatSessions(r.Context(), currentUser(r).ID, 50)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": sessions})
}

func (s *Server) handleAdminAssistantCreateSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title    string `json:"title"`
		Model    string `json:"model"`
		PagePath string `json:"page_path"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req)
	}
	title := clipRunes(strings.TrimSpace(req.Title), 80)
	pagePath := clipRunes(strings.TrimSpace(req.PagePath), 160)
	model := strings.TrimSpace(req.Model)
	if model == "" {
		if cfg, err := s.loadAdminAssistantConfig(r.Context()); err == nil {
			if resolved, _, err := s.resolveAssistantModel(r.Context(), cfg, ""); err == nil {
				model = resolved
			}
		}
	}
	sess, err := s.store.CreateAdminChatSession(r.Context(), currentUser(r).ID, title, model, pagePath)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditAssistant(r, auditAssistantSessionCreate, fmt.Sprintf("session:%d", sess.ID), map[string]any{
		"chat_session_id": sess.ID,
		"model":           sess.Model,
		"page_path":       sess.PagePath,
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"session":       sess,
		"messages":      []store.AdminChatMessage{},
		"confirmations": []store.AdminChatConfirmation{},
	})
}

func (s *Server) adminAssistantSessionPayload(ctx context.Context, userID, sessionID int64) (map[string]any, error) {
	sess, err := s.store.GetAdminChatSession(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	msgs, err := s.store.ListAdminChatMessages(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	confs, err := s.store.ListAdminChatConfirmations(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"session":       sess,
		"messages":      msgs,
		"confirmations": sanitizeConfirmationsForClient(confs),
	}, nil
}

func (s *Server) handleAdminAssistantGetSession(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	payload, err := s.adminAssistantSessionPayload(r.Context(), currentUser(r).ID, id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleAdminAssistantUpdateSession(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var req struct {
		Title    *string `json:"title"`
		Model    *string `json:"model"`
		PagePath *string `json:"page_path"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Title != nil {
		v := clipRunes(strings.TrimSpace(*req.Title), 80)
		req.Title = &v
	}
	if req.PagePath != nil {
		v := clipRunes(strings.TrimSpace(*req.PagePath), 160)
		req.PagePath = &v
	}
	sess, err := s.store.UpdateAdminChatSession(r.Context(), currentUser(r).ID, id, req.Title, req.Model, req.PagePath)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditAssistant(r, auditAssistantSessionUpdate, fmt.Sprintf("session:%d", sess.ID), map[string]any{
		"chat_session_id": sess.ID,
		"title":           sess.Title,
		"model":           sess.Model,
	})
	writeJSON(w, http.StatusOK, map[string]any{"session": sess})
}

func (s *Server) handleAdminAssistantDeleteSession(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	err := s.store.DeleteAdminChatSession(r.Context(), currentUser(r).ID, id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditAssistant(r, auditAssistantSessionDelete, fmt.Sprintf("session:%d", id), map[string]any{
		"chat_session_id":    id,
		"archived_for_audit": true,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- 对话执行与工具调用循环 ----

type demoClientIPKey struct{}

var ctxDemoClientIP = demoClientIPKey{}

func (s *Server) handleAdminAssistantSendMessage(w http.ResponseWriter, r *http.Request) {
	if s.opts.DemoSite != nil {
		r = r.WithContext(context.WithValue(r.Context(), ctxDemoClientIP, clientIP(r)))
	}
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	cfg, err := s.loadAdminAssistantConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !cfg.Enabled {
		writeErr(w, http.StatusForbidden, "管理员已在设置中关闭后台 AI 助手")
		return
	}
	var req struct {
		Content     string          `json:"content"`
		Model       string          `json:"model"`
		PagePath    string          `json:"page_path"`
		AppFile     json.RawMessage `json:"app_file"`
		AppFileName string          `json:"app_file_name"`
	}
	if !readJSONLimit(w, r, &req, 4<<20) {
		return
	}
	content := strings.TrimSpace(req.Content)
	hasAppFile := len(bytes.TrimSpace(req.AppFile)) > 0 && string(bytes.TrimSpace(req.AppFile)) != "null"
	var staged stagedAppFile
	if hasAppFile {
		var msg string
		staged, msg = summarizeAppFile(req.AppFile, req.AppFileName)
		if msg != "" {
			writeErr(w, http.StatusBadRequest, msg)
			return
		}
		if content == "" {
			content = "请帮我导入这个应用文件"
		}
	}
	if content == "" {
		writeErr(w, http.StatusBadRequest, "请输入消息内容")
		return
	}
	if len([]rune(content)) > adminAssistantMaxMessage {
		writeErr(w, http.StatusBadRequest, "单条消息过长，请精简后再发送")
		return
	}
	u := currentUser(r)
	a := currentAccess(r)
	sess, err := s.store.GetAdminChatSession(r.Context(), u.ID, id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if hasAppFile {
		s.assistantFiles.put(u.ID, sess.ID, staged)
	}
	chosenModel := strings.TrimSpace(req.Model)
	if chosenModel == "" {
		chosenModel = sess.Model
	}
	modelName, _, err := s.resolveAssistantModel(r.Context(), cfg, chosenModel)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if modelName == "" {
		writeErr(w, http.StatusBadRequest, "尚未接入可用的大模型，请先在「模型接入」中添加模型供应商并上架模型")
		return
	}
	pagePath := strings.TrimSpace(req.PagePath)
	if pagePath == "" {
		pagePath = sess.PagePath
	}
	var titlePtr, modelPtr, pagePtr *string
	if sess.Title == "" {
		baseTitle := content
		if hasAppFile && staged.title != "" && content == "请帮我导入这个应用文件" {
			baseTitle = "导入应用：" + staged.title
		}
		t := clipRunes(strings.ReplaceAll(baseTitle, "\n", " "), 36)
		titlePtr = &t
	}
	if modelName != sess.Model {
		modelPtr = &modelName
	}
	if pagePath != sess.PagePath {
		pagePtr = &pagePath
	}
	if titlePtr != nil || modelPtr != nil || pagePtr != nil {
		if updated, err := s.store.UpdateAdminChatSession(r.Context(), u.ID, sess.ID, titlePtr, modelPtr, pagePtr); err == nil {
			sess = updated
		}
	}

	storedContent := redactAssistantSecrets(content)
	if hasAppFile {
		storedContent += fmt.Sprintf("\n\n[已附加应用文件：%s（%s）]", staged.fileName, staged.summary)
	}

	// 保存用户消息（落库前做基础脱敏）
	userMsg := &store.AdminChatMessage{
		SessionID: sess.ID,
		Role:      "user",
		Content:   storedContent,
	}
	if err := s.store.AppendAdminChatMessage(r.Context(), userMsg); err != nil {
		s.internalErr(w, r, err)
		return
	}

	wantsStream := strings.Contains(r.Header.Get("Accept"), "text/event-stream") || r.URL.Query().Get("stream") == "1"
	var flusher http.Flusher
	if wantsStream {
		flusher, _ = w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
	}
	emitSSE := func(event string, data any) {
		if !wantsStream {
			return
		}
		b, err := json.Marshal(data)
		if err != nil {
			return
		}
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
		if flusher != nil {
			flusher.Flush()
		}
	}
	emitSSE("session", map[string]any{"session": sess})

	p := adminAssistantPrincipal(u, a)
	tools, actionsByTool := s.adminAssistantVisibleTools(p)
	toolDefs := openAIToolDefs(tools, actionsByTool)
	sysPrompt := buildAdminAssistantSystemPrompt(u, pagePath, tools, actionsByTool)

	// 多轮工具循环：只读工具自动执行并回喂；任意写/高危工具一律挂起为人工确认卡片，绝不自动执行。
	finalReply := ""
	readTools := []string{}
	queuedActions := []string{}
	aborted := false

	failResponse := func(status int, msg string) {
		if wantsStream {
			emitSSE("error", map[string]any{"error": msg})
			return
		}
		writeErr(w, status, msg)
	}

	var partialBuf strings.Builder
	makeDeltaHandler := func() func(string) {
		if !wantsStream {
			return nil
		}
		partialBuf.Reset()
		return func(chunk string) {
			if chunk == "" {
				return
			}
			partialBuf.WriteString(chunk)
			emitSSE("delta", map[string]any{"text": chunk})
		}
	}

	for round := 0; round < adminAssistantMaxRounds; round++ {
		history, err := s.store.ListAdminChatMessages(r.Context(), u.ID, sess.ID)
		if err != nil {
			failResponse(http.StatusInternalServerError, "读取会话历史失败")
			return
		}
		llmMsgs := buildLLMMessages(sysPrompt, history)
		resp, err := s.callAdminAssistantLLM(r.Context(), p, modelName, llmMsgs, toolDefs, makeDeltaHandler())
		if err != nil {
			if errors.Is(err, context.Canceled) || r.Context().Err() != nil {
				aborted = true
				if partial := redactAssistantSecrets(strings.TrimSpace(partialBuf.String())); partial != "" {
					finalReply = partial
					_ = s.store.AppendAdminChatMessage(context.WithoutCancel(r.Context()), &store.AdminChatMessage{
						SessionID: sess.ID,
						Role:      "assistant",
						Content:   partial,
					})
				}
				break
			}
			failResponse(http.StatusBadGateway, err.Error())
			return
		}
		if len(resp.ToolCalls) == 0 {
			reply := redactAssistantSecrets(strings.TrimSpace(resp.Content))
			if reply == "" {
				reply = "已处理完成。"
			}
			finalReply = reply
			if err := s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
				SessionID: sess.ID,
				Role:      "assistant",
				Content:   reply,
			}); err != nil {
				failResponse(http.StatusInternalServerError, "保存回复失败")
				return
			}
			break
		}

		// 若该轮模型在调工具前流式输出了过渡文本，重置前端当前流式草稿，把文本归属到本条工具调用消息
		if wantsStream && partialBuf.Len() > 0 {
			emitSSE("reset_draft", map[string]any{})
		}

		// 记录模型发起的工具调用
		if err := s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
			SessionID: sess.ID,
			Role:      "assistant",
			Content:   redactAssistantSecrets(strings.TrimSpace(resp.Content)),
			ToolCalls: resp.ToolCalls,
		}); err != nil {
			failResponse(http.StatusInternalServerError, "保存工具调用记录失败")
			return
		}

		queuedConfirmation := false
		for _, tc := range resp.ToolCalls {
			actionName := ""
			var parsedArgs map[string]any
			if json.Unmarshal([]byte(tc.Arguments), &parsedArgs) == nil {
				actionName, _ = parsedArgs["action"].(string)
			}
			actionLabel := tc.Name
			if actionName != "" {
				actionLabel = tc.Name + "." + actionName
			}
			emitSSE("tool_start", map[string]any{
				"id":     tc.ID,
				"name":   tc.Name,
				"action": actionName,
			})
			toolOut, isErr, createdConf := s.handleAdminAssistantToolCall(r, sess.ID, p, actionsByTool, tc)
			if createdConf != nil {
				queuedConfirmation = true
				queuedActions = append(queuedActions, actionLabel)
				sanitized := sanitizeConfirmationForClient(*createdConf)
				emitSSE("confirmation", map[string]any{
					"tool_call_id": tc.ID,
					"confirmation": &sanitized,
				})
			} else {
				readTools = append(readTools, actionLabel)
				emitSSE("tool_done", map[string]any{
					"id":       tc.ID,
					"name":     tc.Name,
					"action":   actionName,
					"is_error": isErr,
					"content":  redactAssistantSecrets(toolOut),
				})
			}
			if err := s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
				SessionID:  sess.ID,
				Role:       "tool",
				Content:    redactAssistantSecrets(toolOut),
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				IsError:    isErr,
			}); err != nil {
				failResponse(http.StatusInternalServerError, "保存工具返回结果失败")
				return
			}
		}

		// 一旦产生待确认卡片或已到最后一轮，禁用工具再做一次简洁汇总（真流式输出）
		if queuedConfirmation || round == adminAssistantMaxRounds-1 {
			history, err := s.store.ListAdminChatMessages(r.Context(), u.ID, sess.ID)
			if err != nil {
				failResponse(http.StatusInternalServerError, "读取会话历史失败")
				return
			}
			llmMsgs := buildLLMMessages(sysPrompt, history)
			finalResp, err := s.callAdminAssistantLLM(r.Context(), p, modelName, llmMsgs, nil, makeDeltaHandler())
			if err != nil && (errors.Is(err, context.Canceled) || r.Context().Err() != nil) {
				aborted = true
				if partial := redactAssistantSecrets(strings.TrimSpace(partialBuf.String())); partial != "" {
					finalReply = partial
					_ = s.store.AppendAdminChatMessage(context.WithoutCancel(r.Context()), &store.AdminChatMessage{
						SessionID: sess.ID,
						Role:      "assistant",
						Content:   partial,
					})
				}
				break
			}
			summaryText := ""
			if err == nil && strings.TrimSpace(finalResp.Content) != "" {
				summaryText = redactAssistantSecrets(strings.TrimSpace(finalResp.Content))
			} else if !queuedConfirmation {
				summaryText = "已整理完当前信息，如需继续操作请告诉我。"
			}
			if summaryText != "" {
				finalReply = summaryText
				if err := s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
					SessionID: sess.ID,
					Role:      "assistant",
					Content:   summaryText,
				}); err != nil {
					failResponse(http.StatusInternalServerError, "保存总结回复失败")
					return
				}
			}
			break
		}
	}

	// 每轮 AI 对话强制写入不可篡改审计日志，关联会话 ID、提问、回复与调用动作
	chatAuditDetail := map[string]any{
		"chat_session_id": sess.ID,
		"model":           modelName,
		"page_path":       pagePath,
		"prompt":          clipRunes(userMsg.Content, 300),
		"reply":           clipRunes(finalReply, 300),
	}
	if len(readTools) > 0 {
		chatAuditDetail["read_tools"] = readTools
	}
	if len(queuedActions) > 0 {
		chatAuditDetail["queued_confirmations"] = queuedActions
	}
	if aborted {
		chatAuditDetail["aborted"] = true
	}
	s.auditAssistant(r, auditAssistantChat, fmt.Sprintf("session:%d", sess.ID), chatAuditDetail)

	if aborted {
		return
	}
	payload, err := s.adminAssistantSessionPayload(r.Context(), u.ID, sess.ID)
	if err != nil {
		failResponse(http.StatusInternalServerError, "加载最终会话状态失败")
		return
	}
	if wantsStream {
		emitSSE("done", payload)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleAdminAssistantToolCall(
	r *http.Request,
	sessionID int64,
	p *Principal,
	actionsByTool map[string][]*agentAction,
	tc store.AdminChatToolCall,
) (result string, isError bool, createdConf *store.AdminChatConfirmation) {
	acts := actionsByTool[tc.Name]
	if len(acts) == 0 {
		return "工具不可用或当前账号没有权限调用：" + tc.Name, true, nil
	}
	args := map[string]any{}
	if strings.TrimSpace(tc.Arguments) != "" {
		if err := json.Unmarshal([]byte(tc.Arguments), &args); err != nil {
			return "工具参数不是合法的 JSON 对象：" + err.Error(), true, nil
		}
	}
	// 严禁模型伪造 confirm 字段
	delete(args, "confirm")
	actionName, _ := args["action"].(string)
	var act *agentAction
	for _, cand := range acts {
		if cand.spec.Action == actionName {
			act = cand
			break
		}
	}
	if act == nil {
		names := make([]string, 0, len(acts))
		for _, cand := range acts {
			names = append(names, cand.spec.Action)
		}
		return fmt.Sprintf("action 必须是 %s 之一", strings.Join(names, " / ")), true, nil
	}
	// 对话中已附加应用导出文件时，自动注入到 import_check / import_app 参数，避免模型复述大段 JSON
	if tc.Name == "ent_hub" && (actionName == "import_app" || actionName == "import_check") {
		if existing, ok := args["file"].(map[string]any); !ok || len(existing) == 0 {
			staged, found := s.assistantFiles.get(p.User.ID, sessionID)
			if !found {
				return "当前会话尚未附加应用导出文件（.json），请引导管理员点击输入框左下角的「附加应用文件」按钮上传文件，或在消息中提供导出 JSON 后再导入。", true, nil
			}
			var fileObj map[string]any
			if err := json.Unmarshal(staged.raw, &fileObj); err != nil || len(fileObj) == 0 {
				return "已附加的应用文件解析失败，请让管理员重新上传 .json 文件。", true, nil
			}
			args["file"] = fileObj
		}
	}
	if msg := checkArgs(act.spec, args); msg != "" {
		return fmt.Sprintf("%s.%s 参数不正确：%s", tc.Name, actionName, msg), true, nil
	}

	// 只读工具：直接进程内安全执行
	if act.spec.Effect == effRead {
		execReq := r.Clone(withAdminAssistant(r.Context(), p, act.spec.key(), sessionID, ""))
		raw := s.agentForward(execReq, p, act, args)
		text, isErr := extractMCPText(raw)
		return text, isErr, nil
	}

	// 演示站兜底：严禁通过管理助手排队任何写操作
	if s.opts.DemoSite != nil {
		return "当前体验环境暂不支持通过管理后台助手修改系统配置，如需完整读写能力请私有化部署。", true, nil
	}

	// 所有写操作与高危操作（effWrite & effDanger）：强制生成服务端确认卡片，绝不自动执行！
	preview := ""
	if act.spec.Preview != nil {
		var err error
		preview, err = act.spec.Preview(r.Context(), s, p, args)
		if err != nil {
			return err.Error(), true, nil
		}
	}
	if strings.TrimSpace(preview) == "" {
		preview = formatAssistantWritePreview(act.spec, args)
	}
	argsBytes, err := json.Marshal(args)
	if err != nil {
		return "参数序列化失败", true, nil
	}
	confID := "ac_" + secret.Token()[:16]
	conf := &store.AdminChatConfirmation{
		ID:         confID,
		SessionID:  sessionID,
		UserID:     p.User.ID,
		ToolCallID: tc.ID,
		ToolName:   tc.Name,
		Action:     actionName,
		Effect:     string(act.spec.Effect),
		Summary:    act.spec.Summary,
		Preview:    preview,
		ArgsJSON:   json.RawMessage(argsBytes),
		ArgsHash:   argsHash(tc.Name, args),
		Status:     "pending",
		ExpiresAt:  time.Now().UTC().Add(adminAssistantConfirmTTL),
	}
	if err := s.store.CreateAdminChatConfirmation(r.Context(), conf); err != nil {
		s.log.Error("保存管理助手确认单失败", "err", err)
		return "服务器内部错误：无法创建确认卡片", true, nil
	}
	s.auditAssistant(r, auditAssistantConfirmQueue, "conf:"+conf.ID, map[string]any{
		"chat_session_id": conf.SessionID,
		"confirmation_id": conf.ID,
		"tool":            act.spec.key(),
		"effect":          conf.Effect,
		"preview":         clipRunes(conf.Preview, 200),
	})
	out, _ := json.Marshal(map[string]any{
		"status":          "pending_confirmation",
		"confirmation_id": conf.ID,
		"effect":          conf.Effect,
		"summary":         conf.Summary,
		"preview":         conf.Preview,
		"expires_in":      int(adminAssistantConfirmTTL.Seconds()),
		"note":            "该操作尚未执行，已向管理员弹出确认卡片，必须由管理员本人点击确认按钮后才会执行。",
	})
	return string(out), false, conf
}

// ---- 管理员人工确认 / 拒绝写操作 ----

func (s *Server) handleAdminAssistantDecideConfirmation(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少确认单 id")
		return
	}
	var req struct {
		Approve bool `json:"approve"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Approve && s.opts.DemoSite != nil {
		writeErr(w, http.StatusForbidden, "演示站管理后台 AI 助手仅支持只读查询，暂不支持执行写操作")
		return
	}
	u := currentUser(r)
	a := currentAccess(r)

	if !req.Approve {
		conf, err := s.store.RejectAdminChatConfirmation(r.Context(), u.ID, id, "已取消执行")
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "确认单不存在、已处理或已过期")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		_ = s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
			SessionID: conf.SessionID,
			Role:      "assistant",
			Content:   fmt.Sprintf("已取消「%s」。如需调整参数，直接告诉我即可。", shortActionTitle(conf.ToolName, conf.Action, conf.Summary)),
		})
		s.auditAssistant(r, auditAssistantConfirmReject, "conf:"+conf.ID, map[string]any{
			"chat_session_id": conf.SessionID,
			"confirmation_id": conf.ID,
			"tool":            conf.ToolName + "." + conf.Action,
			"preview":         clipRunes(conf.Preview, 200),
		})
		payload, err := s.adminAssistantSessionPayload(r.Context(), u.ID, conf.SessionID)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		sanitized := sanitizeConfirmationForClient(*conf)
		payload["confirmation"] = &sanitized
		writeJSON(w, http.StatusOK, payload)
		return
	}

	// 原子抢占待确认单，防止并发双击导致重复写入
	conf, err := s.store.ClaimAdminChatConfirmation(r.Context(), u.ID, id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "确认单不存在、已处理或已过期")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}

	args := map[string]any{}
	if err := json.Unmarshal(conf.ArgsJSON, &args); err != nil {
		_ = s.store.FinishAdminChatConfirmation(r.Context(), conf.ID, "failed", "确认单参数解析失败")
		writeErr(w, http.StatusBadRequest, "确认单参数损坏")
		return
	}
	if argsHash(conf.ToolName, args) != conf.ArgsHash {
		_ = s.store.FinishAdminChatConfirmation(r.Context(), conf.ID, "failed", "参数完整性校验失败")
		writeErr(w, http.StatusBadRequest, "参数完整性校验失败")
		return
	}

	// 执行前按管理员当前最新 RBAC 权限二次校验（防止生成卡片后权限被收回）
	p := adminAssistantPrincipal(u, a)
	_, actionsByTool := s.adminAssistantVisibleTools(p)
	var act *agentAction
	for _, cand := range actionsByTool[conf.ToolName] {
		if cand.spec.Action == conf.Action {
			act = cand
			break
		}
	}
	if act == nil {
		_ = s.store.FinishAdminChatConfirmation(r.Context(), conf.ID, "failed", "当前账号已不具备执行该操作的权限")
		writeErr(w, http.StatusForbidden, "当前账号已不具备执行该操作的权限")
		return
	}
	if msg := checkArgs(act.spec, args); msg != "" {
		_ = s.store.FinishAdminChatConfirmation(r.Context(), conf.ID, "failed", msg)
		writeErr(w, http.StatusBadRequest, msg)
		return
	}

	execReq := r.Clone(withAdminAssistant(r.Context(), p, act.spec.key(), conf.SessionID, conf.ID))
	raw := s.agentForward(execReq, p, act, args)
	liveResult, isErr := extractMCPText(raw)
	storedResult := redactAssistantResult(conf.ToolName, conf.Action, liveResult)
	humanSummary := formatAssistantExecutionSummary(conf.ToolName, conf.Action, conf.Summary, storedResult, isErr)
	finalStatus := "approved"
	if isErr {
		finalStatus = "failed"
	}
	if err := s.store.FinishAdminChatConfirmation(r.Context(), conf.ID, finalStatus, humanSummary); err != nil {
		s.internalErr(w, r, err)
		return
	}
	_ = s.store.AppendAdminChatMessage(r.Context(), &store.AdminChatMessage{
		SessionID: conf.SessionID,
		Role:      "assistant",
		Content:   humanSummary,
		IsError:   isErr,
	})
	s.auditAssistant(r, auditAssistantConfirmApprove, "conf:"+conf.ID, map[string]any{
		"chat_session_id": conf.SessionID,
		"confirmation_id": conf.ID,
		"tool":            act.spec.key(),
		"preview":         clipRunes(conf.Preview, 200),
		"ok":              !isErr,
	})

	payload, err := s.adminAssistantSessionPayload(r.Context(), u.ID, conf.SessionID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if updated, err := s.store.GetAdminChatConfirmation(r.Context(), u.ID, conf.ID); err == nil {
		sanitized := sanitizeConfirmationForClient(*updated)
		payload["confirmation"] = &sanitized
	}
	// live_result 仅在本次确认响应返回一次（例如一次性邀请码明文），不落库也不回灌给模型
	payload["live_result"] = liveResult
	writeJSON(w, http.StatusOK, payload)
}

// ---- LLM 调用与辅助函数 ----

type assistantLLMResponse struct {
	Content          string
	ToolCalls        []store.AdminChatToolCall
	PromptTokens     int
	CompletionTokens int
	CostFen          float64
}

func (s *Server) callAdminAssistantLLM(
	ctx context.Context,
	p *Principal,
	model string,
	messages []map[string]any,
	tools []map[string]any,
	onDelta func(string),
) (*assistantLLMResponse, error) {
	cands, err := s.store.ModelCandidates(ctx, model)
	if err != nil {
		return nil, fmt.Errorf("查询模型路由失败：%w", err)
	}
	if len(cands) == 0 {
		return nil, fmt.Errorf("模型 %s 没有可用的上游供应商", model)
	}

	streamUpstream := onDelta != nil
	reqBody := map[string]any{
		"model":    model,
		"messages": messages,
		"stream":   streamUpstream,
	}
	if len(tools) > 0 {
		reqBody["tools"] = tools
		reqBody["tool_choice"] = "auto"
	}

	start := time.Now()
	var lastErr error
	for i, c := range cands {
		last := i == len(cands)-1
		prov := c.Provider
		canFailover := prov.Vendor != entGatewayVendor
		cooldownKey := providerCooldownKey{providerID: prov.ID, model: c.UpstreamModel}
		if canFailover && !last && s.providerCD.snapshot(cooldownKey, time.Now()).cooling() {
			continue
		}
		upstreamKey, err := s.box.Open(prov.APIKeyEnc)
		if err != nil {
			lastErr = errors.New("上游密钥解密失败，请检查模型供应商配置")
			if last || !canFailover {
				return nil, lastErr
			}
			continue
		}
		reqBody["model"] = c.UpstreamModel
		out, err := json.Marshal(reqBody)
		if err != nil {
			return nil, fmt.Errorf("构造模型请求失败：%w", err)
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, prov.BaseURL+"/chat/completions", bytes.NewReader(out))
		if err != nil {
			return nil, fmt.Errorf("构造上游地址失败：%w", err)
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Authorization", "Bearer "+string(upstreamKey))
		if streamUpstream {
			httpReq.Header.Set("Accept", "text/event-stream")
		}
		if s.opts.DemoSite != nil {
			httpReq.Header.Set("X-Demo-Client", "admin-assistant")
			if p != nil && p.User != nil {
				httpReq.Header.Set("X-Demo-User", p.User.Username)
			}
			if ip, ok := ctx.Value(ctxDemoClientIP).(string); ok && ip != "" {
				httpReq.Header.Set("X-Demo-Client-IP", ip)
			}
		}
		resp, err := s.doProviderRequest(prov, httpReq)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if canFailover {
				s.providerCD.mark(providerCooldownKey{providerID: prov.ID}, providerCooldownDefault, time.Now())
			}
			s.recordUsage(ctx, p, prov, model, tokenUsage{}, http.StatusBadGateway, start)
			lastErr = fmt.Errorf("调用模型供应商 %s 失败：%w", prov.Name, err)
			if last || !canFailover {
				return nil, lastErr
			}
			continue
		}
		if resp.StatusCode >= 400 {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
			resp.Body.Close()
			s.recordUsage(ctx, p, prov, model, tokenUsage{}, resp.StatusCode, start)
			msg := upstreamErrorSummary(raw, resp.StatusCode)
			lastErr = fmt.Errorf("模型调用失败（%s）：%s", prov.Name, msg)
			if canFailover && !last && (resp.StatusCode == 429 || resp.StatusCode >= 500) {
				s.providerCD.mark(cooldownKey, providerCooldownDefault, time.Now())
				continue
			}
			return nil, lastErr
		}

		ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
		if streamUpstream && strings.HasPrefix(ct, "text/event-stream") {
			outResp, usage, streamErr := readOpenAIStream(resp.Body, onDelta)
			resp.Body.Close()
			if streamErr != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				return nil, fmt.Errorf("读取流式响应失败：%w", streamErr)
			}
			costFen := computeCostFen(int64(usage.PromptTokens), int64(usage.CompletionTokens), c.InputPriceFenPerM, c.OutputPriceFenPerM)
			s.recordUsageWithReservation(ctx, p, prov, model, usage, costFen, resp.StatusCode, start, 0)
			outResp.PromptTokens = int(usage.PromptTokens)
			outResp.CompletionTokens = int(usage.CompletionTokens)
			outResp.CostFen = costFen
			return outResp, nil
		}

		// 非流式 JSON 响应（兼容未开启 SSE 的自定义代理或测试桩）
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if readErr != nil {
			lastErr = fmt.Errorf("读取模型响应失败：%w", readErr)
			if last || !canFailover {
				return nil, lastErr
			}
			continue
		}
		var parsed struct {
			Choices []struct {
				Message struct {
					Content   any `json:"content"`
					ToolCalls []struct {
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
			Usage tokenUsage `json:"usage"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("模型响应格式无法解析：%w", err)
		}
		costFen := computeCostFen(int64(parsed.Usage.PromptTokens), int64(parsed.Usage.CompletionTokens), c.InputPriceFenPerM, c.OutputPriceFenPerM)
		s.recordUsageWithReservation(ctx, p, prov, model, parsed.Usage, costFen, resp.StatusCode, start, 0)
		if len(parsed.Choices) == 0 {
			return nil, errors.New("模型未返回任何内容")
		}
		msg := parsed.Choices[0].Message
		outResp := &assistantLLMResponse{
			Content:          flattenLLMContent(msg.Content),
			PromptTokens:     int(parsed.Usage.PromptTokens),
			CompletionTokens: int(parsed.Usage.CompletionTokens),
			CostFen:          costFen,
		}
		for idx, tc := range msg.ToolCalls {
			id := tc.ID
			if id == "" {
				id = fmt.Sprintf("call_%d", idx+1)
			}
			outResp.ToolCalls = append(outResp.ToolCalls, store.AdminChatToolCall{
				ID:        id,
				Name:      tc.Function.Name,
				Arguments: tc.Function.Arguments,
			})
		}
		if onDelta != nil && outResp.Content != "" && len(outResp.ToolCalls) == 0 {
			onDelta(outResp.Content)
		}
		return outResp, nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("没有可用的模型通道")
}

// readOpenAIStream 逐行解析上游 OpenAI 兼容 SSE 流，实时触发 onDelta 回调并拼接增量 tool_calls。
func readOpenAIStream(body io.Reader, onDelta func(string)) (*assistantLLMResponse, tokenUsage, error) {
	reader := bufio.NewReaderSize(body, 32<<10)
	var contentBuf strings.Builder
	type accTool struct {
		id   string
		name string
		args strings.Builder
	}
	toolsByIdx := map[int]*accTool{}
	toolOrder := []int{}
	var usage tokenUsage

	for {
		line, err := reader.ReadString('\n')
		if len(line) > 0 {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "data:") {
				payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
				if payload == "[DONE]" {
					break
				}
				if payload != "" && strings.HasPrefix(payload, "{") {
					var chunk struct {
						Choices []struct {
							Delta struct {
								Content   any `json:"content"`
								ToolCalls []struct {
									Index    int    `json:"index"`
									ID       string `json:"id"`
									Function struct {
										Name      string `json:"name"`
										Arguments string `json:"arguments"`
									} `json:"function"`
								} `json:"tool_calls"`
							} `json:"delta"`
						} `json:"choices"`
						Usage *tokenUsage `json:"usage"`
					}
					if json.Unmarshal([]byte(payload), &chunk) == nil {
						if chunk.Usage != nil {
							usage = *chunk.Usage
						}
						if len(chunk.Choices) > 0 {
							delta := chunk.Choices[0].Delta
							if txt := flattenLLMContent(delta.Content); txt != "" {
								contentBuf.WriteString(txt)
								if onDelta != nil {
									onDelta(txt)
								}
							}
							for _, tc := range delta.ToolCalls {
								acc, ok := toolsByIdx[tc.Index]
								if !ok {
									acc = &accTool{}
									toolsByIdx[tc.Index] = acc
									toolOrder = append(toolOrder, tc.Index)
								}
								if tc.ID != "" {
									acc.id = tc.ID
								}
								if tc.Function.Name != "" {
									acc.name += tc.Function.Name
								}
								if tc.Function.Arguments != "" {
									acc.args.WriteString(tc.Function.Arguments)
								}
							}
						}
					}
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, usage, err
		}
	}

	slices.Sort(toolOrder)
	out := &assistantLLMResponse{Content: contentBuf.String()}
	for i, idx := range toolOrder {
		acc := toolsByIdx[idx]
		id := acc.id
		if id == "" {
			id = fmt.Sprintf("call_%d", i+1)
		}
		out.ToolCalls = append(out.ToolCalls, store.AdminChatToolCall{
			ID:        id,
			Name:      acc.name,
			Arguments: acc.args.String(),
		})
	}
	return out, usage, nil
}

func flattenLLMContent(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []any:
		var b strings.Builder
		for _, item := range x {
			if m, ok := item.(map[string]any); ok {
				if txt, ok := m["text"].(string); ok {
					b.WriteString(txt)
				}
			}
		}
		return b.String()
	default:
		return ""
	}
}

func upstreamErrorSummary(raw []byte, status int) string {
	var e struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Error.Message != "" {
		return clipRunes(e.Error.Message, 240)
	}
	return fmt.Sprintf("HTTP %d", status)
}

func buildAdminAssistantSystemPrompt(u *store.User, pagePath string, tools []*agentTool, actionsByTool map[string][]*agentAction) string {
	var b strings.Builder
	b.WriteString("你是「内功台 · 管理后台」内置的 AI 管理助手，风格克制、清晰、专业。\n")
	b.WriteString("规则：\n")
	b.WriteString("1. 你只通过后台受控接口协助管理，不具备命令行或本地文件访问能力。\n")
	b.WriteString("2. 查询类操作直接执行；所有变更类操作调用后会生成待确认卡片，由管理员本人点击确认后才会生效。\n")
	b.WriteString("3. 当变更操作处于 pending_confirmation 时，绝不要声称已完成，只需用一句话简明提示管理员核对卡片并点击确认即可，不要重复粘贴原始参数或 JSON。\n")
	b.WriteString("4. 回复面向企业管理员：不要在正文中暴露内部工具名（如 ent_org、ent_hub、ent_invites 等），使用自然中文与清晰的要点/表格表达。\n")
	b.WriteString("5. 如需为本地员工开通账号，优先调用入职邀请码接口生成邀请码（由员工自助设置密码），切勿索要或猜测密码、密钥。\n")
	b.WriteString("6. 变更前先查询真实 ID（用户/部门/角色/应用），不臆造 ID。\n")
	b.WriteString("7. 应用管理与导入原则：管理后台不从零新建应用，只能通过导入引入应用：\n" +
		"   - 部门应用（.ent-app.json）：附加文件后可先调用 import_check 预检（无需传 file 原文，服务端自动注入），向管理员说明是否存在同名应用（可 mode=upgrade 升级为新版本或新建）、缺失依赖或工作台裁剪；管理员可直接指定企业任意有效部门作为 owner_department_id（无需先给自己挂任职），并支持 submit=true 导入后直接提交审核。\n" +
		"   - DSH 官方包与生态插件市场：可通过 upstream_feed 查看内置 DSH 官方可选包清单（@deepseek-ai/*）以及 dsh-market（source=dsh-market）、dshfind（source=dshfind）、dsh.so（source=dsh-so）或自定义 Format-1 索引地址（index_url）的插件目录，并通过 sync（可指定 source、精确 version 与 publish）连同完整依赖闭包镜像进企业私服，经企业审核后通过企业自己的 /index/dsh-index.json 下发给员工；同时支持查询应用商城、查看上架记录、预览受众、审核、下架/恢复与调整插件下发策略。\n")
	b.WriteString("8. 主动巡检与个人分身创建原则：当管理员用自然语言要求新建定时巡检或晨报汇总任务时，先查清责任人 ID 与可用微应用，生成清晰合理的 5 段 Cron、静默去重策略与月预算上限；创建后建议顺便执行只读 dry_run 模拟试跑确认效果。\n")
	fmt.Fprintf(&b, "\n当前管理员：%s（%s）", u.DisplayName, u.Username)
	if pagePath != "" {
		fmt.Fprintf(&b, "\n当前页面：%s", pagePath)
	}
	if len(tools) == 0 {
		b.WriteString("\n当前管理员暂无可用管理接口，请如实说明。")
	}
	_ = actionsByTool
	return b.String()
}

func buildLLMMessages(systemPrompt string, history []store.AdminChatMessage) []map[string]any {
	if len(history) > adminAssistantHistoryLimit {
		history = history[len(history)-adminAssistantHistoryLimit:]
		// 裁剪起点如果落在悬空的 tool 消息上，前移跳过，避免 OpenAI 接口报孤立 tool_call_id 错误
		for len(history) > 0 && history[0].Role == "tool" {
			history = history[1:]
		}
	}
	msgs := make([]map[string]any, 0, len(history)+1)
	msgs = append(msgs, map[string]any{"role": "system", "content": systemPrompt})
	for _, m := range history {
		switch m.Role {
		case "user":
			msgs = append(msgs, map[string]any{"role": "user", "content": m.Content})
		case "assistant":
			entry := map[string]any{"role": "assistant", "content": m.Content}
			if len(m.ToolCalls) > 0 {
				tcs := make([]map[string]any, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					tcs = append(tcs, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": tc.Arguments,
						},
					})
				}
				entry["tool_calls"] = tcs
			}
			msgs = append(msgs, entry)
		case "tool":
			msgs = append(msgs, map[string]any{
				"role":         "tool",
				"tool_call_id": m.ToolCallID,
				"content":      m.Content,
			})
		}
	}
	return msgs
}

func extractMCPText(raw json.RawMessage) (string, bool) {
	var res struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return string(raw), true
	}
	parts := make([]string, 0, len(res.Content))
	for _, c := range res.Content {
		if c.Text != "" {
			parts = append(parts, c.Text)
		}
	}
	return strings.Join(parts, "\n"), res.IsError
}

var (
	secretBearerRe = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._-]{12,}`)
	secretTokenRe  = regexp.MustCompile(`\b(ent_at_|ent_rt_|sk-)[A-Za-z0-9._-]{8,}\b`)
	secretJSONRe   = regexp.MustCompile(`(?i)("(?:password|api_key|secret|token|client_secret)"\s*:\s*)"[^"]*"`)
)

func redactAssistantSecrets(text string) string {
	text = secretBearerRe.ReplaceAllString(text, `${1}[REDACTED]`)
	text = secretTokenRe.ReplaceAllString(text, `[REDACTED]`)
	text = secretJSONRe.ReplaceAllString(text, `${1}"[REDACTED]"`)
	return text
}

// redactAssistantResult 在写入持久历史前脱敏一次性明文（如新建邀请码返回的 code）。
func redactAssistantResult(toolName, action, text string) string {
	out := redactAssistantSecrets(text)
	if toolName == "ent_invites" && action == "create" {
		var m map[string]any
		if json.Unmarshal([]byte(out), &m) == nil {
			if _, ok := m["code"]; ok {
				m["code"] = "[已生成，仅在确认结果中展示一次]"
				if b, err := json.Marshal(m); err == nil {
					return string(b)
				}
			}
		}
	}
	return out
}

func clipRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

func shortActionTitle(toolName, action, fallback string) string {
	titles := map[string]string{
		"ent_org.create_department":   "新建部门",
		"ent_org.rename_department":   "重命名部门",
		"ent_org.set_appointments":    "调整部门任职",
		"ent_users.create":            "新建账号",
		"ent_users.update":            "修改账号信息",
		"ent_users.set_roles":         "调整账号角色",
		"ent_users.set_quota":         "设置使用额度",
		"ent_invites.create":          "生成入职邀请码",
		"ent_invites.revoke":          "作废入职邀请码",
		"ent_roles.create":            "新建角色",
		"ent_roles.update":            "修改角色权限",
		"ent_roles.delete":            "删除角色",
		"ent_review.decide_asset":        "审核能力版本",
		"ent_review.decide_package":      "审核应用版本",
		"ent_review.decide_scope":        "审核共享范围申请",
		"ent_hub.import_app":             "导入应用",
		"ent_hub.submit":                 "提交部门审核",
		"ent_hub.review_app":             "审核部门应用",
		"ent_hub_admin.app_availability": "部门应用上下架/恢复",
		"ent_hub_admin.patch":            "调整能力上下架与范围",
		"ent_hub_admin.delete":           "删除能力",
		"ent_hub_admin.plugin_policy":    "调整应用下发策略",
		"ent_registry.sync":              "同步 DSH 官方 / 上游应用包",
		"ent_registry.check_updates":     "检查上游应用更新",
		"ent_registry.edit_package":      "编辑插件展示信息",
		"ent_admin_tokens.revoke":        "吊销访问令牌",
		"ent_settings.put":               "更新系统设置",
		"ent_proactive.create":           "新建主动巡检任务",
		"ent_proactive.update":           "修改/启停主动巡检任务",
		"ent_proactive.delete":           "删除主动巡检任务",
		"ent_proactive.trigger":          "立即触发主动巡检",
	}
	if t, ok := titles[toolName+"."+action]; ok {
		return t
	}
	return clipRunes(fallback, 24)
}

func formatAssistantExecutionSummary(toolName, action, fallback, storedResult string, isErr bool) string {
	title := shortActionTitle(toolName, action, fallback)
	if isErr {
		return fmt.Sprintf("「%s」执行失败：%s", title, clipRunes(storedResult, 240))
	}
	var m map[string]any
	if json.Unmarshal([]byte(storedResult), &m) == nil {
		switch toolName + "." + action {
		case "ent_org.create_department":
			if name, ok := m["name"].(string); ok && name != "" {
				return fmt.Sprintf("已创建部门「%s」。", name)
			}
		case "ent_org.rename_department":
			if name, ok := m["name"].(string); ok && name != "" {
				return fmt.Sprintf("已将部门重命名为「%s」。", name)
			}
		case "ent_invites.create":
			if iv, ok := m["invite"].(map[string]any); ok {
				note, _ := iv["note"].(string)
				maxUses, _ := iv["max_uses"].(float64)
				if note != "" {
					return fmt.Sprintf("已生成入职邀请码（备注：%s，可用 %.0f 次）。明文仅在确认卡片中展示一次。", note, maxUses)
				}
				return fmt.Sprintf("已生成入职邀请码（可用 %.0f 次）。明文仅在确认卡片中展示一次。", maxUses)
			}
			return "已生成入职邀请码，明文仅在确认卡片中展示一次。"
		case "ent_users.create":
			if uname, ok := m["username"].(string); ok && uname != "" {
				return fmt.Sprintf("已创建账号「%s」。", uname)
			}
		case "ent_hub.import_app":
			if asset, ok := m["asset"].(map[string]any); ok {
				slug, _ := asset["slug"].(string)
				id, _ := asset["id"].(float64)
				created, reused, missing := 0, 0, 0
				if rep, ok := m["report"].([]any); ok {
					for _, raw := range rep {
						if it, ok := raw.(map[string]any); ok {
							switch fmt.Sprint(it["result"]) {
							case "created":
								created++
							case "reused":
								reused++
							case "missing":
								missing++
							}
						}
					}
				}
				depParts := []string{}
				if created > 0 {
					depParts = append(depParts, fmt.Sprintf("新建 %d 项依赖", created))
				}
				if reused > 0 {
					depParts = append(depParts, fmt.Sprintf("沿用 %d 项依赖", reused))
				}
				if missing > 0 {
					depParts = append(depParts, fmt.Sprintf("缺少 %d 项依赖", missing))
				}
				extra := ""
				if len(depParts) > 0 {
					extra = "（" + strings.Join(depParts, "、") + "）"
				}
				mode, _ := m["mode"].(string)
				ver, _ := m["version"].(float64)
				status, _ := m["status"].(string)
				if mode == "upgrade" {
					if status == store.StatusPending {
						return fmt.Sprintf("已为应用「%s」（ID #%.0f）导入第 %.0f 版并直接提交部门审核%s。", slug, id, ver, extra)
					}
					return fmt.Sprintf("已为应用「%s」（ID #%.0f）导入第 %.0f 版草稿%s。如需上线，可继续让我提交部门审核。", slug, id, ver, extra)
				}
				if status == store.StatusPending {
					return fmt.Sprintf("已导入应用「%s」（ID #%.0f）并直接提交归属部门审核%s。", slug, id, extra)
				}
				return fmt.Sprintf("已导入应用草稿「%s」（ID #%.0f）%s。如需上线，可继续让我提交部门审核。", slug, id, extra)
			}
		case "ent_registry.sync":
			if id, ok := m["id"].(float64); ok && id > 0 {
				return fmt.Sprintf("已启动上游同步任务 #%.0f，正在后台拉取应用包及依赖闭包，可稍后查询任务进度。", id)
			}
		case "ent_hub.submit":
			if ver, ok := m["version"].(float64); ok && ver > 0 {
				return fmt.Sprintf("已将第 %.0f 版提交归属部门审核。", ver)
			}
		case "ent_hub.review_app":
			if st, ok := m["status"].(string); ok {
				if st == store.StatusPublished {
					return "已批准并上架该部门应用版本。"
				}
				return "已驳回该部门应用版本。"
			}
		}
	}
	return fmt.Sprintf("已完成「%s」。", title)
}

func formatAssistantWritePreview(sp *agentSpec, args map[string]any) string {
	switch sp.key() {
	case "ent_org.create_department":
		name, _ := args["name"].(string)
		if f, ok := args["parent_id"].(float64); ok && int64(f) > 0 {
			return fmt.Sprintf("将在上级部门 #%d 下新建子部门「%s」。", int64(f), strings.TrimSpace(name))
		}
		return fmt.Sprintf("将在企业直属下新建一级部门「%s」。", strings.TrimSpace(name))
	case "ent_org.rename_department":
		name, _ := args["name"].(string)
		return fmt.Sprintf("将把部门 #%d 重命名为「%s」。", argID(args), strings.TrimSpace(name))
	case "ent_invites.create":
		parts := []string{}
		if note, ok := args["note"].(string); ok && strings.TrimSpace(note) != "" {
			parts = append(parts, "备注「"+strings.TrimSpace(note)+"」")
		}
		if f, ok := args["max_uses"].(float64); ok && f > 0 {
			parts = append(parts, fmt.Sprintf("可用 %.0f 次", f))
		}
		if f, ok := args["expires_hours"].(float64); ok && f > 0 {
			parts = append(parts, fmt.Sprintf("有效期 %.0f 小时", f))
		}
		if f, ok := args["preset_department_id"].(float64); ok && f > 0 {
			parts = append(parts, fmt.Sprintf("预设部门 #%d", int64(f)))
		}
		if len(parts) > 0 {
			return fmt.Sprintf("将生成员工入职邀请码（%s）。", strings.Join(parts, "，"))
		}
		return "将生成一条新的员工入职邀请码。"
	case "ent_hub.import_app":
		title, slug, ok := extractAppFileSummaryFromAny(args["file"])
		if customSlug, _ := args["slug"].(string); strings.TrimSpace(customSlug) != "" {
			slug = strings.TrimSpace(customSlug)
		}
		isUpgrade := fmt.Sprint(args["mode"]) == "upgrade"
		wantSubmit, _ := args["submit"].(bool)
		suffix := "并保存为部门草稿。"
		if wantSubmit {
			suffix = "并直接提交归属部门审核。"
		}
		if isUpgrade {
			if ok && title != "" {
				return fmt.Sprintf("将为已有应用「%s」（标识：%s）导入新版本%s", title, slug, suffix)
			}
			return fmt.Sprintf("将为已有应用（标识：%s）导入新版本%s", slug, suffix)
		}
		deptPart := "默认归属主岗部门"
		if f, ok := args["owner_department_id"].(float64); ok && int64(f) > 0 {
			deptPart = fmt.Sprintf("归属部门 #%d", int64(f))
		}
		if ok && title != "" {
			if slug != "" && slug != title {
				return fmt.Sprintf("将导入应用「%s」（标识：%s，%s）%s", title, slug, deptPart, suffix)
			}
			return fmt.Sprintf("将导入应用「%s」（%s）%s", title, deptPart, suffix)
		}
		return fmt.Sprintf("将导入应用文件（%s）%s", deptPart, suffix)
	case "ent_hub.submit":
		ver, _ := args["version"].(float64)
		return fmt.Sprintf("将应用 #%d 的第 %.0f 版提交归属部门审核。", argID(args), ver)
	case "ent_hub.review_app":
		ver, _ := args["version"].(float64)
		if ok, _ := args["approve"].(bool); ok {
			return fmt.Sprintf("将批准并上架应用 #%d 的第 %.0f 版。", argID(args), ver)
		}
		note, _ := args["note"].(string)
		return fmt.Sprintf("将驳回应用 #%d 的第 %.0f 版（原因：%s）。", argID(args), ver, strings.TrimSpace(note))
	default:
		return fmt.Sprintf("%s（%s）", sp.Summary, changes(args))
	}
}
