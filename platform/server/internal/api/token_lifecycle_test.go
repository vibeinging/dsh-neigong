package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

// 令牌生命周期：刷新令牌、API 客户端、自省，以及写操作确认改成「请求头 + 令牌属性」都要对上。
// 测试里用的密码和上游凭据每次随机生成，不写死在源码里。

// newEmployee 建一个员工、分配不限额的额度并登录网页，返回网页会话。
func newEmployee(t *testing.T, f *principalFixture, username string) *client {
	t.Helper()
	return createTestEmployee(t, f, username, false)
}

func createTestEmployee(t *testing.T, f *principalFixture, username string, console bool) *client {
	t.Helper()
	password := "pw-" + secret.Token()
	code, body := f.admin.do("POST", "/api/admin/users", map[string]any{"username": username, "password": password, "department": "研发效能部"}, nil)
	expect(t, "创建员工 "+username, code, 201, body)
	id := decodeAs[struct{ ID int64 }](t, body).ID
	// 新账号的额度是 0，不分配就不能调用模型
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(id)+"/quota", map[string]any{"monthly_token_limit": nil}, nil)
	expect(t, "给 "+username+" 分配额度", code, 200, body)
	if console {
		grantTestConsoleRead(t, f.st, id)
	}
	web := newClient(t, f.ts.URL)
	code, body = web.do("POST", "/api/auth/authorize-login", map[string]string{"username": username, "password": password}, nil)
	expect(t, username+" 登录网页", code, 200, body)
	return web
}

// newConsoleTokenOwner 可进入后台管理自己的令牌，只额外授予审计只读权限。
func newConsoleTokenOwner(t *testing.T, f *principalFixture, username string) *client {
	t.Helper()
	return createTestEmployee(t, f, username, true)
}

func (f *principalFixture) myID(t *testing.T, web *client) int64 {
	t.Helper()
	return decodeAs[struct{ ID int64 }](t, mustGet(t, web, "/api/auth/me")).ID
}

// 设备登录的最终响应；后四个字段只在签了刷新令牌时才有。
type deviceTokenResponse struct {
	AccessToken      string     `json:"access_token"`
	Scopes           []string   `json:"scopes"`
	ExpiresAt        *time.Time `json:"expires_at"`
	TokenType        string     `json:"token_type"`
	ExpiresIn        int64      `json:"expires_in"`
	RefreshToken     string     `json:"refresh_token"`
	RefreshExpiresIn int64      `json:"refresh_expires_in"`
}

type refreshResponse struct {
	AccessToken      string   `json:"access_token"`
	TokenType        string   `json:"token_type"`
	ExpiresIn        int64    `json:"expires_in"`
	RefreshToken     string   `json:"refresh_token"`
	RefreshExpiresIn int64    `json:"refresh_expires_in"`
	Scopes           []string `json:"scopes"`
	ClientKind       string   `json:"client_kind"`
}

// tokenBody 是 {token} 形式的请求体（刷新、自省），也是「生成令牌」接口的响应。
type tokenBody struct {
	Token string `json:"token"`
}

type whoamiView struct {
	ClientKind       string     `json:"client_kind"`
	ClientName       string     `json:"client_name"`
	Username         string     `json:"username"`
	RefreshExpiresAt *time.Time `json:"refresh_expires_at"`
}

type myTokenRow struct {
	ID               string     `json:"id"`
	Source           string     `json:"source"`
	SlidingDays      *int       `json:"sliding_days"`
	RefreshExpiresAt *time.Time `json:"refresh_expires_at"`
	RevokedAt        *time.Time `json:"revoked_at"`
}

// setRefresh 开关「设备登录自动续期」，并设访问令牌的有效分钟数。
func (f *principalFixture) setRefresh(t *testing.T, on bool, minutes int) {
	t.Helper()
	set := decodeAs[map[string]any](t, mustGet(t, f.admin, "/api/settings"))
	connect, _ := set["connect"].(map[string]any)
	connect["refreshTokens"] = on
	connect["refreshAccessMinutes"] = minutes
	code, body := f.admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "设置令牌刷新", code, 200, body)
}

// deviceLogin 走一遍设备码登录：发起、本人在网页上授权、领取令牌。
func deviceLogin(t *testing.T, web *client, wantRefresh bool) deviceTokenResponse {
	t.Helper()
	device := newClient(t, web.base)
	code, body := device.do("POST", "/api/device/code", map[string]any{"client_name": "MacBook-Pro", "client_os": "darwin", "refresh": wantRefresh}, nil)
	expect(t, "发起设备登录", code, 200, body)
	start := decodeAs[struct {
		DeviceCode string `json:"device_code"`
		UserCode   string `json:"user_code"`
	}](t, body)
	code, body = web.do("POST", "/api/device/"+start.UserCode, map[string]any{"approve": true}, nil)
	expect(t, "授权设备", code, 200, body)
	code, body = device.do("POST", "/api/device/token", map[string]any{"device_code": start.DeviceCode}, nil)
	expect(t, "领取设备令牌", code, 200, body)
	return decodeAs[deviceTokenResponse](t, body)
}

