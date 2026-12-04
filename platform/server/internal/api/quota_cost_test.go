package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func TestUserMonthlyCostLimitEnforcement(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}

	// 模拟上游返回明确 token 用量：每次 1000 prompt + 500 completion。
	// 若单价设为输入 5000 分/1M、输出 10000 分/1M，则单次费用 = 5 + 5 = 10 分（¥0.10）。
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-cost-test",
			"object":  "chat.completion",
			"choices": []map[string]any{{"index": 0, "message": map[string]string{"role": "assistant", "content": "ok"}, "finish_reason": "stop"}},
			"usage":   map[string]int{"prompt_tokens": 1000, "completion_tokens": 500, "total_tokens": 1500},
		})
	}))
	defer up.Close()

	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir(), Upstream: up.Client()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "登录", code, 200, body)

	code, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "cost-up", "base_url": up.URL, "api_key": "sk-test", "models": []string{"priced-chat"},
	}, nil)
	expect(t, "创建上游", code, 201, body)

	code, body = admin.do("GET", "/api/admin/models", nil, nil)
	expect(t, "查询模型", code, 200, body)
	modelsResp := decodeAs[struct {
		Models []struct {
			ID   int64  `json:"id"`
			Name string `json:"name"`
		} `json:"models"`
	}](t, body)
	if len(modelsResp.Models) != 1 {
		t.Fatalf("应有 1 个模型，实际 %s", body)
	}
	modelID := modelsResp.Models[0].ID

	// 校验负数单价被拒绝
	code, body = admin.do("PATCH", "/api/admin/models/"+itoa(modelID), map[string]any{"input_price_fen_per_m": -1}, nil)
	expect(t, "负数单价拒绝", code, 400, body)

	// 配置模型单价：输入 5000 分/M，输出 10000 分/M => 单次 (1000*5000 + 500*10000)/1e6 = 10 分
	code, body = admin.do("PATCH", "/api/admin/models/"+itoa(modelID), map[string]any{
		"input_price_fen_per_m":  5000,
		"output_price_fen_per_m": 10000,
	}, nil)
	expect(t, "设置模型单价", code, 200, body)

	// 创建测试员工并设置费用上限为 10 分（¥0.10），不限 token
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "budget-u", "password": "password-123"}, nil)
	expect(t, "创建员工", code, 201, body)
	uid := decode[struct{ ID int64 }](t, body).ID

	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{"monthly_cost_limit_fen": -5}, nil)
	expect(t, "负数费用上限拒绝", code, 400, body)

	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{
		"monthly_token_limit":    nil,
		"monthly_cost_limit_fen": 10,
	}, nil)
	expect(t, "设置费用上限 10 分", code, 200, body)

	code, body = admin.do("POST", "/api/admin/keys", map[string]any{"user_id": uid, "name": "k"}, nil)
	expect(t, "签发 key", code, 201, body)
	hdr := bearer(decode[struct{ Key string }](t, body).Key)

	gw := newClient(t, ts.URL)
	reqBody := map[string]any{"model": "priced-chat", "messages": []map[string]string{{"role": "user", "content": "hi"}}}

	// 第 1 次调用放行并扣减 10 分
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "第 1 次调用应成功", code, 200, body)

	// 检查用户列表已正确汇总本月费用（10 分）与上限（10 分）
	code, body = admin.do("GET", "/api/admin/users", nil, nil)
	expect(t, "查用户列表", code, 200, body)
	usersResp := decodeAs[struct {
		Users []struct {
			ID                  int64   `json:"id"`
			MonthlyCostLimitFen *int64  `json:"monthly_cost_limit_fen"`
			MonthCostFen        float64 `json:"month_cost_fen"`
		} `json:"users"`
	}](t, body)
	found := false
	for _, u := range usersResp.Users {
		if u.ID == uid {
			found = true
			if u.MonthlyCostLimitFen == nil || *u.MonthlyCostLimitFen != 10 {
				t.Fatalf("应返回 monthly_cost_limit_fen=10，实际 %+v", u)
			}
			if u.MonthCostFen < 9.99 || u.MonthCostFen > 10.01 {
				t.Fatalf("应汇总本月消费 10 分，实际 %f", u.MonthCostFen)
			}
		}
	}
	if !found {
		t.Fatalf("未在用户列表中找到测试员工 %d", uid)
	}

	// 第 2 次调用触发费用上限（普通客户端 429 monthly_cost_exceeded）
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "超费拒绝", code, 429, body)
	if !strings.Contains(string(body), "monthly_cost_exceeded") {
		t.Fatalf("应返回 monthly_cost_exceeded：%s", body)
	}

	// 桌面接入端收到友好中文错误码 ent_monthly_cost_reached
	entHdr := map[string]string{
		"Authorization": hdr["Authorization"],
		"X-Ent-Client":  "dsh-enterprise-connect/0.1.0",
	}
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, entHdr)
	expect(t, "桌面端超费友好提示", code, 400, body)
	if !strings.Contains(string(body), "ent_monthly_cost_reached") {
		t.Fatalf("桌面端应返回 ent_monthly_cost_reached：%s", body)
	}

	// 调高上限至 25 分后恢复可调用
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{"monthly_cost_limit_fen": 25}, nil)
	expect(t, "调高费用上限", code, 200, body)
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "调高上限后应恢复调用", code, 200, body)

	// 设为 0 表示禁止消费
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{"monthly_cost_limit_fen": 0}, nil)
	expect(t, "禁止消费", code, 200, body)
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "费用上限为 0 时拒绝", code, 429, body)
}
