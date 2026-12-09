package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

const (
	ReleaseAvailable   = "available"
	ReleaseDownloading = "downloading"
	ReleaseMirrored    = "mirrored"
	ReleaseFailed      = "failed"
	// 被清理或手动删除的版本：保留记录，但自动镜像不再下载它，管理员仍可手动重新下载。
	ReleaseRemoved = "removed"
)

var (
	ErrReleaseRecommended = errors.New("推荐版本不能删除")
	ErrReleaseNotMirrored = errors.New("只能推荐已下载的版本")
)

type AgentRelease struct {
	ID          int64      `json:"id"`
	Target      string     `json:"target"`
	Kind        string     `json:"kind"`
	Version     string     `json:"version"`
	ReleasedAt  time.Time  `json:"released_at"`
	File        string     `json:"file"`
	Size        int64      `json:"size"`
	SHA512      string     `json:"sha512"`
	UpstreamURL string     `json:"upstream_url"`
	State       string     `json:"state"`
	Recommended bool       `json:"recommended"`
	LocalPath   string     `json:"local_path"`
	Error       string     `json:"error"`
	MirroredAt  *time.Time `json:"mirrored_at"`
	CreatedAt   time.Time  `json:"created_at"`
}

const agentReleaseColumns = "id, target, kind, version, released_at, file, size, sha512, upstream_url, state, recommended, local_path, error, mirrored_at, created_at"

func scanAgentRelease(row interface{ Scan(...any) error }) (*AgentRelease, error) {
	var r AgentRelease
	var localPath, releaseErr sql.NullString
	var mirroredAt sql.NullTime
	err := row.Scan(&r.ID, &r.Target, &r.Kind, &r.Version, &r.ReleasedAt, &r.File, &r.Size, &r.SHA512,
		&r.UpstreamURL, &r.State, &r.Recommended, &localPath, &releaseErr, &mirroredAt, &r.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	r.LocalPath, r.Error = localPath.String, releaseErr.String
	if mirroredAt.Valid {
		r.MirroredAt = &mirroredAt.Time
	}
	return &r, nil
}

func nullableReleaseText(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func (s *Store) CreateAgentRelease(ctx context.Context, r *AgentRelease) error {
	r.CreatedAt = now()
	return s.db.QueryRowContext(ctx, `INSERT INTO agent_releases
		(target, kind, version, released_at, file, size, sha512, upstream_url, state, recommended, local_path, error, mirrored_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`, r.Target, r.Kind, r.Version, r.ReleasedAt, r.File, r.Size,
		r.SHA512, r.UpstreamURL, r.State, r.Recommended, nullableReleaseText(r.LocalPath), nullableReleaseText(r.Error), r.MirroredAt, r.CreatedAt).Scan(&r.ID)
}

func (s *Store) AgentReleaseByID(ctx context.Context, id int64) (*AgentRelease, error) {
	return scanAgentRelease(s.db.QueryRowContext(ctx, "SELECT "+agentReleaseColumns+" FROM agent_releases WHERE id = $1", id))
}

func (s *Store) AgentReleaseByVersion(ctx context.Context, target, kind, version string) (*AgentRelease, error) {
	return scanAgentRelease(s.db.QueryRowContext(ctx,
		"SELECT "+agentReleaseColumns+" FROM agent_releases WHERE target = $1 AND kind = $2 AND version = $3", target, kind, version))
}

func (s *Store) ListAgentReleases(ctx context.Context, target string) ([]*AgentRelease, error) {
	q := "SELECT " + agentReleaseColumns + " FROM agent_releases"
	var args []any
	if target != "" {
		q += " WHERE target = $1"
		args = append(args, target)
	}
	q += " ORDER BY recommended DESC, released_at DESC, id DESC"
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*AgentRelease
	for rows.Next() {
		r, err := scanAgentRelease(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) UpdateAgentReleaseState(ctx context.Context, id int64, state, localPath, message string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET state = $1, local_path = $2, error = $3,
		mirrored_at = CASE WHEN $4 = 'mirrored' THEN $5::timestamptz ELSE NULL END WHERE id = $6`,
		state, nullableReleaseText(localPath), nullableReleaseText(message), state, now(), id)
	return err
}

func (s *Store) UpdateAgentReleaseMetadata(ctx context.Context, r *AgentRelease) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET released_at = $1, file = $2, size = $3, sha512 = $4, upstream_url = $5
		WHERE id = $6 AND state IN ('available', 'failed', 'removed')`, r.ReleasedAt, r.File, r.Size, r.SHA512, r.UpstreamURL, r.ID)
	return err
}

func (s *Store) UpdateImportedAgentReleaseMetadata(ctx context.Context, r *AgentRelease) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET released_at = $1, file = $2, upstream_url = '', error = NULL
		WHERE id = $3`, r.ReleasedAt, r.File, r.ID)
	return err
}

func (s *Store) RestoreAgentReleaseState(ctx context.Context, old *AgentRelease) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET state = $1, local_path = $2, error = $3, mirrored_at = $4
		WHERE id = $5`, old.State, nullableReleaseText(old.LocalPath), nullableReleaseText(old.Error), old.MirroredAt, old.ID)
	return err
}

func (s *Store) FinishAgentRelease(ctx context.Context, id, size int64, sha512, localPath string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET state = 'mirrored', size = $1, sha512 = $2, local_path = $3, error = NULL, mirrored_at = $4 WHERE id = $5`,
		size, sha512, localPath, now(), id)
	return err
}

func (s *Store) SetAgentReleaseRecommended(ctx context.Context, id int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var target, state string
	err = tx.QueryRowContext(ctx, "SELECT target, state FROM agent_releases WHERE id = $1 FOR UPDATE", id).Scan(&target, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if state != ReleaseMirrored {
		return ErrReleaseNotMirrored
	}
	if _, err := tx.ExecContext(ctx, "UPDATE agent_releases SET recommended = FALSE WHERE target = $1", target); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE agent_releases SET recommended = TRUE WHERE id = $1", id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ResetAgentRelease(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET state = 'removed', local_path = NULL, error = NULL, mirrored_at = NULL
		WHERE id = $1 AND recommended = FALSE`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrReleaseRecommended
	}
	return nil
}

func (s *Store) RecoverAgentReleases(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `UPDATE agent_releases SET state = 'available', local_path = NULL, error = NULL, mirrored_at = NULL WHERE state = 'downloading'`)
	return err
}