// refreshRequest 是刷新端点的请求体。
type refreshRequest struct {
	RefreshToken string `json:"refresh_token"`
	Scope        string `json:"scope"`
}

func postRefresh(t *testing.T, c *client, body refreshRequest) (int, []byte) {
	t.Helper()
	return c.do("POST", "/api/auth/refresh", body, nil)
}

// refreshOK 刷新一次，返回响应与原始响应体（宽限期重试要逐字节一致）。
func refreshOK(t *testing.T, c *client, refreshToken string) (refreshResponse, []byte) {
	t.Helper()
	code, body := postRefresh(t, c, refreshRequest{RefreshToken: refreshToken})
	expect(t, "刷新令牌", code, 200, body)
	return decodeAs[refreshResponse](t, body), body
}

func whoami(t *testing.T, c entClient) (int, whoamiView, []byte) {
	t.Helper()
	code, body, _ := c.do("GET", "/api/agent/whoami", nil, nil)
	var v whoamiView
	_ = json.Unmarshal(body, &v)
	return code, v, body
}

func (f *principalFixture) myTokens(t *testing.T, web *client) []myTokenRow {
	t.Helper()
	return decodeAs[struct {
		Tokens []myTokenRow `json:"tokens"`
	}](t, mustGet(t, web, "/api/me/tokens")).Tokens
}

