package im

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type wecomDriver struct {
	creds Credentials
	cfg   ChannelConfig
	hc    *http.Client

	connMu  sync.Mutex
	conn    *websocket.Conn
	writeMu sync.Mutex
	seq     atomic.Uint64
}

// NewWeComDriver 创建企业微信智能机器人 WebSocket 长连接驱动（wss://openws.work.weixin.qq.com）。
func NewWeComDriver(creds Credentials, cfg ChannelConfig, hc *http.Client) Driver {
	return &wecomDriver{
		creds: creds,
		cfg:   cfg,
		hc:    httpClientOrDefault(hc),
	}
}

func (d *wecomDriver) Platform() string { return PlatformWeCom }

func (d *wecomDriver) wsURL() string {
	u := strings.TrimSpace(d.cfg.WSURL)
	if u != "" {
		return u
	}
	return DefaultWeComWSURL
}

func (d *wecomDriver) nextReqID(prefix string) string {
	return fmt.Sprintf("%s_%d_%d", prefix, time.Now().UnixMilli(), d.seq.Add(1))
}

func (d *wecomDriver) writeFrame(conn *websocket.Conn, v any) error {
	d.writeMu.Lock()
	defer d.writeMu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return conn.WriteJSON(v)
}

func (d *wecomDriver) activeConn() (*websocket.Conn, error) {
	d.connMu.Lock()
	c := d.conn
	d.connMu.Unlock()
	if c == nil {
		return nil, errors.New("企业微信智能机器人长连接尚未建立")
	}
	return c, nil
}

func (d *wecomDriver) dialAndSubscribe(ctx context.Context) (*websocket.Conn, error) {
	botID := strings.TrimSpace(d.creds.BotID)
	secret := strings.TrimSpace(d.creds.Secret)
	if botID == "" || secret == "" {
		return nil, errors.New("请填写企业微信智能机器人的 BotID 和 Secret")
	}
	dialer := newWSDialer(d.hc)
	conn, _, err := dialer.DialContext(ctx, d.wsURL(), nil)
	if err != nil {
		return nil, fmt.Errorf("连接企业微信长连接网关失败：%w", err)
	}
	reqID := d.nextReqID("sub")
	subReq := map[string]any{
		"cmd":     "aibot_subscribe",
		"headers": map[string]string{"req_id": reqID},
		"body": map[string]string{
			"bot_id": botID,
			"secret": secret,
		},
	}
	if err := d.writeFrame(conn, subReq); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("发送企业微信订阅认证失败：%w", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	_, raw, err := conn.ReadMessage()
	_ = conn.SetReadDeadline(time.Time{})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("等待企业微信订阅确认失败：%w", err)
	}
	var ack struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		Body    struct {
			ErrCode int    `json:"errcode"`
			ErrMsg  string `json:"errmsg"`
		} `json:"body"`
	}
	if err := json.Unmarshal(raw, &ack); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("企业微信订阅响应无法解析：%w", err)
	}
	code := ack.ErrCode
	msg := ack.ErrMsg
	if code == 0 && ack.Body.ErrCode != 0 {
		code = ack.Body.ErrCode
		msg = ack.Body.ErrMsg
	}
	if code != 0 {
		_ = conn.Close()
		if msg == "" {
			msg = "鉴权失败，请检查 BotID 与长连接 Secret"
		}
		return nil, fmt.Errorf("企业微信长连接认证失败：%s（errcode %d）", msg, code)
	}
	return conn, nil
}

func (d *wecomDriver) Test(ctx context.Context, testTarget string) TestResult {
	// 注意：企业微信同一 BotID 仅允许一条长连接；测试时若当前驱动已在运行，直接复用当前连接避免互踢。
	if conn, err := d.activeConn(); err == nil && conn != nil {
		res := TestResult{OK: true, Detail: "企业微信智能机器人长连接当前在线"}
		if target := strings.TrimSpace(testTarget); target != "" {
			if _, err := d.SendDirectText(ctx, target, "【内功台】企业微信智能机器人长连接测试成功，现在可以直接在这里向企业微应用提问。"); err != nil {
				res.OK = false
				res.Error = "长连接在线，但发送测试消息失败：" + err.Error()
				return res
			}
			res.SentMsg = true
			res.Detail += "，已成功发送测试消息"
		}
		return res
	}
	conn, err := d.dialAndSubscribe(ctx)
	if err != nil {
		return TestResult{OK: false, Error: err.Error()}
	}
	defer conn.Close()
	res := TestResult{OK: true, Detail: "企业微信智能机器人长连接握手与鉴权成功"}
	if target := strings.TrimSpace(testTarget); target != "" {
		frame := map[string]any{
			"cmd":     "aibot_send_msg",
			"headers": map[string]string{"req_id": d.nextReqID("test")},
			"body": map[string]any{
				"chatid":  target,
				"msgtype": "markdown",
				"markdown": map[string]string{
					"content": "【内功台】企业微信智能机器人长连接测试成功，现在可以直接在这里向企业微应用提问。",
				},
			},
		}
		if err := d.writeFrame(conn, frame); err != nil {
			res.OK = false
			res.Error = "长连接鉴权成功，但发送测试消息失败：" + err.Error()
			return res
		}
		res.SentMsg = true
		res.Detail += "，已推送测试消息"
	}
	return res
}

