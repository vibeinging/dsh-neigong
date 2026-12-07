package im

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	dingTalkTopicBotMessage   = "/v1.0/im/bot/messages/get"
	dingTalkTopicCardCallback = "/v1.0/card/instances/callback"
)

type dingTalkDriver struct {
	creds Credentials
	cfg   ChannelConfig
	hc    *http.Client

	tokMu      sync.Mutex
	token      string
	tokenUntil time.Time
}

// NewDingTalkDriver 创建钉钉 Stream 模式（WebSocket）长连接驱动。
func NewDingTalkDriver(creds Credentials, cfg ChannelConfig, hc *http.Client) Driver {
	return &dingTalkDriver{
		creds: creds,
		cfg:   cfg,
		hc:    httpClientOrDefault(hc),
	}
}

func (d *dingTalkDriver) Platform() string { return PlatformDingTalk }

func (d *dingTalkDriver) apiBase() string {
	b := strings.TrimRight(strings.TrimSpace(d.cfg.APIBase), "/")
	if b == "" {
		return DefaultDingTalkAPIBase
	}
	return b
}

func (d *dingTalkDriver) robotCode() string {
	if r := strings.TrimSpace(d.creds.RobotCode); r != "" {
		return r
	}
	return strings.TrimSpace(d.creds.ClientID)
}

