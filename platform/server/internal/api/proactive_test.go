package api_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/im"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type mockProactiveIMDriver struct {
	mu           sync.Mutex
	directTexts  []string
	sentTexts    []string
	directCards  []im.ConfirmCard
	onMessageCB  func(ctx context.Context, msg im.IncomingMessage)
	cardActionCB func(ctx context.Context, ev im.CardActionEvent) im.CardActionResponse
	readyCh      chan struct{}
	readyOnce    sync.Once
}

func (m *mockProactiveIMDriver) Platform() string { return im.PlatformFeishu }
func (m *mockProactiveIMDriver) Run(ctx context.Context, cb im.Callbacks) error {
	m.mu.Lock()
	m.onMessageCB = cb.OnMessage
	m.cardActionCB = cb.OnCardAction
	m.mu.Unlock()
	m.readyOnce.Do(func() {
		if m.readyCh != nil {
			close(m.readyCh)
		}
	})
	if cb.OnConnected != nil {
		cb.OnConnected("mock connected")
	}
	<-ctx.Done()
	return ctx.Err()
}
func (m *mockProactiveIMDriver) Test(context.Context, string) im.TestResult {
	return im.TestResult{OK: true}
}
func (m *mockProactiveIMDriver) StartStream(context.Context, im.IncomingMessage, string) (im.StreamReply, error) {
	return nil, nil
}
func (m *mockProactiveIMDriver) SendText(_ context.Context, _ im.IncomingMessage, markdown string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sentTexts = append(m.sentTexts, markdown)
	return fmt.Sprintf("reply-%d", len(m.sentTexts)), nil
}
func (m *mockProactiveIMDriver) SendConfirmCard(context.Context, im.IncomingMessage, im.ConfirmCard) (string, error) {
	return "msg-card", nil
}
func (m *mockProactiveIMDriver) SendDirectText(_ context.Context, _ string, markdown string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.directTexts = append(m.directTexts, markdown)
	return fmt.Sprintf("txt-%d", len(m.directTexts)), nil
}
func (m *mockProactiveIMDriver) SendDirectConfirmCard(_ context.Context, _ string, card im.ConfirmCard) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.directCards = append(m.directCards, card)
	return fmt.Sprintf("card-%d", len(m.directCards)), nil
}
func (m *mockProactiveIMDriver) counts() (texts, cards int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.directTexts), len(m.directCards)
}

type proactiveEnv struct {
	st             *store.Store
	srv            *api.Server
	ts             *httptest.Server
	admin          *client
	owner          store.User
	channelID      int64
	mockDrv        *mockProactiveIMDriver
	upstreamWrites *atomic.Int32
	llmCalls       *atomic.Int32
}

