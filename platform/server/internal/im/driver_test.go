package im

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPBBP2FrameRoundTrip(t *testing.T) {
	orig := &pbbp2Frame{
		SeqID:           42,
		LogID:           9999999999,
		Service:         1001,
		Method:          pbbp2FrameData,
		Headers:         []pbbp2Header{{Key: "type", Value: "event"}, {Key: "sum", Value: "1"}, {Key: "seq", Value: "0"}},
		PayloadEncoding: "json",
		PayloadType:     "im.message.receive_v1",
		Payload:         []byte(`{"hello":"飞书"}`),
		LogIDNew:        "log-abc-123",
	}
	raw := orig.Marshal()
	got, err := unmarshalPBBP2Frame(raw)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got.SeqID != orig.SeqID || got.LogID != orig.LogID || got.Service != orig.Service || got.Method != orig.Method {
		t.Fatalf("scalar mismatch: got %+v want %+v", got, orig)
	}
	if got.headerValue("type") != "event" || got.headerValue("sum") != "1" {
		t.Fatalf("headers mismatch: %+v", got.Headers)
	}
	if string(got.Payload) != string(orig.Payload) || got.LogIDNew != orig.LogIDNew {
		t.Fatalf("payload/logid mismatch: %q %q", got.Payload, got.LogIDNew)
	}
}

