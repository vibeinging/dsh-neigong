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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// TestGatewayRejectsTruncatedAndFailedUpstreamBody 覆盖审查项 #06：
// 1. 上游非流式响应在传输中途断开（读错误）时，网关不能把不完整内容当 200 返回，且应估算并记录已消耗 token。
// 2. 上游非流式响应超过 32 MiB 上限时，网关不能返回截断的 200 JSON，应返回 502 且记录估算用量。
func TestGatewayRejectsTruncatedAndFailedUpstreamBody(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}

	var mode atomic.Int32 // 1=broken body, 2=oversized body
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			// 声明 Content-Length=1024，但只写一小段半截 JSON 后立即 hijack 断开连接，模拟读中途失败。
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Error("response writer does not support Hijacker")
				return
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				t.Errorf("hijack: %v", err)
				return
			}
			_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{\"choices\":[{\"message\":{\"content\":\"partial")
			_ = buf.Flush()
			_ = conn.Close()
		case 2:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"`)
			chunk := strings.Repeat("a", 1<<20)
			for range 33 {
				_, _ = io.WriteString(w, chunk)
			}
			_, _ = io.WriteString(w, `"}}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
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
		"name": "trunc-up", "base_url": up.URL, "api_key": "k", "models": []string{"chat"},
	}, nil)
	expect(t, "创建上游", code, 201, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "trunc-u", "password": "password-123"}, nil)
	expect(t, "创建员工", code, 201, body)
	uid := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{"monthly_token_limit": nil}, nil)
	expect(t, "放开额度", code, 200, body)
	code, body = admin.do("POST", "/api/admin/keys", map[string]any{"user_id": uid, "name": "k"}, nil)
	expect(t, "创建 key", code, 201, body)
	hdr := bearer(decode[struct{ Key string }](t, body).Key)

	gw := newClient(t, ts.URL)
	reqBody := map[string]any{"model": "chat", "messages": []map[string]string{{"role": "user", "content": "hello world"}}}

	// 1. 传输中途断开 -> 502 + upstream_read_failed + 非零估算记账
	mode.Store(1)
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "上游读取失败应返回 502", code, http.StatusBadGateway, body)
	if !strings.Contains(string(body), "upstream_read_failed") {
		t.Fatalf("应返回 upstream_read_failed：%s", body)
	}
	used1, err := st.MonthTokensByUser(ctx, uid)
	if err != nil || used1 <= 0 {
		t.Fatalf("上游读取中断后应记录估算用量（>0），实际 %d err=%v", used1, err)
	}

	// 2. 响应超过 32 MiB -> 502 + upstream_response_too_large + 非零估算记账
	mode.Store(2)
	code, body = gw.do("POST", "/v1/chat/completions", reqBody, hdr)
	expect(t, "超过 32MiB 应返回 502", code, http.StatusBadGateway, body)
	if !strings.Contains(string(body), "upstream_response_too_large") {
		t.Fatalf("应返回 upstream_response_too_large：%s", body)
	}
	used2, err := st.MonthTokensByUser(ctx, uid)
	if err != nil || used2 <= used1 {
		t.Fatalf("超限响应应记入估算用量（>%d），实际 %d err=%v", used1, used2, err)
	}
}

// TestGatewayConcurrentQuotaEnforcement 覆盖审查项 #07：
// 接近月度额度上限时，多个并发请求不能同时放行从而突破额度（账号额度与令牌额度均受保护）。
func TestGatewayConcurrentQuotaEnforcement(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}

	release := make(chan struct{})
	firstEntered := make(chan struct{})
	var firstOnce sync.Once
	var entered atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered.Add(1)
		firstOnce.Do(func() { close(firstEntered) })
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":20,"completion_tokens":30,"total_tokens":50}}`)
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
		"name": "quota-up", "base_url": up.URL, "api_key": "k", "models": []string{"chat"},
	}, nil)
	expect(t, "创建上游", code, 201, body)

	// 场景 A：账号月度额度 100，每次请求带 max_tokens=30（prompt ~19 + max_tokens 30 = 49），
	// 并发发 6 个请求时最多放行 2 个（49+49=98<=100），其余 4 个被预占拦截返回 429，总计消耗 100 不超额
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "burst-user", "password": "password-123"}, nil)
	expect(t, "创建员工", code, 201, body)
	uid := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(uid)+"/quota", map[string]any{"monthly_token_limit": 100}, nil)
	expect(t, "设置月度额度 100", code, 200, body)
	code, body = admin.do("POST", "/api/admin/keys", map[string]any{"user_id": uid, "name": "k"}, nil)
	expect(t, "创建 key", code, 201, body)
	keyVal := decode[struct{ Key string }](t, body).Key

	const n = 6
	codes := make([]int, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			c := newClient(t, ts.URL)
			<-start
			status, _ := c.do("POST", "/v1/chat/completions", map[string]any{
				"model":      "chat",
				"max_tokens": 30,
				"messages":   []map[string]string{{"role": "user", "content": "hi"}},
			}, bearer(keyVal))
			codes[idx] = status
		}(i)
	}
	close(start)
	select {
	case <-firstEntered:
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("等待首个请求进入上游超时")
	}
	time.Sleep(150 * time.Millisecond)
	close(release)
	wg.Wait()

	okCount, rejectCount := 0, 0
	for _, c := range codes {
		switch c {
		case http.StatusOK:
			okCount++
		case http.StatusTooManyRequests:
			rejectCount++
		default:
			t.Fatalf("意外状态码：%d（全部=%v）", c, codes)
		}
	}
	used, err := st.MonthTokensByUser(ctx, uid)
	if err != nil {
		t.Fatal(err)
	}
	if used > 100 {
		t.Fatalf("并发调用突破了月度额度 100：used=%d, ok=%d, 429=%d, upstreamCalls=%d", used, okCount, rejectCount, entered.Load())
	}
	if okCount != 2 || rejectCount != n-2 {
		t.Fatalf("在途预占应放行 2 个（49*2<=100）、拒绝其余 %d 个，实际 ok=%d, 429=%d, used=%d", n-2, okCount, rejectCount, used)
	}

	// 场景 B：令牌级月度额度同样受并发预占保护（无账号上限，令牌上限=60，单次返回 50）
	release2 := make(chan struct{})
	firstEntered2 := make(chan struct{})
	var firstOnce2 sync.Once
	up2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		firstOnce2.Do(func() { close(firstEntered2) })
		<-release2
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":20,"completion_tokens":30,"total_tokens":50}}`)
	}))
	defer up2.Close()

	srv2 := api.New(st, box, api.Options{DataDir: t.TempDir(), Upstream: up2.Client()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	code, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "quota-up-2", "base_url": up2.URL, "api_key": "k", "models": []string{"chat-token"},
	}, nil)
	expect(t, "创建上游2", code, 201, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "burst-token-user", "password": "password-123"}, nil)
	expect(t, "创建员工2", code, 201, body)
	u2ID := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(u2ID)+"/quota", map[string]any{"monthly_token_limit": nil}, nil)
	expect(t, "员工2不限账号额度", code, 200, body)
	lim := int64(60)
	tokRec := &store.AccessToken{
		UserID: u2ID, Name: "burst-tok", Prefix: "ent_at_burst", Source: "manual",
		Scopes: []string{rbac.ScopeModels}, ClientKind: store.ClientKindDSH,
		MonthlyTokenLimit: &lim, ClientName: "test-client", CreatedBy: u2ID,
	}
	if err := st.CreateAccessToken(ctx, tokRec, secret.Hash("ent_at_burst_limited")); err != nil {
		t.Fatal(err)
	}

	codes2 := make([]int, 5)
	start2 := make(chan struct{})
	var wg2 sync.WaitGroup
	for i := range 5 {
		wg2.Add(1)
		go func(idx int) {
			defer wg2.Done()
			c := newClient(t, ts2.URL)
			<-start2
			status, respBody := c.do("POST", "/v1/chat/completions", map[string]any{
				"model":    "chat-token",
				"messages": []map[string]string{{"role": "user", "content": "hi"}},
			}, bearer("ent_at_burst_limited"))
			codes2[idx] = status
			if status == http.StatusTooManyRequests {
				var parsed map[string]any
				_ = json.Unmarshal(respBody, &parsed)
			}
		}(i)
	}
	close(start2)
	select {
	case <-firstEntered2:
	case <-time.After(10 * time.Second):
		close(release2)
		t.Fatal("等待场景B首个请求进入上游超时")
	}
	time.Sleep(150 * time.Millisecond)
	close(release2)
	wg2.Wait()

	tokUsed, err := st.TokenMonthUsage(ctx, tokRec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tokUsed > 60 {
		t.Fatalf("令牌并发调用突破月度额度 60：tokUsed=%d, codes=%v", tokUsed, codes2)
	}
	ok2, rej2 := 0, 0
	for _, c := range codes2 {
		if c == http.StatusOK {
			ok2++
		} else if c == http.StatusTooManyRequests {
			rej2++
		} else {
			t.Fatalf("场景B意外状态码：%d（全部=%v）", c, codes2)
		}
	}
	if ok2 != 1 || rej2 != 4 {
		t.Fatalf("令牌并发预占应仅放行 1 个、拒绝 4 个，实际 ok=%d, 429=%d, tokUsed=%d", ok2, rej2, tokUsed)
	}
}
