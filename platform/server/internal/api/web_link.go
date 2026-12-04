package api

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

// limitedAccess 是从 Agent 终端打开的网页会话的权限：员工权限，去掉「我的令牌」（令牌不能用来再造令牌）。
func limitedAccess(a *rbac.Access) *rbac.Access {
	out := rbac.ScopeFilter(a, []string{rbac.ScopeAgent})
	delete(out.Perms, rbac.KeysSelf)
	return out
}

// requireFullSession 拦住从 Agent 终端打开的网页会话做的敏感操作；已写好响应时返回 false。
func (s *Server) requireFullSession(w http.ResponseWriter, r *http.Request) bool {
	if sessionLimited(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "这个操作需要输入密码登录：你是从 Agent 终端直接打开的网页", "code": "reauth_required"})
		return false
	}
	return true
}

// webNext 只接受站内相对路径；不合法时返回空串。比 safeNext 更严：不允许反斜杠和控制字符
// （浏览器会吞掉制表符和换行，「/\t/evil」会变成「//evil」）。
func webNext(raw string) string {
	if len(raw) > 2048 || strings.ContainsAny(raw, "\\") {
		return ""
	}
	for _, c := range raw {
		if c < 0x20 || c == 0x7f {
			return ""
		}
	}
	if !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.HasPrefix(raw, "/api/") {
		return ""
	}
	return raw
}

// POST /api/agent/web-link {next}：管理员从客户端打开后台时仍需在浏览器内登录。
func (s *Server) handleAgentWebLink(w http.ResponseWriter, r *http.Request) {
	p, ok := s.entPrincipal(w, r)
	if !ok {
		return
	}
	if p.User.AccountType != "human" || p.Account == nil || !consoleAdmin(p.Account) {
		writeErr(w, http.StatusForbidden, consoleDenied)
		return
	}
	if !p.Scopes.Has(rbac.ScopeAgent) {
		writeErr(w, http.StatusForbidden, "这个令牌不能免登录打开网页，请在浏览器里登录")
		return
	}
	var req struct {
		Next string `json:"next"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	next := webNext(req.Next)
	if next == "" {
		writeErr(w, http.StatusBadRequest, "next 只能是 dsh-neigong 网页上的相对路径")
		return
	}
	base, err := s.connectBase(r.Context(), r)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.recordTokenUse(r, p)
	writeJSON(w, http.StatusOK, map[string]string{"url": base + "/login?next=" + url.QueryEscape(next)})
}

// 旧客户端的免登录链接统一回到后台登录页。
func (s *Server) handleAuthHandoff(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, "/login", http.StatusSeeOther)
}
