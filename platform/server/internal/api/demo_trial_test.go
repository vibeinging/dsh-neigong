package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestDemoTrialCodeFlowAndHardCap(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	// 创建上游模拟模型（演示站内允许连回环地址，先配成允许测试上游的 host:port）
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-trial-test",
			"object":  "chat.completion",
			"choices": []map[string]any{{"index": 0, "message": map[string]string{"role": "assistant", "content": "TRIAL_OK"}, "finish_reason": "stop"}},
			"usage":   map[string]int{"prompt_tokens": 1000, "completion_tokens": 500, "total_tokens": 1500},
		})
	}))
	defer upstream.Close()
	upHostPort := strings.TrimPrefix(upstream.URL, "http://")

	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	qrPath := filepath.Join(t.TempDir(), "wechat-qr.png")
	fakePNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00}
	if err := os.WriteFile(qrPath, fakePNG, 0o644); err != nil {
		t.Fatal(err)
	}

	const adminToken = "super-secret-trial-ops-token-2026"
	ts := httptest.NewUnstartedServer(nil)
	srv := api.New(st, box, api.Options{
		DataDir: t.TempDir(),
		Addr:    ts.Listener.Addr().String(),
		DemoSite: &api.DemoSite{
			Username:          "admin",
			Password:          "admin-password-123",
			AllowedHosts:      []string{upHostPort},
			TrialCodeRequired: true,
			TrialAdminToken:   adminToken,
			WechatQRPath:      qrPath,
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts.Config.Handler = srv.Handler()
	ts.Start()
	defer ts.Close()

	// 配置一个模型与单价（绕过演示站只读路由，直接写 store 模拟 seed 初始化）
	encKey, err := box.Seal([]byte("sk-upstream-test"))
	if err != nil {
		t.Fatal(err)
	}
	prov := &store.Provider{
		Name:      "demo-llm",
		Vendor:    "custom",
		BaseURL:   upstream.URL + "/v1",
		APIKeyEnc: encKey,
		Priority:  10,
		Enabled:   true,
	}
	if err := st.CreateProvider(ctx, prov); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateModel(ctx, &store.Model{
		ProviderID:         prov.ID,
		Name:               "neigong-demo-assistant",
		UpstreamModel:      "neigong-demo-assistant",
		DisplayName:        "体验站演示模型",
		InputPriceFenPerM:  200,
		OutputPriceFenPerM: 800,
		Enabled:            true,
	}); err != nil {
		t.Fatal(err)
	}

	anon := newClient(t, ts.URL)

	// 1. /api/auth/methods 返回体验码配置与二维码地址，不再返回重置倒计时
	code, body := anon.do("GET", "/api/auth/methods", nil, nil)
	expect(t, "登录方式", code, 200, body)
	methods := decodeAs[struct {
		Demo *struct {
			Username          string `json:"username"`
			Reset             string `json:"reset"`
			TrialCodeRequired bool   `json:"trial_code_required"`
			TrialBudgetYuan   int    `json:"trial_budget_yuan"`
			WechatQRURL       string `json:"wechat_qr_url"`
		} `json:"demo"`
	}](t, body)
	if methods.Demo == nil || !methods.Demo.TrialCodeRequired || methods.Demo.TrialBudgetYuan != 5 || methods.Demo.WechatQRURL != "/demo/wechat-qr.png" || methods.Demo.Reset != "" {
		t.Fatalf("体验码登录方式字段异常: %s", body)
	}

	// 2. GET /demo/wechat-qr.png 返回二维码图片
	code, body = anon.do("GET", "/demo/wechat-qr.png", nil, nil)
	expect(t, "微信二维码", code, 200, body)
	if len(body) != len(fakePNG) {
		t.Fatalf("二维码内容长度不符: got=%d want=%d", len(body), len(fakePNG))
	}

	// 3. admin 网页登录（带 Origin 头）放行；admin 客户端原生登录（不带 Origin）被 403 拦截
	nativeAdmin := newClient(t, ts.URL)
	code, body = nativeAdmin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin 桌面端原生登录应被拦", code, 403, body)

	webAdmin := newClient(t, ts.URL)
	code, body = webAdmin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, map[string]string{"Origin": ts.URL})
	expect(t, "admin 网页登录应放行", code, 200, body)

	// 3b. admin 在演示站里的 ⌘J 助手只读能力检查：不能暴露任何写/高危动作
	code, body = webAdmin.do("GET", "/api/admin/assistant/status", nil, nil)
	expect(t, "管理助手能力列表", code, 200, body)
	caps := decodeAs[struct {
		Tools []struct {
			Name    string `json:"name"`
			Actions []struct {
				Action string `json:"action"`
				Effect string `json:"effect"`
			} `json:"actions"`
		} `json:"tools"`
	}](t, body)
	for _, tl := range caps.Tools {
		for _, act := range tl.Actions {
			if act.Effect != "read" {
				t.Fatalf("演示站管理助手不应暴露写动作: %s.%s (%s)", tl.Name, act.Action, act.Effect)
			}
		}
	}

	// 4. 公开 admin 会话不能访问体验码签发接口（必须提供私有运维令牌）
	code, body = webAdmin.do("GET", "/api/demo/trial-codes", nil, nil)
	expect(t, "公开 admin 查体验码应被拒", code, 403, body)
	code, body = webAdmin.do("POST", "/api/demo/trial-codes", map[string]any{"label": "偷发"}, nil)
	expect(t, "公开 admin 签发体验码应被拒", code, 403, body)

	// 5. 私有运维令牌签发 1 个 ¥5 体验码
	opsHdr := map[string]string{"X-Demo-Trial-Admin-Token": adminToken}
	code, body = anon.do("POST", "/api/demo/trial-codes", map[string]any{
		"label":        "星河潜在客户A",
		"budget_fen":   500,
		"expires_days": 30,
	}, opsHdr)
	expect(t, "私有令牌签发体验码", code, 201, body)
	created := decodeAs[struct {
		Codes []store.DemoTrialCode `json:"codes"`
	}](t, body)
	if len(created.Codes) != 1 || !strings.HasPrefix(created.Codes[0].Code, "XH-") || created.Codes[0].BudgetFen != 500 {
		t.Fatalf("签发体验码返回异常: %s", body)
	}
	trialCode := created.Codes[0].Code

	// 6. 发起设备码，先验证 admin 无法批准设备码
	code, body = anon.do("POST", "/api/device/code", map[string]string{"client_name": "dsh-desktop"}, nil)
	expect(t, "申请设备码", code, 200, body)
	dev := decodeAs[struct {
		DeviceCode string `json:"device_code"`
		UserCode   string `json:"user_code"`
	}](t, body)
	code, body = webAdmin.do("POST", "/api/device/"+dev.UserCode, map[string]any{"approve": true}, map[string]string{"Origin": ts.URL})
	expect(t, "admin 批准桌面设备码应被拒", code, 403, body)

	// 7. 客户输入体验码登录 -> 自动创建专属员工账号 -> 批准设备码 -> 换取桌面端 token
	trialCli := newClient(t, ts.URL)
	code, body = trialCli.do("POST", "/api/auth/trial-login", map[string]string{"code": strings.ToLower(trialCode)}, nil)
	expect(t, "体验码首次登录", code, 200, body)
	u1 := decodeAs[struct {
		Username string `json:"username"`
	}](t, body).Username
	if !strings.HasPrefix(u1, "trial_") {
		t.Fatalf("体验账号名应以 trial_ 开头，实际: %q", u1)
	}

	code, body = trialCli.do("POST", "/api/device/"+dev.UserCode, map[string]any{"approve": true}, nil)
	expect(t, "体验账号批准设备码", code, 200, body)
	code, body = trialCli.do("POST", "/api/device/token", map[string]string{"device_code": dev.DeviceCode}, nil)
	expect(t, "换取桌面令牌", code, 200, body)
	tok := decodeAs[struct {
		AccessToken string `json:"access_token"`
	}](t, body).AccessToken
	if tok == "" {
		t.Fatalf("未拿到 access_token: %s", body)
	}

	// 7b. 同一体验码二次登录必须复用同一个账号
	trialCli2 := newClient(t, ts.URL)
	code, body = trialCli2.do("POST", "/api/auth/trial-login", map[string]string{"code": trialCode}, nil)
	expect(t, "体验码重复登录", code, 200, body)
	u2 := decodeAs[struct {
		Username string `json:"username"`
	}](t, body).Username
	if u2 != u1 {
		t.Fatalf("同一体验码应复用同一账号，首次=%q 二次=%q", u1, u2)
	}

	// 8. 在预算内调用 /v1/chat/completions 成功
	bearer := map[string]string{"Authorization": "Bearer " + tok}
	chatBody := map[string]any{
		"model":    "neigong-demo-assistant",
		"messages": []map[string]string{{"role": "user", "content": "查一下库存"}},
	}
	code, body = anon.do("POST", "/v1/chat/completions", chatBody, bearer)
	expect(t, "预算内调模型", code, 200, body)
	if !strings.Contains(string(body), "TRIAL_OK") {
		t.Fatalf("模型响应异常: %s", body)
	}

	// 9. 模拟累计消耗已达 500 分（¥5.00）：验证按全生命周期累计硬停
	trialUser, err := st.GetUserByUsername(ctx, u1)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.RecordUsage(ctx, store.Usage{
		UserID:           trialUser.ID,
		ProviderID:       prov.ID,
		Model:            "neigong-demo-assistant",
		PromptTokens:     100000,
		CompletionTokens: 50000,
		TotalTokens:      150000,
		CostFen:          500.0,
		StatusCode:       200,
	}); err != nil {
		t.Fatal(err)
	}
	code, body = anon.do("POST", "/v1/chat/completions", chatBody, bearer)
	expect(t, "达到 ¥5 预算硬停", code, 429, body)
	if !strings.Contains(string(body), "¥5.00") {
		t.Fatalf("硬停提示应说明 ¥5.00 预算已用完: %s", body)
	}

	// 10. 私有运维接口给该体验码扩容至 ¥10.00（1000 分），验证立即恢复可用
	code, body = anon.do("PATCH", "/api/demo/trial-codes/"+trialCode, map[string]any{"budget_fen": 1000}, opsHdr)
	expect(t, "扩容体验码预算", code, 200, body)
	code, body = anon.do("POST", "/v1/chat/completions", chatBody, bearer)
	expect(t, "扩容后恢复调用", code, 200, body)

	// 11. 吊销体验码：立即作废现有桌面令牌并拒绝再次登录
	code, body = anon.do("PATCH", "/api/demo/trial-codes/"+trialCode, map[string]any{"revoked": true}, opsHdr)
	expect(t, "吊销体验码", code, 200, body)
	code, body = anon.do("POST", "/v1/chat/completions", chatBody, bearer)
	expect(t, "吊销后旧令牌应失效", code, 401, body)
	code, body = trialCli2.do("POST", "/api/auth/trial-login", map[string]string{"code": trialCode}, nil)
	expect(t, "吊销后不能再用体验码登录", code, 403, body)
}

func TestDemoGroupPasscodeAutoProvisionAndCaps(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	feishuQR := filepath.Join(t.TempDir(), "feishu.png")
	if err := os.WriteFile(feishuQR, []byte("\x89PNG\r\n\x1a\nfeishu"), 0o600); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewUnstartedServer(nil)
	srv := api.New(st, box, api.Options{
		Version: "test",
		DataDir: t.TempDir(),
		Addr:    ts.Listener.Addr().String(),
		DemoSite: &api.DemoSite{
			Username:          "admin",
			Password:          "admin-password-123",
			TrialCodeRequired: true,
			TrialAdminToken:   "secret-ops-token",
			FeishuQRPath:      feishuQR,
			GroupPasscodes:    []string{"NEIGONG2026", "星河内功"},
			GroupDailyCap:     5,
			GroupIPDailyCap:   2,
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts.Config.Handler = srv.Handler()
	ts.Start()
	t.Cleanup(ts.Close)

	anon := newClient(t, ts.URL)
	// 1. /api/auth/methods 返回 feishu_qr_url 与 group_passcode_enabled，/demo/feishu-qr.png 可正常访问
	code, body := anon.do("GET", "/api/auth/methods", nil, nil)
	expect(t, "auth methods", code, 200, body)
	var methods struct {
		Demo *struct {
			FeishuQRURL          string `json:"feishu_qr_url"`
			GroupPasscodeEnabled bool   `json:"group_passcode_enabled"`
		} `json:"demo"`
	}
	if err := json.Unmarshal(body, &methods); err != nil || methods.Demo == nil || methods.Demo.FeishuQRURL != "/demo/feishu-qr.png" || !methods.Demo.GroupPasscodeEnabled {
		t.Fatalf("unexpected methods demo payload: %s", body)
	}
	code, body = anon.do("GET", "/demo/feishu-qr.png", nil, nil)
	expect(t, "feishu qr png", code, 200, body)

	// 2. 设备 A 用群口令（小写）登录 -> 自动签发独立 trial_* 账号，预算 ¥5.00
	devA1 := newClient(t, ts.URL)
	code, body = devA1.do("POST", "/api/auth/trial-login", map[string]string{
		"code":      "neigong2026",
		"device_id": "device-alpha-0001",
	}, nil)
	expect(t, "device A first group passcode login", code, 200, body)
	var meA1 struct {
		Username string `json:"username"`
	}
	_ = json.Unmarshal(body, &meA1)
	if !strings.HasPrefix(meA1.Username, "trial_gp") {
		t.Fatalf("unexpected auto-provisioned user A: %+v body=%s", meA1, body)
	}
	uA, err := st.GetUserByUsername(ctx, meA1.Username)
	if err != nil || uA.DisplayName != "星河体验官" || uA.MonthlyCostLimitFen == nil || *uA.MonthlyCostLimitFen != 500 {
		t.Fatalf("expected 星河体验官 with ¥5.00 budget on auto-provisioned user A, got %+v err=%v", uA, err)
	}

	// 3. 同一台设备 A 再次登录 -> 必须复用同一个账号（不消耗 IP 限额，也不重发额度）
	devA2 := newClient(t, ts.URL)
	code, body = devA2.do("POST", "/api/auth/trial-login", map[string]string{
		"code":      "NEIGONG2026",
		"device_id": "device-alpha-0001",
	}, nil)
	expect(t, "device A repeat login reuses account", code, 200, body)
	var meA2 struct {
		Username string `json:"username"`
	}
	_ = json.Unmarshal(body, &meA2)
	if meA2.Username != meA1.Username {
		t.Fatalf("same device must reuse same trial user: first=%q second=%q", meA1.Username, meA2.Username)
	}

	// 4. 另一台设备 B 用同一群口令登录（也测试中文口令） -> 获得第二个完全独立的账号
	devB := newClient(t, ts.URL)
	code, body = devB.do("POST", "/api/auth/trial-login", map[string]string{
		"code":      "星河内功",
		"device_id": "device-beta-0002",
	}, nil)
	expect(t, "device B Chinese group passcode login", code, 200, body)
	var meB struct {
		Username string `json:"username"`
	}
	_ = json.Unmarshal(body, &meB)
	if meB.Username == "" || meB.Username == meA1.Username {
		t.Fatalf("different device must get isolated user: A=%q B=%q", meA1.Username, meB.Username)
	}

	// 5. 同 IP 第 3 台假设备 C -> 触发 GroupIPDailyCap=2 返回 429
	devC := newClient(t, ts.URL)
	code, body = devC.do("POST", "/api/auth/trial-login", map[string]string{
		"code":      "NEIGONG2026",
		"device_id": "device-gamma-0003",
	}, nil)
	expect(t, "3rd device from same IP blocked by GroupIPDailyCap", code, 429, body)

	// 6. 已存在的设备 A 即使在达到 IP 上限后依然能正常重登
	devA3 := newClient(t, ts.URL)
	code, body = devA3.do("POST", "/api/auth/trial-login", map[string]string{
		"code":      "NEIGONG2026",
		"device_id": "device-alpha-0001",
	}, nil)
	expect(t, "existing device A still logs in after IP cap", code, 200, body)
}
