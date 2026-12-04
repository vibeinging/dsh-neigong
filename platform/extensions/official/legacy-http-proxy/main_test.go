package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func testSign(t *testing.T, key *rsa.PrivateKey, claims map[string]any) string {
	t.Helper()
	h, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": "k1"})
	b, _ := json.Marshal(claims)
	signed := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(b)
	sum := sha256.Sum256([]byte(signed))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return signed + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestLegacyProxyStripsSpoofedHeadersAndAlignsUser(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	defer jwks.Close()

	var seenAuth, seenSwitch, seenAuthz string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("X-Redmine-API-Key")
		seenSwitch = r.Header.Get("X-Redmine-Switch-User")
		seenAuthz = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	u, _ := url.Parse(upstream.URL)
	p := newLegacyProxy(proxyConfig{
		Upstream:           u,
		Issuer:             jwks.URL,
		Audience:           "legacy-crm",
		JWKSURL:            jwks.URL,
		UpstreamAuthHeader: "X-Redmine-API-Key",
		UpstreamAuthValue:  "svc-secret",
		ImpersonateHeader:  "X-Redmine-Switch-User",
		UserMap:            map[string]string{"alice": "legacy_emp_001"},
		LookupMode:         "none",
	})
	proxyTS := httptest.NewServer(p)
	defer proxyTS.Close()

	// 1. 合法员工令牌，即使客户端尝试伪造 X-Redmine-Switch-User: admin，也会被清洗并覆写为 legacy_emp_001
	tok := testSign(t, key, map[string]any{
		"iss": jwks.URL, "aud": "legacy-crm", "sub": "10", "preferred_username": "alice",
		"exp": time.Now().Add(time.Minute).Unix(),
	})
	req, _ := http.NewRequest(http.MethodGet, proxyTS.URL+"/issues.json", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("X-Redmine-Switch-User", "admin")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || seenAuth != "svc-secret" || seenSwitch != "legacy_emp_001" || seenAuthz != "" {
		t.Fatalf("unexpected proxy result: code=%d auth=%q switch=%q authz=%q", resp.StatusCode, seenAuth, seenSwitch, seenAuthz)
	}

	// 2. 未映射用户 -> 403 拒绝
	tokUnmapped := testSign(t, key, map[string]any{
		"iss": jwks.URL, "aud": "legacy-crm", "sub": "99", "preferred_username": "frank",
		"exp": time.Now().Add(time.Minute).Unix(),
	})
	req2, _ := http.NewRequest(http.MethodGet, proxyTS.URL+"/issues.json", nil)
	req2.Header.Set("Authorization", "Bearer "+tokUnmapped)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("unmapped user expected 403, got %d", resp2.StatusCode)
	}

	// 3. 系统令牌（sys=true）-> 403 拒绝访问数据接口
	tokSys := testSign(t, key, map[string]any{
		"iss": jwks.URL, "aud": "legacy-crm", "sub": "system", "sys": true,
		"exp": time.Now().Add(time.Minute).Unix(),
	})
	req3, _ := http.NewRequest(http.MethodGet, proxyTS.URL+"/issues.json", nil)
	req3.Header.Set("Authorization", "Bearer "+tokSys)
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden {
		t.Fatalf("system token expected 403, got %d", resp3.StatusCode)
	}
}

func TestLegacyProxyGiteaLookupAndRevocation(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	defer jwks.Close()

	var lastSudo, lastAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/admin/users" {
			_ = json.NewEncoder(w).Encode([]giteaUserEntry{
				{ID: 1, Login: "git_emp_001", Email: "alice@acme.local", Active: true, ProhibitLogin: false},
				{ID: 2, Login: "git_emp_002", Email: "bob@acme.local", Active: true, ProhibitLogin: false},
				{ID: 3, Login: "git_resigned_005", Email: "eve@acme.local", Active: true, ProhibitLogin: true},
				{ID: 4, Login: "git_inactive", Email: "inactive@acme.local", Active: false, ProhibitLogin: false},
			})
			return
		}
		lastSudo = r.Header.Get("Sudo")
		lastAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`[]`))
	}))
	defer upstream.Close()

	u, _ := url.Parse(upstream.URL)
	p := newLegacyProxy(proxyConfig{
		Upstream:           u,
		Issuer:             jwks.URL,
		Audience:           "gitea-api",
		JWKSURL:            jwks.URL,
		UpstreamAuthHeader: "Authorization",
		UpstreamAuthValue:  "token gitea-admin-pat",
		ImpersonateHeader:  "Sudo",
		UserMap:            map[string]string{"alice": "git_emp_001", "eve": "git_resigned_005"},
		LookupMode:         "gitea",
	})
	proxyTS := httptest.NewServer(p)
	defer proxyTS.Close()

	doCall := func(username, email, path string) int {
		tok := testSign(t, key, map[string]any{
			"iss": jwks.URL, "aud": "gitea-api", "sub": "1",
			"preferred_username": username, "email": email,
			"exp": time.Now().Add(time.Minute).Unix(),
		})
		req, _ := http.NewRequest(http.MethodGet, proxyTS.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}

	if code := doCall("alice", "alice@acme.local", "/api/v1/user/repos"); code != 200 || lastSudo != "git_emp_001" || lastAuth != "token gitea-admin-pat" {
		t.Fatalf("alice expected 200 sudo=git_emp_001, got code=%d sudo=%q auth=%q", code, lastSudo, lastAuth)
	}
	if code := doCall("bob", "bob@acme.local", "/api/v1/user/repos"); code != 200 || lastSudo != "git_emp_002" {
		t.Fatalf("bob email lookup expected 200 sudo=git_emp_002, got code=%d sudo=%q", code, lastSudo)
	}
	if code := doCall("eve", "eve@acme.local", "/api/v1/user/repos"); code != http.StatusForbidden {
		t.Fatalf("prohibit_login eve expected 403, got %d", code)
	}
	if code := doCall("inactive", "inactive@acme.local", "/api/v1/user/repos"); code != http.StatusForbidden {
		t.Fatalf("inactive user expected 403, got %d", code)
	}
	// Blocked sensitive endpoints
	for _, blocked := range []string{"/api/v1/user/applications/oauth2", "/api/v1/admin/users", "/api/v1/users/git_emp_001/tokens"} {
		if code := doCall("alice", "alice@acme.local", blocked); code != http.StatusForbidden {
			t.Fatalf("sensitive path %s expected 403, got %d", blocked, code)
		}
	}
}
