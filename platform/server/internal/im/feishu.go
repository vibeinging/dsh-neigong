package im

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type feishuDriver struct {
	creds Credentials
	cfg   ChannelConfig
	hc    *http.Client

	tokMu      sync.Mutex
	token      string
	tokenUntil time.Time
}

// NewFeishuDriver 创建飞书 WebSocket 长连接驱动。
func NewFeishuDriver(creds Credentials, cfg ChannelConfig, hc *http.Client) Driver {
	return &feishuDriver{
		creds: creds,
		cfg:   cfg,
		hc:    httpClientOrDefault(hc),
	}
}

func (d *feishuDriver) Platform() string { return PlatformFeishu }

func (d *feishuDriver) apiBase() string {
	b := strings.TrimRight(strings.TrimSpace(d.cfg.APIBase), "/")
	if b == "" {
		return DefaultFeishuAPIBase
	}
	return b
}

func (d *feishuDriver) tenantToken(ctx context.Context) (string, error) {
	d.tokMu.Lock()
	if d.token != "" && time.Now().Before(d.tokenUntil) {
		tok := d.token
		d.tokMu.Unlock()
		return tok, nil
	}
	d.tokMu.Unlock()

	if strings.TrimSpace(d.creds.AppID) == "" || strings.TrimSpace(d.creds.AppSecret) == "" {
		return "", errors.New("请填写飞书 App ID 和 App Secret")
	}
	body, _ := json.Marshal(map[string]string{
		"app_id":     strings.TrimSpace(d.creds.AppID),
		"app_secret": strings.TrimSpace(d.creds.AppSecret),
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.apiBase()+"/open-apis/auth/v3/tenant_access_token/internal", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := d.hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("请求飞书令牌失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	var out struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int    `json:"expire"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("飞书令牌响应无法解析（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || out.Code != 0 || out.TenantAccessToken == "" {
		if out.Msg != "" {
			return "", fmt.Errorf("飞书认证失败：%s（code %d）", out.Msg, out.Code)
		}
		return "", fmt.Errorf("飞书认证失败（HTTP %d）", resp.StatusCode)
	}
	ttl := time.Duration(out.Expire-120) * time.Second
	if ttl < time.Minute {
		ttl = time.Minute
	}
	d.tokMu.Lock()
	d.token = out.TenantAccessToken
	d.tokenUntil = time.Now().Add(ttl)
	d.tokMu.Unlock()
	return out.TenantAccessToken, nil
}

type feishuWSEndpoint struct {
	URL          string `json:"URL"`
	ClientConfig struct {
		ReconnectCount    int `json:"ReconnectCount"`
		ReconnectInterval int `json:"ReconnectInterval"`
		ReconnectNonce    int `json:"ReconnectNonce"`
		PingInterval      int `json:"PingInterval"`
	} `json:"ClientConfig"`
}

func (d *feishuDriver) fetchWSEndpoint(ctx context.Context) (*feishuWSEndpoint, error) {
	if custom := strings.TrimSpace(d.cfg.WSURL); custom != "" {
		ep := &feishuWSEndpoint{URL: custom}
		ep.ClientConfig.PingInterval = 30
		return ep, nil
	}
	body, _ := json.Marshal(map[string]string{
		"AppID":     strings.TrimSpace(d.creds.AppID),
		"AppSecret": strings.TrimSpace(d.creds.AppSecret),
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.apiBase()+"/callback/ws/endpoint", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("locale", "zh")
	resp, err := d.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("获取飞书长连接地址失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	var env struct {
		Code int              `json:"code"`
		Msg  string           `json:"msg"`
		Data feishuWSEndpoint `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("飞书长连接握手响应无法解析（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || env.Code != 0 || env.Data.URL == "" {
		if env.Msg != "" {
			return nil, fmt.Errorf("飞书长连接握手失败：%s（code %d）", env.Msg, env.Code)
		}
		return nil, fmt.Errorf("飞书长连接握手失败（HTTP %d）", resp.StatusCode)
	}
	if env.Data.ClientConfig.PingInterval <= 0 {
		env.Data.ClientConfig.PingInterval = 120
	}
	return &env.Data, nil
}

func (d *feishuDriver) Test(ctx context.Context, testTarget string) TestResult {
	if _, err := d.tenantToken(ctx); err != nil {
		return TestResult{OK: false, Error: err.Error()}
	}
	ep, err := d.fetchWSEndpoint(ctx)
	if err != nil {
		return TestResult{OK: false, Error: err.Error()}
	}
	res := TestResult{OK: true, Detail: fmt.Sprintf("飞书凭据有效，已获取长连接入口（心跳间隔 %ds）", ep.ClientConfig.PingInterval)}
	if target := strings.TrimSpace(testTarget); target != "" {
		if _, err := d.SendDirectText(ctx, target, "【内功台】飞书长连接通道测试成功，现在可以直接在这里向企业微应用提问。"); err != nil {
			res.OK = false
			res.Error = "长连接握手成功，但发送测试消息失败：" + err.Error()
			return res
		}
		res.SentMsg = true
		res.Detail += "，已成功发送测试消息"
	}
	return res
}

type feishuFrag struct {
	parts     [][]byte
	received  int
	createdAt time.Time
}

func (d *feishuDriver) Run(ctx context.Context, cb Callbacks) error {
	ep, err := d.fetchWSEndpoint(ctx)
	if err != nil {
		return err
	}
	u, err := url.Parse(ep.URL)
	if err != nil {
		return fmt.Errorf("解析飞书 WebSocket 地址失败：%w", err)
	}
	serviceID, _ := strconv.ParseInt(u.Query().Get("service_id"), 10, 32)

	dialer := newWSDialer(d.hc)
	conn, _, err := dialer.DialContext(ctx, ep.URL, nil)
	if err != nil {
		return fmt.Errorf("连接飞书长连接网关失败：%w", err)
	}
	defer conn.Close()

	var writeMu sync.Mutex
	writeBinary := func(b []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return conn.WriteMessage(websocket.BinaryMessage, b)
	}

	if cb.OnConnected != nil {
		cb.OnConnected("飞书长连接已建立")
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-runCtx.Done()
		_ = conn.Close()
	}()

	// 定时发送 pbbp2 Control Ping 帧保活
	pingSec := ep.ClientConfig.PingInterval
	if pingSec < 10 {
		pingSec = 30
	}
	pingCh := make(chan time.Duration, 1)
	go func() {
		interval := time.Duration(pingSec) * time.Second
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case next := <-pingCh:
				if next >= 5*time.Second {
					ticker.Reset(next)
				}
			case <-ticker.C:
				pf := &pbbp2Frame{
					Service: int32(serviceID),
					Method:  pbbp2FrameControl,
					Headers: []pbbp2Header{{Key: "type", Value: "ping"}},
				}
				if err := writeBinary(pf.Marshal()); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	frags := map[string]*feishuFrag{}
	var fragMu sync.Mutex

	for {
		msgType, raw, err := conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if msgType != websocket.BinaryMessage {
			continue
		}
		frame, err := unmarshalPBBP2Frame(raw)
		if err != nil {
			continue
		}
		if frame.Method == pbbp2FrameControl {
			if frame.headerValue("type") == "pong" && len(frame.Payload) > 0 {
				var cfg struct {
					PingInterval int `json:"PingInterval"`
				}
				if json.Unmarshal(frame.Payload, &cfg) == nil && cfg.PingInterval > 0 {
					select {
					case pingCh <- time.Duration(cfg.PingInterval) * time.Second:
					default:
					}
				}
			}
			continue
		}
		if frame.Method != pbbp2FrameData {
			continue
		}

		// 处理分片消息重组（sum > 1）
		payload := frame.Payload
		sum, _ := strconv.Atoi(frame.headerValue("sum"))
		seq, _ := strconv.Atoi(frame.headerValue("seq"))
		msgID := frame.headerValue("message_id")
		if sum > 1 && msgID != "" && seq >= 0 && seq < sum {
			fragMu.Lock()
			now := time.Now()
			for k, v := range frags {
				if now.Sub(v.createdAt) > 30*time.Second {
					delete(frags, k)
				}
			}
			fg, ok := frags[msgID]
			if !ok || len(fg.parts) != sum {
				fg = &feishuFrag{parts: make([][]byte, sum), createdAt: now}
				frags[msgID] = fg
			}
			if fg.parts[seq] == nil {
				fg.parts[seq] = payload
				fg.received++
			}
			ready := fg.received == sum
			if ready {
				var joined bytes.Buffer
				for _, p := range fg.parts {
					joined.Write(p)
				}
				payload = joined.Bytes()
				delete(frags, msgID)
			}
			fragMu.Unlock()
			if !ready {
				continue
			}
		}

		frameType := frame.headerValue("type")
		go d.handleDataFrame(runCtx, frame, frameType, payload, cb, writeBinary)
	}
}

func (d *feishuDriver) handleDataFrame(
	ctx context.Context,
	frame *pbbp2Frame,
	frameType string,
	payload []byte,
	cb Callbacks,
	writeBinary func([]byte) error,
) {
	start := time.Now()
	ack := map[string]any{"code": 200}

	switch frameType {
	case "card":
		if ev, ok := parseFeishuCardEvent(payload); ok && cb.OnCardAction != nil {
			resp := cb.OnCardAction(ctx, ev)
			toastType := resp.Kind
			if toastType == "" {
				if resp.OK {
					toastType = "success"
				} else {
					toastType = "error"
				}
			}
			cardBody := map[string]any{
				"toast": map[string]any{
					"type":    toastType,
					"content": resp.Message,
				},
			}
			if resp.UpdatedTitle != "" {
				cardBody["card"] = map[string]any{
					"type": "raw",
					"data": feishuMarkdownCard(resp.UpdatedTitle, resp.UpdatedDetail, toastType == "success"),
				}
			}
			if b, err := json.Marshal(cardBody); err == nil {
				ack["data"] = base64.StdEncoding.EncodeToString(b)
			}
		}
	case "event", "":
		if msg, ok := parseFeishuMessageEvent(payload); ok && cb.OnMessage != nil {
			// 先尽快回 ACK（飞书要求 3 秒内响应），业务逻辑异步执行
			go cb.OnMessage(ctx, msg)
		} else if ev, ok := parseFeishuCardEvent(payload); ok && cb.OnCardAction != nil {
			resp := cb.OnCardAction(ctx, ev)
			toastType := resp.Kind
			if toastType == "" {
				if resp.OK {
					toastType = "success"
				} else {
					toastType = "error"
				}
			}
			if b, err := json.Marshal(map[string]any{
				"toast": map[string]any{"type": toastType, "content": resp.Message},
			}); err == nil {
				ack["data"] = base64.StdEncoding.EncodeToString(b)
			}
		}
	}

	ackBytes, _ := json.Marshal(ack)
	respFrame := &pbbp2Frame{
		SeqID:           frame.SeqID,
		LogID:           frame.LogID,
		Service:         frame.Service,
		Method:          frame.Method,
		Headers:         append([]pbbp2Header(nil), frame.Headers...),
		PayloadEncoding: frame.PayloadEncoding,
		PayloadType:     frame.PayloadType,
		Payload:         ackBytes,
		LogIDNew:        frame.LogIDNew,
	}
	respFrame.setHeader("biz_rt", strconv.FormatInt(time.Since(start).Milliseconds(), 10))
	_ = writeBinary(respFrame.Marshal())
}

var feishuMentionRe = regexp.MustCompile(`@_user_\d+\s*`)

func parseFeishuMessageEvent(payload []byte) (IncomingMessage, bool) {
	var env struct {
		Header struct {
			EventType string `json:"event_type"`
		} `json:"header"`
		Event struct {
			Sender struct {
				SenderType string `json:"sender_type"`
				SenderID   struct {
					OpenID string `json:"open_id"`
					UserID string `json:"user_id"`
				} `json:"sender_id"`
			} `json:"sender"`
			Message struct {
				MessageID   string `json:"message_id"`
				ChatID      string `json:"chat_id"`
				ChatType    string `json:"chat_type"`
				MessageType string `json:"message_type"`
				Content     string `json:"content"`
			} `json:"message"`
		} `json:"event"`
	}
	if err := json.Unmarshal(payload, &env); err != nil {
		return IncomingMessage{}, false
	}
	if env.Header.EventType != "im.message.receive_v1" {
		return IncomingMessage{}, false
	}
	if env.Event.Sender.SenderType == "app" {
		return IncomingMessage{}, false
	}
	openID := strings.TrimSpace(env.Event.Sender.SenderID.OpenID)
	if openID == "" {
		openID = strings.TrimSpace(env.Event.Sender.SenderID.UserID)
	}
	if openID == "" {
		return IncomingMessage{}, false
	}
	text := extractFeishuText(env.Event.Message.MessageType, env.Event.Message.Content)
	text = strings.TrimSpace(feishuMentionRe.ReplaceAllString(text, ""))
	if text == "" {
		return IncomingMessage{}, false
	}
	chatType := "single"
	if strings.EqualFold(env.Event.Message.ChatType, "group") {
		chatType = "group"
	}
	chatID := strings.TrimSpace(env.Event.Message.ChatID)
	if chatID == "" {
		chatID = openID
	}
	return IncomingMessage{
		Platform:       PlatformFeishu,
		ExternalMsgID:  env.Event.Message.MessageID,
		ChatID:         chatID,
		ChatType:       chatType,
		ExternalUserID: openID,
		Text:           text,
		ReplyToken:     env.Event.Message.MessageID,
		RawPayload:     payload,
	}, true
}

func extractFeishuText(msgType, content string) string {
	switch msgType {
	case "text":
		var m struct {
			Text string `json:"text"`
		}
		if json.Unmarshal([]byte(content), &m) == nil {
			return m.Text
		}
	case "post":
		var post map[string]any
		if json.Unmarshal([]byte(content), &post) == nil {
			var parts []string
			var walk func(v any)
			walk = func(v any) {
				switch x := v.(type) {
				case map[string]any:
					if txt, ok := x["text"].(string); ok && txt != "" {
						parts = append(parts, txt)
					}
					for _, child := range x {
						walk(child)
					}
				case []any:
					for _, item := range x {
						walk(item)
					}
				}
			}
			walk(post)
			return strings.Join(parts, " ")
		}
	}
	return ""
}

func parseFeishuCardEvent(payload []byte) (CardActionEvent, bool) {
	var env struct {
		Header struct {
			EventType string `json:"event_type"`
		} `json:"header"`
		Event struct {
			Operator struct {
				OpenID string `json:"open_id"`
			} `json:"operator"`
			Context struct {
				OpenMessageID string `json:"open_message_id"`
				OpenChatID    string `json:"open_chat_id"`
			} `json:"context"`
			Action struct {
				Value json.RawMessage `json:"value"`
			} `json:"action"`
		} `json:"event"`
	}
	if err := json.Unmarshal(payload, &env); err != nil {
		return CardActionEvent{}, false
	}
	if env.Header.EventType != "card.action.trigger" {
		return CardActionEvent{}, false
	}
	var val struct {
		ActionID string `json:"action_id"`
		Decision string `json:"decision"`
	}
	raw := bytes.TrimSpace(env.Event.Action.Value)
	if len(raw) > 0 && raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			_ = json.Unmarshal([]byte(s), &val)
		}
	} else {
		_ = json.Unmarshal(raw, &val)
	}
	if val.ActionID == "" {
		return CardActionEvent{}, false
	}
	return CardActionEvent{
		Platform:       PlatformFeishu,
		ExternalUserID: strings.TrimSpace(env.Event.Operator.OpenID),
		MessageID:      strings.TrimSpace(env.Event.Context.OpenMessageID),
		ActionID:       strings.TrimSpace(val.ActionID),
		Decision:       strings.TrimSpace(val.Decision),
		ChatID:         strings.TrimSpace(env.Event.Context.OpenChatID),
		RawValue:       raw,
	}, true
}

func (d *feishuDriver) callAPI(ctx context.Context, method, path string, body any, dst any) error {
	tok, err := d.tenantToken(ctx)
	if err != nil {
		return err
	}
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, d.apiBase()+path, rdr)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	if body != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}
	resp, err := d.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	var env struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("飞书接口响应无法解析（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || env.Code != 0 {
		if env.Msg != "" {
			return fmt.Errorf("飞书接口失败：%s（code %d）", env.Msg, env.Code)
		}
		return fmt.Errorf("飞书接口失败（HTTP %d）", resp.StatusCode)
	}
	if dst != nil && len(env.Data) > 0 {
		return json.Unmarshal(env.Data, dst)
	}
	return nil
}

func (d *feishuDriver) sendOrReply(ctx context.Context, msg IncomingMessage, msgType string, content any) (string, error) {
	rawContent, err := json.Marshal(content)
	if err != nil {
		return "", err
	}
	var out struct {
		MessageID string `json:"message_id"`
	}
	if msg.ReplyToken != "" {
		err = d.callAPI(ctx, http.MethodPost, "/open-apis/im/v1/messages/"+url.PathEscape(msg.ReplyToken)+"/reply", map[string]any{
			"msg_type": msgType,
			"content":  string(rawContent),
		}, &out)
		if err == nil && out.MessageID != "" {
			return out.MessageID, nil
		}
	}
	recvType := "chat_id"
	recvID := msg.ChatID
	if recvID == "" {
		recvType = "open_id"
		recvID = msg.ExternalUserID
	}
	q := url.Values{"receive_id_type": {recvType}}
	if err := d.callAPI(ctx, http.MethodPost, "/open-apis/im/v1/messages?"+q.Encode(), map[string]any{
		"receive_id": recvID,
		"msg_type":   msgType,
		"content":    string(rawContent),
	}, &out); err != nil {
		return "", err
	}
	return out.MessageID, nil
}

func (d *feishuDriver) patchCard(ctx context.Context, messageID string, card any) error {
	rawContent, err := json.Marshal(card)
	if err != nil {
		return err
	}
	return d.callAPI(ctx, http.MethodPatch, "/open-apis/im/v1/messages/"+url.PathEscape(messageID), map[string]any{
		"content": string(rawContent),
	}, nil)
}

func feishuMarkdownCard(title, markdown string, done bool) map[string]any {
	card := map[string]any{
		"schema": "2.0",
		"config": map[string]any{"wide_screen_mode": true},
		"body": map[string]any{
			"direction": "vertical",
			"elements": []any{
				map[string]any{"tag": "markdown", "content": markdown},
			},
		},
	}
	if title != "" {
		tpl := "blue"
		if done {
			tpl = "green"
		}
		card["header"] = map[string]any{
			"template": tpl,
			"title":    map[string]any{"tag": "plain_text", "content": title},
		}
	}
	return card
}

type feishuStream struct {
	d         *feishuDriver
	msg       IncomingMessage
	messageID string
	lastPush  time.Time
	mu        sync.Mutex
}

func (s *feishuStream) Update(ctx context.Context, content string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.messageID == "" || strings.TrimSpace(content) == "" {
		return nil
	}
	if time.Since(s.lastPush) < 700*time.Millisecond {
		return nil
	}
	s.lastPush = time.Now()
	return s.d.patchCard(ctx, s.messageID, feishuMarkdownCard("", content+" ▌", false))
}

func (s *feishuStream) Finish(ctx context.Context, content string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(content) == "" {
		content = "已处理完成。"
	}
	if s.messageID != "" {
		if err := s.d.patchCard(ctx, s.messageID, feishuMarkdownCard("", content, true)); err == nil {
			return nil
		}
	}
	_, err := s.d.SendText(ctx, s.msg, content)
	return err
}

func (d *feishuDriver) StartStream(ctx context.Context, msg IncomingMessage, placeholder string) (StreamReply, error) {
	if !d.cfg.StreamingEnabled() {
		return &feishuStream{d: d, msg: msg}, nil
	}
	if placeholder == "" {
		placeholder = "正在思考与查询企业数据…"
	}
	mid, err := d.sendOrReply(ctx, msg, "interactive", feishuMarkdownCard("", placeholder, false))
	if err != nil {
		// 卡片发送失败不阻断，Finish 时降级为普通消息
		return &feishuStream{d: d, msg: msg}, nil
	}
	return &feishuStream{d: d, msg: msg, messageID: mid, lastPush: time.Now()}, nil
}

func (d *feishuDriver) SendText(ctx context.Context, msg IncomingMessage, markdown string) (string, error) {
	mid, err := d.sendOrReply(ctx, msg, "interactive", feishuMarkdownCard("", markdown, false))
	if err == nil {
		return mid, nil
	}
	return d.sendOrReply(ctx, msg, "text", map[string]string{"text": markdown})
}

func feishuConfirmCardDoc(card ConfirmCard) map[string]any {
	approveLbl := card.ApproveLbl
	if approveLbl == "" {
		approveLbl = "确认执行"
	}
	rejectLbl := card.RejectLbl
	if rejectLbl == "" {
		rejectLbl = "取消"
	}
	detail := card.Detail
	if card.ShortCode != "" {
		detail += fmt.Sprintf("\n\n也可直接回复：`确认 %s` 或 `取消 %s`", card.ShortCode, card.ShortCode)
	}
	if card.WebURL != "" {
		detail += fmt.Sprintf("\n\n[在待办确认中心查看](%s)", card.WebURL)
	}
	return map[string]any{
		"schema": "2.0",
		"config": map[string]any{"wide_screen_mode": true},
		"header": map[string]any{
			"template": "orange",
			"title":    map[string]any{"tag": "plain_text", "content": card.Title},
		},
		"body": map[string]any{
			"direction": "vertical",
			"elements": []any{
				map[string]any{"tag": "markdown", "content": detail},
				map[string]any{
					"tag":                "column_set",
					"flex_mode":          "none",
					"horizontal_spacing": "8px",
					"columns": []any{
						map[string]any{
							"tag":   "column",
							"width": "auto",
							"elements": []any{
								map[string]any{
									"tag":  "button",
									"text": map[string]any{"tag": "plain_text", "content": approveLbl},
									"type": "primary",
									"behaviors": []any{map[string]any{
										"type": "callback",
										"value": map[string]any{
											"action_id": card.ActionID,
											"decision":  "approve",
										},
									}},
								},
							},
						},
						map[string]any{
							"tag":   "column",
							"width": "auto",
							"elements": []any{
								map[string]any{
									"tag":  "button",
									"text": map[string]any{"tag": "plain_text", "content": rejectLbl},
									"type": "danger",
									"behaviors": []any{map[string]any{
										"type": "callback",
										"value": map[string]any{
											"action_id": card.ActionID,
											"decision":  "reject",
										},
									}},
								},
							},
						},
					},
				},
			},
		},
	}
}

func (d *feishuDriver) SendConfirmCard(ctx context.Context, msg IncomingMessage, card ConfirmCard) (string, error) {
	return d.sendOrReply(ctx, msg, "interactive", feishuConfirmCardDoc(card))
}

func (d *feishuDriver) SendDirectConfirmCard(ctx context.Context, targetID string, card ConfirmCard) (string, error) {
	if strings.TrimSpace(targetID) == "" {
		return "", errors.New("缺少飞书接收人 open_id 或 chat_id")
	}
	recvType := "open_id"
	if strings.HasPrefix(targetID, "oc_") {
		recvType = "chat_id"
	}
	raw, _ := json.Marshal(feishuConfirmCardDoc(card))
	var out struct {
		MessageID string `json:"message_id"`
	}
	q := url.Values{"receive_id_type": {recvType}}
	if err := d.callAPI(ctx, http.MethodPost, "/open-apis/im/v1/messages?"+q.Encode(), map[string]any{
		"receive_id": targetID,
		"msg_type":   "interactive",
		"content":    string(raw),
	}, &out); err != nil {
		return "", err
	}
	return out.MessageID, nil
}

func (d *feishuDriver) SendDirectText(ctx context.Context, targetID, markdown string) (string, error) {
	if strings.TrimSpace(targetID) == "" {
		return "", errors.New("缺少飞书接收人 open_id")
	}
	recvType := "open_id"
	if strings.HasPrefix(targetID, "oc_") {
		recvType = "chat_id"
	}
	raw, _ := json.Marshal(map[string]string{"text": markdown})
	var out struct {
		MessageID string `json:"message_id"`
	}
	q := url.Values{"receive_id_type": {recvType}}
	if err := d.callAPI(ctx, http.MethodPost, "/open-apis/im/v1/messages?"+q.Encode(), map[string]any{
		"receive_id": targetID,
		"msg_type":   "text",
		"content":    string(raw),
	}, &out); err != nil {
		return "", err
	}
	return out.MessageID, nil
}
