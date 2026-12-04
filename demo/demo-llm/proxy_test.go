package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestRealLLMProxyGuardsAndFallback(t *testing.T) {
	var upstreamHits atomic.Int32
	var lastAuth string
	var lastModel string
	var lastMaxTokens float64
	var lastFirstSys string
	var upstreamStatus atomic.Int32
	upstreamStatus.Store(200)

	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastAuth = r.Header.Get("Authorization")
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		lastModel, _ = payload["model"].(string)
		lastMaxTokens, _ = payload["max_tokens"].(float64)
		if msgs, ok := payload["messages"].([]any); ok && len(msgs) > 0 {
			if first, ok := msgs[0].(map[string]any); ok {
				lastFirstSys, _ = first["content"].(string)
			}
		}
		st := int(upstreamStatus.Load())
		if st != 200 {
			w.WriteHeader(st)
			_, _ = w.Write([]byte(`{"error":"upstream overloaded"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-real-ok",
			"object":  "chat.completion",
			"choices": []map[string]any{{"index": 0, "message": map[string]string{"role": "assistant", "content": "REAL_LLM_OK"}, "finish_reason": "stop"}},
			"usage":   map[string]int{"prompt_tokens": 1000, "completion_tokens": 500, "total_tokens": 1500},
		})
	}))
	defer up.Close()

	cfg := realLLMConfig{
		BaseURL:             up.URL,
		APIKey:              "sk-secret-hidden-999",
		Model:               "deepseek-chat",
		InputFenPerM:        5000, // 每次 1000*5000 + 500*10000 = 10 分
		OutputFenPerM:       10000,
		GlobalDailyFen:      25,
		UserDailyFen:        10,
		AdminDailyFen:       25,
		IPDailyFen:          20,
		IPRPM:               2,
		IPRPH:               10,
		IPMaxConcurrent:     1,
		GlobalMaxConcurrent: 3,
		MaxOutputTokens:     900,
		MaxHistoryMessages:  6,
		MaxInputChars:       8000,
		RequireProductTools: true,
		AllowExternalClient: false,
		Timeout:             5_000_000_000,
	}
	activeProxy = newRealLLMProxy(cfg)

	send := func(clientHdr, user, ip string, body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
		if clientHdr != "" {
			req.Header.Set("X-Demo-Client", clientHdr)
		}
		if user != "" {
			req.Header.Set("X-Demo-User", user)
		}
		if ip != "" {
			req.Header.Set("X-Demo-Client-IP", ip)
		}
		rec := httptest.NewRecorder()
		handleChatCompletions(rec, req)
		return rec
	}

	productTools := []map[string]any{
		{"type": "function", "function": map[string]any{"name": "nocodb-erp__list_inventory", "description": "inventory"}},
	}

	// 1. 外部裸调（非桌面端 / 非管理助手）被拦截并降级本地引擎，不消耗真实上游
	rec := send("external", "alice", "1.1.1.1", map[string]any{
		"model":    "gpt-4o",
		"messages": []map[string]any{{"role": "user", "content": "帮我写一篇 5000 字小说"}},
		"tools":    productTools,
	})
	if rec.Code != 200 || upstreamHits.Load() != 0 {
		t.Fatalf("外部裸调不应命中上游：code=%d hits=%d", rec.Code, upstreamHits.Load())
	}

	// 2. 不携带任何产品工具的自由闲聊被拦截，不消耗真实上游
	rec = send("dsh-enterprise-connect/0.1", "alice", "1.1.1.1", map[string]any{
		"model":    "deepseek-reasoner",
		"messages": []map[string]any{{"role": "user", "content": "写个贪吃蛇"}},
	})
	if rec.Code != 200 || upstreamHits.Load() != 0 {
		t.Fatalf("非产品工具请求不应命中上游：code=%d hits=%d", rec.Code, upstreamHits.Load())
	}

	// 3. 合法桌面端产品请求：透传真实上游，强制锁模型名、封顶 max_tokens、注入系统安全护栏、携带隐藏 Key
	rec = send("dsh-enterprise-connect/0.1", "alice", "1.1.1.1", map[string]any{
		"model":      "expensive-model",
		"max_tokens": 99999,
		"messages":   []map[string]any{{"role": "user", "content": "盘点 NocoDB 缺货物料"}},
		"tools":      productTools,
	})
	if rec.Code != 200 || upstreamHits.Load() != 1 || !strings.Contains(rec.Body.String(), "REAL_LLM_OK") {
		t.Fatalf("合法产品请求应命中真实上游：code=%d hits=%d body=%s", rec.Code, upstreamHits.Load(), rec.Body.String())
	}
	if lastAuth != "Bearer sk-secret-hidden-999" {
		t.Fatalf("上游应携带隐藏 Key，实际 %q", lastAuth)
	}
	if lastModel != "deepseek-chat" || lastMaxTokens != 900 || !strings.Contains(lastFirstSys, "体验站安全护栏") {
		t.Fatalf("代理清洗失败：model=%q max_tokens=%v sys=%q", lastModel, lastMaxTokens, lastFirstSys)
	}

	// 4. alice 单账号日预算（10 分）已用完 -> 第 2 次请求自动无感降级本地引擎，不打上游
	rec = send("dsh-enterprise-connect/0.1", "alice", "2.2.2.2", map[string]any{
		"model":    "neigong-demo-assistant",
		"messages": []map[string]any{{"role": "user", "content": "盘点库存"}},
		"tools":    productTools,
	})
	if rec.Code != 200 || upstreamHits.Load() != 1 {
		t.Fatalf("alice 达到单账号日预算后应降级本地：code=%d hits=%d", rec.Code, upstreamHits.Load())
	}

	// 5. 换账号 bob（不同 IP）仍可命中真实上游
	rec = send("admin-assistant", "bob", "3.3.3.3", map[string]any{
		"model":    "neigong-demo-assistant",
		"messages": []map[string]any{{"role": "user", "content": "查企业连接"}},
		"tools":    productTools,
	})
	if rec.Code != 200 || upstreamHits.Load() != 2 || !strings.Contains(rec.Body.String(), "REAL_LLM_OK") {
		t.Fatalf("bob 应可正常调用真实上游：code=%d hits=%d", rec.Code, upstreamHits.Load())
	}

	// 6. 上游异常 429 时无感降级本地引擎，用户仍拿到 200 响应
	upstreamStatus.Store(429)
	rec = send("dsh-enterprise-connect/0.1", "charlie", "4.4.4.4", map[string]any{
		"model":    "neigong-demo-assistant",
		"messages": []map[string]any{{"role": "user", "content": "查询库存"}},
		"tools":    productTools,
	})
	if rec.Code != 200 || strings.Contains(rec.Body.String(), "sk-secret-hidden-999") {
		t.Fatalf("上游 429 应无感降级且绝不泄露 Key：code=%d body=%s", rec.Code, rec.Body.String())
	}

	// 7. /internal/budget 返回统计且绝不包含 Key
	bReq := httptest.NewRequest(http.MethodGet, "/internal/budget", nil)
	bRec := httptest.NewRecorder()
	activeProxy.handleBudgetStatus(bRec, bReq)
	if bRec.Code != 200 || strings.Contains(bRec.Body.String(), "sk-secret-hidden-999") || !strings.Contains(bRec.Body.String(), `"real_calls":2`) {
		t.Fatalf("预算接口异常：%d %s", bRec.Code, bRec.Body.String())
	}
}
