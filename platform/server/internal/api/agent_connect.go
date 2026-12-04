// ent_connect：开发者经 Agent 对接外部系统的工具（角色权限，不需要管理模式）。
// 工作流：开发人员自己先跑通一次 → 把成功的样例交给 Agent → Agent 组装配置 →
// replay 验证（平台重放开发人员的成功请求）→ create → sync → 发布走审核。
// 设计：样例是真相，文档只是参考（文档说 A 实测是 B 的，按 B 配并报差异）。
package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/openapi"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// ---- 路由处理器 ----

// handleConnectReplay 用草稿配置重放开发人员的成功样例。权限由路由中间件管（ConnectionsManage）。
func (s *Server) handleConnectReplay(w http.ResponseWriter, r *http.Request) {
	v := viewerOf(r)
	var req struct {
		Spec   json.RawMessage `json:"spec"`
		Secret string          `json:"secret"`
		Sample struct {
			Method string `json:"method"`
			Path   string `json:"path"`
			Query  string `json:"query"`
			Body   string `json:"body"`
		} `json:"sample"`
		ExpectStatus int `json:"expect_status"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	var sp assetSpec
	if err := json.Unmarshal(req.Spec, &sp); err != nil {
		writeErr(w, http.StatusBadRequest, "spec 格式不对："+err.Error())
		return
	}
	if msg := validateSpec(store.KindConnection, &sp); msg != "" {
		writeErr(w, http.StatusBadRequest, "连接配置有误："+msg)
		return
	}
	if sp.Type == "desktop" {
		writeErr(w, http.StatusBadRequest, "桌面文档连接器请在 PC 上授权并测试")
		return
	}
	if req.Sample.Method == "" || req.Sample.Path == "" {
		writeErr(w, http.StatusBadRequest, "sample 需要开发人员跑通时的 method 和 path")
		return
	}

	root, err := openAPIBase(&sp)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	u := strings.TrimRight(root, "/") + req.Sample.Path
	if req.Sample.Query != "" {
		u += "?" + req.Sample.Query
	}
	var body io.Reader
	if req.Sample.Body != "" {
		body = strings.NewReader(req.Sample.Body)
	}
	preq, err := http.NewRequestWithContext(r.Context(), strings.ToUpper(req.Sample.Method), u, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "构造请求失败："+err.Error())
		return
	}
	if body != nil {
		preq.Header.Set("Content-Type", "application/json")
	}

	// 挂连接的认证：静态头或签名
	secret := req.Secret
	a := &store.Asset{Kind: store.KindConnection}
	if sp.Auth != nil && sp.Auth.Type != "none" {
		if sp.Auth.Type == "signature" {
			uv, _, _ := s.resolveUserVars(r.Context(), a, &sp, v)
			var override *string
			if secret != "" {
				override = &secret
			}
			signer := s.openapiSigner(r.Context(), a, &sp, v, uv, override)
			if signer != nil {
				var rawBody []byte
				if req.Sample.Body != "" {
					rawBody = []byte(req.Sample.Body)
				}
				if err := signer(preq, rawBody); err != nil {
					writeErr(w, http.StatusBadRequest, "签名失败："+err.Error())
					return
				}
			}
		} else {
			override := secret
			h, err := s.connHeader(r.Context(), 0, &sp, &override)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			for k, vs := range h {
				for _, val := range vs {
					preq.Header.Add(k, val)
				}
			}
		}
	}

	hc := s.connHTTP(&sp)
	resp, err := hc.Do(preq)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "error": err.Error(),
			"hint": "检查根地址是否可达、认证配置是否正确。",
		})
		return
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))

	expect := req.ExpectStatus
	if expect == 0 {
		expect = 200
	}
	okMatch := resp.StatusCode == expect

	var tools []string
	if strings.TrimSpace(sp.OpenAPI) != "" {
		if spec, err := openapi.Parse([]byte(sp.OpenAPI)); err == nil {
			for _, t := range spec.Tools {
				tools = append(tools, t.Name)
			}
		}
	}

	headersSent := map[string]string{}
	for k := range preq.Header {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "authorization") || strings.HasPrefix(lk, "x-") {
			preview := preq.Header.Get(k)
			if len(preview) > 12 {
				preview = preview[:6] + "…" + preview[len(preview)-4:]
			}
			headersSent[k] = preview
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               okMatch,
		"status":           resp.StatusCode,
		"expect_status":    expect,
		"url":              u,
		"method":           preq.Method,
		"headers_sent":     headersSent,
		"response_excerpt": string(out),
		"tools_found":      tools,
		"hint":             replayHint(okMatch, resp.StatusCode, expect),
	})
}

func replayHint(ok bool, got, expect int) string {
	if ok {
		return "回放成功：平台按这份配置发出的请求，与开发人员手工跑的结果一致。可以 create 了。"
	}
	if got == 401 || got == 403 {
		return "回放被拒（认证/权限不对）。对照开发人员的成功样例检查：认证头名、签名模板、密钥。"
	}
	if got >= 500 {
		return "上游返回错误。检查根地址与路径是否正确。"
	}
	return fmt.Sprintf("状态码 %d（期望 %d）。检查路径、方法与请求体。", got, expect)
}

// handleConnectCreate 创建连接，默认范围=仅自己。
func (s *Server) handleConnectCreate(w http.ResponseWriter, r *http.Request) {
	v := viewerOf(r)
	var req struct {
		Slug   string          `json:"slug"`
		Spec   json.RawMessage `json:"spec"`
		Secret string          `json:"secret"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	var sp assetSpec
	if err := json.Unmarshal(req.Spec, &sp); err != nil {
		writeErr(w, http.StatusBadRequest, "spec 格式不对："+err.Error())
		return
	}
	if msg := validateSpec(store.KindConnection, &sp); msg != "" {
		writeErr(w, http.StatusBadRequest, "连接配置有误："+msg)
		return
	}
	if sp.Type == "desktop" && (!documentConnector(req.Slug) || req.Secret != "") {
		writeErr(w, http.StatusBadRequest, "文档连接器请选择已支持的平台，凭据由员工在电脑上授权")
		return
	}
	if !slugRe.MatchString(req.Slug) || len(req.Slug) > maxSlug {
		writeErr(w, http.StatusBadRequest, "标识只能用小写字母、数字和连字符，最多 48 个字符")
		return
	}
	if _, err := s.store.GetAssetBySlug(r.Context(), req.Slug); err == nil {
		writeErr(w, http.StatusConflict, "标识已被使用")
		return
	}
	raw, _ := json.Marshal(sp)
	a := &store.Asset{
		Kind:        store.KindConnection,
		Slug:        req.Slug,
		Title:       sp.Title,
		Description: sp.Description,
		OwnerID:     &v.user.ID,
		Scope:       store.Scope{Users: []int64{v.user.ID}},
		// 连接默认自动生效（范围内的人直接可用），与网页建连接的默认行为一致
		Delivery: store.DeliveryAuto,
	}
	if err := s.store.CreateAsset(r.Context(), a, raw, store.StatusPublished, v.user.ID); err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 凭据：加密后写入
	if req.Secret != "" {
		sealed, err := s.box.Seal([]byte(req.Secret))
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if err := s.store.SetAssetSecret(r.Context(), a.ID, sealed, secretHintOf(req.Secret)); err != nil {
			s.internalErr(w, r, err)
			return
		}
	}
	// 自动同步工具
	toolsSynced := 0
	if sp.Type == "openapi" && strings.TrimSpace(sp.OpenAPI) != "" {
		if spec, err := openapi.Parse([]byte(sp.OpenAPI)); err == nil {
			tools := []*store.ConnectionTool{}
			for _, t := range spec.Tools {
				op, _ := json.Marshal(t.Op)
				tools = append(tools, &store.ConnectionTool{
					Name: t.Name, Description: t.Description, InputSchema: t.InputSchema,
					Operation: op, ReadOnly: t.ReadOnly, Enabled: t.ReadOnly,
				})
			}
			if err := s.store.ReplaceConnectionTools(r.Context(), a.ID, tools); err == nil {
				toolsSynced = len(tools)
			}
		}
	}
	s.audit(r, auditAssetCreate, "connection:"+req.Slug, map[string]any{"via": "agent"})
	s.hub.notify()
	writeJSON(w, http.StatusCreated, map[string]any{
		"asset":        a,
		"tools_synced": toolsSynced,
		"hint":         "连接已创建（范围=仅自己）。要给同事用，在网页上改可用范围并提交审核。",
	})
}

// handleConnectSync 开发者侧的工具同步（复用管理端的逻辑，路由挂在 /api/me/ 下让 agent 工具可达）。
func (s *Server) handleConnectSync(w http.ResponseWriter, r *http.Request) {
	s.handleConnSync(w, r)
}

// secretHintOf 给凭据生成一个不泄露的提示。
func secretHintOf(secret string) string {
	if len(secret) <= 4 {
		return "已设"
	}
	return secret[:2] + "…" + secret[len(secret)-2:]
}

// ---- agentSpecs ----

func init() {
	for k, v := range map[string]*agentSpec{
		"POST /api/me/connections/replay": {
			Tool: "ent_connect", Action: "replay",
			Summary: "用草稿配置重放开发人员跑通的成功样例——这是验证配置的唯一标准（不是「连得上」而是「结果和手工跑一致」）",
			En:      "Replay a working sample", Effect: effRead,
			Params: []agentParam{
				{Name: "spec", Type: "object", Required: true, In: "body", Desc: "连接配置（与 create 的 spec 相同）"},
				{Name: "secret", Type: "string", In: "body", Desc: "凭据/签名密钥（只写不读）"},
				{Name: "sample", Type: "object", Required: true, In: "body", Desc: "开发人员跑通时的请求：{method, path, query, body}"},
				{Name: "expect_status", Type: "integer", In: "body", Desc: "期望的状态码（默认 200）"},
			},
		},
		"POST /api/me/connections": {
			Tool: "ent_connect", Action: "create",
			Summary: "创建连接（默认范围=仅自己）。create 之前必须 replay 通过",
			En:      "Create a connection", Effect: effWrite,
			Params: []agentParam{
				{Name: "slug", Type: "string", Required: true, In: "body", Desc: "连接标识（小写字母、数字、连字符）"},
				{Name: "spec", Type: "object", Required: true, In: "body", Desc: "连接配置：{type, url, openapi, auth, inject}"},
				{Name: "secret", Type: "string", In: "body", Desc: "凭据/签名密钥（写入后不可读回）"},
			},
			Shape: func(_ *Principal, _ map[string]any, body []byte) any {
				m := dec(body)
				return pick(m, "asset", "tools_synced", "hint")
			},
		},
		"POST /api/me/connections/{id}/sync": {
			Tool: "ent_connect", Action: "sync",
			Summary: "重新从上游同步连接的工具清单",
			En:      "Resync tools", Effect: effWrite,
			Params: []agentParam{
				{Name: "id", Type: "integer", Required: true, In: "path", Desc: "连接的能力 id"},
			},
		},
	} {
		agentSpecs[k] = v
	}
}
