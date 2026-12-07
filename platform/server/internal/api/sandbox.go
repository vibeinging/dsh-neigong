package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/sandbox"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	sandboxLLMToolName        = "sandbox_run_code"
	sandboxArtifactTTL        = 24 * time.Hour
	sandboxMaxMultipartBytes  = 22 << 20 // 22 MB total HTTP multipart envelope
	sandboxMaxInputTotalBytes = 20 << 20 // 20 MB total uploaded file content
	auditSandboxRun           = "sandbox.run"
)

func (s *Server) sandboxAvailable(ctx context.Context) bool {
	return s.sandbox != nil && s.sandbox.Available(ctx)
}

func (s *Server) sandboxArtifactsRoot() string {
	base := strings.TrimSpace(s.opts.DataDir)
	if base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "sandbox-artifacts")
}

// runAndPersistSandbox executes code inside the L3 ephemeral sandbox, persists the run log
// and output artifacts strictly scoped to user.ID, and writes an append-only audit entry.
func (s *Server) runAndPersistSandbox(
	ctx context.Context,
	user *store.User,
	source string,
	req sandbox.ExecRequest,
) (*store.SandboxRun, error) {
	if user == nil {
		return nil, errors.New("请先登录")
	}
	if !s.sandboxAvailable(ctx) {
		return nil, sandbox.ErrDisabled
	}
	req.UserID = user.ID
	if strings.TrimSpace(req.Language) == "" {
		req.Language = "python"
	}

	res, runErr := s.sandbox.Run(ctx, req)
	if res == nil && runErr != nil {
		return nil, runErr
	}

	status := store.SandboxStatusOK
	if errors.Is(runErr, context.DeadlineExceeded) {
		status = store.SandboxStatusTimeout
	} else if runErr != nil || res.ExitCode != 0 {
		status = store.SandboxStatusError
	}

	stdout := clipRunes(redactAssistantSecrets(res.Stdout), 16000)
	stderr := clipRunes(redactAssistantSecrets(res.Stderr), 8000)
	if runErr != nil && !errors.Is(runErr, context.DeadlineExceeded) && stderr == "" {
		stderr = clipRunes(redactAssistantSecrets(runErr.Error()), 2000)
	}

	rec := &store.SandboxRun{
		UserID:   user.ID,
		Source:   source,
		Language: strings.ToLower(strings.TrimSpace(req.Language)),
		Script:   clipRunes(redactAssistantSecrets(req.Script), 16000),
		Status:   status,
		ExitCode: res.ExitCode,
		Stdout:   stdout,
		Stderr:   stderr,
		Duration: int(res.DurationMs),
	}
	if err := s.store.CreateSandboxRun(ctx, rec); err != nil {
		return nil, err
	}

	var metas []store.SandboxArtifactMeta
	if len(res.Artifacts) > 0 {
		userDir := filepath.Join(s.sandboxArtifactsRoot(), fmt.Sprintf("%d", user.ID))
		if err := os.MkdirAll(userDir, 0o750); err != nil {
			s.log.Warn("创建用户沙盒产物目录失败", "user_id", user.ID, "err", err)
		} else {
			expiresAt := time.Now().UTC().Add(sandboxArtifactTTL)
			for _, art := range res.Artifacts {
				safeName, ok := sandbox.SafeFileName(art.Name)
				if !ok {
					continue
				}
				artID := "sbx_" + secret.Token()[:16]
				diskPath := filepath.Join(userDir, artID)
				if err := os.WriteFile(diskPath, art.Data, 0o640); err != nil {
					s.log.Warn("保存沙盒产物文件失败", "art_id", artID, "err", err)
					continue
				}
				dbArt := &store.SandboxArtifact{
					ID:        artID,
					RunID:     rec.ID,
					UserID:    user.ID,
					Filename:  safeName,
					MediaType: art.MediaType,
					SizeBytes: art.SizeBytes,
					SHA256:    art.SHA256,
					DiskPath:  diskPath,
					ExpiresAt: expiresAt,
				}
				if err := s.store.CreateSandboxArtifact(ctx, dbArt); err != nil {
					_ = os.Remove(diskPath)
					continue
				}
				metas = append(metas, store.SandboxArtifactMeta{
					ID:          artID,
					Filename:    safeName,
					MediaType:   art.MediaType,
					SizeBytes:   art.SizeBytes,
					SHA256:      art.SHA256,
					DownloadURL: "/api/me/sandbox/artifacts/" + artID,
				})
			}
		}
	}
	if len(metas) > 0 {
		rec.Artifacts = metas
		_ = s.store.UpdateSandboxRunArtifacts(ctx, rec.ID, metas)
	} else {
		rec.Artifacts = []store.SandboxArtifactMeta{}
	}

	s.auditProactive(ctx, user, auditSandboxRun, fmt.Sprintf("sandbox:%s:%d", rec.Language, rec.ID), map[string]any{
		"source":      source,
		"status":      rec.Status,
		"exit_code":   rec.ExitCode,
		"duration_ms": rec.Duration,
		"artifacts":   len(rec.Artifacts),
	})
	return rec, nil
}

