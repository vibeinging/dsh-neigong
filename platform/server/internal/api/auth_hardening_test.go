package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func TestEmployeeAuthorizeLoginBoundaryAndPasswordCookieClear(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if ok, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, err := secret.NewBox(key)
	if err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, box, api.Options{
		SessionTTL: 2 * time.Hour,
		DataDir:    t.TempDir(),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	emp := newClient(t, ts.URL)
	anon := newClient(t, ts.URL)

	code, raw := admin.do("POST", "/api/admin/login", map[string]any{
		"username": "admin",
		"password": "admin-password-123",
	}, nil)
	expect(t, "admin login", code, 200, raw)

	code, raw = admin.do("POST", "/api/admin/users", map[string]any{
		"username":     "alice_emp",
		"password":     "emp-pass-123456",
		"display_name": "Alice",
		"department":   "研发部",
	}, nil)
	expect(t, "create employee", code, 201, raw)

	// Browser login via /api/auth/authorize-login succeeds for employee with auth_only: true.
	origin := map[string]string{"Origin": ts.URL}
	code, raw = emp.do("POST", "/api/auth/authorize-login", map[string]any{
		"username": "alice_emp",
		"password": "emp-pass-123456",
	}, origin)
	expect(t, "authorize-login for employee", code, 200, raw)
	var authResp map[string]any
	_ = json.Unmarshal(raw, &authResp)
	if authOnly, _ := authResp["auth_only"].(bool); !authOnly {
		t.Fatalf("expected auth_only=true for employee authorize-login, got %s", raw)
	}

	// GET /api/auth/me works and keeps auth_only=true with empty permissions.
	code, raw = emp.do("GET", "/api/auth/me", nil, nil)
	expect(t, "GET /api/auth/me for emp. session", code, 200, raw)
	var meResp map[string]any
	_ = json.Unmarshal(raw, &meResp)
	if meResp["auth_only"] != true {
		t.Fatalf("expected auth_only=true on /api/auth/me, got %s", raw)
	}

	// Employee auth_only session CAN access /api/me/confirmations and /api/device/{code}.
	code, raw = emp.do("GET", "/api/me/confirmations", nil, nil)
	expect(t, "GET /api/me/confirmations", code, 200, raw)

	code, raw = anon.do("POST", "/api/device/code", map[string]any{
		"client_name": "laptop", "client_os": "darwin", "client_version": "1.0.0",
	}, nil)
	expect(t, "POST /api/device/code", code, 200, raw)
	var devResp map[string]any
	_ = json.Unmarshal(raw, &devResp)
	userCode, _ := devResp["user_code"].(string)

	code, raw = emp.do("GET", "/api/device/"+userCode, nil, nil)
	expect(t, "GET /api/device/{code}", code, 200, raw)
	code, raw = emp.do("POST", "/api/device/"+userCode, map[string]any{"approve": true}, origin)
	expect(t, "POST /api/device/{code}", code, 200, raw)

	// Employee auth_only session MUST be rejected from admin/console routes.
	for _, path := range []string{"/api/me/menus", "/api/admin/users", "/api/admin/config"} {
		code, raw = emp.do("GET", path, nil, nil)
		expect(t, "GET "+path+" blocked for emp. session", code, 403, raw)
	}

	// Admin password change clears session cookie in response headers.
	req, err := http.NewRequest("POST", ts.URL+"/api/auth/password", strings.NewReader(`{"old_password":"admin-password-123","new_password":"admin-password-456"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := admin.hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 204 {
		t.Fatalf("change password status: %d", resp.StatusCode)
	}
	cleared := false
	for _, c := range resp.Cookies() {
		if c.Name == "dsh_ent_session" && c.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatalf("expected change password to clear dsh_ent_session cookie, cookies=%v", resp.Cookies())
	}
}

func TestEmployeeCredentialAndOAuthActionBoundary(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if ok, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, err := secret.NewBox(key)
	if err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, box, api.Options{
		SessionTTL: 2 * time.Hour,
		DataDir:    t.TempDir(),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, raw := admin.do("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", code, 200, raw)
	code, raw = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "get settings", code, 200, raw)
	var set map[string]any
	_ = json.Unmarshal(raw, &set)
	set["baseUrl"] = ts.URL
	code, raw = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "put baseUrl", code, 200, raw)

	code, raw = admin.do("POST", "/api/admin/users", map[string]any{
		"username":     "alice_emp",
		"password":     "emp-pass-123456",
		"display_name": "Alice",
		"department":   "研发部",
	}, nil)
	expect(t, "create employee", code, 201, raw)

	// Upstream for user_secret OpenAPI connection
	oa := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprintf(w, `{"auth":%q}`, r.Header.Get("Authorization"))
	}))
	defer oa.Close()
	oaDoc := `{"openapi":"3.0.0","info":{"title":"OA"},"paths":{"/todo":{"get":{"operationId":"todo"}}}}`

	// 1. In-scope user_secret connection (研发部)
	code, raw = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "oa-rd", "delivery": "auto",
		"scope": map[string]any{"departments": []string{"研发部"}},
		"spec": map[string]any{
			"title": "研发 OA", "type": "openapi", "url": oa.URL, "openapi": oaDoc,
			"user_auth": map[string]any{"mode": "user_secret", "hint": "填个人 Token"},
		},
	}, nil)
	expect(t, "create in-scope connection", code, 201, raw)
	inScopeID := decodeAs[struct{ Asset struct{ ID int64 } }](t, raw).Asset.ID

	// 2. Out-of-scope user_secret connection (财务部)
	code, raw = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "oa-fin", "delivery": "auto",
		"scope": map[string]any{"departments": []string{"财务部"}},
		"spec": map[string]any{
			"title": "财务 OA", "type": "openapi", "url": oa.URL, "openapi": oaDoc,
			"user_auth": map[string]any{"mode": "user_secret"},
		},
	}, nil)
	expect(t, "create out-of-scope connection", code, 201, raw)
	outOfScopeID := decodeAs[struct{ Asset struct{ ID int64 } }](t, raw).Asset.ID

	// 3. OAuth service extension (in-scope)
	ext := newFakeServiceExt(t, ts.URL, wikiManifest("1.0.0", `{ "mode": "oauth" }`, ""))
	code, raw = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": ext.ts.URL, "config": map[string]any{"tenant": "acme"},
	}, nil)
	expect(t, "install oauth extension", code, 201, raw)
	oauthID := decodeAs[struct{ Asset struct{ ID int64 } }](t, raw).Asset.ID
	code, raw = admin.do("PATCH", fmt.Sprintf("/api/hub/%d", oauthID), map[string]any{"delivery": "auto"}, nil)
	expect(t, "set oauth delivery auto", code, 200, raw)

	// Native device. session (from /api/auth/login without Origin) MUST NOT access credential endpoints.
	devSess := newClient(t, ts.URL)
	code, raw = devSess.do("POST", "/api/auth/login", map[string]any{"username": "alice_emp", "password": "emp-pass-123456"}, nil)
	expect(t, "native device session login", code, 200, raw)
	code, raw = devSess.do("GET", "/api/me/connections", nil, nil)
	expect(t, "device. session blocked from /api/me/connections", code, 403, raw)
	code, raw = devSess.do("PUT", fmt.Sprintf("/api/me/connections/%d/credential", inScopeID), map[string]any{"secret": "tok-1"}, nil)
	expect(t, "device. session blocked from PUT credential", code, 403, raw)

	// Real employee browser action session (emp.) via /api/auth/authorize-login + Device-Code Bearer Token
	emp := newClient(t, ts.URL)
	origin := map[string]string{"Origin": ts.URL}
	code, raw = emp.do("POST", "/api/auth/authorize-login", map[string]any{"username": "alice_emp", "password": "emp-pass-123456"}, origin)
	expect(t, "employee authorize-login", code, 200, raw)

	anon := newClient(t, ts.URL)
	code, raw = anon.do("POST", "/api/device/code", map[string]any{"client_name": "cli", "client_os": "darwin", "client_version": "1.0.0"}, nil)
	expect(t, "device code", code, 200, raw)
	dc := decodeAs[struct {
		DeviceCode string `json:"device_code"`
		UserCode   string `json:"user_code"`
	}](t, raw)
	code, raw = emp.do("POST", "/api/device/"+strings.ReplaceAll(dc.UserCode, "-", ""), map[string]any{"approve": true}, origin)
	expect(t, "device approve", code, 200, raw)
	code, raw = anon.do("POST", "/api/device/token", map[string]any{"device_code": dc.DeviceCode}, nil)
	expect(t, "device token", code, 200, raw)
	empAgent := entClient{t: t, base: ts.URL, token: decodeAs[struct {
		AccessToken string `json:"access_token"`
	}](t, raw).AccessToken}

	// Before setting credential: MCP call fails and points employee to /credentials/{id}
	text, isErr := toolCall(t, empAgent, asAgent, "oa-rd__todo", nil)
	if !isErr || !strings.Contains(text, fmt.Sprintf("%s/credentials/%d", ts.URL, inScopeID)) {
		t.Fatalf("expected prompt linking to /credentials/%d, got: %s", inScopeID, text)
	}

	// Employee emp. session CAN list own connections, set own credential on in-scope, and gets 404 on out-of-scope
	code, raw = emp.do("GET", "/api/me/connections", nil, nil)
	expect(t, "emp GET /api/me/connections", code, 200, raw)
	if !strings.Contains(string(raw), `"slug":"oa-rd"`) {
		t.Fatalf("expected oa-rd in /api/me/connections: %s", raw)
	}

	code, raw = emp.do("PUT", fmt.Sprintf("/api/me/connections/%d/credential", outOfScopeID), map[string]any{"secret": "nope"}, origin)
	expect(t, "emp out-of-scope credential rejected 404", code, 404, raw)

	code, raw = emp.do("PUT", fmt.Sprintf("/api/me/connections/%d/credential", inScopeID), map[string]any{"secret": "alice-personal-secret"}, origin)
	expect(t, "emp PUT own credential", code, 204, raw)

	// Verify /api/me/connections shows filled without leaking secret
	code, raw = emp.do("GET", "/api/me/connections", nil, nil)
	expect(t, "emp GET /api/me/connections after save", code, 200, raw)
	if strings.Contains(string(raw), "alice-personal-secret") || !strings.Contains(string(raw), `"filled":true`) {
		t.Fatalf("unexpected /api/me/connections body: %s", raw)
	}

	// MCP call now succeeds with employee's personal credential!
	text, isErr = toolCall(t, empAgent, asAgent, "oa-rd__todo", nil)
	if isErr || !strings.Contains(text, "Bearer alice-personal-secret") {
		t.Fatalf("expected MCP call to succeed with employee secret, got isErr=%v text=%s", isErr, text)
	}

	// Employee emp. session CAN delete own credential
	code, raw = emp.do("DELETE", fmt.Sprintf("/api/me/connections/%d/credential", inScopeID), nil, origin)
	expect(t, "emp DELETE own credential", code, 204, raw)

	// Employee emp. session CAN start OAuth and complete callback -> redirected to /credentials/{id}?oauth=ok
	code, raw = emp.do("POST", fmt.Sprintf("/api/me/connections/%d/oauth/start", oauthID), nil, origin)
	expect(t, "emp POST oauth/start", code, 200, raw)
	oauthURL := decodeAs[struct{ URL string }](t, raw).URL
	parsed, err := url.Parse(oauthURL)
	if err != nil || parsed.Query().Get("state") == "" {
		t.Fatalf("invalid oauth url: %s", oauthURL)
	}
	noRedir := *emp.hc
	noRedir.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	cbResp, err := noRedir.Get(ts.URL + "/api/oauth/callback?code=good&state=" + url.QueryEscape(parsed.Query().Get("state")))
	if err != nil {
		t.Fatal(err)
	}
	cbResp.Body.Close()
	if cbResp.StatusCode != http.StatusFound || cbResp.Header.Get("Location") != fmt.Sprintf("/credentials/%d?oauth=ok", oauthID) {
		t.Fatalf("expected redirect to /credentials/%d?oauth=ok, got %d %q", oauthID, cbResp.StatusCode, cbResp.Header.Get("Location"))
	}
	text, isErr = toolCall(t, empAgent, asAgent, "wiki__whoami", nil)
	if isErr || text != "hello alice_emp" {
		t.Fatalf("expected OAuth MCP call to succeed as alice_emp, got isErr=%v text=%s", isErr, text)
	}

	// Security boundary unchanged: emp. session STILL cannot touch console/admin routes
	for _, p := range []string{
		"/api/me/menus",
		"/api/admin/users",
		fmt.Sprintf("/api/hub/%d", inScopeID),
		fmt.Sprintf("/api/admin/connections/%d/credentials", inScopeID),
	} {
		code, raw = emp.do("GET", p, nil, nil)
		expect(t, "emp blocked from "+p, code, 403, raw)
	}
}