func TestFeishuLongConnDriver(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		mu          sync.Mutex
		repliedText string
		ackedFrame  bool
	)

	cardAck := make(chan bool, 1)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/open-apis/auth/v3/tenant_access_token/internal":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "tenant_access_token": "t-test", "expire": 7200})
		case r.URL.Path == "/callback/ws/endpoint":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?service_id=7"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"URL":          wsURL,
					"ClientConfig": map[string]any{"PingInterval": 60},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/open-apis/im/v1/messages"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			if c, ok := body["content"].(string); ok {
				repliedText = c
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"message_id": "om_reply_1"}})
		case r.URL.Path == "/ws":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			// 推一条文本消息帧
			evPayload, _ := json.Marshal(map[string]any{
				"header": map[string]any{"event_type": "im.message.receive_v1"},
				"event": map[string]any{
					"sender":  map[string]any{"sender_type": "user", "sender_id": map[string]any{"open_id": "ou_alice"}},
					"message": map[string]any{"message_id": "om_1", "chat_id": "oc_1", "chat_type": "p2p", "message_type": "text", "content": `{"text":"@_user_1 查一下差旅预算"}`},
				},
			})
			f := &pbbp2Frame{
				SeqID:   1,
				Service: 7,
				Method:  pbbp2FrameData,
				Headers: []pbbp2Header{{Key: "type", Value: "event"}, {Key: "message_id", Value: "m1"}, {Key: "sum", Value: "1"}, {Key: "seq", Value: "0"}},
				Payload: evPayload,
			}
			_ = conn.WriteMessage(websocket.BinaryMessage, f.Marshal())

			// 读 ACK
			_, ackRaw, err := conn.ReadMessage()
			if err == nil {
				if af, err := unmarshalPBBP2Frame(ackRaw); err == nil && af.SeqID == 1 && af.headerValue("biz_rt") != "" {
					mu.Lock()
					ackedFrame = true
					mu.Unlock()
				}
			}

			// 推一条卡片回调帧
			cardPayload, _ := json.Marshal(map[string]any{
				"header": map[string]any{"event_type": "card.action.trigger"},
				"event": map[string]any{
					"operator": map[string]any{"open_id": "ou_alice"},
					"context":  map[string]any{"open_message_id": "om_card_1", "open_chat_id": "oc_1"},
					"action":   map[string]any{"value": map[string]any{"action_id": "act-123", "decision": "approve"}},
				},
			})
			cf := &pbbp2Frame{
				SeqID:   2,
				Service: 7,
				Method:  pbbp2FrameData,
				Headers: []pbbp2Header{{Key: "type", Value: "card"}, {Key: "message_id", Value: "m2"}},
				Payload: cardPayload,
			}
			_ = conn.WriteMessage(websocket.BinaryMessage, cf.Marshal())
			_, cAckRaw, err := conn.ReadMessage()
			af, decodeErr := unmarshalPBBP2Frame(cAckRaw)
			cardAck <- err == nil && decodeErr == nil && af.SeqID == 2 && strings.Contains(string(af.Payload), `"code":200`)
			// 保持长连接，直到客户端完成异步文本回复并主动断开。
			_, _, _ = conn.ReadMessage()
		}
	}))
	defer srv.Close()

	drv := NewFeishuDriver(Credentials{AppID: "cli_test", AppSecret: "sec_test"}, ChannelConfig{APIBase: srv.URL}, srv.Client())
	if tr := drv.Test(context.Background(), ""); !tr.OK {
		t.Fatalf("Test failed: %+v", tr)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	gotMsg := make(chan IncomingMessage, 1)
	gotCard := make(chan CardActionEvent, 1)

	done := make(chan error, 1)
	go func() {
		done <- drv.Run(ctx, Callbacks{
			OnMessage: func(c context.Context, msg IncomingMessage) {
				_, _ = drv.SendText(c, msg, "预算剩余 8000 元")
				gotMsg <- msg
			},
			OnCardAction: func(_ context.Context, ev CardActionEvent) CardActionResponse {
				gotCard <- ev
				return CardActionResponse{OK: true, Kind: "success", Message: "已执行"}
			},
		})
	}()

	select {
	case msg := <-gotMsg:
		if msg.ExternalUserID != "ou_alice" || msg.Text != "查一下差旅预算" {
			t.Fatalf("unexpected msg: %+v", msg)
		}
	case <-ctx.Done():
		t.Fatal("timeout waiting for feishu message")
	}
	select {
	case ev := <-gotCard:
		if ev.ActionID != "act-123" || ev.Decision != "approve" {
			t.Fatalf("unexpected card event: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatal("timeout waiting for feishu card event")
	}
	select {
	case ok := <-cardAck:
		if !ok {
			t.Fatal("invalid Feishu card ACK")
		}
	case <-ctx.Done():
		t.Fatal("timeout waiting for Feishu card ACK")
	}
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if !ackedFrame {
		t.Fatal("missing Feishu message ACK")
	}
	if !strings.Contains(repliedText, "预算剩余 8000 元") {
		t.Fatalf("expected reply text, got %q", repliedText)
	}
}

func TestDingTalkStreamDriver(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		mu          sync.Mutex
		webhookBody string
		acked       bool
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1.0/oauth2/accessToken":
			_ = json.NewEncoder(w).Encode(map[string]any{"accessToken": "dt-tok", "expireIn": 7200})
		case "/v1.0/gateway/connections/open":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/stream"
			_ = json.NewEncoder(w).Encode(map[string]any{"endpoint": wsURL, "ticket": "tk-1"})
		case "/session-webhook":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			raw, _ := json.Marshal(body)
			mu.Lock()
			webhookBody = string(raw)
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case "/stream":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			inner, _ := json.Marshal(map[string]any{
				"msgId":            "dt_msg_1",
				"msgtype":          "text",
				"conversationId":   "cid_1",
				"conversationType": "1",
				"senderStaffId":    "staff_bob",
				"senderNick":       "Bob",
				"sessionWebhook":   srv.URL + "/session-webhook",
				"text":             map[string]any{"content": " 查采购单 "},
			})
			_ = conn.WriteJSON(map[string]any{
				"specVersion": "1.0",
				"type":        "CALLBACK",
				"headers":     map[string]string{"topic": dingTalkTopicBotMessage, "messageId": "m-dt-1"},
				"data":        string(inner),
			})
			var ack map[string]any
			if conn.ReadJSON(&ack) == nil && ack["code"] == float64(200) {
				mu.Lock()
				acked = true
				mu.Unlock()
			}
			time.Sleep(150 * time.Millisecond)
		}
	}))
	defer srv.Close()

	drv := NewDingTalkDriver(Credentials{ClientID: "ding_id", ClientSecret: "ding_sec"}, ChannelConfig{APIBase: srv.URL}, srv.Client())
	if tr := drv.Test(context.Background(), ""); !tr.OK {
		t.Fatalf("Test failed: %+v", tr)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	got := make(chan IncomingMessage, 1)
	done := make(chan error, 1)
	go func() {
		done <- drv.Run(ctx, Callbacks{
			OnMessage: func(c context.Context, msg IncomingMessage) {
				got <- msg
				_, _ = drv.SendText(c, msg, "采购单 PO-2026 状态：已审批")
			},
		})
	}()

	select {
	case msg := <-got:
		if msg.ExternalUserID != "staff_bob" || msg.Text != "查采购单" {
			t.Fatalf("unexpected msg: %+v", msg)
		}
	case <-ctx.Done():
		t.Fatal("timeout waiting for dingtalk message")
	}
	time.Sleep(80 * time.Millisecond)
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if !acked || !strings.Contains(webhookBody, "PO-2026") {
		t.Fatalf("acked=%v webhookBody=%q", acked, webhookBody)
	}
}

