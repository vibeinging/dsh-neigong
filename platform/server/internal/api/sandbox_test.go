package api_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/sandbox"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

type mockL3Sandbox struct {
	mu       sync.Mutex
	requests []sandbox.ExecRequest
}

func (m *mockL3Sandbox) Name() string                  { return "docker-mock" }
func (m *mockL3Sandbox) Available(context.Context) bool { return true }
func (m *mockL3Sandbox) Info(context.Context) sandbox.Info {
	return sandbox.Info{
		Name:          "docker-mock",
		Enabled:       true,
		Image:         "python:3.12-slim",
		Languages:     []string{"python", "node", "bash"},
		MaxTimeoutSec: 120,
		MemoryMB:      512,
		AllowNetwork:  false,
	}
}
func (m *mockL3Sandbox) Run(_ context.Context, req sandbox.ExecRequest) (*sandbox.ExecResult, error) {
	m.mu.Lock()
	m.requests = append(m.requests, req)
	m.mu.Unlock()

	csvOut := []byte("metric,value\nrows_uploaded," + fmt.Sprintf("%d", len(req.Inputs)) + "\n")
	sum := sha256.Sum256(csvOut)
	var fileNames []string
	for _, in := range req.Inputs {
		fileNames = append(fileNames, fmt.Sprintf("%s(%dB)", in.Name, len(in.Data)))
	}
	return &sandbox.ExecResult{
		ExitCode:   0,
		Stdout:     "processed inputs: " + strings.Join(fileNames, ", ") + "\nBearer sk-secret-should-redact",
		Stderr:     "",
		DurationMs: 42,
		Artifacts: []sandbox.Artifact{{
			Name:      "summary.csv",
			MediaType: "text/csv; charset=utf-8",
			SizeBytes: int64(len(csvOut)),
			SHA256:    hex.EncodeToString(sum[:]),
			Data:      csvOut,
		}},
	}, nil
}