func (d *dingTalkDriver) accessToken(ctx context.Context) (string, error) {
	d.tokMu.Lock()
	if d.token != "" && time.Now().Before(d.tokenUntil) {
		tok := d.token
		d.tokMu.Unlock()
		return tok, nil
	}
	d.tokMu.Unlock()

	if strings.TrimSpace(d.creds.ClientID) == "" || strings.TrimSpace(d.creds.ClientSecret) == "" {
		return "", errors.New("请填写钉钉 Client ID（AppKey）和 Client Secret（AppSecret）")
	}
	body, _ := json.Marshal(map[string]string{
		"appKey":    strings.TrimSpace(d.creds.ClientID),
		"appSecret": strings.TrimSpace(d.creds.ClientSecret),
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.apiBase()+"/v1.0/oauth2/accessToken", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := d.hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("获取钉钉访问令牌失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	var out struct {
		AccessToken string `json:"accessToken"`
		ExpireIn    int    `json:"expireIn"`
		Code        string `json:"code"`
		Message     string `json:"message"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("钉钉令牌响应无法解析（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || out.AccessToken == "" {
		if out.Message != "" {
			return "", fmt.Errorf("钉钉认证失败：%s（%s）", out.Message, out.Code)
		}
		return "", fmt.Errorf("钉钉认证失败（HTTP %d）", resp.StatusCode)
	}
	ttl := time.Duration(out.ExpireIn-120) * time.Second
	if ttl < time.Minute {
		ttl = time.Minute
	}
	d.tokMu.Lock()
	d.token = out.AccessToken
	d.tokenUntil = time.Now().Add(ttl)
	d.tokMu.Unlock()
	return out.AccessToken, nil
}

type dingTalkOpenResp struct {
	Endpoint string `json:"endpoint"`
	Ticket   string `json:"ticket"`
	Code     string `json:"code"`
	Message  string `json:"message"`
}

func (d *dingTalkDriver) openStream(ctx context.Context) (*dingTalkOpenResp, error) {
	if custom := strings.TrimSpace(d.cfg.WSURL); custom != "" {
		return &dingTalkOpenResp{Endpoint: custom}, nil
	}
	if strings.TrimSpace(d.creds.ClientID) == "" || strings.TrimSpace(d.creds.ClientSecret) == "" {
		return nil, errors.New("请填写钉钉 Client ID（AppKey）和 Client Secret（AppSecret）")
	}
	payload := map[string]any{
		"clientId":     strings.TrimSpace(d.creds.ClientID),
		"clientSecret": strings.TrimSpace(d.creds.ClientSecret),
		"subscriptions": []map[string]string{
			{"type": "CALLBACK", "topic": dingTalkTopicBotMessage},
			{"type": "CALLBACK", "topic": dingTalkTopicCardCallback},
		},
		"ua": "dsh-neigong-im/1.0",
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.apiBase()+"/v1.0/gateway/connections/open", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := d.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("申请钉钉 Stream 长连接失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	var out dingTalkOpenResp
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("钉钉 Stream 握手响应无法解析（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || out.Endpoint == "" || out.Ticket == "" {
		if out.Message != "" {
			return nil, fmt.Errorf("钉钉 Stream 握手失败：%s（%s）", out.Message, out.Code)
		}
		return nil, fmt.Errorf("钉钉 Stream 握手失败（HTTP %d）", resp.StatusCode)
	}
	return &out, nil
}

func (d *dingTalkDriver) Test(ctx context.Context, testTarget string) TestResult {
	if _, err := d.accessToken(ctx); err != nil {
		return TestResult{OK: false, Error: err.Error()}
	}
	if _, err := d.openStream(ctx); err != nil {
		return TestResult{OK: false, Error: err.Error()}
	}
	res := TestResult{OK: true, Detail: "钉钉凭据有效，Stream 长连接握手成功"}
	if target := strings.TrimSpace(testTarget); target != "" {
		if _, err := d.SendDirectText(ctx, target, "【内功台】钉钉 Stream 长连接通道测试成功，现在可以直接在这里向企业微应用提问。"); err != nil {
			res.OK = false
			res.Error = "Stream 握手成功，但发送测试消息失败：" + err.Error()
			return res
		}
		res.SentMsg = true
		res.Detail += "，已成功发送测试消息"
	}
	return res
}

type dingTalkFrame struct {
	SpecVersion string            `json:"specVersion"`
	Type        string            `json:"type"`
	Headers     map[string]string `json:"headers"`
	Data        string            `json:"data"`
}

func (d *dingTalkDriver) Run(ctx context.Context, cb Callbacks) error {
	openResp, err := d.openStream(ctx)
	if err != nil {
		return err
	}
	wsURL := openResp.Endpoint
	if openResp.Ticket != "" {
		sep := "?"
		if strings.Contains(wsURL, "?") {
			sep = "&"
		}
		wsURL += sep + "ticket=" + url.QueryEscape(openResp.Ticket)
	}

	dialer := newWSDialer(d.hc)
	conn, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return fmt.Errorf("连接钉钉 Stream 网关失败：%w", err)
	}
	defer conn.Close()

	var writeMu sync.Mutex
	writeJSON := func(v any) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return conn.WriteJSON(v)
	}
	writePing := func() error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return conn.WriteMessage(websocket.PingMessage, []byte("ping"))
	}

	if cb.OnConnected != nil {
		cb.OnConnected("钉钉 Stream 长连接已建立")
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-runCtx.Done()
		_ = conn.Close()
	}()

	// 定时发送 WebSocket Ping 保活
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				if err := writePing(); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	for {
		msgType, raw, err := conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if msgType != websocket.TextMessage && msgType != websocket.BinaryMessage {
			continue
		}
		var f dingTalkFrame
		if err := json.Unmarshal(raw, &f); err != nil {
			continue
		}
		topic := f.Headers["topic"]
		msgID := f.Headers["messageId"]
		ack := func(data string) {
			if data == "" {
				data = "{}"
			}
			_ = writeJSON(map[string]any{
				"code": 200,
				"headers": map[string]string{
					"contentType": "application/json",
					"messageId":   msgID,
				},
				"message": "OK",
				"data":    data,
			})
		}

		switch strings.ToUpper(f.Type) {
		case "SYSTEM":
			switch strings.ToLower(topic) {
			case "ping":
				ack(f.Data)
			case "disconnect":
				return errors.New("钉钉网关请求重新建连")
			default:
				ack("{}")
			}
		case "CALLBACK":
			switch topic {
			case dingTalkTopicBotMessage:
				ack(`{"response":null}`)
				if msg, ok := parseDingTalkBotMessage(f.Data); ok && cb.OnMessage != nil {
					go cb.OnMessage(runCtx, msg)
				}
			case dingTalkTopicCardCallback:
				if ev, ok := parseDingTalkCardCallback(f.Data); ok && cb.OnCardAction != nil {
					resp := cb.OnCardAction(runCtx, ev)
					body, _ := json.Marshal(map[string]any{
						"cardData": map[string]any{
							"cardParamMap": map[string]string{
								"status":  resp.Message,
								"content": resp.UpdatedDetail,
							},
						},
					})
					ack(string(body))
				} else {
					ack("{}")
				}
			default:
				ack("{}")
			}
		default:
			ack("{}")
		}
	}
}

func parseDingTalkBotMessage(data string) (IncomingMessage, bool) {
	var body struct {
		MsgID            string `json:"msgId"`
		MsgType          string `json:"msgtype"`
		ConversationID   string `json:"conversationId"`
		ConversationType string `json:"conversationType"` // "1"=单聊, "2"=群聊
		SenderStaffID    string `json:"senderStaffId"`
		SenderID         string `json:"senderId"`
		SenderNick       string `json:"senderNick"`
		SessionWebhook   string `json:"sessionWebhook"`
		Text             struct {
			Content string `json:"content"`
		} `json:"text"`
		Content struct {
			RichText []struct {
				Text string `json:"text"`
			} `json:"richText"`
		} `json:"content"`
	}
	if err := json.Unmarshal([]byte(data), &body); err != nil {
		return IncomingMessage{}, false
	}
	uid := strings.TrimSpace(body.SenderStaffID)
	if uid == "" {
		uid = strings.TrimSpace(body.SenderID)
	}
	if uid == "" {
		return IncomingMessage{}, false
	}
	text := strings.TrimSpace(body.Text.Content)
	if text == "" && len(body.Content.RichText) > 0 {
		var parts []string
		for _, item := range body.Content.RichText {
			if t := strings.TrimSpace(item.Text); t != "" {
				parts = append(parts, t)
			}
		}
		text = strings.TrimSpace(strings.Join(parts, " "))
	}
	if text == "" {
		return IncomingMessage{}, false
	}
	chatType := "single"
	if body.ConversationType == "2" {
		chatType = "group"
	}
	chatID := strings.TrimSpace(body.ConversationID)
	if chatID == "" {
		chatID = uid
	}
	return IncomingMessage{
		Platform:       PlatformDingTalk,
		ExternalMsgID:  body.MsgID,
		ChatID:         chatID,
		ChatType:       chatType,
		ExternalUserID: uid,
		ExternalName:   strings.TrimSpace(body.SenderNick),
		Text:           text,
		ReplyToken:     strings.TrimSpace(body.SessionWebhook),
		RawPayload:     json.RawMessage(data),
	}, true
}

func parseDingTalkCardCallback(data string) (CardActionEvent, bool) {
	var body struct {
		UserID       string `json:"userId"`
		OutTrackID   string `json:"outTrackId"`
		Content      string `json:"content"`
		Conversation string `json:"openConversationId"`
	}
	if err := json.Unmarshal([]byte(data), &body); err != nil {
		return CardActionEvent{}, false
	}
	var content struct {
		CardPrivateData struct {
			Params struct {
				ActionID string `json:"action_id"`
				Decision string `json:"decision"`
			} `json:"params"`
		} `json:"cardPrivateData"`
	}
	if json.Unmarshal([]byte(body.Content), &content) != nil {
		return CardActionEvent{}, false
	}
	if content.CardPrivateData.Params.ActionID == "" {
		return CardActionEvent{}, false
	}
	return CardActionEvent{
		Platform:       PlatformDingTalk,
		ExternalUserID: strings.TrimSpace(body.UserID),
		MessageID:      strings.TrimSpace(body.OutTrackID),
		ActionID:       strings.TrimSpace(content.CardPrivateData.Params.ActionID),
		Decision:       strings.TrimSpace(content.CardPrivateData.Params.Decision),
		ChatID:         strings.TrimSpace(body.Conversation),
		RawValue:       json.RawMessage(body.Content),
	}, true
}

func (d *dingTalkDriver) postSessionWebhook(ctx context.Context, webhook string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, webhook, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := d.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		return fmt.Errorf("钉钉 sessionWebhook 回复失败（HTTP %d）：%s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return nil
}

type dingTalkStream struct {
	d   *dingTalkDriver
	msg IncomingMessage
}

func (s *dingTalkStream) Update(context.Context, string) error {
	// 钉钉 sessionWebhook 为一次性 Markdown 投递，无需占位消息，等待 Finish 发送完整结果
	return nil
}

func (s *dingTalkStream) Finish(ctx context.Context, content string) error {
	if strings.TrimSpace(content) == "" {
		content = "已处理完成。"
	}
	_, err := s.d.SendText(ctx, s.msg, content)
	return err
}

func (d *dingTalkDriver) StartStream(_ context.Context, msg IncomingMessage, _ string) (StreamReply, error) {
	return &dingTalkStream{d: d, msg: msg}, nil
}

func (d *dingTalkDriver) SendText(ctx context.Context, msg IncomingMessage, markdown string) (string, error) {
	if webhook := strings.TrimSpace(msg.ReplyToken); webhook != "" {
		title := firstLineTitle(markdown, "内功台回复")
		err := d.postSessionWebhook(ctx, webhook, map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"title": title,
				"text":  markdown,
			},
		})
		if err == nil {
			return "", nil
		}
	}
	return d.SendDirectText(ctx, msg.ExternalUserID, markdown)
}

func formatDingTalkConfirmMarkdown(card ConfirmCard) string {
	var b strings.Builder
	fmt.Fprintf(&b, "### %s\n\n%s\n\n", card.Title, card.Detail)
	if card.ShortCode != "" {
		fmt.Fprintf(&b, "> 请直接回复 **`确认 %s`** 执行操作，或回复 **`取消 %s`** 放弃（10 分钟内有效）。", card.ShortCode, card.ShortCode)
	}
	if card.WebURL != "" {
		fmt.Fprintf(&b, "\n\n[在待办确认中心查看参数](%s)", card.WebURL)
	}
	return b.String()
}

func (d *dingTalkDriver) SendConfirmCard(ctx context.Context, msg IncomingMessage, card ConfirmCard) (string, error) {
	return d.SendText(ctx, msg, formatDingTalkConfirmMarkdown(card))
}

func (d *dingTalkDriver) SendDirectConfirmCard(ctx context.Context, targetID string, card ConfirmCard) (string, error) {
	return d.SendDirectText(ctx, targetID, formatDingTalkConfirmMarkdown(card))
}

func (d *dingTalkDriver) SendDirectText(ctx context.Context, targetID, markdown string) (string, error) {
	if strings.TrimSpace(targetID) == "" {
		return "", errors.New("缺少钉钉接收人 userId")
	}
	tok, err := d.accessToken(ctx)
	if err != nil {
		return "", err
	}
	msgParam, _ := json.Marshal(map[string]string{
		"title": firstLineTitle(markdown, "内功台通知"),
		"text":  markdown,
	})
	body, _ := json.Marshal(map[string]any{
		"robotCode": d.robotCode(),
		"userIds":   []string{targetID},
		"msgKey":    "sampleMarkdown",
		"msgParam":  string(msgParam),
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.apiBase()+"/v1.0/robot/oToMessages/batchSend", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("x-acs-dingtalk-access-token", tok)
	resp, err := d.hc.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	var out struct {
		ProcessQueryKey string `json:"processQueryKey"`
		Code            string `json:"code"`
		Message         string `json:"message"`
	}
	_ = json.Unmarshal(raw, &out)
	if resp.StatusCode >= 400 {
		if out.Message != "" {
			return "", fmt.Errorf("钉钉发消息失败：%s（%s）", out.Message, out.Code)
		}
		return "", fmt.Errorf("钉钉发消息失败（HTTP %d）", resp.StatusCode)
	}
	return out.ProcessQueryKey, nil
}

func firstLineTitle(md, fallback string) string {
	for _, line := range strings.Split(md, "\n") {
		line = strings.TrimSpace(strings.TrimLeft(line, "#>* `-"))
		if line != "" {
			r := []rune(line)
			if len(r) > 28 {
				return string(r[:28]) + "…"
			}
			return line
		}
	}
	return fallback
}