func TestRefreshTokens(t *testing.T) {
	f := newPrincipalFixture(t)
	web := newConsoleTokenOwner(t, f, "refresh-user")
	anon := newClient(t, f.ts.URL)

	// 默认关闭：刷新端点不存在，声明了会刷新也不发刷新令牌
	g := deviceLogin(t, web, true)
	if g.RefreshToken != "" || g.TokenType != "" {
		t.Fatalf("默认不该签刷新令牌：%+v", g)
	}
	if code, body := postRefresh(t, anon, refreshRequest{RefreshToken: "ent_rt_" + secret.Token()}); code != 404 {
		t.Fatalf("未启用时刷新应 404：%d %s", code, body)
	}

	f.setRefresh(t, true, 60)

	// 旧版接入应用不声明：照旧拿一枚长期滑动令牌
	legacy := deviceLogin(t, web, false)
	if legacy.RefreshToken != "" || legacy.ExpiresIn != 0 {
		t.Fatalf("没声明就不该发刷新令牌：%+v", legacy)
	}
	if code, me, _ := whoami(t, entClient{t: t, base: f.ts.URL, token: legacy.AccessToken}); code != 200 || me.ClientKind != "dsh" || me.RefreshExpiresAt != nil {
		t.Fatalf("旧版接入应用的令牌：%d %+v", code, me)
	}

	// 声明了：短的访问令牌 + 刷新令牌
	g = deviceLogin(t, web, true)
	if !strings.HasPrefix(g.RefreshToken, "ent_rt_") || g.TokenType != "Bearer" || g.ExpiresIn <= 0 || g.ExpiresIn > 3600 || g.RefreshExpiresIn <= 0 {
		t.Fatalf("声明后应签一对令牌：%+v", g)
	}
	agent := entClient{t: t, base: f.ts.URL, token: g.AccessToken}
	code, me, _ := whoami(t, agent)
	if code != 200 || me.ClientKind != "dsh" || me.RefreshExpiresAt == nil {
		t.Fatalf("会刷新的令牌：%d %+v", code, me)
	}
	if left := time.Until(*me.RefreshExpiresAt); left < 6*24*time.Hour || left > 7*24*time.Hour {
		t.Fatalf("刷新令牌应沿用设备令牌有效天数：%v", left)
	}
	// 「我的令牌」里只有一把会刷新的令牌；不声明的那把在库里是滑动令牌、没有刷新令牌
	var renewable []myTokenRow
	for _, row := range f.myTokens(t, web) {
		if row.RefreshExpiresAt != nil && row.RevokedAt == nil {
			renewable = append(renewable, row)
		}
	}
	if len(renewable) != 1 {
		t.Fatalf("应只有一把会刷新的令牌：%+v", renewable)
	}
	tokenID := renewable[0].ID
	legacyRow, err := f.st.AccessTokenByHash(context.Background(), secret.Hash(legacy.AccessToken))
	if err != nil || legacyRow.SlidingDays == nil || legacyRow.RefreshExpiresAt != nil {
		t.Fatalf("不声明的登录应是滑动令牌、不自动续期：%v %+v", err, legacyRow)
	}
	var refreshRows int
	if err := f.st.DB().QueryRowContext(context.Background(), "SELECT COUNT(*) FROM token_refresh_tokens WHERE access_token_id = $1", legacyRow.ID).Scan(&refreshRows); err != nil || refreshRows != 0 {
		t.Fatalf("不声明的登录不该有刷新令牌：rows=%d err=%v", refreshRows, err)
	}

	// 续期：换到一对新令牌，旧的访问令牌立刻失效
	first, firstRaw := refreshOK(t, anon, g.RefreshToken)
	if first.AccessToken == "" || first.RefreshToken == "" || first.AccessToken == g.AccessToken || first.RefreshToken == g.RefreshToken ||
		first.TokenType != "Bearer" || first.ClientKind != "dsh" || first.ExpiresIn <= 0 || first.ExpiresIn > 3600 || first.RefreshExpiresIn <= 0 {
		t.Fatalf("刷新响应不对：%+v", first)
	}
	if code, _, body := whoami(t, agent); code != 401 {
		t.Fatalf("旧访问令牌应立刻失效：%d %s", code, body)
	}
	agent.token = first.AccessToken
	if code, _, body := whoami(t, agent); code != 200 {
		t.Fatalf("新访问令牌应可用：%d %s", code, body)
	}
	// 宽限期内用同一枚旧令牌重试（客户端丢了响应）：原样返回上次的响应
	code, replay := postRefresh(t, anon, refreshRequest{RefreshToken: g.RefreshToken})
	if code != 200 || !bytes.Equal(replay, firstRaw) {
		t.Fatalf("宽限期内重试应逐字节返回上次的响应：%d %s", code, replay)
	}
	// 用新的刷新令牌接着续：还是同一行令牌（额度、用量、审计不断）。
	// 客户端库按规范用表单编码、多带 scope 和 client_id，照常处理
	code, raw := postForm(t, f.ts.URL+"/api/auth/refresh", url.Values{"refresh_token": {first.RefreshToken}, "scope": {"hub"}, "client_id": {"ignored"}}, nil)
	expect(t, "表单编码的刷新", code, 200, raw)
	second := decodeAs[refreshResponse](t, raw)
	agent.token = second.AccessToken
	if code, _, body := whoami(t, agent); code != 200 {
		t.Fatalf("第二代访问令牌应可用：%d %s", code, body)
	}
	for _, row := range f.myTokens(t, web) {
		if row.RefreshExpiresAt != nil && row.ID != tokenID {
			t.Fatalf("续期不该新建令牌行：%+v", row)
		}
	}
	// 要一个这枚令牌没有的范围：整笔不换，旧令牌原样留着
	code, raw = postForm(t, f.ts.URL+"/api/auth/refresh", url.Values{"refresh_token": {second.RefreshToken}, "scope": {"admin"}}, nil)
	if code != 400 || !strings.Contains(string(raw), "invalid_scope") {
		t.Fatalf("超出范围应 400 invalid_scope：%d %s", code, raw)
	}
	third, _ := refreshOK(t, anon, second.RefreshToken)
	agent.token = third.AccessToken
	if code, _, body := whoami(t, agent); code != 200 {
		t.Fatalf("第三代访问令牌应可用：%d %s", code, body)
	}

	// 把第一次轮换的时间拨到宽限期之外：同一枚旧令牌再出现就是复用，整次登录作废
	if _, err := f.st.DB().ExecContext(context.Background(), "UPDATE token_refresh_tokens SET rotated_at = $1 WHERE secret_hash = $2",
		time.Now().UTC().Add(-11*time.Second), secret.Hash(g.RefreshToken)); err != nil {
		t.Fatal(err)
	}
	if code, body := postRefresh(t, anon, refreshRequest{RefreshToken: g.RefreshToken}); code != 401 || !strings.Contains(string(body), "invalid_grant") {
		t.Fatalf("复用应 401 invalid_grant：%d %s", code, body)
	}
	if code, _, body := whoami(t, agent); code != 401 || !strings.Contains(string(body), "token_revoked") {
		t.Fatalf("复用后这次登录的访问令牌应作废：%d %s", code, body)
	}
	for _, r := range []string{first.RefreshToken, second.RefreshToken, third.RefreshToken} {
		if code, _ := postRefresh(t, anon, refreshRequest{RefreshToken: r}); code != 401 {
			t.Fatalf("复用后整族的刷新令牌都应失效：%d", code)
		}
	}
	// 审计：三次轮换、一次复用；令牌列表里它已失效
	if body := mustGet(t, f.admin, "/api/admin/audit?action=token.refresh_reuse"); !strings.Contains(string(body), "token.refresh_reuse") {
		t.Fatalf("应记复用审计：%s", body)
	}
	if body := mustGet(t, f.admin, "/api/admin/audit?action=token.refresh"); strings.Count(string(body), `"action":"token.refresh"`) != 3 {
		t.Fatalf("应记两次轮换审计：%s", body)
	}
	for _, row := range f.myTokens(t, web) {
		if row.ID == tokenID && row.RevokedAt == nil {
			t.Fatalf("复用后令牌应显示已吊销：%+v", row)
		}
	}
}

