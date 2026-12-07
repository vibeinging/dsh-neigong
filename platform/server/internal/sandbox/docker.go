package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxScriptBytes        = 256 << 10 // 256 KB
	maxTotalInputBytes    = 20 << 20  // 20 MB
	maxOutputArtifacts    = 10
	maxSingleArtifactSize = 10 << 20 // 10 MB
	maxStreamCaptureBytes = 64 << 10 // 64 KB
)

// DockerConfig configures the hardened ephemeral Docker container pool.
type DockerConfig struct {
	Binary         string
	Image          string
	MaxConcurrency int
	MemoryMB       int
	CPUs           string
	DefaultTimeout time.Duration
	MaxTimeout     time.Duration
	AllowNetwork   bool
}

func normalizeDockerConfig(cfg DockerConfig) DockerConfig {
	if strings.TrimSpace(cfg.Binary) == "" {
		cfg.Binary = "docker"
	}
	if strings.TrimSpace(cfg.Image) == "" {
		cfg.Image = "python:3.12-slim"
	}
	if cfg.MaxConcurrency <= 0 {
		cfg.MaxConcurrency = 4
	}
	if cfg.MemoryMB <= 0 {
		cfg.MemoryMB = 512
	}
	if strings.TrimSpace(cfg.CPUs) == "" {
		cfg.CPUs = "1.0"
	}
	if cfg.DefaultTimeout <= 0 {
		cfg.DefaultTimeout = 45 * time.Second
	}
	if cfg.MaxTimeout <= 0 {
		cfg.MaxTimeout = 120 * time.Second
	}
	return cfg
}

// DockerProvider runs isolated single-use containers via the host Docker daemon.
type DockerProvider struct {
	cfg DockerConfig
	sem chan struct{}

	availMu   sync.Mutex
	availAt   time.Time
	availBool bool
}

// NewDockerProvider constructs an L3 ephemeral Docker pool provider.
func NewDockerProvider(cfg DockerConfig) *DockerProvider {
	norm := normalizeDockerConfig(cfg)
	return &DockerProvider{
		cfg: norm,
		sem: make(chan struct{}, norm.MaxConcurrency),
	}
}

func (p *DockerProvider) Name() string { return "docker" }

func (p *DockerProvider) Available(ctx context.Context) bool {
	p.availMu.Lock()
	if time.Since(p.availAt) < 15*time.Second && !p.availAt.IsZero() {
		ok := p.availBool
		p.availMu.Unlock()
		return ok
	}
	p.availMu.Unlock()

	checkCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(checkCtx, p.cfg.Binary, "info", "--format", "{{.ServerVersion}}")
	ok := cmd.Run() == nil

	p.availMu.Lock()
	p.availAt = time.Now()
	p.availBool = ok
	p.availMu.Unlock()
	return ok
}

func (p *DockerProvider) Info(ctx context.Context) Info {
	return Info{
		Name:          "docker",
		Enabled:       p.Available(ctx),
		Image:         p.cfg.Image,
		Languages:     []string{"python", "node", "bash"},
		MaxTimeoutSec: int(p.cfg.MaxTimeout.Seconds()),
		MemoryMB:      p.cfg.MemoryMB,
		AllowNetwork:  p.cfg.AllowNetwork,
	}
}

func scriptSpecForLanguage(lang string) (fileName string, cmdArgs []string, ok bool) {
	switch strings.ToLower(strings.TrimSpace(lang)) {
	case "", "python", "py":
		return "_run.py", []string{"python3", "/work/_run.py"}, true
	case "node", "javascript", "js":
		return "_run.mjs", []string{"node", "/work/_run.mjs"}, true
	case "bash", "sh":
		return "_run.sh", []string{"bash", "/work/_run.sh"}, true
	default:
		return "", nil, false
	}
}

func isSecretEnvKey(k string) bool {
	upper := strings.ToUpper(strings.TrimSpace(k))
	if upper == "" || strings.HasPrefix(upper, "DSH_NEIGONG_") {
		return true
	}
	for _, kw := range []string{"SECRET", "PASSWORD", "PASSWD", "TOKEN", "KEY", "CREDENTIAL", "AUTH", "COOKIE"} {
		if strings.Contains(upper, kw) {
			return true
		}
	}
	return false
}