func TestL3SandboxUploadArtifactsIsolationAndProactiveTool(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}

	var llmCalls atomic.Int32
	llmMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := llmCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "sbx_1",
							"type": "function",
							"function": map[string]any{
								"name":      "sandbox_run_code",
								"arguments": `{"language":"python","script":"print('ok')","input_files":{"sales.csv":"a,b\n1,2\n"}}`,
							},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 90, "completion_tokens": 20},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{
					"content": "L3 沙盒已算完数据并输出报告 summary.csv。",
				},
			}},
			"usage": map[string]any{"prompt_tokens": 110, "completion_tokens": 25},
		})
	}))
	t.Cleanup(llmMock.Close)

	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	sbx := &mockL3Sandbox{}

	srv := api.New(st, box, api.Options{
		DataDir:  t.TempDir(),
		Upstream: llmMock.Client(),
		Sandbox:  sbx,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)

	code, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "sbx-llm", "base_url": llmMock.URL, "api_key": "sk-mock",
		"models": []string{"sbx-chat"},
	}, nil)
	expect(t, "创建模型供应商", code, 201, body)

	code, body = admin.do("POST", "/api/admin/users", map[string]any{
		"username": "alice-sbx", "password": "employee-password-1", "display_name": "张分析",
		"monthly_token_limit": 200000,
	}, nil)
	expect(t, "创建员工 alice-sbx", code, 201, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{
		"username": "bob-sbx", "password": "employee-password-2", "display_name": "李旁观",
		"monthly_token_limit": 200000,
	}, nil)
	expect(t, "创建员工 bob-sbx", code, 201, body)

	alice := newClient(t, ts.URL)
	code, body = alice.do("POST", "/api/auth/authorize-login", map[string]string{"username": "alice-sbx", "password": "employee-password-1"}, nil)
	expect(t, "alice 登录", code, 200, body)

	bob := newClient(t, ts.URL)
	code, body = bob.do("POST", "/api/auth/authorize-login", map[string]string{"username": "bob-sbx", "password": "employee-password-2"}, nil)
	expect(t, "bob 登录", code, 200, body)

	// 1. 状态探活
	code, body = alice.do("GET", "/api/me/sandbox/status", nil, nil)
	expect(t, "查询沙盒状态", code, 200, body)
	stRes := decode[sandbox.Info](t, body)
	if !stRes.Enabled || stRes.Name != "docker-mock" {
		t.Fatalf("unexpected sandbox status: %+v", stRes)
	}

	// 2. 通过 multipart/form-data 上传 CSV 文件并运行脚本 -> 生成产物并脱敏 stdout
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	_ = mw.WriteField("language", "python")
	_ = mw.WriteField("script", "print('analyze')")
	fw, _ := mw.CreateFormFile("files", "q4-orders.csv")
	_, _ = fw.Write([]byte("order_id,amount\n1,9800\n2,12500\n"))
	_ = mw.Close()

	reqMP, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/me/sandbox/run", &mpBuf)
	reqMP.Header.Set("Content-Type", mw.FormDataContentType())
	respMP, err := alice.hc.Do(reqMP)
	if err != nil || respMP.StatusCode != 200 {
		t.Fatalf("multipart sandbox run failed: resp=%v err=%v", respMP, err)
	}
	mpBody, _ := io.ReadAll(respMP.Body)
	_ = respMP.Body.Close()

	runResp := decode[struct {
		Run struct {
			ID        int64  `json:"id"`
			Stdout    string `json:"stdout"`
			Artifacts []struct {
				ID          string `json:"id"`
				Filename    string `json:"filename"`
				DownloadURL string `json:"download_url"`
			} `json:"artifacts"`
		} `json:"run"`
	}](t, mpBody)
	if !strings.Contains(runResp.Run.Stdout, "q4-orders.csv") || strings.Contains(runResp.Run.Stdout, "sk-secret-should-redact") || len(runResp.Run.Artifacts) != 1 {
		t.Fatalf("unexpected sandbox run result: %+v", runResp)
	}

	// 3. 产物下载权限隔离：alice 可下载 200，bob 下载返回 404
	dlPath := runResp.Run.Artifacts[0].DownloadURL
	code, dlBody := alice.do("GET", dlPath, nil, nil)
	if code != 200 || !strings.Contains(string(dlBody), "rows_uploaded,1") {
		t.Fatalf("owner download failed: code=%d body=%s", code, dlBody)
	}
	code, _ = bob.do("GET", dlPath, nil, nil)
	if code != 404 {
		t.Fatalf("expected 404 when another employee downloads owner's sandbox artifact, got %d", code)
	}

	// 4. 个人主动分身运行中自动调用 sandbox_run_code 工具 -> 汇总结论并写入 sandbox_runs 历史
	code, body = alice.do("POST", "/api/proactive/my/tasks", map[string]any{
		"title":           "沙盒算表巡检",
		"trigger_kind":    "heartbeat",
		"interval_sec":    600,
		"prompt_template": "用沙盒算一下 sales.csv",
	}, nil)
	expect(t, "创建个人沙盒任务", code, 201, body)
	taskID := decode[struct {
		Task struct {
			ID int64 `json:"id"`
		} `json:"task"`
	}](t, body).Task.ID

	code, body = alice.do("POST", fmt.Sprintf("/api/proactive/my/tasks/%d/trigger", taskID), nil, nil)
	expect(t, "触发个人沙盒任务", code, 200, body)
	trigRes := decode[struct {
		Summary string `json:"summary"`
	}](t, body)
	if !strings.Contains(trigRes.Summary, "summary.csv") {
		t.Fatalf("expected proactive summary to mention sandbox artifact, got %s", trigRes.Summary)
	}

	code, body = alice.do("GET", "/api/me/sandbox/runs", nil, nil)
	expect(t, "查询沙盒历史", code, 200, body)
	hist := decode[struct {
		Items []struct {
			Source string `json:"source"`
		} `json:"items"`
	}](t, body)
	if len(hist.Items) != 2 || hist.Items[0].Source != "proactive" || hist.Items[1].Source != "web" {
		t.Fatalf("expected 2 sandbox runs (proactive + web), got %+v", hist.Items)
	}
}