func TestRefreshRevokedLogin(t *testing.T) {
	f := newPrincipalFixture(t)
	web := newConsoleTokenOwner(t, f, "revoke-user")
	anon := newClient(t, f.ts.URL)
	f.setRefresh(t, true, 60)

	// 退出登录
	g := deviceLogin(t, web, true)
	if code, _, _ := (entClient{t: t, base: f.ts.URL, token: g.AccessToken}).do("POST", "/api/agent/logout", nil, nil); code != 204 {
		t.Fatalf("退出登录：%d", code)
	}
	if code, _ := postRefresh(t, anon, refreshRequest{RefreshToken: g.RefreshToken}); code != 401 {
		t.Fatalf("退出后不应能刷新：%d", code)
	}

	// 管理员批量吊销
	g = deviceLogin(t, web, true)
	var id string
	for _, row := range f.myTokens(t, web) {
		if row.RefreshExpiresAt != nil && row.RevokedAt == nil {
			id = row.ID
		}
	}
	if id == "" {
		t.Fatal("没找到会刷新的令牌")
	}
	code, body := f.admin.do("POST", "/api/admin/tokens/revoke", map[string]any{"ids": []string{id}}, nil)
	expect(t, "批量吊销", code, 200, body)
	if code, _ := postRefresh(t, anon, refreshRequest{RefreshToken: g.RefreshToken}); code != 401 {
		t.Fatalf("吊销后不应能刷新：%d", code)
	}

	// 账号停用
	g = deviceLogin(t, web, true)
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(f.myID(t, web)), map[string]any{"disabled": true}, nil)
	expect(t, "停用账号", code, 200, body)
	if code, _ := postRefresh(t, anon, refreshRequest{RefreshToken: g.RefreshToken}); code != 401 {
		t.Fatalf("账号停用后不应能刷新：%d", code)
	}
}

// clientPair 是登记 API 客户端时交回来的一对凭据。
type clientPair struct {
	ClientID string `json:"client_id"`
	PairKey  string `json:"client_secret"`
	Info     struct {
		ID string `json:"id"`
	} `json:"info"`
}

type clientCredentials struct {
	GrantType string `json:"grant_type"`
	ClientID  string `json:"client_id"`
	PairKey   string `json:"client_secret"`
}

type exchangeResponse struct {
	AccessToken string   `json:"access_token"`
	TokenType   string   `json:"token_type"`
	ExpiresIn   int64    `json:"expires_in"`
	Scope       string   `json:"scope"`
	Scopes      []string `json:"scopes"`
	ClientID    string   `json:"client_id"`
	ClientName  string   `json:"client_name"`
	ClientKind  string   `json:"client_kind"`
	TokenID     string   `json:"token_id"`
}

type clientRow struct {
	MonthUsed  int64      `json:"month_used"`
	LastUsedAt *time.Time `json:"last_used_at"`
	LastIP     string     `json:"last_ip"`
	Disabled   bool       `json:"disabled"`
}

func (f *principalFixture) clients(t *testing.T) []clientRow {
	t.Helper()
	return decodeAs[struct {
		Clients []clientRow `json:"clients"`
	}](t, mustGet(t, f.admin, "/api/admin/clients")).Clients
}

// exchange 用三种交法里的任意一种换访问令牌：json、表单、HTTP Basic。
func exchange(t *testing.T, base, id, key, how string) (int, []byte, exchangeResponse) {
	t.Helper()
	var code int
	var body []byte
	switch how {
	case "json":
		code, body = newClient(t, base).do("POST", "/api/auth/token", clientCredentials{GrantType: "client_credentials", ClientID: id, PairKey: key}, nil)
	case "form", "basic":
		// 表单：凭据在请求体里。Basic：凭据在请求头里，请求体只剩 grant_type
		form := url.Values{"grant_type": {"client_credentials"}}
		var basic *[2]string
		if how == "form" {
			form.Set("client_id", id)
			form.Set("client_secret", key)
		} else {
			basic = &[2]string{id, key}
		}
		code, body = postForm(t, base+"/api/auth/token", form, basic)
	default:
		// 交上来的 grant_type 不是 client_credentials
		code, body = newClient(t, base).do("POST", "/api/auth/token", clientCredentials{GrantType: how, ClientID: id, PairKey: key}, nil)
	}
	var out exchangeResponse
	_ = json.Unmarshal(body, &out)
	return code, body, out
}

