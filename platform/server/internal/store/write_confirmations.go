package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"hash/fnv"
	"time"
)

// 写操作的服务端确认（docs/plugins.md §7.5）。

const (
	ConfirmPending  = "pending"
	ConfirmApproved = "approved"
	ConfirmRejected = "rejected"
	ConfirmUsed     = "used"
)

type WriteConfirmation struct {
	ID        int64      `json:"id"`
	UserID    int64      `json:"user_id"`
	AssetID   int64      `json:"asset_id"`
	Tool      string     `json:"tool"`
	ArgsHash  string     `json:"-"`
	Args      string     `json:"args"`
	Status    string     `json:"status"`
	Client    string     `json:"client"`
	CreatedAt time.Time  `json:"created_at"`
	ExpiresAt time.Time  `json:"expires_at"`
	DecidedAt *time.Time `json:"decided_at"`
}

const confirmCols = "id, user_id, asset_id, tool, args_hash, args, status, client, created_at, expires_at, decided_at"

func scanConfirm(row interface{ Scan(...any) error }) (*WriteConfirmation, error) {
	var c WriteConfirmation
	var decided sql.NullTime
	if err := row.Scan(&c.ID, &c.UserID, &c.AssetID, &c.Tool, &c.ArgsHash, &c.Args, &c.Status, &c.Client, &c.CreatedAt, &c.ExpiresAt, &decided); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if decided.Valid {
		t := decided.Time
		c.DecidedAt = &t
	}
	return &c, nil
}

func (s *Store) CreateWriteConfirmation(ctx context.Context, c *WriteConfirmation, tokenHash string, ttl time.Duration) error {
	t := now()
	c.CreatedAt, c.ExpiresAt, c.Status = t, t.Add(ttl), ConfirmPending
	return s.db.QueryRowContext(ctx,
		`INSERT INTO write_confirmations (token_hash, user_id, asset_id, tool, args_hash, args, status, client, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
		tokenHash, c.UserID, c.AssetID, c.Tool, c.ArgsHash, c.Args, c.Status, c.Client, c.CreatedAt, c.ExpiresAt).Scan(&c.ID)
}

func confirmLockKey(userID, assetID int64, tool, argsHash string) int64 {
	h := fnv.New64a()
	_, _ = fmt.Fprintf(h, "write-confirm:%d:%d:%s:%s", userID, assetID, tool, argsHash)
	return int64(h.Sum64())
}

// FindOrCreatePendingWriteConfirmation 在事务级咨询锁下复用或新建待确认记录，防止并发竞态产生重复待确认卡。
func (s *Store) FindOrCreatePendingWriteConfirmation(ctx context.Context, c *WriteConfirmation, tokenHash string, ttl time.Duration) (*WriteConfirmation, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", confirmLockKey(c.UserID, c.AssetID, c.Tool, c.ArgsHash)); err != nil {
		return nil, false, err
	}
	t := now()
	existing, err := scanConfirm(tx.QueryRowContext(ctx,
		"SELECT "+confirmCols+" FROM write_confirmations WHERE user_id = $1 AND asset_id = $2 AND tool = $3 AND args_hash = $4 AND status = $5 AND expires_at > $6 ORDER BY id DESC LIMIT 1",
		c.UserID, c.AssetID, c.Tool, c.ArgsHash, ConfirmPending, t))
	if err == nil {
		return existing, false, tx.Commit()
	}
	if !errors.Is(err, ErrNotFound) {
		return nil, false, err
	}
	c.CreatedAt, c.ExpiresAt, c.Status = t, t.Add(ttl), ConfirmPending
	if err := tx.QueryRowContext(ctx,
		`INSERT INTO write_confirmations (token_hash, user_id, asset_id, tool, args_hash, args, status, client, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
		tokenHash, c.UserID, c.AssetID, c.Tool, c.ArgsHash, c.Args, c.Status, c.Client, c.CreatedAt, c.ExpiresAt).Scan(&c.ID); err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	return c, true, nil
}

func (s *Store) GetWriteConfirmation(ctx context.Context, id int64) (*WriteConfirmation, error) {
	return scanConfirm(s.db.QueryRowContext(ctx, "SELECT "+confirmCols+" FROM write_confirmations WHERE id = $1", id))
}

// FindWriteConfirmation 找这个人对同一个工具、同样参数的一条还没过期的确认（状态是 status 的最新一条）。
func (s *Store) FindWriteConfirmation(ctx context.Context, userID, assetID int64, tool, argsHash, status string) (*WriteConfirmation, error) {
	return scanConfirm(s.db.QueryRowContext(ctx,
		"SELECT "+confirmCols+" FROM write_confirmations WHERE user_id = $1 AND asset_id = $2 AND tool = $3 AND args_hash = $4 AND status = $5 AND expires_at > $6 ORDER BY id DESC LIMIT 1",
		userID, assetID, tool, argsHash, status, now()))
}

// DecideWriteConfirmation 把一条待确认的改成同意或拒绝；同意后在 ttl 内可以执行一次。只有还在等、没过期的才改得动。
func (s *Store) DecideWriteConfirmation(ctx context.Context, id, userID int64, approve bool, ttl time.Duration) (bool, error) {
	status := ConfirmRejected
	if approve {
		status = ConfirmApproved
	}
	t := now()
	res, err := s.db.ExecContext(ctx,
		"UPDATE write_confirmations SET status = $1, decided_at = $2, expires_at = $3 WHERE id = $4 AND user_id = $5 AND status = $6 AND expires_at > $7",
		status, t, t.Add(ttl), id, userID, ConfirmPending, t)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// UseWriteConfirmation 用掉一条已同意的确认。并发的两次调用只有一次能用掉。
func (s *Store) UseWriteConfirmation(ctx context.Context, id int64) (bool, error) {
	res, err := s.db.ExecContext(ctx, "UPDATE write_confirmations SET status = $1 WHERE id = $2 AND status = $3 AND expires_at > $4", ConfirmUsed, id, ConfirmApproved, now())
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// PendingWriteConfirmations 列出这个人还在等确认的。
func (s *Store) PendingWriteConfirmations(ctx context.Context, userID int64) ([]*WriteConfirmation, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+confirmCols+" FROM write_confirmations WHERE user_id = $1 AND status = $2 AND expires_at > $3 ORDER BY id DESC LIMIT 50", userID, ConfirmPending, now())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*WriteConfirmation{}
	for rows.Next() {
		c, err := scanConfirm(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// PurgeWriteConfirmations 删掉过期一天以上的记录（决定本身已经记在审计里）。
func (s *Store) PurgeWriteConfirmations(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM write_confirmations WHERE expires_at < $1", now().Add(-24*time.Hour))
	return err
}