func (d *wecomDriver) Run(ctx context.Context, cb Callbacks) error {
	conn, err := d.dialAndSubscribe(ctx)
	if err != nil {
		return err
	}
	d.connMu.Lock()
	d.conn = conn
	d.connMu.Unlock()
	defer func() {
		d.connMu.Lock()
		if d.conn == conn {
			d.conn = nil
		}
		d.connMu.Unlock()
		_ = conn.Close()
	}()

	if cb.OnConnected != nil {
		cb.OnConnected("企业微信智能机器人长连接已建立")
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-runCtx.Done()
		_ = conn.Close()
	}()

	// 企微官方建议每 30 秒发送一次 {"cmd":"ping"} 保活
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				if err := d.writeFrame(conn, map[string]any{
					"cmd":     "ping",
					"headers": map[string]string{"req_id": d.nextReqID("ping")},
				}); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		var env struct {
			Cmd     string `json:"cmd"`
			Event   string `json:"event"`
			ReqID   string `json:"req_id"`
			Headers struct {
				ReqID string `json:"req_id"`
			} `json:"headers"`
			Body json.RawMessage `json:"body"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			continue
		}
		reqID := strings.TrimSpace(env.Headers.ReqID)
		if reqID == "" {
			reqID = strings.TrimSpace(env.ReqID)
		}
		cmd := env.Cmd
		if cmd == "" {
			cmd = env.Event
		}
		switch cmd {
		case "pong", "ping":
			continue
		case "aibot_msg_callback":
			if msg, ok := parseWeComMsg(reqID, env.Body); ok && cb.OnMessage != nil {
				go cb.OnMessage(runCtx, msg)
			}
		case "aibot_event_callback":
			if ev, ok := parseWeComCardEvent(reqID, env.Body); ok && cb.OnCardAction != nil {
				go func(event CardActionEvent) {
					resp := cb.OnCardAction(runCtx, event)
					statusText := resp.Message
					if resp.UpdatedDetail != "" {
						statusText = resp.UpdatedDetail
					}
					if statusText != "" {
						_ = d.respondMarkdown(event.ReplyToken, event.ChatID, statusText)
					}
				}(ev)
			}
		}
	}
}

func parseWeComMsg(reqID string, raw json.RawMessage) (IncomingMessage, bool) {
	var body struct {
		MsgID       string `json:"msgid"`
		ChatID      string `json:"chatid"`
		ChatIDAlt   string `json:"chat_id"`
		RoomID      string `json:"roomid"`
		ChatType    string `json:"chattype"`
		ActorUserID string `json:"actor_userid"`
		FromUserID  string `json:"from_user_id"`
		From        struct {
			UserID string `json:"userid"`
			Name   string `json:"name"`
		} `json:"from"`
		MsgType string `json:"msgtype"`
		Text    struct {
			Content string `json:"content"`
		} `json:"text"`
		Mixed struct {
			MsgItem []struct {
				MsgType string `json:"msgtype"`
				Text    struct {
					Content string `json:"content"`
				} `json:"text"`
			} `json:"msg_item"`
		} `json:"mixed"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return IncomingMessage{}, false
	}
	uid := strings.TrimSpace(body.From.UserID)
	if uid == "" {
		uid = strings.TrimSpace(body.ActorUserID)
	}
	if uid == "" {
		uid = strings.TrimSpace(body.FromUserID)
	}
	if uid == "" {
		return IncomingMessage{}, false
	}
	text := strings.TrimSpace(body.Text.Content)
	if text == "" && len(body.Mixed.MsgItem) > 0 {
		var parts []string
		for _, item := range body.Mixed.MsgItem {
			if t := strings.TrimSpace(item.Text.Content); t != "" {
				parts = append(parts, t)
			}
		}
		text = strings.TrimSpace(strings.Join(parts, " "))
	}
	if text == "" {
		return IncomingMessage{}, false
	}
	chatID := strings.TrimSpace(body.ChatID)
	if chatID == "" {
		chatID = strings.TrimSpace(body.ChatIDAlt)
	}
	if chatID == "" {
		chatID = strings.TrimSpace(body.RoomID)
	}
	if chatID == "" {
		chatID = uid
	}
	chatType := "single"
	if strings.EqualFold(body.ChatType, "group") || body.RoomID != "" {
		chatType = "group"
	}
	return IncomingMessage{
		Platform:       PlatformWeCom,
		ExternalMsgID:  body.MsgID,
		ChatID:         chatID,
		ChatType:       chatType,
		ExternalUserID: uid,
		ExternalName:   strings.TrimSpace(body.From.Name),
		Text:           text,
		ReplyToken:     reqID,
		RawPayload:     raw,
	}, true
}

