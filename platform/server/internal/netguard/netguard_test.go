package netguard

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestSameOrigin(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"https://example.com/a", "https://example.com:443/b", true},
		{"http://EXAMPLE.COM:80/a", "http://example.com/b", true},
		{"https://example.com/a", "http://example.com/a", false},
		{"https://example.com/a", "https://evil.example.com/a", false},
		{"https://example.com:8443/a", "https://example.com/a", false},
	}
	for _, tc := range cases {
		if got := SameOrigin(tc.a, tc.b); got != tc.want {
			t.Errorf("SameOrigin(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestSameOriginRedirect(t *testing.T) {
	mk := func(raw string) *http.Request {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Request{URL: u}
	}
	// Same origin allowed
	if err := SameOriginRedirect(mk("https://idp.local/oauth/token"), []*http.Request{mk("https://idp.local/.well-known")}); err != nil {
		t.Fatalf("expected same-origin redirect allowed, got %v", err)
	}
	// Cross host rejected
	if err := SameOriginRedirect(mk("https://evil.local/steal"), []*http.Request{mk("https://idp.local/start")}); err == nil || !strings.Contains(err.Error(), "另一个地址") {
		t.Fatalf("expected cross-host error containing 另一个地址, got %v", err)
	}
	// HTTPS -> HTTP downgrade rejected
	if err := SameOriginRedirect(mk("http://idp.local/plain"), []*http.Request{mk("https://idp.local/start")}); err == nil || !strings.Contains(err.Error(), "非 HTTPS") {
		t.Fatalf("expected https downgrade error, got %v", err)
	}
	// Too many hops rejected
	via := make([]*http.Request, 5)
	for i := range via {
		via[i] = mk("https://idp.local/hop")
	}
	if err := SameOriginRedirect(mk("https://idp.local/hop"), via); err == nil || !strings.Contains(err.Error(), "重定向次数太多") {
		t.Fatalf("expected max hop error, got %v", err)
	}
}
