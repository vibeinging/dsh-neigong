package config

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestLoadCookieSecureAutoHTTPS(t *testing.T) {
	key := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32)))
	t.Setenv("DSH_NEIGONG_DSN", "postgres://postgres@127.0.0.1:5432/test")
	t.Setenv("DSH_NEIGONG_SECRET_KEY", key)

	t.Run("enables secure cookie for https public url by default", func(t *testing.T) {
		t.Setenv("DSH_NEIGONG_PUBLIC_URL", "https://neigong.example.com")
		t.Setenv("DSH_NEIGONG_COOKIE_SECURE", "")
		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load failed: %v", err)
		}
		if !cfg.CookieSecure {
			t.Fatalf("expected CookieSecure=true for https PublicURL")
		}
	})

	t.Run("keeps explicit false override", func(t *testing.T) {
		t.Setenv("DSH_NEIGONG_PUBLIC_URL", "https://neigong.example.com")
		t.Setenv("DSH_NEIGONG_COOKIE_SECURE", "false")
		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load failed: %v", err)
		}
		if cfg.CookieSecure {
			t.Fatalf("expected explicit DSH_NEIGONG_COOKIE_SECURE=false to take precedence")
		}
	})

	t.Run("leaves secure cookie false for http public url", func(t *testing.T) {
		t.Setenv("DSH_NEIGONG_PUBLIC_URL", "http://127.0.0.1:8080")
		t.Setenv("DSH_NEIGONG_COOKIE_SECURE", "")
		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load failed: %v", err)
		}
		if cfg.CookieSecure {
			t.Fatalf("expected CookieSecure=false for http PublicURL")
		}
	})
}