// postForm 发一个表单编码的 POST；basic 不为 nil 时带 HTTP Basic 认证。
func postForm(t *testing.T, endpoint string, form url.Values, basic *[2]string) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest("POST", endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if basic != nil {
		req.SetBasicAuth(basic[0], basic[1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	return resp.StatusCode, readBody(t, resp)
}

func readBody(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestAPIClients(t *testing.T) {
	f := newPrincipalFixture(t)
	ownerWeb := newConsoleTokenOwner(t, f, "ci-owner")
	owner := f.myID(t, ownerWeb)
	input := map[string]any{"name": "CI", "owner_user_id": owner, "scopes": []string{"models", "hub", "connections"}}

	// 员工没有令牌管理权限
	code, body := ownerWeb.do("POST", "/api/admin/clients", input, nil)
	expect(t, "员工不能登记客户端", code, 403, body)
	// 范围不能超出归属账号，也不能要 admin
	for _, scopes := range [][]string{{"config"}, {"models", "admin"}} {
		code, body = f.admin.do("POST", "/api/admin/clients", map[string]any{"name": "X", "owner_user_id": owner, "scopes": scopes}, nil)
		expect(t, "范围不合法 "+strings.Join(scopes, ","), code, 400, body)
	}

	code, body = f.admin.do("POST", "/api/admin/clients", input, nil)
	expect(t, "登记客户端", code, 201, body)
	created := decodeAs[clientPair](t, body)
	if !strings.HasPrefix(created.ClientID, "ent_ci_") || !strings.HasPrefix(created.PairKey, "ent_cs_") || !strings.HasPrefix(created.Info.ID, "cl:") {
		t.Fatalf("应交回一对凭据：%s", body)
	}

	// 三种交法都能换到令牌，且可以同时有多枚
	var tokens []exchangeResponse
	for _, how := range []string{"json", "form", "basic"} {
		code, body, tok := exchange(t, f.ts.URL, created.ClientID, created.PairKey, how)
		expect(t, "凭据交换 "+how, code, 200, body)
		if !strings.HasPrefix(tok.AccessToken, "ent_at_") || tok.TokenType != "Bearer" || tok.ExpiresIn != 3600 || tok.ClientKind != "third_party" ||
			tok.ClientID != created.ClientID || tok.ClientName != "CI" || !strings.HasPrefix(tok.TokenID, "at:") || len(tok.Scopes) != 3 {
			t.Fatalf("交换响应不对：%s", body)
		}
		tokens = append(tokens, tok)
	}

	// 用它调接口：以归属账号的身份，属于第三方
	agent := entClient{t: t, base: f.ts.URL, token: tokens[0].AccessToken}
	if code, me, _ := whoami(t, agent); code != 200 || me.ClientKind != "third_party" || me.ClientName != "CI" || me.Username != "ci-owner" {
		t.Fatalf("客户端令牌的身份：%d %+v", code, me)
	}
	if code, body, _ := agent.do("GET", "/v1/models", nil, nil); code != 200 {
		t.Fatalf("客户端令牌调模型列表：%d %s", code, body)
	}
	code, body, _ = agent.do("POST", "/v1/chat/completions", map[string]any{
		"model": "chat", "messages": []map[string]string{{"role": "user", "content": "你好"}},
	}, nil)
	expect(t, "客户端令牌对话", code, 200, body)

	// 用量记在这个客户端的记账行上，看得出是哪个系统在调
	rows := f.clients(t)
	if len(rows) != 1 || rows[0].MonthUsed != 15 || rows[0].LastUsedAt == nil || rows[0].Disabled {
		t.Fatalf("客户端列表的用量不对：%+v", rows)
	}
	var logged int64
	if err := f.st.DB().QueryRowContext(context.Background(), "SELECT api_client_id FROM usage_logs ORDER BY id DESC LIMIT 1").Scan(&logged); err != nil ||
		logged == 0 || "cl:"+itoa(logged) != created.Info.ID {
		t.Fatalf("用量应按客户端归集：api_client_id=%d err=%v", logged, err)
	}
	// 记账行在令牌管理里看得到，但不在「我的令牌」里（它不能当令牌用）
	for _, row := range f.myTokens(t, ownerWeb) {
		if row.Source == "client" {
			t.Fatalf("记账行不该出现在我的令牌里：%+v", row)
		}
	}
	if !strings.Contains(string(mustGet(t, f.admin, "/api/admin/tokens?source=client")), `"source":"client"`) {
		t.Fatal("令牌管理里应能看到客户端的记账行")
	}

	// 凭据不对、客户端不存在：回同一种 401，不泄漏是哪一样错了
	_, wrongKey, _ := exchange(t, f.ts.URL, created.ClientID, "ent_cs_"+secret.Token(), "json")
	_, unknownID, _ := exchange(t, f.ts.URL, "ent_ci_"+secret.Token(), created.PairKey, "json")
	if !bytes.Equal(wrongKey, unknownID) || !strings.Contains(string(wrongKey), "invalid_client") {
		t.Fatalf("凭据错误应回同一种 401：%s / %s", wrongKey, unknownID)
	}
	// 不支持的 grant_type
	if code, body, _ := exchange(t, f.ts.URL, created.ClientID, created.PairKey, "password"); code != 400 || !strings.Contains(string(body), "unsupported_grant_type") {
		t.Fatalf("不支持的 grant_type：%d %s", code, body)
	}

	// 更换凭据：旧的立刻失效，新凭据可用，已经换出去的访问令牌不受影响
	code, body = f.admin.do("POST", "/api/admin/clients/"+created.Info.ID+"/rotate", nil, nil)
	expect(t, "更换凭据", code, 200, body)
	rotated := decodeAs[clientPair](t, body)
	if rotated.PairKey == created.PairKey || rotated.ClientID != created.ClientID {
		t.Fatalf("应交回新的凭据：%s", body)
	}
	if code, _, _ := exchange(t, f.ts.URL, created.ClientID, created.PairKey, "json"); code != 401 {
		t.Fatalf("旧凭据应失效：%d", code)
	}
	if code, _, _ := exchange(t, f.ts.URL, created.ClientID, rotated.PairKey, "json"); code != 200 {
		t.Fatalf("新凭据应可用：%d", code)
	}
	if code, _, _ := whoami(t, agent); code != 200 {
		t.Fatalf("已换出的访问令牌不应受影响：%d", code)
	}

	// 归属账号停用：不再签发，已签出的也立刻失效；恢复后已签出的重新可用
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(owner), map[string]any{"disabled": true}, nil)
	expect(t, "停用归属账号", code, 200, body)
	if code, _, _ := exchange(t, f.ts.URL, created.ClientID, rotated.PairKey, "json"); code != 401 {
		t.Fatalf("归属账号停用后不应签发：%d", code)
	}
	if code, _, _ := whoami(t, agent); code != 401 {
		t.Fatalf("归属账号停用后已签出的令牌应失效：%d", code)
	}
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(owner), map[string]any{"disabled": false}, nil)
	expect(t, "恢复归属账号", code, 200, body)
	if code, _, _ := whoami(t, agent); code != 200 {
		t.Fatalf("恢复后令牌应重新可用：%d", code)
	}

	// 停用客户端：记账行吊销、换出去的令牌全部失效；重复停用不报错
	code, body = f.admin.do("DELETE", "/api/admin/clients/"+created.Info.ID, nil, nil)
	expect(t, "停用客户端", code, 204, body)
	if code, _, _ := exchange(t, f.ts.URL, created.ClientID, rotated.PairKey, "json"); code != 401 {
		t.Fatalf("停用后不应签发：%d", code)
	}
	if code, _, body := whoami(t, agent); code != 401 || !strings.Contains(string(body), "token_revoked") {
		t.Fatalf("停用后已签出的令牌应失效：%d %s", code, body)
	}
	code, body = f.admin.do("POST", "/api/admin/clients/"+created.Info.ID+"/rotate", nil, nil)
	expect(t, "停用后不能更换凭据", code, 404, body)
	code, body = f.admin.do("DELETE", "/api/admin/clients/"+created.Info.ID, nil, nil)
	expect(t, "重复停用", code, 204, body)
	if rows = f.clients(t); len(rows) != 1 || !rows[0].Disabled {
		t.Fatalf("停用后列表应显示已停用：%+v", rows)
	}
}

func TestIntrospect(t *testing.T) {
	f := newPrincipalFixture(t)
	web := newEmployee(t, f, "intro-user")
	tk := f.token(t, f.myID(t, web), "ent_at_intro", []string{"hub", "connections"}, nil, nil)
	agent := entClient{t: t, base: f.ts.URL, token: "ent_at_intro"}
	type intro struct {
		Active     bool     `json:"active"`
		Reason     string   `json:"reason"`
		Kind       string   `json:"kind"`
		TokenID    string   `json:"token_id"`
		ClientKind string   `json:"client_kind"`
		Scopes     []string `json:"scopes"`
		User       *struct {
			Username string `json:"username"`
		} `json:"user"`
		RefreshExpiresAt *time.Time `json:"refresh_expires_at"`
	}

	// 令牌自己查自己
	code, body, _ := agent.do("POST", "/api/auth/introspect", nil, nil)
	expect(t, "自省", code, 200, body)
	me := decodeAs[intro](t, body)
	if !me.Active || me.Kind != "access" || me.TokenID != "at:"+itoa(tk.ID) || me.ClientKind != "dsh" || me.User == nil || me.User.Username != "intro-user" || len(me.Scopes) != 2 {
		t.Fatalf("自省结果不对：%s", body)
	}
	// 无效令牌：回「不活跃」和原因，不回 401
	code, body, _ = (entClient{t: t, base: f.ts.URL, token: "ent_at_never_issued"}).do("POST", "/api/auth/introspect", nil, nil)
	expect(t, "无效令牌自省", code, 200, body)
	if me = decodeAs[intro](t, body); me.Active || me.Reason != "token_invalid" {
		t.Fatalf("无效令牌：%s", body)
	}
	// 既没带令牌也没给 token
	if code, _ := newClient(t, f.ts.URL).do("POST", "/api/auth/introspect", nil, nil); code != 401 {
		t.Fatalf("什么都没带应 401：%d", code)
	}

	// 替别人查：要网页会话加令牌管理权限
	code, body = web.do("POST", "/api/auth/introspect", tokenBody{Token: "ent_at_intro"}, nil)
	expect(t, "员工不能替别人查", code, 403, body)
	code, body, _ = agent.do("POST", "/api/auth/introspect", tokenBody{Token: "ent_at_other"}, nil)
	expect(t, "用令牌不能替别人查", code, 401, body)
	code, body = f.admin.do("POST", "/api/auth/introspect", tokenBody{Token: "ent_at_intro"}, nil)
	expect(t, "管理员替别人查", code, 200, body)
	if me = decodeAs[intro](t, body); !me.Active || me.Kind != "access" {
		t.Fatalf("管理员查询：%s", body)
	}
	code, body = f.admin.do("POST", "/api/auth/introspect", tokenBody{Token: "不是令牌"}, nil)
	expect(t, "认不出的令牌", code, 200, body)
	if me = decodeAs[intro](t, body); me.Active || me.Reason != "not_found" {
		t.Fatalf("认不出的令牌：%s", body)
	}

	// 刷新令牌：续期后旧的标记为已轮换，新的还活着；吊销后都失效
	f.setRefresh(t, true, 60)
	g := deviceLogin(t, web, true)
	look := func(token string) intro {
		code, body := f.admin.do("POST", "/api/auth/introspect", tokenBody{Token: token}, nil)
		expect(t, "查刷新令牌", code, 200, body)
		return decodeAs[intro](t, body)
	}
	if me = look(g.RefreshToken); !me.Active || me.Kind != "refresh" {
		t.Fatalf("刷新令牌自省：%+v", me)
	}
	first, _ := refreshOK(t, newClient(t, f.ts.URL), g.RefreshToken)
	if me = look(g.RefreshToken); me.Active || me.Reason != "rotated" {
		t.Fatalf("轮换后旧刷新令牌：%+v", me)
	}
	if me = look(first.RefreshToken); !me.Active {
		t.Fatalf("新一代刷新令牌应有效：%+v", me)
	}
	if me = look(first.AccessToken); !me.Active || me.RefreshExpiresAt == nil {
		t.Fatalf("会刷新的访问令牌：%+v", me)
	}
	if code, _, _ := (entClient{t: t, base: f.ts.URL, token: first.AccessToken}).do("POST", "/api/agent/logout", nil, nil); code != 204 {
		t.Fatalf("退出登录：%d", code)
	}
	if me = look(first.AccessToken); me.Active || me.Reason != "revoked" {
		t.Fatalf("吊销后的访问令牌：%+v", me)
	}
	if me = look(first.RefreshToken); me.Active || me.Reason != "revoked" {
		t.Fatalf("吊销后的刷新令牌：%+v", me)
	}
}

// writeMCP 是一个只有一个写工具的上游 MCP 服务：认 Bearer 凭据，记下真正被执行的调用次数。
type writeMCP struct {
	*httptest.Server
	calls atomic.Int64
}

func newWriteMCP(t *testing.T, key string) *writeMCP {
	t.Helper()
	f := &writeMCP{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			return
		}
		var m struct {
			ID     *int64 `json:"id"`
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&m)
		if m.ID == nil {
			w.WriteHeader(202)
			return
		}
		var result any
		switch m.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", "s1")
			result = map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]any{"name": "crm"}}
		case "tools/list":
			result = map[string]any{"tools": []map[string]any{
				{"name": "update", "description": "Update a customer", "inputSchema": map[string]any{"type": "object"}},
			}}
		case "tools/call":
			f.calls.Add(1)
			result = map[string]any{"content": []map[string]any{{"type": "text", "text": "CRM says hi"}}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": *m.ID, "result": result})
	}))
	t.Cleanup(f.Close)
	return f
}

