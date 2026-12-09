package main

import (
	"bytes"
	"crypto/sha512"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseInstallerDetails(t *testing.T) {
	target, ver, err := parseInstallerDetails("DSH-Neigong-0.3.2-mac-arm64.dmg", "", "")
	if err != nil || target != "mac-arm64" || ver != "0.3.2" {
		t.Fatalf("unexpected mac-arm64 parse: target=%q ver=%q err=%v", target, ver, err)
	}
	target, ver, err = parseInstallerDetails("DSH-Neigong-0.3.2-win-x64-setup.exe", "", "")
	if err != nil || target != "win-x64" || ver != "0.3.2" {
		t.Fatalf("unexpected win-x64 parse: target=%q ver=%q err=%v", target, ver, err)
	}
	if _, _, err := parseInstallerDetails("readme.txt", "", ""); err == nil {
		t.Fatal("expected unsupported file error")
	}
}

func TestCLIAgentPushUploadsWithChecksum(t *testing.T) {
	dir := t.TempDir()
	payload := []byte("fake-installer-binary-bytes-v0.3.2")
	sum := sha512.Sum512(payload)
	sumB64 := base64.StdEncoding.EncodeToString(sum[:])
	file := filepath.Join(dir, "DSH-Neigong-0.3.2-mac-arm64.zip")
	if err := os.WriteFile(file, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	var gotAuth, gotTarget, gotVer, gotFile, gotSHA, gotClient string
	var gotBody []byte
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/admin/agent-releases/import" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		gotAuth = r.Header.Get("Authorization")
		gotClient = r.Header.Get("X-Ent-Client")
		gotTarget = r.URL.Query().Get("target")
		gotVer = r.URL.Query().Get("version")
		gotFile = r.URL.Query().Get("file")
		gotSHA = r.URL.Query().Get("sha512")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"ok":true,"id":42,"target":"mac-arm64","version":"0.3.2"}`))
	}))
	defer ts.Close()

	var out, errBuf bytes.Buffer
	code := cliAgentPush([]string{"push", "--server", ts.URL, "--token", "ent_at_cli", "--sha512", sumB64, file}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d; stdout=%s stderr=%s", code, out.String(), errBuf.String())
	}
	if gotAuth != "Bearer ent_at_cli" || !strings.HasPrefix(gotClient, "dsh-neigong-cli/") {
		t.Fatalf("unexpected headers auth=%q client=%q", gotAuth, gotClient)
	}
	if gotTarget != "mac-arm64" || gotVer != "0.3.2" || gotFile != "DSH-Neigong-0.3.2-mac-arm64.zip" || gotSHA != sumB64 {
		t.Fatalf("unexpected query target=%q ver=%q file=%q sha=%q", gotTarget, gotVer, gotFile, gotSHA)
	}
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("body mismatch")
	}
}