func newProactiveEnv(t *testing.T, llmHandler func(round int, reqBody map[string]any) map[string]any) *proactiveEnv {
	t.Helper()
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}

	mockDrv := &mockProactiveIMDriver{readyCh: make(chan struct{})}
	var upstreamWrites atomic.Int32
	erp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/inventory/low":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{{"sku": "SKU-88", "stock": 2, "min": 10}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/purchase/orders":
			upstreamWrites.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"po_id": "PO-901", "status": "created"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(erp.Close)

	var llmCalls atomic.Int32
	llmMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		cur := int(llmCalls.Add(1))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(llmHandler(cur, body))
	}))
	t.Cleanup(llmMock.Close)

	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{
		DataDir:  t.TempDir(),
		Upstream: llmMock.Client(),
		IMDriverFactory: func(string, im.Credentials, im.ChannelConfig, *http.Client) (im.Driver, error) {
			return mockDrv, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	bgCtx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go srv.RunBackground(bgCtx)

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)

	// 配模型供应商与对外模型（并设置单价以便测试费用统计与预算熔断）
	code, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "proactive-llm", "base_url": llmMock.URL, "api_key": "sk-mock",
		"models": []string{"proactive-chat"},
	}, nil)
	expect(t, "创建模型供应商", code, 201, body)
	models, err := st.ListModels(ctx)
	if err != nil || len(models) == 0 {
		t.Fatalf("ListModels: %v (len=%d)", err, len(models))
	}
	inFen, outFen := int64(20_000), int64(20_000)
	if err := st.UpdateModel(ctx, models[0].ID, store.ModelPatch{
		InputPriceFenPerM: &inFen, OutputPriceFenPerM: &outFen,
	}); err != nil {
		t.Fatalf("UpdateModel pricing: %v", err)
	}

	// 注册企业 OpenAPI 连接（含只读 list_low + 写入 create_po）
	openAPIDoc := `{
		"openapi": "3.0.3",
		"info": {"title": "Mock ERP", "version": "1.0"},
		"paths": {
			"/inventory/low": {
				"get": {
					"operationId": "list_low",
					"summary": "查询低库存",
					"x-read-only": true
				}
			},
			"/purchase/orders": {
				"post": {
					"operationId": "create_po",
					"summary": "提交采购单",
					"requestBody": {"content": {"application/json": {"schema": {"type": "object", "properties": {"sku": {"type": "string"}, "qty": {"type": "number"}}}}}}
				}
			}
		}
	}`
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "erp-proactive", "scope": map[string]any{"all": true}, "delivery": "auto",
		"spec": map[string]any{
			"title":   "采购 ERP",
			"type":    "openapi",
			"url":     erp.URL,
			"auth":    map[string]any{"type": "none"},
			"openapi": openAPIDoc,
		},
	}, nil)
	expect(t, "创建采购 ERP 连接", code, 201, body)
	connID := decode[struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}](t, body).Asset.ID
	code, body = admin.do("POST", fmt.Sprintf("/api/admin/connections/%d/sync", connID), map[string]any{}, nil)
	expect(t, "同步 ERP 工具", code, 200, body)
	code, body = admin.do("PATCH", fmt.Sprintf("/api/admin/connections/%d/tools/list_low", connID), map[string]any{"enabled": true}, nil)
	expect(t, "启用 list_low", code, 204, body)
	code, body = admin.do("PATCH", fmt.Sprintf("/api/admin/connections/%d/tools/create_po", connID), map[string]any{"enabled": true}, nil)
	expect(t, "启用 create_po", code, 204, body)

	// 创建责任员工与飞书 IM 渠道并绑定外部身份
	code, body = admin.do("POST", "/api/admin/users", map[string]any{
		"username": "proactive-buyer", "password": "employee-password-1", "display_name": "张采购", "department": "采购部",
		"monthly_token_limit": 1_000_000,
	}, nil)
	expect(t, "创建采购员", code, 201, body)
	owner := decode[store.User](t, body)

	code, body = admin.do("POST", "/api/admin/im/channels", map[string]any{
		"platform": im.PlatformFeishu, "name": "飞书主动推送", "enabled": true, "mode": store.IMModeLongConn,
		"app_id": "cli_test", "app_secret": "sec_test",
	}, nil)
	expect(t, "创建飞书渠道", code, 201, body)
	chID := decode[struct {
		ID int64 `json:"id"`
	}](t, body).ID

	select {
	case <-mockDrv.readyCh:
	case <-time.After(3 * time.Second):
		t.Fatal("mock IM driver Run did not start")
	}

	code, body = admin.do("POST", "/api/admin/im/bindings", map[string]any{
		"platform": im.PlatformFeishu, "external_user_id": "ou_buyer_1",
		"external_name": "张采购", "user_id": owner.ID,
	}, nil)
	expect(t, "绑定飞书账号", code, 201, body)

	return &proactiveEnv{
		st:             st,
		srv:            srv,
		ts:             ts,
		admin:          admin,
		owner:          owner,
		channelID:      chID,
		mockDrv:        mockDrv,
		upstreamWrites: &upstreamWrites,
		llmCalls:       &llmCalls,
	}
}

