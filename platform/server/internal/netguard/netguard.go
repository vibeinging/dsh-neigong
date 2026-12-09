// Package netguard 统一出站请求的安全守卫策略（同源重定向等），避免各处复制漂移。
package netguard

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// SameOrigin 比较 scheme + host + 端口（默认端口按协议补齐）；scheme 与 host 大小写不敏感。
func SameOrigin(a, b string) bool {
	ua, err := url.Parse(a)
	if err != nil {
		return false
	}
	ub, err := url.Parse(b)
	if err != nil {
		return false
	}
	port := func(u *url.URL) string {
		if p := u.Port(); p != "" {
			return p
		}
		switch strings.ToLower(u.Scheme) {
		case "https":
			return "443"
		default:
			return "80"
		}
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) &&
		strings.EqualFold(ua.Hostname(), ub.Hostname()) &&
		port(ua) == port(ub)
}

// SameOriginRedirect 可直接赋给 http.Client.CheckRedirect：只跟随同来源重定向，
// 拒绝跨 scheme/host/port 或 HTTPS 降级为 HTTP 的重定向，最多跟随 5 跳。
func SameOriginRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 5 {
		return errors.New("重定向次数太多")
	}
	if len(via) == 0 {
		return nil
	}
	if strings.EqualFold(via[0].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
		return errors.New("上游试图把 HTTPS 请求重定向到非 HTTPS 地址，为了不泄露凭据，已停止")
	}
	if !SameOrigin(via[0].URL.String(), req.URL.String()) {
		return fmt.Errorf("目标服务把请求重定向到了另一个地址（%s），为了不把凭据带过去，已停止（只允许同来源重定向）", req.URL.Host)
	}
	return nil
}
