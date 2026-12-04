package im

import (
	"fmt"
	"net/http"
)

// NewDriver 根据平台类型创建对应的零公网长连接驱动。
func NewDriver(platform string, creds Credentials, cfg ChannelConfig, hc *http.Client) (Driver, error) {
	switch platform {
	case PlatformFeishu:
		return NewFeishuDriver(creds, cfg, hc), nil
	case PlatformDingTalk:
		return NewDingTalkDriver(creds, cfg, hc), nil
	case PlatformWeCom:
		return NewWeComDriver(creds, cfg, hc), nil
	default:
		return nil, fmt.Errorf("不支持的 IM 平台：%s（仅支持 feishu / dingtalk / wecom）", platform)
	}
}

// ValidPlatform 检查是否为已内置支持的国内主流 IM 平台。
func ValidPlatform(platform string) bool {
	return platform == PlatformFeishu || platform == PlatformDingTalk || platform == PlatformWeCom
}

// PlatformLabel 返回平台的中文展示名。
func PlatformLabel(platform string) string {
	switch platform {
	case PlatformFeishu:
		return "飞书"
	case PlatformDingTalk:
		return "钉钉"
	case PlatformWeCom:
		return "企业微信"
	default:
		return platform
	}
}