func TestProactiveEndToEndWriteConfirmAndInbox(t *testing.T) {
	env := newProactiveEnv(t, func(round int, _ map[string]any) map[string]any {
		switch round%3 {
		case 1:
			return map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"content": "",
						"tool_calls": []map[string]any{{
							"id": "c1", "type": "function",
							"function": map[string]any{"name": "erp-proactive__list_low", "arguments": `{}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 120, "completion_tokens": 30},
			}
		case 2:
			return map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"content": "",
						"tool_calls": []map[string]any{{
							"id": "c2", "type": "function",
							"function": map[string]any{"name": "erp-proactive__create_po", "arguments": `{"sku":"SKU-88","qty":50}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 160, "completion_tokens": 40},
			}
		default:
			return map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"content": "SKU-88 仅余 2 件（低于阈值 10），已起草补货 50 件请核对确认。",
					},
				}},
				"usage": map[string]any{"prompt_tokens": 180, "completion_tokens": 35},
			}
		}
	})

	// 1. 创建主动巡检任务
	code, body := env.admin.do("POST", "/api/proactive/tasks", map[string]any{
		"slug": "sku-watch", "title": "库存低位预警", "trigger_kind": "cron", "cron_expr": "0 9 * * 1-5",
		"run_as_user_id": env.owner.ID, "model_name": "proactive-chat", "prompt_template": "检查低库存并给出补货建议",
		"target_channel_id": env.channelID, "target_chat_type": "single", "target_external_id": "ou_buyer_1",
	}, nil)
	expect(t, "创建主动任务", code, 201, body)
	taskID := decode[struct {
		Task struct {
			ID int64 `json:"id"`
		} `json:"task"`
	}](t, body).Task.ID

	// 2. Dry-Run 试跑：应返回拟调用写工具预览与用量，但不发 IM、不建待确认单、不改上游库存
	code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/dry-run", taskID), nil, nil)
	expect(t, "Dry-Run 试跑", code, 200, body)
	dryRes := decode[struct {
		DryRun          bool             `json:"dry_run"`
		WouldWriteTools []map[string]any `json:"would_write_tools"`
		PromptTokens    int              `json:"prompt_tokens"`
	}](t, body)
	if !dryRes.DryRun || len(dryRes.WouldWriteTools) != 1 || dryRes.PromptTokens == 0 {
		t.Fatalf("unexpected dry-run result: %+v", dryRes)
	}
	if txtCnt, cardCnt := env.mockDrv.counts(); txtCnt != 0 || cardCnt != 0 || env.upstreamWrites.Load() != 0 {
		t.Fatalf("dry-run must not send IM or call write tool (txt=%d card=%d writes=%d)", txtCnt, cardCnt, env.upstreamWrites.Load())
	}

	// 3. 真实触发执行（2 次，验证两种闭环通道：IM 卡片回调批准 + Web 待办中心批准）：
	for i := 0; i < 2; i++ {
		code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/trigger", taskID), nil, nil)
		expect(t, "手动触发巡检", code, 200, body)
	}
	txtCnt, cardCnt := env.mockDrv.counts()
	if txtCnt != 2 || cardCnt != 2 {
		t.Fatalf("expected 2 IM texts + 2 IM confirm cards, got txt=%d card=%d", txtCnt, cardCnt)
	}
	if env.upstreamWrites.Load() != 0 {
		t.Fatalf("proactive background run must NEVER auto-execute write tool! writes=%d", env.upstreamWrites.Load())
	}

	// 4A. 通过 IM 长连接交互卡片按钮批准第 1 张卡 -> 上游写入恰好执行 1 次，且 Inbox 对应记录同步完结
	env.mockDrv.mu.Lock()
	card0 := env.mockDrv.directCards[0]
	cb := env.mockDrv.cardActionCB
	env.mockDrv.mu.Unlock()
	cardResp := cb(context.Background(), im.CardActionEvent{
		Platform: im.PlatformFeishu, ExternalUserID: "ou_buyer_1", ActionID: card0.ActionID, Decision: "approve",
	})
	if !cardResp.OK || env.upstreamWrites.Load() != 1 {
		t.Fatalf("IM card approve failed: resp=%+v writes=%d", cardResp, env.upstreamWrites.Load())
	}

	// 4B. 员工登录 Web 端打开独立「待办确认与发现中心」，看到第 2 项待确认写单后批准 -> 上游写入计 2 次
	buyerCli := newClient(t, env.ts.URL)
	code, body = buyerCli.do("POST", "/api/auth/authorize-login", map[string]string{"username": env.owner.Username, "password": "employee-password-1"}, nil)
	expect(t, "采购员登录待办中心", code, 200, body)

	code, body = buyerCli.do("GET", "/api/proactive/inbox", nil, nil)
	expect(t, "读取待办确认中心", code, 200, body)
	inbox := decode[struct {
		PendingActions []struct {
			ID     string `json:"id"`
			Status string `json:"status"`
		} `json:"pending_actions"`
		RecentFindings []map[string]any `json:"recent_findings"`
	}](t, body)
	if len(inbox.PendingActions) != 2 || len(inbox.RecentFindings) < 2 {
		t.Fatalf("unexpected inbox: %+v", inbox)
	}

	var secondPendingID string
	for _, act := range inbox.PendingActions {
		if act.Status == store.ProactiveActionPending {
			secondPendingID = act.ID
			break
		}
	}
	if secondPendingID == "" {
		t.Fatalf("expected 1 remaining pending action in inbox, got %+v", inbox.PendingActions)
	}

	code, body = buyerCli.do("POST", "/api/proactive/inbox/"+secondPendingID+"/decide", map[string]any{"approve": true}, nil)
	expect(t, "待办中心批准写单", code, 200, body)
	if env.upstreamWrites.Load() != 2 {
		t.Fatalf("expected 2 upstream writes total, got %d", env.upstreamWrites.Load())
	}

	// 重复确认同一个确认单 -> 409，不重复写入
	code, _ = buyerCli.do("POST", "/api/proactive/inbox/"+secondPendingID+"/decide", map[string]any{"approve": true}, nil)
	if code != 409 || env.upstreamWrites.Load() != 2 {
		t.Fatalf("expected 409 on duplicate approve, got code=%d writes=%d", code, env.upstreamWrites.Load())
	}
}

