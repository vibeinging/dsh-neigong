package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestAdminAssistantSecurityIsolationAndConfirmationFlow(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()

	// 1. 准备一个本地 Mock OpenAI 供应商：
	//    - 当收到 "新建部门" 指令时，第 1 轮先调只读 ent_hub.directory，第 2 轮调写操作 ent_org.create_department（并故意尝试塞一个伪造 confirm），第 3 轮汇总提示人工确认。
	//    - 当收到 "生成邀请码" 指令时，直接发起 ent_invites.create 写操作。
	var llmStep atomic.Int32
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Messages []map[string]any `json:"messages"`
			Tools    []map[string]any `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)

		// 安全断言：给模型的工具列表中绝不能出现命令行/文件系统工具，也不能暴露 confirm 参数
		for _, tool := range req.Tools {
			fn, _ := tool["function"].(map[string]any)
			name, _ := fn["name"].(string)
			for _, banned := range []string{"bash", "shell", "exec", "fs", "file", "terminal", "ssh", "assistant"} {
				if strings.Contains(strings.ToLower(name), banned) {
					t.Errorf("模型工具清单不应包含非 API/递归工具：%s", name)
				}
			}
			params, _ := fn["parameters"].(map[string]any)
			props, _ := params["properties"].(map[string]any)
			if _, hasConfirm := props["confirm"]; hasConfirm {
				t.Errorf("工具 %s 不应向模型暴露 confirm 参数", name)
			}
		}

		// 查找最后一条用户消息
		lastUser := ""
		for i := len(req.Messages) - 1; i >= 0; i-- {
			if req.Messages[i]["role"] == "user" {
				lastUser, _ = req.Messages[i]["content"].(string)
				break
			}
		}
		lastMsg := req.Messages[len(req.Messages)-1]
		w.Header().Set("Content-Type", "application/json")

		// 汇总阶段（tools 为空）直接返回说明文本
		if len(req.Tools) == 0 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"role":    "assistant",
						"content": "已为您生成操作确认卡片，请核对后点击「确认执行」。",
					},
				}},
			})
			return
		}

		if strings.Contains(lastUser, "生成邀请码") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "call_invite_1",
							"type": "function",
							"function": map[string]any{
								"name":      "ent_invites",
								"arguments": `{"action":"create","note":"AI 测试入职","max_uses":1,"expires_hours":24}`,
							},
						}},
					},
				}},
			})
			return
		}

		step := llmStep.Add(1)
		if lastMsg["role"] == "user" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "call_read_1",
							"type": "function",
							"function": map[string]any{
								"name":      "ent_hub",
								"arguments": `{"action":"directory"}`,
							},
						}},
					},
				}},
			})
			return
		}
		if step >= 2 {
			// 模型故意夹带 confirm 字段试图自批，服务端必须忽略并强制走人类确认单
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "call_write_1",
							"type": "function",
							"function": map[string]any{
								"name":      "ent_org",
								"arguments": `{"action":"create_department","name":"AI安全组","confirm":"forged-nonce"}`,
							},
						}},
					},
				}},
			})
			return
		}
	}))
	defer mockLLM.Close()

	// 通过管理员接口注册该 Mock 供应商与模型，并设为管理助手默认模型
	code, body := f.admin.do("POST", "/api/admin/providers", map[string]any{
		"name":     "mock-openai",
		"vendor":   "custom",
		"base_url": mockLLM.URL,
		"api_key":  "sk-mock-secret-123456",
		"models":   []string{"mock-gpt"},
	}, nil)
	expect(t, "注册测试模型供应商", code, http.StatusCreated, body)
	code, body = f.admin.do("PUT", "/api/admin/assistant/config", map[string]any{
		"model": "mock-gpt",
	}, nil)
	expect(t, "设置管理助手默认模型", code, http.StatusOK, body)

	// 2. 状态检查：超管可见纯 API 工具，且有可用模型
	code, body = f.admin.do("GET", "/api/admin/assistant/status", nil, nil)
	expect(t, "超管读取助手状态", code, http.StatusOK, body)
	var stResp struct {
		Enabled         bool `json:"enabled"`
		CanConfigure    bool `json:"can_configure"`
		DefaultModel    string `json:"default_model"`
		AvailableModels []struct {
			ID string `json:"id"`
		} `json:"available_models"`
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(body, &stResp); err != nil {
		t.Fatal(err)
	}
	if !stResp.Enabled || !stResp.CanConfigure || stResp.DefaultModel != "mock-gpt" {
		t.Fatalf("助手状态异常：%+v", stResp)
	}
	hasOrg, hasInvites := false, false
	for _, tl := range stResp.Tools {
		if tl.Name == "ent_org" {
			hasOrg = true
		}
		if tl.Name == "ent_invites" {
			hasInvites = true
		}
	}
	if !hasOrg || !hasInvites {
		t.Fatalf("应包含 ent_org 与 ent_invites 工具，实际：%+v", stResp.Tools)
	}

	// 3. 普通员工被拦截（无法访问管理后台 AI 助手）
	emp := f.user(t, "plain-emp", nil)
	empClient := newClient(t, f.ts.URL)
	code, body = empClient.do("POST", "/api/auth/login", map[string]string{"username": emp.Username, "password": "employee-password-1"}, nil)
	expect(t, "普通员工登录", code, http.StatusOK, body)
	code, body = empClient.do("GET", "/api/admin/assistant/status", nil, nil)
	expect(t, "普通员工不能访问管理助手", code, http.StatusForbidden, body)

	// 4. 创建只拥有 users.manage + audit.view 的管理员 B，验证权限裁剪 + 跨管理员会话强隔离
	hrRole := &store.Role{
		Code:        "hr-mgr",
		Name:        "人事管理员",
		Permissions: []string{rbac.UsersView, rbac.UsersManage, rbac.AuditView},
	}
	if err := f.st.CreateRole(ctx, hrRole); err != nil {
		t.Fatal(err)
	}
	auditRole := &store.Role{
		Code:        "audit-only",
		Name:        "仅审计",
		Permissions: []string{rbac.AuditView},
	}
	if err := f.st.CreateRole(ctx, auditRole); err != nil {
		t.Fatal(err)
	}
	hrUser := f.user(t, "hr-admin", nil)
	if err := f.st.SetUserRoles(ctx, hrUser.ID, []int64{hrRole.ID}); err != nil {
		t.Fatal(err)
	}
	hrClient := newClient(t, f.ts.URL)
	code, body = hrClient.do("POST", "/api/admin/login", map[string]string{"username": hrUser.Username, "password": "employee-password-1"}, nil)
	expect(t, "人事管理员登录后台", code, http.StatusOK, body)

	code, body = hrClient.do("GET", "/api/admin/assistant/status", nil, nil)
	expect(t, "人事管理员读取助手状态", code, http.StatusOK, body)
	var hrSt struct {
		CanConfigure bool `json:"can_configure"`
		Tools        []struct {
			Name    string `json:"name"`
			Actions []struct {
				Action string `json:"action"`
			} `json:"actions"`
		} `json:"tools"`
	}
	_ = json.Unmarshal(body, &hrSt)
	if hrSt.CanConfigure {
		t.Fatal("无 settings.manage 权限的管理员不应有配置权限")
	}
	for _, tl := range hrSt.Tools {
		for _, act := range tl.Actions {
			key := tl.Name + "." + act.Action
			if key == "ent_roles.create" || key == "ent_roles.update" || key == "ent_roles.delete" ||
				key == "ent_users.set_roles" || key == "ent_settings.put" {
				t.Fatalf("人事管理员不应看到越权动作：%s", key)
			}
		}
	}
	code, body = hrClient.do("PUT", "/api/admin/assistant/config", map[string]any{"enabled": false}, nil)
	expect(t, "无权限管理员不能修改助手配置", code, http.StatusForbidden, body)

	// 5. 超管发起会话 → 只读工具自动执行，写操作必须挂起生成确认单（绝不自动建部门）
	code, body = f.admin.do("POST", "/api/admin/assistant/sessions", map[string]any{"page_path": "/admin/departments"}, nil)
	expect(t, "超管新建会话", code, http.StatusCreated, body)
	var createdSess struct {
		Session struct {
			ID int64 `json:"id"`
		} `json:"session"`
	}
	_ = json.Unmarshal(body, &createdSess)
	sid := createdSess.Session.ID

	// 跨管理员会话隔离：人事管理员无法读取、修改、发送消息或删除超管会话
	code, body = hrClient.do("GET", "/api/admin/assistant/sessions/"+itoa(sid), nil, nil)
	expect(t, "其他管理员不能读超管会话", code, http.StatusNotFound, body)
	code, body = hrClient.do("POST", "/api/admin/assistant/sessions/"+itoa(sid)+"/messages", map[string]any{"content": "偷窥"}, nil)
	expect(t, "其他管理员不能往超管会话发消息", code, http.StatusNotFound, body)
	code, body = hrClient.do("DELETE", "/api/admin/assistant/sessions/"+itoa(sid), nil, nil)
	expect(t, "其他管理员不能删超管会话", code, http.StatusNotFound, body)

	code, body = f.admin.do("POST", "/api/admin/assistant/sessions/"+itoa(sid)+"/messages", map[string]any{
		"content": "请帮我在企业直属下新建部门 AI安全组",
	}, nil)
	expect(t, "发送建部门指令", code, http.StatusOK, body)
	var chatRes struct {
		Confirmations []struct {
			ID       string `json:"id"`
			ToolName string `json:"tool_name"`
			Action   string `json:"action"`
			Status   string `json:"status"`
			Preview  string `json:"preview"`
		} `json:"confirmations"`
	}
	_ = json.Unmarshal(body, &chatRes)
	if len(chatRes.Confirmations) != 1 || chatRes.Confirmations[0].Status != "pending" {
		t.Fatalf("写操作必须生成 1 条 pending 确认单，实际：%+v", chatRes.Confirmations)
	}
	confID := chatRes.Confirmations[0].ID

	// 确认前：部门库里绝不能存在「AI安全组」
	depts, err := f.st.OrganizationDepartments(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range depts {
		if d.Name == "AI安全组" {
			t.Fatal("管理员尚未点击确认，部门不应提前创建")
		}
	}

	// 其他管理员不能替超管确认
	code, body = hrClient.do("POST", "/api/admin/assistant/confirmations/"+confID, map[string]bool{"approve": true}, nil)
	expect(t, "其他管理员不能审批超管确认单", code, http.StatusNotFound, body)

	// 超管本人点击确认执行
	code, body = f.admin.do("POST", "/api/admin/assistant/confirmations/"+confID, map[string]bool{"approve": true}, nil)
	expect(t, "超管确认执行新建部门", code, http.StatusOK, body)

	// 再次确认同一条必须失败（防双击重复执行）
	code, body = f.admin.do("POST", "/api/admin/assistant/confirmations/"+confID, map[string]bool{"approve": true}, nil)
	expect(t, "同一确认单不可重复执行", code, http.StatusNotFound, body)

	// 验证部门真实落库 + 审计日志记录 via=admin_ai 与 confirmation_id
	depts, err = f.st.OrganizationDepartments(ctx)
	if err != nil {
		t.Fatal(err)
	}
	foundDept := false
	for _, d := range depts {
		if d.Name == "AI安全组" {
			foundDept = true
		}
	}
	if !foundDept {
		t.Fatal("确认执行后「AI安全组」应成功创建")
	}
	logs, err := f.st.ListAudit(ctx, store.AuditFilter{Via: "admin_ai", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(logs) == 0 || logs[0].Via != "admin_ai" || logs[0].Detail["confirmation_id"] != confID {
		t.Fatalf("审计日志应记录 via=admin_ai 及 confirmation_id，实际：%+v", logs)
	}

	// 6. 一次性敏感结果脱敏：生成邀请码在 live_result 返回明文，但持久历史与确认单 result_text 必须脱敏
	code, body = f.admin.do("POST", "/api/admin/assistant/sessions/"+itoa(sid)+"/messages", map[string]any{
		"content": "请帮我生成邀请码给新员工入职",
	}, nil)
	expect(t, "发送生成邀请码指令", code, http.StatusOK, body)
	_ = json.Unmarshal(body, &chatRes)
	var invConfID string
	for _, c := range chatRes.Confirmations {
		if c.ToolName == "ent_invites" && c.Status == "pending" {
			invConfID = c.ID
		}
	}
	if invConfID == "" {
		t.Fatal("应生成邀请码待确认单")
	}
	code, body = f.admin.do("POST", "/api/admin/assistant/confirmations/"+invConfID, map[string]bool{"approve": true}, nil)
	expect(t, "确认生成邀请码", code, http.StatusOK, body)
	var invExec struct {
		LiveResult string `json:"live_result"`
	}
	_ = json.Unmarshal(body, &invExec)
	var liveParsed struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal([]byte(invExec.LiveResult), &liveParsed)
	if liveParsed.Code == "" {
		t.Fatalf("live_result 应包含一次性邀请码明文：%s", invExec.LiveResult)
	}
	// 回查持久化会话历史：绝不能出现明文邀请码！
	code, body = f.admin.do("GET", "/api/admin/assistant/sessions/"+itoa(sid), nil, nil)
	expect(t, "回读会话历史", code, http.StatusOK, body)
	if strings.Contains(string(body), liveParsed.Code) {
		t.Fatalf("持久化会话历史与确认单不得保留明文邀请码：%s", liveParsed.Code)
	}

	// 7. 权限回收实时生效：人事管理员拿到待确认单后若被撤销 users.manage，点击确认必须被实时拒绝（403）
	llmStep.Store(0)
	code, body = hrClient.do("POST", "/api/admin/assistant/sessions", map[string]any{}, nil)
	expect(t, "人事管理员新建会话", code, http.StatusCreated, body)
	var hrSess struct {
		Session struct {
			ID int64 `json:"id"`
		} `json:"session"`
	}
	_ = json.Unmarshal(body, &hrSess)
	code, body = hrClient.do("POST", "/api/admin/assistant/sessions/"+itoa(hrSess.Session.ID)+"/messages", map[string]any{
		"content": "新建部门",
	}, nil)
	expect(t, "人事管理员生成建部门确认单", code, http.StatusOK, body)
	_ = json.Unmarshal(body, &chatRes)
	hrConfID := chatRes.Confirmations[0].ID

	// 撤销人事管理员的 users.manage（仅保留 audit.view）
	if err := f.st.SetUserRoles(ctx, hrUser.ID, []int64{auditRole.ID}); err != nil {
		t.Fatal(err)
	}
	code, body = hrClient.do("POST", "/api/admin/assistant/confirmations/"+hrConfID, map[string]bool{"approve": true}, nil)
	expect(t, "权限回收后点击旧确认单应被实时拦截", code, http.StatusForbidden, body)

	// 8. 受控 dsh server 绑定配置加密存储（不泄露明文密钥）+ 连通性测试
	mockDsh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" && r.Header.Get("Authorization") == "Bearer dsh-ctrl-secret-999" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer mockDsh.Close()

	code, body = f.admin.do("PUT", "/api/admin/assistant/config", map[string]any{
		"dsh_server_url":   mockDsh.URL,
		"dsh_server_token": "dsh-ctrl-secret-999",
		"retention_days":   60,
	}, nil)
	expect(t, "保存受控 dsh server 绑定配置", code, http.StatusOK, body)
	if strings.Contains(string(body), "dsh-ctrl-secret-999") {
		t.Fatalf("状态响应绝不能返回明文 dsh_server_token：%s", body)
	}
	code, body = f.admin.do("POST", "/api/admin/assistant/dsh-test", map[string]any{}, nil)
	expect(t, "测试受控 dsh server 连通性", code, http.StatusOK, body)
	var testRes struct {
		OK bool `json:"ok"`
	}
	_ = json.Unmarshal(body, &testRes)
	if !testRes.OK {
		t.Fatalf("受控 dsh server 连通性测试应成功：%s", body)
	}

	// 9. 删除会话改为软归档：本人不可再读，但审计日志和 AI 对话审计接口永久保留完整回放（含已删标记）
	code, body = f.admin.do("DELETE", "/api/admin/assistant/sessions/"+itoa(sid), nil, nil)
	expect(t, "超管删除自己的会话（软归档）", code, http.StatusOK, body)
	code, body = f.admin.do("GET", "/api/admin/assistant/sessions/"+itoa(sid), nil, nil)
	expect(t, "删除后本人无法再读取该会话", code, http.StatusNotFound, body)

	// 无 audit.view 权限的普通员工被拒绝查看对话审计
	code, body = empClient.do("GET", "/api/admin/audit/assistant-sessions", nil, nil)
	expect(t, "普通员工不能查看 AI 对话审计", code, http.StatusForbidden, body)

	// 拥有 audit.view 权限的 hrClient（即使不是会话本人）可只读审计回放已删会话
	code, body = hrClient.do("GET", "/api/admin/audit/assistant-sessions?q=AI安全组", nil, nil)
	expect(t, "审计员查询 AI 对话审计列表", code, http.StatusOK, body)
	var auditList struct {
		Sessions []struct {
			ID        int64   `json:"id"`
			ActorName string  `json:"actor_name"`
			DeletedAt *string `json:"deleted_at"`
		} `json:"sessions"`
	}
	_ = json.Unmarshal(body, &auditList)
	var foundDeleted bool
	for _, s := range auditList.Sessions {
		if s.ID == sid && s.DeletedAt != nil {
			foundDeleted = true
		}
	}
	if !foundDeleted {
		t.Fatalf("AI 对话审计列表应保留已软归档会话 #%d 且带 deleted_at，实际：%s", sid, body)
	}

	code, body = hrClient.do("GET", "/api/admin/audit/assistant-sessions/"+itoa(sid), nil, nil)
	expect(t, "审计员回放已软归档会话详情", code, http.StatusOK, body)
	if strings.Contains(string(body), liveParsed.Code) {
		t.Fatalf("AI 对话审计回放也不得泄露一次性邀请码明文")
	}

	// 10. 验证操作审计包含：会话创建、AI 对话、确认卡生成、确认执行、会话软删、以及零遗漏兜底的连通性检测与退出登录
	allLogs, err := f.st.ListAudit(ctx, store.AuditFilter{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, l := range allLogs {
		seen[l.Action] = true
	}
	for _, want := range []string{
		"assistant.session_create",
		"assistant.chat",
		"assistant.confirm_queue",
		"assistant.confirm_approve",
		"assistant.session_delete",
		"assistant.dsh_test",
	} {
		if !seen[want] {
			t.Fatalf("审计日志缺少预期动作 %q，实际动作集合：%+v", want, seen)
		}
	}

	// 验证退出登录也会留痕 auth.logout
	code, body = hrClient.do("POST", "/api/auth/logout", nil, nil)
	expect(t, "退出登录", code, http.StatusNoContent, body)
	logoutLogs, err := f.st.ListAudit(ctx, store.AuditFilter{Action: "auth.logout", Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if len(logoutLogs) == 0 {
		t.Fatal("退出登录应记录 auth.logout 审计日志")
	}
}

func TestAdminAssistantAppManagementAndImport(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()

	// 为超管分配一个可审核部门任职，以便演示导入应用与部门应用上下架
	code, body := f.admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "产品部"}, nil)
	expect(t, "创建产品部", code, http.StatusCreated, body)
	var dept struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(body, &dept)

	code, body = f.admin.do("GET", "/api/auth/me", nil, nil)
	expect(t, "查超管本人", code, http.StatusOK, body)
	var me struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(body, &me)
	code, body = f.admin.do("PUT", "/api/admin/org/users/"+itoa(me.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{{
			"department_id": dept.ID,
			"is_primary":    true,
			"can_review":    true,
		}},
	}, nil)
	expect(t, "给超管配置部门任职与审核权", code, http.StatusOK, body)

	// 校验管理助手暴露的工具清单：不包含 ent_hub.create，包含 import_app 与 app market 管理动作
	code, body = f.admin.do("GET", "/api/admin/assistant/status", nil, nil)
	expect(t, "查助手状态", code, http.StatusOK, body)
	var status struct {
		Tools []struct {
			Name    string `json:"name"`
			Actions []struct {
				Action string `json:"action"`
			} `json:"actions"`
		} `json:"tools"`
	}
	_ = json.Unmarshal(body, &status)
	hasAction := func(tool, action string) bool {
		for _, tl := range status.Tools {
			if tl.Name != tool {
				continue
			}
			for _, a := range tl.Actions {
				if a.Action == action {
					return true
				}
			}
		}
		return false
	}
	if hasAction("ent_hub", "create") {
		t.Fatal("管理后台 AI 助手不应开放 ent_hub.create（后台只导入应用，不新建应用）")
	}
	for _, pair := range [][2]string{
		{"ent_hub", "import_app"},
		{"ent_hub_admin", "market"},
		{"ent_hub_admin", "app_availability"},
		{"ent_hub_admin", "app_history"},
		{"ent_hub_admin", "preview_audience"},
	} {
		if !hasAction(pair[0], pair[1]) {
			t.Fatalf("管理后台 AI 助手应开放 %s.%s", pair[0], pair[1])
		}
	}

	// 模拟 LLM：收到导入消息后不重复传 file，直接调用 ent_hub.import_app；收到查商城消息时调用 ent_hub_admin.market
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Messages []map[string]any `json:"messages"`
			Tools    []map[string]any `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if len(req.Tools) == 0 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{"role": "assistant", "content": "已为您生成导入确认卡片，请点击确认执行。"},
				}},
			})
			return
		}
		last := req.Messages[len(req.Messages)-1]
		if last["role"] == "tool" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{"role": "assistant", "content": "已查询到应用商城列表。"},
				}},
			})
			return
		}
		lastUser, _ := last["content"].(string)
		if strings.Contains(lastUser, "查看应用商城") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"role": "assistant",
						"tool_calls": []map[string]any{{
							"id":   "call_market_1",
							"type": "function",
							"function": map[string]any{
								"name":      "ent_hub_admin",
								"arguments": `{"action":"market"}`,
							},
						}},
					},
				}},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{
					"role": "assistant",
					"tool_calls": []map[string]any{{
						"id":   "call_import_1",
						"type": "function",
						"function": map[string]any{
							"name":      "ent_hub",
							"arguments": `{"action":"import_app","owner_department_id":` + itoa(dept.ID) + `}`,
						},
					}},
				},
			}},
		})
	}))
	defer mockLLM.Close()

	code, body = f.admin.do("POST", "/api/admin/providers", map[string]any{
		"name":     "mock-app-ai",
		"vendor":   "custom",
		"base_url": mockLLM.URL,
		"api_key":  "sk-mock-secret-app-123",
		"models":   []string{"mock-app-gpt"},
	}, nil)
	expect(t, "注册模型", code, http.StatusCreated, body)
	code, body = f.admin.do("PUT", "/api/admin/assistant/config", map[string]any{"model": "mock-app-gpt"}, nil)
	expect(t, "设默认模型", code, http.StatusOK, body)

	code, body = f.admin.do("POST", "/api/admin/assistant/sessions", map[string]any{"page_path": "/admin/apps"}, nil)
	expect(t, "新建助手会话", code, http.StatusCreated, body)
	var sess struct {
		Session struct {
			ID int64 `json:"id"`
		} `json:"session"`
	}
	_ = json.Unmarshal(body, &sess)

	appFile := map[string]any{
		"format":  "dsh-ent-app",
		"version": 1,
		"app": map[string]any{
			"slug": "ai-imported-travel",
			"spec": map[string]any{
				"title":       "差旅报销助手",
				"description": "协助核对差旅标准与报销流程",
				"persona":     "你是企业差旅报销助手。",
			},
		},
	}
	code, body = f.admin.do("POST", "/api/admin/assistant/sessions/"+itoa(sess.Session.ID)+"/messages", map[string]any{
		"content":       "请导入这个应用到产品部",
		"app_file":      appFile,
		"app_file_name": "travel.ent-app.json",
	}, nil)
	expect(t, "带应用文件发消息生成导入确认单", code, http.StatusOK, body)
	var chatRes struct {
		Confirmations []struct {
			ID      string         `json:"id"`
			Tool    string         `json:"tool_name"`
			Action  string         `json:"action"`
			Preview string         `json:"preview"`
			Args    map[string]any `json:"args"`
		} `json:"confirmations"`
	}
	_ = json.Unmarshal(body, &chatRes)
	if len(chatRes.Confirmations) != 1 || chatRes.Confirmations[0].Tool != "ent_hub" || chatRes.Confirmations[0].Action != "import_app" {
		t.Fatalf("应生成 import_app 确认卡，实际：%s", body)
	}
	if _, isStr := chatRes.Confirmations[0].Args["file"].(string); !isStr {
		t.Fatalf("返回给前端的确认单 args.file 应已裁剪成摘要字符串，实际：%#v", chatRes.Confirmations[0].Args["file"])
	}

	// 管理员点击确认执行
	code, body = f.admin.do("POST", "/api/admin/assistant/confirmations/"+chatRes.Confirmations[0].ID, map[string]bool{"approve": true}, nil)
	expect(t, "确认导入应用", code, http.StatusOK, body)
	if !strings.Contains(string(body), "ai-imported-travel") {
		t.Fatalf("确认执行结果应包含新导入应用标识：%s", body)
	}

	// 用 AI 助手查询应用商城，应能读到刚导入的应用
	code, body = f.admin.do("POST", "/api/admin/assistant/sessions/"+itoa(sess.Session.ID)+"/messages", map[string]any{
		"content": "帮我查看应用商城",
	}, nil)
	expect(t, "助手查询应用商城", code, http.StatusOK, body)
	if !strings.Contains(string(body), "ai-imported-travel") {
		t.Fatalf("助手查商城结果应包含刚导入的 ai-imported-travel：%s", body)
	}
	_ = ctx
}