// sandboxLLMToolDef returns the OpenAI tool schema for L3 sandbox code execution when available.
func (s *Server) sandboxLLMToolDef(ctx context.Context) map[string]any {
	if !s.sandboxAvailable(ctx) {
		return nil
	}
	return map[string]any{
		"type": "function",
		"function": map[string]any{
			"name":        sandboxLLMToolName,
			"description": "在隔离的 L3 无网云端瞬时容器沙盒中运行 Python / Node / Bash 代码（处理大表格、清洗数据、做数学统计、生成 CSV/图表/Markdown 报告存入 /work/out）。容器内无任何系统密钥和外网权限，生成的文件可返回下载链接给员工。",
			"parameters": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"language": map[string]any{
						"type":        "string",
						"enum":        []string{"python", "node", "bash"},
						"description": "执行语言，推荐 python",
					},
					"script": map[string]any{
						"type":        "string",
						"description": "完整可运行代码；输入文件在 /work/in/，输出报告/图表文件请写入 /work/out/ 目录",
					},
					"input_files": map[string]any{
						"type":                 "object",
						"additionalProperties": map[string]any{"type": "string"},
						"description":          "可选：写入 /work/in/<filename> 的文本数据（如从前置查询取回的 JSON/CSV 文本）",
					},
				},
				"required": []string{"language", "script"},
			},
		},
	}
}