func TestProactiveSilenceCooldownOffboardingBudgetAndWebhook(t *testing.T) {
	var callNum atomic.Int32
	env := newProactiveEnv(t, func(_ int, _ map[string]any) map[string]any {
		n := callNum.Add(1)
		content := "NO_ACTION"
		if n >= 2 {
			content = "发现重复异常告警 A"
		}
		return map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": content}}},
			"usage":   map[string]any{"prompt_tokens": 500, "completion_tokens": 100},
		}
	})

	// 1. 测试 NO_ACTION 静默 + 指纹冷却期去重
	code, body := env.admin.do("POST", "/api/proactive/tasks", map[string]any{
		"slug": "silence-watch", "title": "静默测试任务", "trigger_kind": "heartbeat", "interval_sec": 60,
		"run_as_user_id": env.owner.ID, "model_name": "proactive-chat", "prompt_template": "检查是否有新异常",
		"cooldown_sec": 3600, "target_channel_id": env.channelID, "target_external_id": "ou_buyer_1",
	}, nil)
	expect(t, "创建心跳任务", code, 201, body)
	silenceTaskID := decode[struct {
		Task struct {
			ID int64 `json:"id"`
		} `json:"task"`
	}](t, body).Task.ID

	// 第 1 次：NO_ACTION -> 0 条 IM 消息
	code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/trigger", silenceTaskID), nil, nil)
	expect(t, "第 1 次触发(静默)", code, 200, body)
	if st := decode[struct {
		Run struct{ Status string } `json:"run"`
	}](t, body).Run.Status; st != store.ProactiveRunNoAction {
		t.Fatalf("expected no_action, got %s", st)
	}
	if txt, _ := env.mockDrv.counts(); txt != 0 {
		t.Fatalf("NO_ACTION must send 0 IM texts, got %d", txt)
	}

	// 第 2 次：首次异常 -> 发送 1 条通知
	code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/trigger", silenceTaskID), nil, nil)
	expect(t, "第 2 次触发(异常)", code, 200, body)
	if st := decode[struct {
		Run struct{ Status string } `json:"run"`
	}](t, body).Run.Status; st != store.ProactiveRunNotified {
		t.Fatalf("expected notified, got %s", st)
	}

	// 第 3 次（相同摘要且在 cooldown 内）：skipped_cooldown -> 不重复发消息
	code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/trigger", silenceTaskID), nil, nil)
	expect(t, "第 3 次触发(冷却去重)", code, 200, body)
	if st := decode[struct {
		Run struct{ Status string } `json:"run"`
	}](t, body).Run.Status; st != store.ProactiveRunSkippedCooldown {
		t.Fatalf("expected skipped_cooldown, got %s", st)
	}
	if txt, _ := env.mockDrv.counts(); txt != 1 {
		t.Fatalf("cooldown must keep IM count at 1, got %d", txt)
	}

	// 2. Webhook 验签（错签名 401）+ X-Delivery-ID 幂等防重放 + 月度预算超限熔断
	code, body = env.admin.do("POST", "/api/proactive/tasks", map[string]any{
		"slug": "wh-budget-watch", "title": "Webhook 与预算测试", "trigger_kind": "webhook",
		"run_as_user_id": env.owner.ID, "model_name": "proactive-chat", "prompt_template": "分析事件",
		"monthly_fen_limit": 1,
	}, nil)
	expect(t, "创建 Webhook 任务", code, 201, body)
	whResp := decode[struct {
		Task struct {
			ID int64 `json:"id"`
		} `json:"task"`
		WebhookSecret string `json:"webhook_secret"`
	}](t, body)
	payload := []byte(`{"event":"pr_opened","id":42}`)

	// 错签名 -> 401
	reqBad, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/api/hooks/proactive/%d", env.ts.URL, whResp.Task.ID), bytes.NewReader(payload))
	reqBad.Header.Set("X-Neigong-Signature", "sha256=deadbeef")
	respBad, err := http.DefaultClient.Do(reqBad)
	if err != nil || respBad.StatusCode != 401 {
		t.Fatalf("expected 401 for bad signature, got %v err=%v", respBad, err)
	}
	respBad.Body.Close()

	// 正确签名 -> 第 1 次调 LLM，重复 X-Delivery-ID -> 幂等返回不重复调 LLM
	mac := hmac.New(sha256.New, []byte(whResp.WebhookSecret))
	_, _ = mac.Write(payload)
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	beforeCalls := callNum.Load()
	for i := 0; i < 2; i++ {
		reqOK, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/api/hooks/proactive/%d", env.ts.URL, whResp.Task.ID), bytes.NewReader(payload))
		reqOK.Header.Set("X-Neigong-Signature", sig)
		reqOK.Header.Set("X-Delivery-ID", "evt-42")
		respOK, err := http.DefaultClient.Do(reqOK)
		if err != nil || respOK.StatusCode != 200 {
			t.Fatalf("webhook call %d failed: %v %v", i+1, respOK, err)
		}
		respOK.Body.Close()
	}
	if callNum.Load() != beforeCalls+1 {
		t.Fatalf("duplicate X-Delivery-ID must only invoke LLM once; before=%d now=%d", beforeCalls, callNum.Load())
	}

	// 新 delivery_id 触发：因第 1 次已消耗 >= 1 分，触发预算熔断 -> paused_budget
	reqOver, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/api/hooks/proactive/%d", env.ts.URL, whResp.Task.ID), bytes.NewReader(payload))
	reqOver.Header.Set("X-Neigong-Signature", sig)
	reqOver.Header.Set("X-Delivery-ID", "evt-43")
	respOver, _ := http.DefaultClient.Do(reqOver)
	respOver.Body.Close()
	gotBudget, _ := env.st.GetProactiveTask(context.Background(), whResp.Task.ID)
	if gotBudget.Status != store.ProactiveStatusPausedBudget {
		t.Fatalf("expected status=paused_budget after exceeding monthly_fen_limit, got %s", gotBudget.Status)
	}

	// 3. 离职热熔断：禁用负责人账号 -> 下次触发立刻自动熔断为 paused_offboarded 且不调 LLM
	disabled := true
	if err := env.st.UpdateUser(context.Background(), env.owner.ID, store.UserPatch{Disabled: &disabled}); err != nil {
		t.Fatalf("disable owner: %v", err)
	}
	callsBeforeOffboard := callNum.Load()
	code, body = env.admin.do("POST", fmt.Sprintf("/api/proactive/tasks/%d/trigger", silenceTaskID), nil, nil)
	expect(t, "触发离职员工任务(自动熔断)", code, 200, body)
	if callNum.Load() != callsBeforeOffboard {
		t.Fatal("offboarded user's task must not invoke LLM")
	}
	gotOff, _ := env.st.GetProactiveTask(context.Background(), silenceTaskID)
	if gotOff.Status != store.ProactiveStatusPausedOffboarded {
		t.Fatalf("expected status=paused_offboarded, got %s", gotOff.Status)
	}
}