// BuildDockerArgs builds hardened `docker run` arguments without inheriting host environment secrets.
func BuildDockerArgs(cfg DockerConfig, containerName, hostWorkDir string, req ExecRequest) ([]string, error) {
	cfg = normalizeDockerConfig(cfg)
	_, cmdArgs, ok := scriptSpecForLanguage(req.Language)
	if !ok {
		return nil, fmt.Errorf("unsupported sandbox language: %q", req.Language)
	}
	netMode := "none"
	if cfg.AllowNetwork && req.AllowNetwork {
		netMode = "bridge"
	}
	memFlag := fmt.Sprintf("%dm", cfg.MemoryMB)
	args := []string{
		"run",
		"--rm",
		"--name", containerName,
		"--network=" + netMode,
		"--read-only",
		"--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges:true",
		"--pids-limit=64",
		"--memory=" + memFlag,
		"--memory-swap=" + memFlag,
		"--cpus=" + cfg.CPUs,
		"--user=65534:65534",
		"-w", "/work",
		"-v", hostWorkDir + ":/work:rw",
		"-e", "HOME=/tmp",
		"-e", "PYTHONDONTWRITEBYTECODE=1",
		"-e", "MPLCONFIGDIR=/tmp",
		"-e", "SANDBOX_IN_DIR=/work/in",
		"-e", "SANDBOX_OUT_DIR=/work/out",
	}

	keys := make([]string, 0, len(req.EnvVars))
	for k := range req.EnvVars {
		if !isSecretEnvKey(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		args = append(args, "-e", k+"="+req.EnvVars[k])
	}

	args = append(args, cfg.Image)
	args = append(args, cmdArgs...)
	return args, nil
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	remain := l.max - l.buf.Len()
	if remain > 0 {
		if len(p) > remain {
			_, _ = l.buf.Write(p[:remain])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return origLen, nil
}

// CollectOutputArtifacts gathers generated regular files from outDir safely (skipping symlinks & oversized files).
func CollectOutputArtifacts(outDir string) ([]Artifact, error) {
	entries, err := os.ReadDir(outDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []Artifact
	for _, e := range entries {
		if len(out) >= maxOutputArtifacts {
			break
		}
		name, ok := SafeFileName(e.Name())
		if !ok {
			continue
		}
		full := filepath.Join(outDir, name)
		fi, err := os.Lstat(full)
		if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxSingleArtifactSize {
			continue
		}
		data, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		sum := sha256.Sum256(data)
		mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
		if mt == "" {
			mt = "application/octet-stream"
		}
		out = append(out, Artifact{
			Name:      name,
			MediaType: mt,
			SizeBytes: int64(len(data)),
			SHA256:    hex.EncodeToString(sum[:]),
			Data:      data,
		})
	}
	return out, nil
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (p *DockerProvider) Run(ctx context.Context, req ExecRequest) (*ExecResult, error) {
	scriptFile, _, ok := scriptSpecForLanguage(req.Language)
	if !ok {
		return nil, fmt.Errorf("不支持的沙盒语言 %q（仅支持 python / node / bash）", req.Language)
	}
	if strings.TrimSpace(req.Script) == "" {
		return nil, errors.New("脚本内容不能为空")
	}
	if len(req.Script) > maxScriptBytes {
		return nil, fmt.Errorf("脚本大小超出上限（最大 %d KB）", maxScriptBytes>>10)
	}
	var totalIn int64
	for _, in := range req.Inputs {
		if _, valid := SafeFileName(in.Name); !valid {
			return nil, fmt.Errorf("非法输入文件名：%q", in.Name)
		}
		totalIn += int64(len(in.Data))
		if totalIn > maxTotalInputBytes {
			return nil, fmt.Errorf("输入文件总大小超出上限（最大 %d MB）", maxTotalInputBytes>>20)
		}
	}

	select {
	case p.sem <- struct{}{}:
		defer func() { <-p.sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	workDir, err := os.MkdirTemp("", "neigong-sbx-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	inDir := filepath.Join(workDir, "in")
	outDir := filepath.Join(workDir, "out")
	if err := os.MkdirAll(inDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(outDir, 0o777); err != nil {
		return nil, err
	}
	_ = os.Chmod(outDir, 0o777)

	if err := os.WriteFile(filepath.Join(workDir, scriptFile), []byte(req.Script), 0o644); err != nil {
		return nil, err
	}
	for _, in := range req.Inputs {
		safeName, _ := SafeFileName(in.Name)
		if err := os.WriteFile(filepath.Join(inDir, safeName), in.Data, 0o644); err != nil {
			return nil, err
		}
	}

	timeout := req.Timeout
	if timeout <= 0 {
		timeout = p.cfg.DefaultTimeout
	}
	if timeout > p.cfg.MaxTimeout {
		timeout = p.cfg.MaxTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cname := "ng-sbx-" + randomHex(6)
	args, err := BuildDockerArgs(p.cfg, cname, workDir, req)
	if err != nil {
		return nil, err
	}

	start := time.Now()
	cmd := exec.CommandContext(runCtx, p.cfg.Binary, args...)
	stdoutBuf := &limitedBuffer{max: maxStreamCaptureBytes}
	stderrBuf := &limitedBuffer{max: maxStreamCaptureBytes}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	runErr := cmd.Run()
	durMs := time.Since(start).Milliseconds()

	exitCode := 0
	if runErr != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) || errors.Is(runCtx.Err(), context.Canceled) {
			rmCtx, rmCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = exec.CommandContext(rmCtx, p.cfg.Binary, "rm", "-f", cname).Run()
			rmCancel()
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
				if stderrBuf.buf.Len() > 0 {
					_, _ = stderrBuf.Write([]byte("\n"))
				}
				_, _ = stderrBuf.Write([]byte(fmt.Sprintf("sandbox execution timed out after %s", timeout)))
				return &ExecResult{
					ExitCode:   124,
					Stdout:     stdoutBuf.buf.String(),
					Stderr:     stderrBuf.buf.String(),
					DurationMs: durMs,
				}, context.DeadlineExceeded
			}
			return nil, runCtx.Err()
		}
		var ee *exec.ExitError
		if errors.As(runErr, &ee) {
			exitCode = ee.ExitCode()
		} else {
			return nil, runErr
		}
	}

	artifacts, _ := CollectOutputArtifacts(outDir)
	return &ExecResult{
		ExitCode:   exitCode,
		Stdout:     stdoutBuf.buf.String(),
		Stderr:     stderrBuf.buf.String(),
		DurationMs: durMs,
		Artifacts:  artifacts,
	}, nil
}