func (s *Server) executeSandboxLLMTool(ctx context.Context, user *store.User, source string, rawArgs json.RawMessage) (string, bool) {
	var args struct {
		Language   string            `json:"language"`
		Script     string            `json:"script"`
		InputFiles map[string]string `json:"input_files"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return "沙盒调用参数 JSON 解析失败：" + err.Error(), true
	}
	var inputs []sandbox.Artifact
	for name, content := range args.InputFiles {
		safeName, ok := sandbox.SafeFileName(name)
		if !ok {
			return fmt.Sprintf("非法输入文件名 %q", name), true
		}
		inputs = append(inputs, sandbox.Artifact{
			Name:      safeName,
			SizeBytes: int64(len(content)),
			Data:      []byte(content),
		})
	}
	run, err := s.runAndPersistSandbox(ctx, user, source, sandbox.ExecRequest{
		Language: args.Language,
		Script:   args.Script,
		Inputs:   inputs,
	})
	if err != nil {
		return "沙盒执行失败：" + err.Error(), true
	}
	resp := map[string]any{
		"ok":          run.Status == store.SandboxStatusOK,
		"status":      run.Status,
		"exit_code":   run.ExitCode,
		"duration_ms": run.Duration,
		"stdout":      run.Stdout,
		"stderr":      run.Stderr,
		"artifacts":   run.Artifacts,
	}
	b, _ := json.Marshal(resp)
	return string(b), run.Status != store.SandboxStatusOK
}

// GET /api/me/sandbox/status
func (s *Server) handleSandboxStatus(w http.ResponseWriter, r *http.Request) {
	if currentUser(r) == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	if s.sandbox == nil {
		writeJSON(w, http.StatusOK, sandbox.DisabledProvider{}.Info(r.Context()))
		return
	}
	writeJSON(w, http.StatusOK, s.sandbox.Info(r.Context()))
}

// GET /api/me/sandbox/runs
func (s *Server) handleListMySandboxRuns(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	runs, err := s.store.ListSandboxRunsByUser(r.Context(), u.ID, 30)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": runs})
}

// POST /api/me/sandbox/run
func (s *Server) handleRunMySandbox(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	if !s.sandboxAvailable(r.Context()) {
		writeErr(w, http.StatusServiceUnavailable, "L3 云端按需瞬时沙盒当前未启用，请联系管理员开启 DSH_NEIGONG_SANDBOX_MODE=docker")
		return
	}

	var (
		language string
		script   string
		inputs   []sandbox.Artifact
	)

	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, sandboxMaxMultipartBytes)
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			writeErr(w, http.StatusBadRequest, "解析上传文件失败或体积超过 20 MB 上限")
			return
		}
		language = r.FormValue("language")
		script = r.FormValue("script")
		if r.MultipartForm != nil && len(r.MultipartForm.File["files"]) > 0 {
			var total int64
			for _, fh := range r.MultipartForm.File["files"] {
				safeName, ok := sandbox.SafeFileName(fh.Filename)
				if !ok {
					writeErr(w, http.StatusBadRequest, fmt.Sprintf("非法文件名：%q", fh.Filename))
					return
				}
				f, err := fh.Open()
				if err != nil {
					writeErr(w, http.StatusBadRequest, "读取上传文件失败")
					return
				}
				data, readErr := io.ReadAll(io.LimitReader(f, sandboxMaxInputTotalBytes+1))
				_ = f.Close()
				if readErr != nil {
					writeErr(w, http.StatusBadRequest, "读取上传文件内容失败")
					return
				}
				total += int64(len(data))
				if total > sandboxMaxInputTotalBytes {
					writeErr(w, http.StatusRequestEntityTooLarge, "上传输入文件总大小超过 20 MB 上限")
					return
				}
				inputs = append(inputs, sandbox.Artifact{
					Name:      safeName,
					SizeBytes: int64(len(data)),
					Data:      data,
				})
			}
		}
	} else {
		var req struct {
			Language   string            `json:"language"`
			Script     string            `json:"script"`
			InputFiles map[string]string `json:"input_files"`
		}
		if !readJSON(w, r, &req) {
			return
		}
		language = req.Language
		script = req.Script
		for name, text := range req.InputFiles {
			safeName, ok := sandbox.SafeFileName(name)
			if !ok {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("非法输入文件名：%q", name))
				return
			}
			inputs = append(inputs, sandbox.Artifact{
				Name:      safeName,
				SizeBytes: int64(len(text)),
				Data:      []byte(text),
			})
		}
	}

	if strings.TrimSpace(script) == "" {
		writeErr(w, http.StatusBadRequest, "请填写要执行的脚本代码")
		return
	}

	rec, err := s.runAndPersistSandbox(r.Context(), u, "web", sandbox.ExecRequest{
		Language: language,
		Script:   script,
		Inputs:   inputs,
	})
	if err != nil {
		if errors.Is(err, sandbox.ErrDisabled) {
			writeErr(w, http.StatusServiceUnavailable, "L3 云端按需瞬时沙盒当前未启用")
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run": rec})
}

// GET /api/me/sandbox/artifacts/{id}
func (s *Server) handleDownloadSandboxArtifact(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少产物 ID")
		return
	}
	art, err := s.store.GetSandboxArtifact(r.Context(), u.ID, id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "沙盒输出文件不存在、已过期或无权访问")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	data, err := os.ReadFile(art.DiskPath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "文件已被清理或不存在")
		return
	}
	mt := art.MediaType
	if mt == "" {
		mt = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mt)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(art.Filename)))
	_, _ = w.Write(data)
}
