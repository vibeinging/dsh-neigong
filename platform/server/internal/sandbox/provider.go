package sandbox

import (
	"context"
	"errors"
	"strings"
	"time"
)

// ErrDisabled indicates no ephemeral L3 container runtime is configured on this host.
var ErrDisabled = errors.New("ephemeral cloud sandbox runtime is not enabled")

// Info exposes non-sensitive capability metadata about the active L3 sandbox runtime.
type Info struct {
	Name          string   `json:"name"`
	Enabled       bool     `json:"enabled"`
	Image         string   `json:"image,omitempty"`
	Languages     []string `json:"languages"`
	MaxTimeoutSec int      `json:"max_timeout_sec"`
	MemoryMB      int      `json:"memory_mb"`
	AllowNetwork  bool     `json:"allow_network"`
}

// Artifact describes a generated file produced inside an ephemeral sandbox run.
type Artifact struct {
	Name      string `json:"name"`
	MediaType string `json:"media_type,omitempty"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256,omitempty"`
	Data      []byte `json:"-"`
}

// SafeFileName validates a single-segment artifact/input filename without path traversal.
func SafeFileName(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "." || s == ".." || len(s) > 128 {
		return "", false
	}
	if strings.ContainsAny(s, "/\\\x00") || strings.Contains(s, "..") {
		return "", false
	}
	return s, true
}

// ExecRequest defines an isolated L3 script execution (never receives raw upstream secrets).
type ExecRequest struct {
	UserID       int64             `json:"user_id"`
	SessionKey   string            `json:"session_key"`
	Language     string            `json:"language"` // python / bash / node
	Script       string            `json:"script"`
	Inputs       []Artifact        `json:"-"`
	EnvVars      map[string]string `json:"-"`
	Timeout      time.Duration     `json:"timeout"`
	AllowNetwork bool              `json:"allow_network"`
}

// ExecResult contains captured stdout/stderr and output files returned from an L3 sandbox run.
type ExecResult struct {
	ExitCode   int        `json:"exit_code"`
	Stdout     string     `json:"stdout"`
	Stderr     string     `json:"stderr"`
	DurationMs int64      `json:"duration_ms"`
	Artifacts  []Artifact `json:"artifacts,omitempty"`
}

// Provider abstracts L3 on-demand ephemeral container pools (Docker / gVisor / Kata / K8s).
type Provider interface {
	Name() string
	Available(ctx context.Context) bool
	Info(ctx context.Context) Info
	Run(ctx context.Context, req ExecRequest) (*ExecResult, error)
}

// DisabledProvider is the default lightweight SPI stub when running L1 + L2 without cloud containers.
type DisabledProvider struct{}

func (DisabledProvider) Name() string { return "disabled" }

func (DisabledProvider) Available(context.Context) bool { return false }

func (DisabledProvider) Info(context.Context) Info {
	return Info{
		Name:      "disabled",
		Enabled:   false,
		Languages: []string{"python", "node", "bash"},
	}
}

func (DisabledProvider) Run(context.Context, ExecRequest) (*ExecResult, error) {
	return nil, ErrDisabled
}