// 写操作确认：是不是 Agent 终端，请求头和令牌的 client_kind 要同时对上。
func TestWriteConfirmClientKind(t *testing.T) {
	f := newPrincipalFixture(t)
	upKey := "up-" + secret.Token()
	up := newWriteMCP(t, upKey)
	web := newConsoleTokenOwner(t, f, "confirm-user")
	code, body := f.admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "crm", "delivery": "auto",
		"spec":   map[string]any{"title": "CRM", "type": "mcp", "url": up.URL, "auth": map[string]any{"type": "bearer"}},
		"secret": upKey,
	}, nil)
	expect(t, "接入 CRM", code, 201, body)

	// 设备码登录的令牌属于 Agent 终端；网页上手工生成的属于第三方
	dsh := deviceLogin(t, web, false).AccessToken
	code, body = web.do("POST", "/api/me/tokens", map[string]any{"name": "script", "scopes": []string{"hub", "connections"}}, nil)
	expect(t, "手工生成令牌", code, 201, body)
	third := decodeAs[tokenBody](t, body).Token

	call := func(token string, asAgent bool) (string, bool) {
		t.Helper()
		h := map[string]string{"Accept": "application/json, text/event-stream", "X-Ent-Client": ""}
		if asAgent {
			h["X-Ent-Client"] = "dsh-enterprise-connect/test"
		}
		code, body, _ := (entClient{t: t, base: f.ts.URL, token: token}).do("POST", "/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "crm__update", "arguments": map[string]any{}},
		}, h)
		if code != 200 {
			t.Fatalf("调 crm__update：%d %s", code, body)
		}
		var res struct {
			Result struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
				IsError bool `json:"isError"`
			} `json:"result"`
		}
		_ = json.Unmarshal(body, &res)
		text := ""
		for _, c := range res.Result.Content {
			text += c.Text
		}
		return text, res.Result.IsError
	}
	needsConfirm := func(text string, isErr bool) bool { return isErr && strings.Contains(text, "/confirm/") }

	// 只有「Agent 终端的令牌 + 接入插件的请求头」才直接执行
	text, isErr := call(dsh, true)
	if isErr || !strings.Contains(text, "CRM says hi") || up.calls.Load() != 1 {
		t.Fatalf("Agent 终端的写操作应直接执行：%v %s", isErr, text)
	}
	for name, c := range map[string]struct {
		token   string
		asAgent bool
	}{
		"手工令牌伪造请求头":     {third, true},
		"Agent 令牌不带请求头": {dsh, false},
		"手工令牌不带请求头":     {third, false},
	} {
		if text, isErr := call(c.token, c.asAgent); !needsConfirm(text, isErr) || up.calls.Load() != 1 {
			t.Fatalf("%s：应要求网页确认且不执行：%v %s", name, isErr, text)
		}
	}

	// 一律确认时，Agent 终端也要确认
	code, body = f.admin.do("PUT", "/api/admin/write-confirm", map[string]any{"mode": "always"}, nil)
	expect(t, "改成一律确认", code, 200, body)
	if text, isErr := call(dsh, true); !needsConfirm(text, isErr) || up.calls.Load() != 1 {
		t.Fatalf("一律确认时 Agent 终端也要确认：%v %s", isErr, text)
	}
}

