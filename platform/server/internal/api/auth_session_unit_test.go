package api

import (
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func TestLoginLimiterDualDimension(t *testing.T) {
	lim := newLoginLimiter()

	// 5 failures from ipA on admin locks (ipA, admin) without locking (ipB, admin) or (ipA, bob).
	for i := 0; i < maxFails; i++ {
		lim.failLogin("10.0.0.1", "admin")
	}
	if !lim.lockedLogin("10.0.0.1", "admin") {
		t.Fatal("expected (10.0.0.1, admin) to be locked after 5 failures")
	}
	if lim.lockedLogin("10.0.0.2", "admin") {
		t.Fatal("attacker on 10.0.0.1 must not lock out legitimate admin on 10.0.0.2")
	}
	if lim.lockedLogin("10.0.0.1", "bob") {
		t.Fatal("5 failures on admin must not lock bob on same IP yet")
	}

	// Resetting pair unlocks (ipA, admin) while retaining IP spray counter.
	lim.resetLogin("10.0.0.1", "admin")
	if lim.lockedLogin("10.0.0.1", "admin") {
		t.Fatal("expected resetLogin to unlock (10.0.0.1, admin)")
	}

	// Password spraying across many usernames from ipA hits IP ceiling (maxIPFails).
	for i := 0; i < maxIPFails-maxFails; i++ {
		lim.failLogin("10.0.0.1", "user-"+string(rune('a'+(i%26))))
	}
	if !lim.lockedLogin("10.0.0.1", "fresh-user") {
		t.Fatal("expected IP ceiling to lock 10.0.0.1 after maxIPFails total failures")
	}
	if lim.lockedLogin("10.0.0.2", "fresh-user") {
		t.Fatal("IP lock on 10.0.0.1 must not affect 10.0.0.2")
	}
}

func TestIsEmployeeAuthNext(t *testing.T) {
	allowed := []string{
		"/device",
		"/device?code=ABCD-EFGH",
		"/confirm/42",
		"/confirm/42?from=cli",
		"/credentials",
		"/credentials?oauth_error=expired",
		"/credentials/42",
		"/credentials/42?oauth=ok",
		"/api/oauth/callback",
		"/api/oauth/callback?state=xyz",
	}
	for _, p := range allowed {
		if !isEmployeeAuthNext(p) {
			t.Errorf("expected %q to be allowed as employee auth next", p)
		}
	}

	denied := []string{
		"",
		"/",
		"/go",
		"/admin",
		"/admin/users",
		"/assets/42",
		"/confirm",
		"//evil.example/device",
		"https://evil.example/device",
	}
	for _, p := range denied {
		if isEmployeeAuthNext(p) {
			t.Errorf("expected %q to be rejected as employee auth next", p)
		}
	}
}

func TestOIDCStatelessStateSealAndReplayGuard(t *testing.T) {
	box, err := secret.NewBox([]byte(strings.Repeat("s", 32)))
	if err != nil {
		t.Fatalf("NewBox: %v", err)
	}
	s1 := New(nil, box, Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	// Second server instance with the same master key simulates multi-replica / rolling restart.
	s2 := New(nil, box, Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	orig := oidcPending{
		State:    "state-123",
		Nonce:    "nonce-456",
		Verifier: "verifier-789",
		Next:     "/device?code=ABCD-EFGH",
		Exp:      time.Now().Add(5 * time.Minute),
	}
	cookieVal, err := s1.sealOIDCState(orig)
	if err != nil {
		t.Fatalf("sealOIDCState: %v", err)
	}

	got, ok := s2.openOIDCState(cookieVal)
	if !ok {
		t.Fatal("expected second replica with same master key to open sealed OIDC cookie")
	}
	if got.State != orig.State || got.Nonce != orig.Nonce || got.Verifier != orig.Verifier || got.Next != orig.Next {
		t.Fatalf("opened payload mismatch: got %+v, want %+v", got, orig)
	}

	// Replay guard allows first consume and rejects duplicate consume.
	if !s2.oidcStates.consumeOnce(got.State, got.Exp) {
		t.Fatal("first consumeOnce should succeed")
	}
	if s2.oidcStates.consumeOnce(got.State, got.Exp) {
		t.Fatal("second consumeOnce for same state must fail")
	}

	// Expired sealed cookie must be rejected.
	expiredCookie, err := s1.sealOIDCState(oidcPending{
		State: "old",
		Exp:   time.Now().Add(-time.Second),
	})
	if err != nil {
		t.Fatalf("sealOIDCState expired: %v", err)
	}
	if _, ok := s2.openOIDCState(expiredCookie); ok {
		t.Fatal("expected expired sealed OIDC cookie to be rejected")
	}
}
