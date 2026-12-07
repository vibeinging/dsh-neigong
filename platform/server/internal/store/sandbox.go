package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

const (
	SandboxStatusOK      = "ok"
	SandboxStatusError   = "error"
	SandboxStatusTimeout = "timeout"
)

type SandboxArtifactMeta struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	MediaType   string `json:"media_type"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256,omitempty"`
	DownloadURL string `json:"download_url"`
}

type SandboxRun struct {
	ID        int64                 `json:"id"`
	UserID    int64                 `json:"user_id"`
	Source    string                `json:"source"`
	Language  string                `json:"language"`
	Script    string                `json:"script"`
	Status    string                `json:"status"`
	ExitCode  int                   `json:"exit_code"`
	Stdout    string                `json:"stdout"`
	Stderr    string                `json:"stderr"`
	Duration  int                   `json:"duration_ms"`
	Artifacts []SandboxArtifactMeta `json:"artifacts"`
	CreatedAt time.Time             `json:"created_at"`
}

type SandboxArtifact struct {
	ID        string    `json:"id"`
	RunID     int64     `json:"run_id"`
	UserID    int64     `json:"user_id"`
	Filename  string    `json:"filename"`
	MediaType string    `json:"media_type"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256"`
	DiskPath  string    `json:"-"`
	ExpiresAt time.Time `json:"expires_at"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *Store) CreateSandboxRun(ctx context.Context, r *SandboxRun) error {
	r.CreatedAt = now()
	if r.Source == "" {
		r.Source = "web"
	}
	if r.Artifacts == nil {
		r.Artifacts = []SandboxArtifactMeta{}
	}
	artsRaw, _ := json.Marshal(r.Artifacts)
	return s.db.QueryRowContext(ctx, `
		INSERT INTO sandbox_runs (
			user_id, source, language, script, status, exit_code, stdout, stderr, duration_ms, artifacts_json, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
		RETURNING id
	`, r.UserID, r.Source, r.Language, r.Script, r.Status, r.ExitCode, r.Stdout, r.Stderr, r.Duration, string(artsRaw), r.CreatedAt).Scan(&r.ID)
}

func (s *Store) UpdateSandboxRunArtifacts(ctx context.Context, runID int64, arts []SandboxArtifactMeta) error {
	if arts == nil {
		arts = []SandboxArtifactMeta{}
	}
	raw, _ := json.Marshal(arts)
	_, err := s.db.ExecContext(ctx, `UPDATE sandbox_runs SET artifacts_json = $2::jsonb WHERE id = $1`, runID, string(raw))
	return err
}

func (s *Store) ListSandboxRunsByUser(ctx context.Context, userID int64, limit int) ([]*SandboxRun, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, user_id, source, language, script, status, exit_code, stdout, stderr, duration_ms, artifacts_json, created_at
		FROM sandbox_runs
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT $2
	`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*SandboxRun{}
	for rows.Next() {
		var r SandboxRun
		var artsRaw []byte
		if err := rows.Scan(&r.ID, &r.UserID, &r.Source, &r.Language, &r.Script, &r.Status, &r.ExitCode, &r.Stdout, &r.Stderr, &r.Duration, &artsRaw, &r.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(artsRaw, &r.Artifacts); err != nil || r.Artifacts == nil {
			r.Artifacts = []SandboxArtifactMeta{}
		}
		out = append(out, &r)
	}
	return out, rows.Err()
}

func (s *Store) CreateSandboxArtifact(ctx context.Context, a *SandboxArtifact) error {
	a.CreatedAt = now()
	if a.MediaType == "" {
		a.MediaType = "application/octet-stream"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO sandbox_artifacts (
			id, run_id, user_id, filename, media_type, size_bytes, sha256, disk_path, expires_at, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
	`, a.ID, a.RunID, a.UserID, a.Filename, a.MediaType, a.SizeBytes, a.SHA256, a.DiskPath, a.ExpiresAt, a.CreatedAt)
	return err
}

// GetSandboxArtifact returns the artifact strictly owned by userID if not yet expired.
func (s *Store) GetSandboxArtifact(ctx context.Context, userID int64, id string) (*SandboxArtifact, error) {
	var a SandboxArtifact
	err := s.db.QueryRowContext(ctx, `
		SELECT id, run_id, user_id, filename, media_type, size_bytes, sha256, disk_path, expires_at, created_at
		FROM sandbox_artifacts
		WHERE id = $1 AND user_id = $2 AND expires_at > $3
	`, id, userID, now()).Scan(&a.ID, &a.RunID, &a.UserID, &a.Filename, &a.MediaType, &a.SizeBytes, &a.SHA256, &a.DiskPath, &a.ExpiresAt, &a.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}