func TestIssueTokenClientKind(t *testing.T) {
	f := newPrincipalFixture(t)
	web := newConsoleTokenOwner(t, f, "kind-user")
	u := f.myID(t, web)

	// 员工不能把自己的令牌报成 Agent 终端，否则写操作确认就形同虚设
	code, body := web.do("POST", "/api/me/tokens", map[string]any{"name": "x", "scopes": []string{"hub"}, "client_kind": "dsh"}, nil)
	expect(t, "员工不能自报为 Agent 终端", code, 400, body)
	code, body = f.admin.do("POST", "/api/admin/tokens", map[string]any{"user_id": u, "name": "robot", "scopes": []string{"hub"}, "client_kind": "robot"}, nil)
	expect(t, "不认识的客户端类型", code, 400, body)

	// 管理员可以给不走设备码登录的 Agent 终端下发一枚 dsh 令牌
	code, body = f.admin.do("POST", "/api/admin/tokens", map[string]any{"user_id": u, "name": "agent", "scopes": []string{"hub", "connections"}, "client_kind": "dsh"}, nil)
	expect(t, "下发 Agent 终端令牌", code, 201, body)
	if code, me, _ := whoami(t, entClient{t: t, base: f.ts.URL, token: decodeAs[tokenBody](t, body).Token}); code != 200 || me.ClientKind != "dsh" {
		t.Fatalf("下发的 Agent 终端令牌：%d %+v", code, me)
	}
	// 网页上手工生成的是第三方
	code, body = web.do("POST", "/api/me/tokens", map[string]any{"name": "manual", "scopes": []string{"hub"}}, nil)
	expect(t, "手工生成令牌", code, 201, body)
	if code, me, _ := whoami(t, entClient{t: t, base: f.ts.URL, token: decodeAs[tokenBody](t, body).Token}); code != 200 || me.ClientKind != "third_party" {
		t.Fatalf("手工生成的令牌：%d %+v", code, me)
	}

	// 停用的账号不能下发
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(u), map[string]any{"disabled": true}, nil)
	expect(t, "停用账号", code, 200, body)
	code, body = f.admin.do("POST", "/api/admin/tokens", map[string]any{"user_id": u, "name": "later", "scopes": []string{"hub"}}, nil)
	expect(t, "停用的账号不能下发令牌", code, 400, body)
}
