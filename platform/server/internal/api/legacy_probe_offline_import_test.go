package api_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func TestOfflineImportOfficialL3LegacyProbeFromNeigongMarket(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "超管登录", code, 200, body)

	// 1. 切换为纯离线模式（无任何外网连接）
	code, body = admin.do("PUT", "/api/admin/settings", map[string]any{
		"upstream": map[string]any{"mode": "offline"},
	}, nil)
	expect(t, "切至离线模式", code, 200, body)

	// 2. 拉取 neigong-market 严选目录，确认 @dsh-neigong/legacy-probe 为 L3 且带完整 SHA-256
	code, body = admin.do("GET", "/api/admin/upstream/feed?source=neigong-market", nil, nil)
	expect(t, "离线读取 neigong-market 目录", code, 200, body)
	var feed struct {
		Plugins []struct {
			Name        string `json:"name"`
			Version     string `json:"version"`
			Trust       string `json:"trust"`
			AuditSHA256 string `json:"audit_sha256"`
		} `json:"plugins"`
	}
	if err := json.Unmarshal([]byte(body), &feed); err != nil {
		t.Fatalf("parse feed: %v", err)
	}
	var version, sha string
	for _, p := range feed.Plugins {
		if p.Name == registry.OfficialLegacyProbeName {
			if p.Trust != "L3" {
				t.Fatalf("expected L3 trust for %s, got %q", p.Name, p.Trust)
			}
			version, sha = p.Version, p.AuditSHA256
			break
		}
	}
	if version == "" || len(sha) != 64 {
		t.Fatalf("missing official L3 %s in feed", registry.OfficialLegacyProbeName)
	}

	// 3. 在纯离线模式下直接一键导入并上架
	code, body = admin.do("POST", "/api/admin/upstream/sync", map[string]any{
		"names":   []string{registry.OfficialLegacyProbeName},
		"source":  "neigong-market",
		"publish": true,
		"curated_pins": map[string]any{
			registry.OfficialLegacyProbeName: map[string]any{
				"version": version,
				"sha256":  sha,
			},
		},
	}, nil)
	expect(t, "纯离线一键引入 L3 官方包", code, http.StatusAccepted, body)

	var jobResp struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal([]byte(body), &jobResp)

	// 4. 轮询同步任务完成
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		code, body = admin.do("GET", "/api/admin/upstream/jobs", nil, nil)
		expect(t, "查询同步任务", code, 200, body)
		var jobs struct {
			Jobs []struct {
				ID     int64  `json:"id"`
				Status string `json:"status"`
				Log    string `json:"log"`
			} `json:"jobs"`
		}
		_ = json.Unmarshal([]byte(body), &jobs)
		for _, j := range jobs.Jobs {
			if j.ID == jobResp.ID && j.Status != "running" && j.Status != "queued" && j.Status != "" {
				if j.Status != "succeeded" {
					t.Fatalf("离线导入 L3 官方包失败：status=%s log=%s", j.Status, j.Log)
				}
				goto done
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("等待离线导入任务超时")

done:
	// 5. 验证已发布到企业私服并可字节级无损下载
	code, body = admin.do("POST", "/api/me/tokens", map[string]any{
		"name":   "offline-read",
		"scopes": []string{"registry:read"},
	}, nil)
	expect(t, "签发私服只读令牌", code, 201, body)
	var tok struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal([]byte(body), &tok)

	req, _ := http.NewRequest("GET", ts.URL+"/npm/@dsh-neigong/legacy-probe/-/legacy-probe-"+version+".tgz", nil)
	req.Header.Set("Authorization", "Bearer "+tok.Token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("download tarball: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 downloading offline-imported L3 tarball, got %d", resp.StatusCode)
	}
	dlBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read downloaded tarball: %v", err)
	}
	rawEmbedded, _, _ := registry.EmbeddedOfficialTarball(registry.OfficialLegacyProbeName, version)
	gotSum := sha256.Sum256(dlBytes)
	wantSum := sha256.Sum256(rawEmbedded)
	if hex.EncodeToString(gotSum[:]) != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("downloaded SHA-256 %x != embedded SHA-256 %x", gotSum, wantSum)
	}
}
