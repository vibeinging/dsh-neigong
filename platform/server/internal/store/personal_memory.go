package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const (
	MemoryKindProfile    = "profile"
	MemoryKindPreference = "preference"
	MemoryKindFact       = "fact"
	MemoryKindRule       = "rule"
)

// ValidMemoryKind checks whether kind is a supported personal memory category.
func ValidMemoryKind(kind string) bool {
	switch kind {
	case MemoryKindProfile, MemoryKindPreference, MemoryKindFact, MemoryKindRule:
		return true
	default:
		return false
	}
}

type PersonalMemory struct {
	ID        int64      `json:"id"`
	UserID    int64      `json:"user_id"`
	Kind      string     `json:"kind"`
	Title     string     `json:"title"`
	Content   string     `json:"content"`
	Source    string     `json:"source"`
	Pinned    bool       `json:"pinned"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
}

type PersonalMemoryPatch struct {
	Kind    *string
	Title   *string
	Content *string
	Pinned  *bool
}

func scanPersonalMemory(row interface{ Scan(...any) error }) (*PersonalMemory, error) {
	var m PersonalMemory
	var exp sql.NullTime
	if err := row.Scan(
		&m.ID, &m.UserID, &m.Kind, &m.Title, &m.Content, &m.Source, &m.Pinned,
		&exp, &m.CreatedAt, &m.UpdatedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if exp.Valid {
		t := exp.Time
		m.ExpiresAt = &t
	}
	return &m, nil
}

const personalMemoryCols = `id, user_id, kind, title, content, source, pinned, expires_at, created_at, updated_at`

// ListPersonalMemories lists active (non-expired) memories belonging solely to userID.
func (s *Store) ListPersonalMemories(ctx context.Context, userID int64, limit int) ([]*PersonalMemory, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+personalMemoryCols+`
		FROM personal_memories
		WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)
		ORDER BY pinned DESC, updated_at DESC, id DESC
		LIMIT $3
	`, userID, now(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*PersonalMemory{}
	for rows.Next() {
		m, err := scanPersonalMemory(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) CountPersonalMemories(ctx context.Context, userID int64) (int, error) {
	var cnt int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM personal_memories
		WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)
	`, userID, now()).Scan(&cnt)
	return cnt, err
}

func (s *Store) CreatePersonalMemory(ctx context.Context, m *PersonalMemory) error {
	t := now()
	if !ValidMemoryKind(m.Kind) {
		m.Kind = MemoryKindFact
	}
	if strings.TrimSpace(m.Source) == "" {
		m.Source = "manual"
	}
	m.CreatedAt = t
	m.UpdatedAt = t
	return s.db.QueryRowContext(ctx, `
		INSERT INTO personal_memories (user_id, kind, title, content, source, pinned, expires_at, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
		RETURNING id
	`, m.UserID, m.Kind, m.Title, m.Content, m.Source, m.Pinned, m.ExpiresAt, t).Scan(&m.ID)
}

func (s *Store) UpdatePersonalMemory(ctx context.Context, userID, id int64, patch PersonalMemoryPatch) (*PersonalMemory, error) {
	cur, err := scanPersonalMemory(s.db.QueryRowContext(ctx, `
		SELECT `+personalMemoryCols+` FROM personal_memories WHERE id = $1 AND user_id = $2
	`, id, userID))
	if err != nil {
		return nil, err
	}
	if patch.Kind != nil && ValidMemoryKind(*patch.Kind) {
		cur.Kind = *patch.Kind
	}
	if patch.Title != nil {
		cur.Title = strings.TrimSpace(*patch.Title)
	}
	if patch.Content != nil {
		cur.Content = strings.TrimSpace(*patch.Content)
	}
	if patch.Pinned != nil {
		cur.Pinned = *patch.Pinned
	}
	cur.UpdatedAt = now()
	_, err = s.db.ExecContext(ctx, `
		UPDATE personal_memories
		SET kind = $3, title = $4, content = $5, pinned = $6, updated_at = $7
		WHERE id = $1 AND user_id = $2
	`, id, userID, cur.Kind, cur.Title, cur.Content, cur.Pinned, cur.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return cur, nil
}

func (s *Store) DeletePersonalMemory(ctx context.Context, userID, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM personal_memories WHERE id = $1 AND user_id = $2`, id, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