func TestPersonalAgentRoutinesMemoriesAndMorningBriefing(t *testing.T) {
	var (
		mu             sync.Mutex
		capturedSystem []string
	)
	env := newProactiveEnv(t, func(round int, reqBody map[string]any) map[string]any {
		if msgs, ok := reqBody["messages"].([]any); ok && len(msgs) > 0 {
			if sys, ok := msgs[0].(map[string]any); ok {
				mu.Lock()
				capturedSystem = append(capturedSystem, fmt.Sprint(sys["content"]))
				mu.Unlock()
			}
		}
		return map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{
					"content": fmt.Sprintf("个人分身动态 #%d：有 2 条需要今天关注。", round),
				},
			}},
			"usage": map[string]any{"prompt_tokens": 110, "completion_tokens": 25},
		}
	})

	// 创建另一位普通员工，用来校验跨用户隔离边界
	code, body := env.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "other-emp", "password": "employee-password-2", "display_name": "李同事",
		"monthly_token_limit": 100000,
	}, nil)
	expect(t, "创建对比员工", code, 201, body)

	ownerCli := newClient(t, env.ts.URL)
	code, body = ownerCli.do("POST", "/api/auth/authorize-login", map[string]string{
		"username": env.owner.Username, "password": "employee-password-1",
	}, nil)
	expect(t, "员工登录个人工作台", code, 200, body)

	otherCli := newClient(t, env.ts.URL)
	code, body = otherCli.do("POST", "/api/auth/authorize-login", map[string]string{
		"username": "other-emp", "password": "employee-password-2",
	}, nil)
	expect(t, "对比员工登录", code, 200, body)

	// 1. 员工写入个人记忆（含疑似凭据 Bearer sk-secret1234567890 -> 必须自动脱敏），并验证跨员工隔离
	code, body = ownerCli.do("POST", "/api/me/memories", map[string]any{
		"kind": "preference", "title": "汇报口径", "pinned": true,
		"content": "每天早报先列关键指标再列风险，不要出现 Bearer sk-secret1234567890",
	}, nil)
	expect(t, "员工写入个人记忆", code, 201, body)
	memResp := decode[struct {
		Memory struct {
			ID      int64  `json:"id"`
			Content string `json:"content"`
		} `json:"memory"`
	}](t, body)
	if strings.Contains(memResp.Memory.Content, "sk-secret1234567890") {
		t.Fatalf("expected secret token to be redacted from memory, got %s", memResp.Memory.Content)
	}
	code, _ = otherCli.do("DELETE", fmt.Sprintf("/api/me/memories/%d", memResp.Memory.ID), nil, nil)
	if code != 404 {
		t.Fatalf("expected 404 when another employee deletes owner's memory, got %d", code)
	}

	// 2. 员工自助创建 2 个开启「晨报聚合（morning_briefing）」的个人定时分身
	var taskIDs []int64
	for i := 1; i <= 2; i++ {
		code, body = ownerCli.do("POST", "/api/proactive/my/tasks", map[string]any{
			"title":           fmt.Sprintf("个人分身巡检 %d", i),
			"trigger_kind":    "cron",
			"cron_expr":       "30 8 * * 1-5",
			"delivery_mode":   "morning_briefing",
			"briefing_hour":   9,
			"silence_mode":    "actionable_only",
			"prompt_template": fmt.Sprintf("检查个人待办指标 #%d", i),
		}, nil)
		expect(t, "员工自助创建个人分身", code, 201, body)
		tRes := decode[struct {
			Task struct {
				ID               int64  `json:"id"`
				Scope            string `json:"scope"`
				DeliveryMode     string `json:"delivery_mode"`
				TargetExternalID string `json:"target_external_id"`
			} `json:"task"`
		}](t, body)
		if tRes.Task.Scope != store.ProactiveScopePersonal || tRes.Task.DeliveryMode != store.ProactiveDeliveryBriefing || tRes.Task.TargetExternalID != "ou_buyer_1" {
			t.Fatalf("unexpected personal task attributes: %+v", tRes.Task)
		}
		taskIDs = append(taskIDs, tRes.Task.ID)
	}

	// 跨员工修改/删除个人任务必须被拒绝 (403)
	code, _ = otherCli.do("PATCH", fmt.Sprintf("/api/proactive/my/tasks/%d", taskIDs[0]), map[string]any{"title": "恶意篡改"}, nil)
	if code != 403 {
		t.Fatalf("expected 403 when other employee edits personal task, got %d", code)
	}

	// 3. 触发 2 个个人分身 -> 注入个人记忆到 Prompt，且晨报模式绝不即时发 IM 轰炸
	for _, tid := range taskIDs {
		code, body = ownerCli.do("POST", fmt.Sprintf("/api/proactive/my/tasks/%d/trigger", tid), nil, nil)
		expect(t, "手动触发个人分身", code, 200, body)
	}
	if txtCnt, _ := env.mockDrv.counts(); txtCnt != 0 {
		t.Fatalf("morning_briefing mode must defer IM push instead of immediate spam; got txt=%d", txtCnt)
	}
	mu.Lock()
	sysSnapshot := strings.Join(capturedSystem, "\n")
	mu.Unlock()
	if !strings.Contains(sysSnapshot, "每天早报先列关键指标再列风险") {
		t.Fatalf("expected personal memory injected into proactive system prompt, got: %s", sysSnapshot)
	}

	// 员工 /api/proactive/inbox 应能看到待聚合的 digest_items
	code, body = ownerCli.do("GET", "/api/proactive/inbox", nil, nil)
	expect(t, "查询员工待办与晨报中心", code, 200, body)
	inbox := decode[struct {
		DigestItems []map[string]any `json:"digest_items"`
	}](t, body)
	if len(inbox.DigestItems) != 2 {
		t.Fatalf("expected 2 queued digest items in inbox, got %d", len(inbox.DigestItems))
	}

	// 4. 晨报到达设定小时（09:05 Asia/Shanghai）：2 条动态合并为 1 条结构化 IM 晨报，且不重复投递
	shLoc, _ := time.LoadLocation("Asia/Shanghai")
	at0905 := time.Date(2026, 12, 8, 9, 5, 0, 0, shLoc).UTC()
	flushed, err := env.srv.FlushDueMorningBriefings(context.Background(), at0905)
	if err != nil || flushed != 1 {
		t.Fatalf("FlushDueMorningBriefings got flushed=%d err=%v", flushed, err)
	}
	if txtCnt, _ := env.mockDrv.counts(); txtCnt != 1 {
		t.Fatalf("expected exactly 1 consolidated morning briefing IM message, got %d", txtCnt)
	}
	env.mockDrv.mu.Lock()
	briefMsg := env.mockDrv.directTexts[0]
	env.mockDrv.mu.Unlock()
	if !strings.Contains(briefMsg, "2 条动态") || !strings.Contains(briefMsg, "个人分身巡检 1") || !strings.Contains(briefMsg, "个人分身巡检 2") {
		t.Fatalf("unexpected morning briefing markdown: %s", briefMsg)
	}
	if flushed2, _ := env.srv.FlushDueMorningBriefings(context.Background(), at0905); flushed2 != 0 {
		t.Fatalf("expected 0 duplicate flushes, got %d", flushed2)
	}

	// 5. 测试 IM 个人分身快捷指令：记住 / /memories / /routines / /inbox
	env.mockDrv.mu.Lock()
	msgCB := env.mockDrv.onMessageCB
	env.mockDrv.mu.Unlock()
	if msgCB == nil {
		t.Fatal("expected OnMessage callback registered on IM driver")
	}
	for _, txt := range []string{"记住 客户续费提醒优先附上合同编号", "/memories", "/routines", "/inbox"} {
		msgCB(context.Background(), im.IncomingMessage{
			Platform: im.PlatformFeishu, ExternalUserID: "ou_buyer_1", ChatID: "ou_buyer_1", ChatType: "single", Text: txt,
		})
	}
	env.mockDrv.mu.Lock()
	replies := append([]string(nil), env.mockDrv.sentTexts...)
	env.mockDrv.mu.Unlock()
	joinedReplies := strings.Join(replies, "\n---\n")
	if len(replies) != 4 || !strings.Contains(joinedReplies, "已记住") || !strings.Contains(joinedReplies, "个人分身巡检 1") || !strings.Contains(joinedReplies, "近期巡检发现") {
		t.Fatalf("unexpected IM Personal Agent command replies (len=%d): %s", len(replies), joinedReplies)
	}
}