func parseWeComCardEvent(reqID string, raw json.RawMessage) (CardActionEvent, bool) {
	var body struct {
		EventType  string `json:"event_type"`
		ChatID     string `json:"chatid"`
		ChatIDAlt  string `json:"chat_id"`
		FromUserID string `json:"from_user_id"`
		From       struct {
			UserID string `json:"userid"`
		} `json:"from"`
		Event struct {
			EventType         string `json:"eventtype"`
			TemplateCardEvent struct {
				TaskID   string `json:"task_id"`
				EventKey string `json:"event_key"`
			} `json:"template_card_event"`
		} `json:"event"`
		TemplateCardEvent struct {
			TaskID   string `json:"task_id"`
			EventKey string `json:"event_key"`
		} `json:"template_card_event"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return CardActionEvent{}, false
	}
	evType := body.EventType
	if evType == "" {
		evType = body.Event.EventType
	}
	if evType != "template_card_event" {
		return CardActionEvent{}, false
	}
	evKey := body.TemplateCardEvent.EventKey
	taskID := body.TemplateCardEvent.TaskID
	if evKey == "" {
		evKey = body.Event.TemplateCardEvent.EventKey
	}
	if taskID == "" {
		taskID = body.Event.TemplateCardEvent.TaskID
	}
	// event_key 格式约定：<decision>:<action_id>
	decision, actionID, ok := strings.Cut(evKey, ":")
	if !ok || actionID == "" {
		return CardActionEvent{}, false
	}
	uid := strings.TrimSpace(body.From.UserID)
	if uid == "" {
		uid = strings.TrimSpace(body.FromUserID)
	}
	chatID := strings.TrimSpace(body.ChatID)
	if chatID == "" {
		chatID = strings.TrimSpace(body.ChatIDAlt)
	}
	return CardActionEvent{
		Platform:       PlatformWeCom,
		ExternalUserID: uid,
		MessageID:      taskID,
		ActionID:       actionID,
		Decision:       decision,
		ChatID:         chatID,
		ReplyToken:     reqID,
		RawValue:       raw,
	}, true
}

func (d *wecomDriver) respondStream(reqID, chatID, streamID, content string, finish bool) error {
	conn, err := d.activeConn()
	if err != nil {
		return err
	}
	if reqID == "" {
		reqID = d.nextReqID("resp")
	}
	return d.writeFrame(conn, map[string]any{
		"cmd":     "aibot_respond_msg",
		"headers": map[string]string{"req_id": reqID},
		"body": map[string]any{
			"chatid":  chatID,
			"msgtype": "stream",
			"stream": map[string]any{
				"id":      streamID,
				"content": content,
				"finish":  finish,
			},
		},
	})
}

func (d *wecomDriver) respondMarkdown(reqID, chatID, markdown string) error {
	conn, err := d.activeConn()
	if err != nil {
		return err
	}
	if reqID != "" {
		return d.writeFrame(conn, map[string]any{
			"cmd":     "aibot_respond_msg",
			"headers": map[string]string{"req_id": reqID},
			"body": map[string]any{
				"chatid":  chatID,
				"msgtype": "stream",
				"stream": map[string]any{
					"id":      d.nextReqID("s"),
					"content": markdown,
					"finish":  true,
				},
			},
		})
	}
	return d.writeFrame(conn, map[string]any{
		"cmd":     "aibot_send_msg",
		"headers": map[string]string{"req_id": d.nextReqID("send")},
		"body": map[string]any{
			"chatid":  chatID,
			"msgtype": "markdown",
			"markdown": map[string]string{
				"content": markdown,
			},
		},
	})
}

type wecomStream struct {
	d        *wecomDriver
	msg      IncomingMessage
	streamID string
	lastPush time.Time
	mu       sync.Mutex
}

func (s *wecomStream) Update(_ context.Context, content string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(content) == "" {
		return nil
	}
	if time.Since(s.lastPush) < 500*time.Millisecond {
		return nil
	}
	s.lastPush = time.Now()
	return s.d.respondStream(s.msg.ReplyToken, s.msg.ChatID, s.streamID, content, false)
}

func (s *wecomStream) Finish(_ context.Context, content string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(content) == "" {
		content = "已处理完成。"
	}
	return s.d.respondStream(s.msg.ReplyToken, s.msg.ChatID, s.streamID, content, true)
}

func (d *wecomDriver) StartStream(_ context.Context, msg IncomingMessage, placeholder string) (StreamReply, error) {
	sid := d.nextReqID("stream")
	st := &wecomStream{d: d, msg: msg, streamID: sid}
	if d.cfg.StreamingEnabled() {
		if placeholder == "" {
			placeholder = "正在思考与查询企业数据…"
		}
		if err := d.respondStream(msg.ReplyToken, msg.ChatID, sid, placeholder, false); err == nil {
			st.lastPush = time.Now()
		}
	}
	return st, nil
}

func (d *wecomDriver) SendText(_ context.Context, msg IncomingMessage, markdown string) (string, error) {
	return "", d.respondMarkdown(msg.ReplyToken, msg.ChatID, markdown)
}

func (d *wecomDriver) SendConfirmCard(_ context.Context, msg IncomingMessage, card ConfirmCard) (string, error) {
	conn, err := d.activeConn()
	if err != nil {
		return "", err
	}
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
		detail += fmt.Sprintf("\n也可直接回复「确认 %s」或「取消 %s」", card.ShortCode, card.ShortCode)
	}
	if card.WebURL != "" {
		detail += fmt.Sprintf("\n[查看详情](%s)", card.WebURL)
	}
	taskID := d.nextReqID("card")
	reqID := msg.ReplyToken
	cmd := "aibot_respond_msg"
	if reqID == "" {
		cmd = "aibot_send_msg"
		reqID = d.nextReqID("sendcard")
	}
	err = d.writeFrame(conn, map[string]any{
		"cmd":     cmd,
		"headers": map[string]string{"req_id": reqID},
		"body": map[string]any{
			"chatid":  msg.ChatID,
			"msgtype": "template_card",
			"template_card": map[string]any{
				"card_type": "button_interaction",
				"task_id":   taskID,
				"main_title": map[string]string{
					"title": card.Title,
				},
				"sub_title_text": detail,
				"button_list": []map[string]any{
					{"text": approveLbl, "style": 1, "key": "approve:" + card.ActionID},
					{"text": rejectLbl, "style": 3, "key": "reject:" + card.ActionID},
				},
			},
		},
	})
	if err != nil {
		return "", err
	}
	return taskID, nil
}

func (d *wecomDriver) SendDirectConfirmCard(ctx context.Context, targetID string, card ConfirmCard) (string, error) {
	if strings.TrimSpace(targetID) == "" {
		return "", errors.New("缺少企业微信接收人 userid 或 chatid")
	}
	return d.SendConfirmCard(ctx, IncomingMessage{ChatID: targetID}, card)
}

func (d *wecomDriver) SendDirectText(_ context.Context, targetID, markdown string) (string, error) {
	if strings.TrimSpace(targetID) == "" {
		return "", errors.New("缺少企业微信接收人 userid 或 chatid")
	}
	conn, err := d.activeConn()
	if err != nil {
		return "", err
	}
	reqID := d.nextReqID("direct")
	if err := d.writeFrame(conn, map[string]any{
		"cmd":     "aibot_send_msg",
		"headers": map[string]string{"req_id": reqID},
		"body": map[string]any{
			"chatid":  targetID,
			"msgtype": "markdown",
			"markdown": map[string]string{
				"content": markdown,
			},
		},
	}); err != nil {
		return "", err
	}
	return reqID, nil
}
