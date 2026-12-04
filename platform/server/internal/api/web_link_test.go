package api_test

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestWebLinkHandoff(t *testing.T) {
	f := newPrincipalFixture(t)
	emp := f.user(t, "desktop-member", nil)
	f.token(t, emp.ID, "ent_at_member", []string{rbac.ScopeAgent, rbac.ScopeHub}, nil, nil)
	f.token(t, 1, "ent_at_admin", []string{rbac.ScopeAgent, rbac.ScopeHub}, nil, nil)
	c := newClient(t, f.ts.URL)
	link := func(token, next string, want int) []byte {
		t.Helper()
		code, body := c.do("POST", "/api/agent/web-link", map[string]string{"next": next}, bearer(token))
		expect(t, "打开后台链接", code, want, body)
		return body
	}
	link("ent_at_member", "/admin", 403)
	link("ent_at_admin", "//other.example", 400)
	b := link("ent_at_admin", "/admin", 200)
	raw := decodeAs[map[string]string](t, b)["url"]
	u, err := url.Parse(raw)
	if err != nil || u.Path != "/login" || u.Query().Get("next") != "/admin" {
		t.Fatalf("登录链接 %q", raw)
	}
	c.hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := c.hc.Get(f.ts.URL + "/api/auth/handoff?code=old")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 303 || res.Header.Get("Location") != "/login" || len(res.Cookies()) > 0 {
		t.Fatal("旧链接不应签发会话")
	}
}

func TestAdminConsoleAndDesktop(t *testing.T) {
	f := newPrincipalFixture(t)
	emp := f.user(t, "pc-member", nil)
	pw := map[string]string{"username": emp.Username, "password": "employee-password-1"}
	c := newClient(t, f.ts.URL)
	code, body := c.do("POST", "/api/admin/login", pw, nil)
	expect(t, "员工后台登录", code, 403, body)
	code, body = c.do("POST", "/api/auth/login", pw, map[string]string{"Origin": f.ts.URL})
	expect(t, "旧版网页登录", code, 403, body)
	code, body = c.do("GET", "/api/auth/me", nil, nil)
	expect(t, "未建立会话", code, 401, body)
	code, body = c.do("POST", "/api/auth/login", pw, map[string]string{"Sec-Fetch-Mode": "cors"})
	expect(t, "PC 登录", code, 200, body)
	for _, path := range []string{"/api/auth/me", "/api/me/menus", "/api/admin/users", "/api/admin/config"} {
		code, body = c.do("GET", path, nil, nil)
		expect(t, "设备凭据 "+path, code, 403, body)
	}
	grant := deviceLogin(t, c, false)
	code, body = c.do("GET", "/api/agent/whoami", nil, bearer(grant.AccessToken))
	expect(t, "PC 端令牌", code, 200, body)
	role := &store.Role{Code: "audit-staff", Name: "审计管理员", Permissions: []string{rbac.AuditView}}
	ctx := context.Background()
	if err := f.st.CreateRole(ctx, role); err != nil {
		t.Fatal(err)
	}
	if err := f.st.SetUserRoles(ctx, emp.ID, []int64{role.ID}); err != nil {
		t.Fatal(err)
	}
	code, body = c.do("GET", "/api/auth/me", nil, nil)
	expect(t, "提升权限后设备凭据仍不能访问网页", code, 403, body)
	code, body = c.do("POST", "/api/admin/login", pw, nil)
	expect(t, "委派管理权限的账号", code, 200, body)
	code, body = c.do("GET", "/api/me/menus", nil, nil)
	expect(t, "后台菜单", code, 200, body)
	if !strings.Contains(string(body), "admin-audit") || strings.Contains(string(body), "workbench") {
		t.Fatal("管理员菜单错误")
	}
	if err := f.st.SetUserRoles(ctx, emp.ID, nil); err != nil {
		t.Fatal(err)
	}
	code, body = c.do("GET", "/api/auth/me", nil, nil)
	expect(t, "撤销管理权限后旧会话失效", code, 403, body)
}
