package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSafeFileName(t *testing.T) {
	valid := []string{"sales.csv", "report-2026.xlsx", "chart.png", "summary_1.md"}
	for _, n := range valid {
		got, ok := SafeFileName(n)
		if !ok || got != n {
			t.Fatalf("expected valid filename %q, got ok=%v got=%q", n, ok, got)
		}
	}
	invalid := []string{"", ".", "..", "../secret.txt", "a/b.csv", `a\b.csv`, "bad\x00.txt", strings.Repeat("x", 200)}
	for _, n := range invalid {
		if got, ok := SafeFileName(n); ok {
			t.Fatalf("expected invalid filename %q to fail, got %q", n, got)
		}
	}
}

func TestBuildDockerArgsHardeningAndSecretFilter(t *testing.T) {
	cfg := DockerConfig{
		Binary:       "docker",
		Image:        "python:3.12-slim",
		MemoryMB:     512,
		CPUs:         "1.0",
		AllowNetwork: false,
	}
	args, err := BuildDockerArgs(cfg, "ng-sbx-test1", "/tmp/work1", ExecRequest{
		Language:     "python",
		AllowNetwork: true, // even if requested, cfg.AllowNetwork=false keeps --network=none
		EnvVars: map[string]string{
			"SAFE_PARAM":           "2026-Q4",
			"DSH_NEIGONG_DSN":      "postgres://secret",
			"API_TOKEN":            "sk-1234",
			"UPSTREAM_SECRET_KEY":  "nope",
			"DB_PASSWORD":          "nope",
			"CUSTOM_REPORT_FORMAT": "csv",
		},
	})
	if err != nil {
		t.Fatalf("BuildDockerArgs: %v", err)
	}
	joined := strings.Join(args, " ")
	for _, required := range []string{
		"--rm",
		"--network=none",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges:true",
		"--pids-limit=64",
		"--memory=512m",
		"--user=65534:65534",
		"SAFE_PARAM=2026-Q4",
		"CUSTOM_REPORT_FORMAT=csv",
	} {
		if !slices.Contains(args, required) && !strings.Contains(joined, required) {
			t.Fatalf("expected hardened docker arg %q in %v", required, args)
		}
	}
	for _, leaked := range []string{"postgres://secret", "sk-1234", "DB_PASSWORD", "UPSTREAM_SECRET_KEY"} {
		if strings.Contains(joined, leaked) {
			t.Fatalf("secret env %q leaked into docker args: %s", leaked, joined)
		}
	}
}

func TestCollectOutputArtifactsSkipsSymlinksAndOversized(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "report.csv"), []byte("a,b\n1,2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "evil.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "subdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	arts, err := CollectOutputArtifacts(dir)
	if err != nil {
		t.Fatalf("CollectOutputArtifacts: %v", err)
	}
	if len(arts) != 1 || arts[0].Name != "report.csv" || arts[0].SizeBytes != 8 || arts[0].SHA256 == "" {
		t.Fatalf("unexpected artifacts: %+v", arts)
	}
}

func TestDockerProviderConcurrencyRejectsCanceled(t *testing.T) {
	p := NewDockerProvider(DockerConfig{MaxConcurrency: 1})
	// Occupy the single semaphore slot cleanly.
	p.sem <- struct{}{}
	defer func() { <-p.sem }()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := p.Run(ctx, ExecRequest{Language: "python", Script: "print(1)"})
	if err == nil {
		t.Fatal("expected timeout waiting for concurrency slot")
	}
}
