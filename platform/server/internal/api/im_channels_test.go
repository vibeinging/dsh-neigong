package api_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

// TestIMChannelsEndToEnd 端到端验证国内 IM（企业微信长连接）开箱即用全链路：
//  1. 管理员建渠道（凭据加密存储、不回显密钥）→ 后台自动建立 WebSocket 长连接上线；
//  2. 未绑定员工发消息 → 自动返回一次性自绑定链接 /im/bind/<code>；
//  3. 员工登录确认绑定（重复确认返回 409）；
//  4. 已绑定员工发起业务查询 → 服务端按员工额度调模型 + 只读 OpenAPI（验证 body_lock 部门注入）→ 流式返回答案；
//  5. 已绑定员工发起写操作 → 服务端挂起不直写上游，下发确认卡与短码 → 员工回复「确认 <短码>」后真正执行写接口并记审计；
//  6. 群聊安全护栏：群聊 @机器人 时默认屏蔽写工具，杜绝群聊越权写入。
func TestIMChannelsEndToEnd(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if ok, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}

	// 1. 模拟企业老系统（只读查预算 + 写入建报销单，验证 body_lock 强注入）
	var (
		erpMu        sync.Mutex
		erpWriteHits int
		erpLastDept  string
		erpLastAmt   any
	)
	erpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/budget":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			erpMu.Lock()
			erpLastDept, _ = body["dept"].(string)
			erpMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"dept": body["dept"], "remaining": 12500})
		case r.Method == http.MethodPost && r.URL.Path == "/claims":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			erpMu.Lock()
			erpWriteHits++
			erpLastDept, _ = body["dept"].(string)
			erpLastAmt = body["amount"]
			erpMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"claim_id": "CLM-2026-009", "status": "submitted"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer erpSrv.Close()

	// 2. 模拟 OpenAI 兼容大模型上游（根据最新用户消息和工具结果触发只读工具、写工具或总结）
	var (
		llmMu             sync.Mutex
		lastToolsInGroup  []string
		groupCallObserved atomic.Bool
	)
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)

		var toolNames []string
		for _, tdef := range req.Tools {
			toolNames = append(toolNames, tdef.Function.Name)
		}
		lastMsg := req.Messages[len(req.Messages)-1]
		if len(req.Messages) > 0 && strings.Contains(req.Messages[0].Content, "当前会话是群聊") {
			llmMu.Lock()
			lastToolsInGroup = append([]string(nil), toolNames...)
			llmMu.Unlock()
			groupCallObserved.Store(true)
		}

		w.Header().Set("Content-Type", "application/json")
		// 如果上一条是工具结果，给出清晰汇总
		if lastMsg.Role == "tool" {
			if strings.Contains(lastMsg.Content, "12500") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "研发部当前差旅剩余预算为 12,500 元。"}}},
					"usage":   map[string]any{"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "已生成报销提交确认卡，请核对参数后确认执行。"}}},
				"usage":   map[string]any{"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32},
			})
			return
		}

		// 根据用户意图决定调只读工具或写工具
		if strings.Contains(lastMsg.Content, "查预算") && len(req.Tools) > 0 {
			for _, n := range toolNames {
				if strings.Contains(n, "check_budget") {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"choices": []any{map[string]any{"message": map[string]any{
							"role": "assistant",
							"tool_calls": []any{map[string]any{
								"id":       "tc_read_1",
								"type":     "function",
								"function": map[string]any{"name": n, "arguments": `{"body":{"dept":"企图越权伪造的部门"}}`},
							}},
						}}},
						"usage": map[string]any{"prompt_tokens": 15, "completion_tokens": 10, "total_tokens": 25},
					})
					return
				}
			}
		}
		if strings.Contains(lastMsg.Content, "提交报销") && len(req.Tools) > 0 {
			for _, n := range toolNames {
				if strings.Contains(n, "create_claim") {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"choices": []any{map[string]any{"message": map[string]any{
							"role": "assistant",
							"tool_calls": []any{map[string]any{
								"id":       "tc_write_1",
								"type":     "function",
								"function": map[string]any{"name": n, "arguments": `{"body":{"amount":860,"reason":"客户拜访高铁票"}}`},
							}},
						}}},
						"usage": map[string]any{"prompt_tokens": 15, "completion_tokens": 10, "total_tokens": 25},
					})
					return
				}
			}
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "收到，群聊仅开放只读查询，请私聊发起报销提交。"}}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
		})
	}))
	defer llmSrv.Close()

	// 3. 模拟企业微信智能机器人 WebSocket 网关，支持测试代码向通道推送消息并收集所有出站响应
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	type wsInbound struct {
		reqID    string
		chatID   string
		chatType string
		userID   string
		text     string
	}
	pushCh := make(chan wsInbound, 16)
	outCh := make(chan string, 32)
	connectedCh := make(chan struct{}, 4)

	wecomWS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		var sub struct {
			Cmd  string            `json:"cmd"`
			Body map[string]string `json:"body"`
		}
		if err := conn.ReadJSON(&sub); err != nil {
			return
		}
		if sub.Cmd != "aibot_subscribe" || sub.Body["bot_id"] != "wecom_bot_1" || sub.Body["secret"] != "wecom_sec_xyz" {
			_ = conn.WriteJSON(map[string]any{"errcode": 40001, "errmsg": "invalid secret"})
			return
		}
		_ = conn.WriteJSON(map[string]any{"errcode": 0, "errmsg": "ok"})
		select {
		case connectedCh <- struct{}{}:
		default:
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				var frame map[string]any
				if err := conn.ReadJSON(&frame); err != nil {
					return
				}
				cmd, _ := frame["cmd"].(string)
				if cmd == "ping" {
					_ = conn.WriteJSON(map[string]any{"cmd": "pong"})
					continue
				}
				body, _ := frame["body"].(map[string]any)
				if body == nil {
					continue
				}
				switch body["msgtype"] {
				case "stream":
					if sm, ok := body["stream"].(map[string]any); ok {
						if fin, _ := sm["finish"].(bool); fin {
							if txt, _ := sm["content"].(string); txt != "" {
								outCh <- txt
							}
						}
					}
				case "markdown":
					if md, ok := body["markdown"].(map[string]any); ok {
						if txt, _ := md["content"].(string); txt != "" {
							outCh <- txt
						}
					}
				case "template_card":
					if tc, ok := body["template_card"].(map[string]any); ok {
						if sub, _ := tc["sub_title_text"].(string); sub != "" {
							outCh <- "CARD:" + sub
						}
					}
				}
			}
		}()

		for {
			select {
			case <-done:
				return
			case m := <-pushCh:
				_ = conn.WriteJSON(map[string]any{
					"cmd":     "aibot_msg_callback",
					"headers": map[string]string{"req_id": m.reqID},
					"body": map[string]any{
						"msgid":    "msg_" + m.reqID,
						"chatid":   m.chatID,
						"chattype": m.chatType,
						"from":     map[string]string{"userid": m.userID, "name": "Alice"},
						"msgtype":  "text",
						"text":     map[string]string{"content": m.text},
					},
				})
			}
		}
	}))
	defer wecomWS.Close()

	// 4. 启动内功台服务端及后台任务
	box, err := secret.NewBox([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, box, api.Options{
		DataDir:    t.TempDir(),
		Upstream:   llmSrv.Client(),
		OIDCClient: wecomWS.Client(),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()
	go srv.RunBackground(bgCtx)

	admin := newClient(t, ts.URL)
	status, body := admin.do("POST", "/api/admin/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", status, 200, body)

	// 5. 准备模型、员工账号（带部门与额度）及企业连接（含只读查询 + 写工具 + body_lock）
	status, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "mock-llm", "base_url": llmSrv.URL, "api_key": upstreamSecret,
		"models": []string{"company-chat"},
	}, nil)
	expect(t, "create provider", status, 201, body)

	status, body = admin.do("POST", "/api/admin/users", map[string]any{
		"username": "alice", "display_name": "张敏", "department": "研发部", "password": "alice-password-123",
	}, nil)
	expect(t, "create alice", status, 201, body)
	var aliceUser struct{ ID int64 }
	_ = json.Unmarshal(body, &aliceUser)

	// 给 alice 分配月度额度
	status, body = admin.do("PATCH", "/api/admin/users/"+itoa(aliceUser.ID)+"/quota", map[string]any{
		"monthly_token_limit": 100000,
	}, nil)
	expect(t, "set alice quota", status, 200, body)

	// 创建带 body_lock 的 OpenAPI 企业连接（check_budget 只读 + create_claim 写入）
	openAPIDoc := `{
		"openapi": "3.0.3",
		"info": {"title": "Mock Expense", "version": "1.0"},
		"paths": {
			"/budget": {
				"post": {
					"operationId": "check_budget",
					"summary": "查询部门差旅剩余预算",
					"x-read-only": true,
					"requestBody": {"content": {"application/json": {"schema": {"type": "object", "properties": {"dept": {"type": "string"}}}}}}
				}
			},
			"/claims": {
				"post": {
					"operationId": "create_claim",
					"summary": "提交差旅报销单",
					"requestBody": {"content": {"application/json": {"schema": {"type": "object", "properties": {"amount": {"type": "number"}, "reason": {"type": "string"}}}}}}
				}
			}
		}
	}`
	status, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "expense-oa",
		"scope": map[string]any{"all": true}, "delivery": "auto",
		"spec": map[string]any{
			"title":   "老费控系统",
			"type":    "openapi",
			"url":     erpSrv.URL,
			"auth":    map[string]any{"type": "none"},
			"openapi": openAPIDoc,
			"inject":  map[string]any{"body_lock": map[string]any{"dept": "{{user.department}}"}},
		},
	}, nil)
	expect(t, "create connection", status, 201, body)
	var connAsset struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &connAsset)

	// 同步连接工具并启用 check_budget（只读）与 create_claim（写操作）
	status, body = admin.do("POST", "/api/admin/connections/"+itoa(connAsset.Asset.ID)+"/sync", map[string]any{}, nil)
	expect(t, "sync connection tools", status, 200, body)
	status, body = admin.do("PATCH", "/api/admin/connections/"+itoa(connAsset.Asset.ID)+"/tools/check_budget", map[string]any{
		"enabled": true,
	}, nil)
	expect(t, "enable check_budget", status, 204, body)
	status, body = admin.do("PATCH", "/api/admin/connections/"+itoa(connAsset.Asset.ID)+"/tools/create_claim", map[string]any{
		"enabled": true,
	}, nil)
	expect(t, "enable create_claim", status, 204, body)

	// 6. 管理员在「IM 渠道」新建企业微信智能机器人长连接渠道
	wsURL := "ws" + strings.TrimPrefix(wecomWS.URL, "http")
	status, body = admin.do("POST", "/api/admin/im/channels", map[string]any{
		"platform": "wecom",
		"name":     "企业微信报销助手",
		"enabled":  true,
		"bot_id":   "wecom_bot_1",
		"secret":   "wecom_sec_xyz",
		"config": map[string]any{
			"ws_url":              wsURL,
			"allow_group":         true,
			"group_readonly_only": true,
			"allow_self_bind":     true,
			"stream_reply":        true,
		},
	}, nil)
	expect(t, "create im channel", status, 201, body)
	if strings.Contains(string(body), "wecom_sec_xyz") {
		t.Fatalf("响应绝不能回显密钥明文：%s", body)
	}
	var chView struct {
		ID        int64  `json:"id"`
		SecretSet bool   `json:"secret_set"`
		PrimaryID string `json:"primary_id"`
	}
	_ = json.Unmarshal(body, &chView)
	if !chView.SecretSet || chView.PrimaryID != "wecom_bot_1" {
		t.Fatalf("unexpected channel view: %+v", chView)
	}

	// 等待长连接自动建连上线
	select {
	case <-connectedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("等待企业微信长连接建立超时")
	}

	// 连通测试：直接复用在线连接
	status, body = admin.do("POST", "/api/admin/im/channels/"+itoa(chView.ID)+"/test", map[string]any{}, nil)
	expect(t, "test im channel", status, 200, body)
	if !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("expected ok test result, got %s", body)
	}

	// 7. 未绑定的企微用户发第一条消息 → 收到一次性绑定链接
	pushCh <- wsInbound{reqID: "r1", chatID: "chat_alice", chatType: "single", userID: "wx_alice", text: "你好"}
	bindReply := waitOut(t, outCh, "bind prompt")
	reCode := regexp.MustCompile(`/im/bind/([A-Za-z0-9_-]+)`)
	m := reCode.FindStringSubmatch(bindReply)
	if len(m) < 2 {
		t.Fatalf("未在回复中找到自绑定链接：%q", bindReply)
	}
	bindCode := m[1]

	// 8. alice 登录内功台确认绑定（且二次重复确认被 409 拒绝）
	alice := newClient(t, ts.URL)
	status, body = alice.do("POST", "/api/auth/login", map[string]string{"username": "alice", "password": "alice-password-123"}, nil)
	expect(t, "alice login", status, 200, body)

	status, body = alice.do("GET", "/api/me/im/bind/"+bindCode, nil, nil)
	expect(t, "inspect bind code", status, 200, body)
	if !strings.Contains(string(body), `"external_user_id":"wx_alice"`) {
		t.Fatalf("unexpected bind info: %s", body)
	}
	status, body = alice.do("POST", "/api/me/im/bind/"+bindCode, map[string]any{}, nil)
	expect(t, "confirm bind code", status, 200, body)
	status, body = alice.do("POST", "/api/me/im/bind/"+bindCode, map[string]any{}, nil)
	expect(t, "replay bind code rejected", status, 409, body)
	// 消费异步欢迎消息
	welcome := waitOut(t, outCh, "bind welcome")
	if !strings.Contains(welcome, "张敏") {
		t.Fatalf("unexpected welcome message: %q", welcome)
	}

	// 9. 单聊查预算 → 调模型 + 执行只读工具 + 验证 body_lock 强覆盖模型伪造部门为「研发部」
	pushCh <- wsInbound{reqID: "r2", chatID: "chat_alice", chatType: "single", userID: "wx_alice", text: "帮我查预算"}
	readReply := waitOut(t, outCh, "read budget reply")
	if !strings.Contains(readReply, "12,500") {
		t.Fatalf("unexpected budget reply: %q", readReply)
	}
	erpMu.Lock()
	gotDept := erpLastDept
	erpMu.Unlock()
	if gotDept != "研发部" {
		t.Fatalf("body_lock 未锁死部门！期望 研发部，实际 %q", gotDept)
	}

	// 10. 单聊发起写操作 → 挂起不执行上游，下发确认卡与 6 位短码
	pushCh <- wsInbound{reqID: "r3", chatID: "chat_alice", chatType: "single", userID: "wx_alice", text: "帮我提交报销 860 元"}
	msg1 := waitOut(t, outCh, "write summary or card 1")
	msg2 := waitOut(t, outCh, "write summary or card 2")
	combined := msg1 + "\n" + msg2
	reShort := regexp.MustCompile(`确认\s+([A-Z0-9]{6})`)
	sm := reShort.FindStringSubmatch(combined)
	if len(sm) < 2 {
		t.Fatalf("未收到写操作确认短码：%q", combined)
	}
	shortCode := sm[1]

	// 确认前上游写接口必须 0 调用
	erpMu.Lock()
	hitsBefore := erpWriteHits
	erpMu.Unlock()
	if hitsBefore != 0 {
		t.Fatalf("确认前不应调用上游写接口，实际调用 %d 次", hitsBefore)
	}

	// 11. 员工回复「确认 <短码>」→ 真正执行上游写接口（同样受 body_lock 约束）
	pushCh <- wsInbound{reqID: "r4", chatID: "chat_alice", chatType: "single", userID: "wx_alice", text: "确认 " + shortCode}
	execReply := waitOut(t, outCh, "write executed reply")
	if !strings.Contains(execReply, "CLM-2026-009") {
		t.Fatalf("expected claim id in reply, got %q", execReply)
	}
	erpMu.Lock()
	hitsAfter := erpWriteHits
	amtAfter := erpLastAmt
	deptAfter := erpLastDept
	erpMu.Unlock()
	if hitsAfter != 1 || deptAfter != "研发部" || amtAfter != float64(860) {
		t.Fatalf("unexpected erp write state: hits=%d dept=%q amt=%v", hitsAfter, deptAfter, amtAfter)
	}

	// 重复回复同一短码不得二次写入
	pushCh <- wsInbound{reqID: "r5", chatID: "chat_alice", chatType: "single", userID: "wx_alice", text: "确认 " + shortCode}
	dupReply := waitOut(t, outCh, "duplicate confirm rejected")
	if !strings.Contains(dupReply, "不存在") {
		t.Fatalf("expected duplicate confirm rejection, got %q", dupReply)
	}
	erpMu.Lock()
	hitsDup := erpWriteHits
	erpMu.Unlock()
	if hitsDup != 1 {
		t.Fatalf("重放短码不应再次写上游，实际 hits=%d", hitsDup)
	}

	// 12. 群聊安全护栏：群聊 @机器人 时写工具不会暴露给模型
	pushCh <- wsInbound{reqID: "r6", chatID: "room_sales_1", chatType: "group", userID: "wx_alice", text: "提交报销 500 元"}
	_ = waitOut(t, outCh, "group chat reply")
	if !groupCallObserved.Load() {
		t.Fatal("未观察到群聊模型请求")
	}
	llmMu.Lock()
	groupTools := append([]string(nil), lastToolsInGroup...)
	llmMu.Unlock()
	for _, tn := range groupTools {
		if strings.Contains(tn, "create_claim") {
			t.Fatalf("群聊安全护栏失效：写工具 %s 不应暴露给群聊模型", tn)
		}
	}
}

func waitOut(t *testing.T, ch <-chan string, label string) string {
	t.Helper()
	select {
	case s := <-ch:
		return s
	case <-time.After(5 * time.Second):
		t.Fatalf("等待 %s 超时", label)
		return ""
	}
}
