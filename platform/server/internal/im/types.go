// Package im 实现国内主流企业 IM（飞书长连接、钉钉 Stream 模式、企业微信智能机器人长连接）
// 的统一零公网接入驱动层。内网服务器仅需主动出网建立 WebSocket 长连接即可收发消息、
// 流式回复和推送写操作二次确认卡，无需公网域名、HTTPS 回调地址或复杂加解密。
package im

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	PlatformFeishu   = "feishu"
	PlatformDingTalk = "dingtalk"
	PlatformWeCom    = "wecom"

	DefaultFeishuAPIBase   = "https://open.feishu.cn"
	DefaultDingTalkAPIBase = "https://api.dingtalk.com"
	DefaultWeComWSURL      = "wss://openws.work.weixin.qq.com"
)

// Credentials 按平台存放在 im_channels.credentials_enc 中的加密凭据。
// 飞书：app_id + app_secret
// 钉钉：client_id + client_secret（可选 robot_code，默认与 client_id 相同）
// 企业微信：bot_id + secret
type Credentials struct {
	AppID        string `json:"app_id,omitempty"`
	AppSecret    string `json:"app_secret,omitempty"`
	ClientID     string `json:"client_id,omitempty"`
	ClientSecret string `json:"client_secret,omitempty"`
	RobotCode    string `json:"robot_code,omitempty"`
	BotID        string `json:"bot_id,omitempty"`
	Secret       string `json:"secret,omitempty"`
}

// PrimaryID 返回用于展示/识别的非敏感标识（绝不含密钥）。
func (c Credentials) PrimaryID(platform string) string {
	switch platform {
	case PlatformFeishu:
		return strings.TrimSpace(c.AppID)
	case PlatformDingTalk:
		return strings.TrimSpace(c.ClientID)
	case PlatformWeCom:
		return strings.TrimSpace(c.BotID)
	default:
		return ""
	}
}

// PrimarySecret 返回用于生成 secret_hint 的密钥字段。
func (c Credentials) PrimarySecret(platform string) string {
	switch platform {
	case PlatformFeishu:
		return strings.TrimSpace(c.AppSecret)
	case PlatformDingTalk:
		return strings.TrimSpace(c.ClientSecret)
	case PlatformWeCom:
		return strings.TrimSpace(c.Secret)
	default:
		return ""
	}
}

// ChannelConfig 存放在 im_channels.config_json 中的渠道行为配置。
type ChannelConfig struct {
	// 可选：覆盖平台接入地址（私有化代理或自动化测试用）
	APIBase string `json:"api_base,omitempty"`
	WSURL   string `json:"ws_url,omitempty"`
	// 可选：一微应用一机器人——固定绑定到某个微应用 slug；留空则作为全员总入口（支持 /应用名 切换）
	DefaultAppSlug string `json:"default_app_slug,omitempty"`
	// 可选：默认使用的企业模型对外名；留空则用平台默认模型
	DefaultModel string `json:"default_model,omitempty"`
	// 是否允许在群聊中被 @机器人 触发（默认 true）
	AllowGroup *bool `json:"allow_group,omitempty"`
	// 群聊安全护栏：群聊中仅允许只读工具，禁止写操作（默认 true，防止群聊误改数据或越权）
	GroupReadOnly *bool `json:"group_readonly_only,omitempty"`
	// 是否允许未同步通讯录的员工通过一次性绑定链接自助绑定内功台账号（默认 true）
	AllowSelfBind *bool `json:"allow_self_bind,omitempty"`
	// 是否开启流式回复（默认 true）
	StreamReply *bool `json:"stream_reply,omitempty"`
}

func (c ChannelConfig) GroupAllowed() bool {
	return c.AllowGroup == nil || *c.AllowGroup
}

func (c ChannelConfig) GroupReadOnlyEnforced() bool {
	return c.GroupReadOnly == nil || *c.GroupReadOnly
}

func (c ChannelConfig) SelfBindAllowed() bool {
	return c.AllowSelfBind == nil || *c.AllowSelfBind
}

func (c ChannelConfig) StreamingEnabled() bool {
	return c.StreamReply == nil || *c.StreamReply
}

