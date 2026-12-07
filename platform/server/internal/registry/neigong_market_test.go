package registry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

func TestNeigongMarketEmbeddedCatalogAndFallback(t *testing.T) {
	plugins, at, err := EmbeddedNeigongPlugins()
	if err != nil {
		t.Fatalf("EmbeddedNeigongPlugins failed: %v", err)
	}
	if len(plugins) < 20 {
		t.Fatalf("expected at least 20 curated plugins, got %d", len(plugins))
	}
	if at.IsZero() {
		t.Fatalf("expected non-zero generatedAt timestamp from embedded neigong-market")
	}

	byName := map[string]FeedPlugin{}
	for _, p := range plugins {
		byName[p.Name] = p
		if p.FeedSource != "neigong-market" {
			t.Fatalf("expected feed_source=neigong-market for %s, got %q", p.Name, p.FeedSource)
		}
		if p.Trust != "L1" && p.Trust != "L2" && p.Trust != "L3" {
			t.Fatalf("expected trust L1/L2/L3 for %s, got %q", p.Name, p.Trust)
		}
		if len(p.Industries) == 0 {
			t.Fatalf("expected industries for %s", p.Name)
		}
		if len(p.AuditSHA256) != 64 {
			t.Fatalf("expected 64-char SHA-256 for %s, got %q", p.Name, p.AuditSHA256)
		}
		if p.Rationale == nil || p.Rationale.Zh == "" || p.Rationale.En == "" {
			t.Fatalf("expected bilingual rationale for %s", p.Name)
		}
	}

	bundle := EmbeddedNeigongPacks()
	if len(bundle.Industries) != 4 || len(bundle.Packs) != 4 {
		t.Fatalf("expected 4 industries and 4 packs, got %d / %d", len(bundle.Industries), len(bundle.Packs))
	}
	lp, ok := byName[OfficialLegacyProbeName]
	if !ok {
		t.Fatalf("expected official L3 plugin %s in neigong-market index", OfficialLegacyProbeName)
	}
	if lp.Trust != "L3" {
		t.Fatalf("expected %s trust=L3, got %q", OfficialLegacyProbeName, lp.Trust)
	}
	rawTgz, ver, ok := EmbeddedOfficialTarball(OfficialLegacyProbeName, lp.Version)
	if !ok || ver != OfficialLegacyProbeVersion || len(rawTgz) == 0 {
		t.Fatalf("expected embedded official tarball for %s@%s", OfficialLegacyProbeName, lp.Version)
	}
	sum := sha256.Sum256(rawTgz)
	if hex.EncodeToString(sum[:]) != lp.AuditSHA256 {
		t.Fatalf("embedded tarball SHA-256 %x does not match neigong-market index %s", sum, lp.AuditSHA256)
	}

	rs, ok := byName[OfficialRemoteSSHName]
	if !ok {
		t.Fatalf("expected official L3 plugin %s in neigong-market index", OfficialRemoteSSHName)
	}
	if rs.Trust != "L3" {
		t.Fatalf("expected %s trust=L3, got %q", OfficialRemoteSSHName, rs.Trust)
	}
	rsTgz, rsVer, ok := EmbeddedOfficialTarball(OfficialRemoteSSHName, rs.Version)
	if !ok || rsVer != OfficialRemoteSSHVersion || len(rsTgz) == 0 {
		t.Fatalf("expected embedded official tarball for %s@%s", OfficialRemoteSSHName, rs.Version)
	}
	rsSum := sha256.Sum256(rsTgz)
	if hex.EncodeToString(rsSum[:]) != rs.AuditSHA256 {
		t.Fatalf("embedded tarball SHA-256 %x does not match neigong-market index %s", rsSum, rs.AuditSHA256)
	}

	foundInOfficePack := false
	foundRemoteInEngPack := false
	for _, pk := range bundle.Packs {
		if len(pk.Plugins) == 0 {
			t.Fatalf("pack %s has no plugins", pk.ID)
		}
		if pk.ID == "pack-enterprise-office" && slices.Contains(pk.Plugins, OfficialLegacyProbeName) {
			foundInOfficePack = true
		}
		if pk.ID == "pack-software-engineering" && slices.Contains(pk.Plugins, OfficialRemoteSSHName) {
			foundRemoteInEngPack = true
		}
		for _, name := range pk.Plugins {
			if _, ok := byName[name]; !ok {
				t.Fatalf("pack %s references missing plugin %s", pk.ID, name)
			}
		}
	}
	if !foundInOfficePack {
		t.Fatalf("expected pack-enterprise-office to include %s", OfficialLegacyProbeName)
	}
	if !foundRemoteInEngPack {
		t.Fatalf("expected pack-software-engineering to include %s", OfficialRemoteSSHName)
	}

	// Verify FeedSources puts neigong-market first and FeedFrom falls back cleanly when remote fails
	badServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream down", http.StatusBadGateway)
	}))
	defer badServer.Close()

	up, err := NewUpstream(badServer.Client(), t.TempDir(), 0)
	if err != nil {
		t.Fatalf("NewUpstream failed: %v", err)
	}
	svc := NewService(nil, nil, up, nil, nil)
	sources := svc.FeedSources()
	if len(sources) == 0 || sources[0].ID != "neigong-market" {
		t.Fatalf("expected neigong-market first in FeedSources, got %+v", sources)
	}

	svc.NeigongMarketURLs = []string{badServer.URL + "/index.json"}
	got, _, srcURL, err := svc.FeedFrom(context.Background(), "neigong-market", "", true)
	if err != nil {
		t.Fatalf("FeedFrom(neigong-market) should fall back to embedded snapshot on remote failure: %v", err)
	}
	if srcURL != EmbeddedNeigongMarketURL {
		t.Fatalf("expected fallback URL %q, got %q", EmbeddedNeigongMarketURL, srcURL)
	}
	if len(got) != len(plugins) {
		t.Fatalf("expected %d fallback plugins, got %d", len(plugins), len(got))
	}
}