func TestWeComLongConnDriver(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		mu          sync.Mutex
		streamFinal string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		var sub struct {
			Cmd     string            `json:"cmd"`
			Headers map[string]string `json:"headers"`
			Body    map[string]string `json:"body"`
		}
		if err := conn.ReadJSON(&sub); err != nil {
			return
		}
		if sub.Cmd != "aibot_subscribe" || sub.Body["bot_id"] != "bot_1" || sub.Body["secret"] != "sec_1" {
			_ = conn.WriteJSON(map[string]any{"errcode": 40001, "errmsg": "bad secret"})
			return
		}
		_ = conn.WriteJSON(map[string]any{"errcode": 0, "errmsg": "ok"})

		// 推送用户消息
		_ = conn.WriteJSON(map[string]any{
			"cmd":     "aibot_msg_callback",
			"headers": map[string]string{"req_id": "req_msg_1"},
			"body": map[string]any{
				"msgid":    "wc_1",
				"chatid":   "chat_carol",
				"chattype": "single",
				"from":     map[string]string{"userid": "carol", "name": "Carol"},
				"msgtype":  "text",
				"text":     map[string]string{"content": "今天有什么续约预警"},
			},
		})

		// 读取流式回复帧直到 finish=true
		for {
			var resp struct {
				Cmd  string `json:"cmd"`
				Body struct {
					MsgType string `json:"msgtype"`
					Stream  struct {
						Content string `json:"content"`
						Finish  bool   `json:"finish"`
					} `json:"stream"`
				} `json:"body"`
			}
			if err := conn.ReadJSON(&resp); err != nil {
				return
			}
			if resp.Cmd == "aibot_respond_msg" && resp.Body.MsgType == "stream" && resp.Body.Stream.Finish {
				mu.Lock()
				streamFinal = resp.Body.Stream.Content
				mu.Unlock()
				return
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	drv := NewWeComDriver(Credentials{BotID: "bot_1", Secret: "sec_1"}, ChannelConfig{WSURL: wsURL}, srv.Client())
	if tr := drv.Test(context.Background(), ""); !tr.OK {
		t.Fatalf("Test failed: %+v", tr)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	got := make(chan IncomingMessage, 1)
	done := make(chan error, 1)
	go func() {
		done <- drv.Run(ctx, Callbacks{
			OnMessage: func(c context.Context, msg IncomingMessage) {
				got <- msg
				st, _ := drv.StartStream(c, msg, "查询中…")
				_ = st.Finish(c, "60天内有 2 家重点客户待续约")
			},
		})
	}()

	select {
	case msg := <-got:
		if msg.ExternalUserID != "carol" || msg.Text != "今天有什么续约预警" {
			t.Fatalf("unexpected msg: %+v", msg)
		}
	case <-ctx.Done():
		t.Fatal("timeout waiting for wecom message")
	}
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(streamFinal, "2 家重点客户待续约") {
		t.Fatalf("unexpected streamFinal: %q", streamFinal)
	}
}