// IncomingMessage 是归一化后的入站聊天消息。
type IncomingMessage struct {
	Platform       string
	ExternalMsgID  string
	ChatID         string
	ChatType       string // "single" | "group"
	ExternalUserID string
	ExternalName   string
	Text           string
	// 平台回复上下文（如飞书 message_id、钉钉 sessionWebhook、企微 req_id）
	ReplyToken string
	RawPayload json.RawMessage
}

// CardActionEvent 是归一化后的交互卡片按钮回调事件。
type CardActionEvent struct {
	Platform       string
	ExternalUserID string
	MessageID      string
	ActionID       string
	Decision       string // "approve" | "reject"
	ChatID         string
	ReplyToken     string
	RawValue       json.RawMessage
}

// CardActionResponse 返回给平台的同步卡片回执（飞书/企微 toast）。
type CardActionResponse struct {
	OK      bool
	Kind    string // "success" | "info" | "error"
	Message string
	// 可选：顺便把卡片正文更新成最终态
	UpdatedTitle  string
	UpdatedDetail string
}

// ConfirmCard 是写操作二次确认卡的通用描述。
type ConfirmCard struct {
	Title      string
	Detail     string
	ShortCode  string
	ActionID   string
	ApproveLbl string
	RejectLbl  string
	// 可选：网页确认兜底链接
	WebURL string
}

// TestResult 是管理员点击「连通测试」的返回结果。
type TestResult struct {
	OK      bool   `json:"ok"`
	Detail  string `json:"detail,omitempty"`
	Error   string `json:"error,omitempty"`
	SentMsg bool   `json:"sent_msg,omitempty"`
}

// StreamReply 允许 Agent 引擎在生成过程中节流推送打字机更新。
type StreamReply interface {
	Update(ctx context.Context, content string) error
	Finish(ctx context.Context, content string) error
}

// Callbacks 由服务端 IM 运行时注入，接收归一化事件和连接状态变化。
type Callbacks struct {
	OnConnected    func(detail string)
	OnDisconnected func(err error)
	OnMessage      func(ctx context.Context, msg IncomingMessage)
	OnCardAction   func(ctx context.Context, ev CardActionEvent) CardActionResponse
}

// Driver 是单个 IM 渠道的统一长连接与发消息接口。
type Driver interface {
	Platform() string
	// Run 阻塞运行长连接与心跳循环，直到 ctx 取消或连接异常退出（重连调度由 Manager 负责）。
	Run(ctx context.Context, cb Callbacks) error
	// Test 验证凭据与长连接入口是否可用；若 testTarget 非空，尝试发送一条测试消息。
	Test(ctx context.Context, testTarget string) TestResult
	// StartStream 开启一条流式回复会话；不支持流式的平台可只在 Finish 时发最终消息。
	StartStream(ctx context.Context, msg IncomingMessage, placeholder string) (StreamReply, error)
	// SendText 发送纯文本/Markdown 回复消息。
	SendText(ctx context.Context, msg IncomingMessage, markdown string) (string, error)
	// SendConfirmCard 发送带确认/取消按钮（或短码指引）的写操作二次确认卡。
	SendConfirmCard(ctx context.Context, msg IncomingMessage, card ConfirmCard) (string, error)
	// SendDirectText 主动给指定外部用户/会话发一条通知消息（如绑定完成通知、主动预警或测试消息）。
	SendDirectText(ctx context.Context, targetID, markdown string) (string, error)
	// SendDirectConfirmCard 无入站聊天消息上下文时，主动向指定用户/群发一张写操作二次确认卡。
	SendDirectConfirmCard(ctx context.Context, targetID string, card ConfirmCard) (string, error)
}

func newWSDialer(hc *http.Client) *websocket.Dialer {
	d := &websocket.Dialer{
		Proxy:            http.ProxyFromEnvironment,
		HandshakeTimeout: 20 * time.Second,
	}
	if hc != nil {
		if tr, ok := hc.Transport.(*http.Transport); ok && tr != nil {
			if tr.Proxy != nil {
				d.Proxy = tr.Proxy
			}
			if tr.TLSClientConfig != nil {
				d.TLSClientConfig = tr.TLSClientConfig.Clone()
			}
		}
	}
	if d.TLSClientConfig == nil {
		d.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	return d
}

func httpClientOrDefault(hc *http.Client) *http.Client {
	if hc != nil {
		return hc
	}
	return &http.Client{Timeout: 30 * time.Second}
}
