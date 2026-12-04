package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

type AdminChatSession struct {
	ID           int64      `json:"id"`
	UserID       int64      `json:"user_id"`
	Title        string     `json:"title"`
	Model        string     `json:"model"`
	PagePath     string     `json:"page_path"`
	MessageCount int        `json:"message_count"`
	PendingCount int        `json:"pending_count"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
	DeletedAt    *time.Time `json:"deleted_at,omitempty"`
}

// AdminChatSessionAudit 是审计视角下的完整 AI 对话会话概要（含已删除会话的不可篡改留痕）。
type AdminChatSessionAudit struct {
	AdminChatSession
	ActorName        string `json:"actor_name"`
	ActorDisplayName string `json:"actor_display_name"`
	ActorDepartment  string `json:"actor_department"`
	ConfirmCount     int    `json:"confirm_count"`
	ApprovedCount    int    `json:"approved_count"`
	RejectedCount    int    `json:"rejected_count"`
}

type AdminChatAuditFilter struct {
	ActorID int64
	Query   string
	Before  int64
	Limit   int
}

type AdminChatToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type AdminChatMessage struct {
	ID         int64               `json:"id"`
	SessionID  int64               `json:"session_id"`
	Role       string              `json:"role"`
	Content    string              `json:"content"`
	ToolCalls  []AdminChatToolCall `json:"tool_calls,omitempty"`
	ToolCallID string              `json:"tool_call_id,omitempty"`
	ToolName   string              `json:"tool_name,omitempty"`
	IsError    bool                `json:"is_error,omitempty"`
	CreatedAt  time.Time           `json:"created_at"`
}

type AdminChatConfirmation struct {
	ID         string          `json:"id"`
	SessionID  int64           `json:"session_id"`
	UserID     int64           `json:"user_id"`
	ToolCallID string          `json:"tool_call_id,omitempty"`
	ToolName   string          `json:"tool_name"`
	Action     string          `json:"action"`
	Effect     string          `json:"effect"`
	Summary    string          `json:"summary"`
	Preview    string          `json:"preview"`
	ArgsJSON   json.RawMessage `json:"args"`
	ArgsHash   string          `json:"-"`
	Status     string          `json:"status"`
	ResultText string          `json:"result_text,omitempty"`
	CreatedAt  time.Time       `json:"created_at"`
	ExpiresAt  time.Time       `json:"expires_at"`
	DecidedAt  *time.Time      `json:"decided_at,omitempty"`
}

func (s *Store) CreateAdminChatSession(ctx context.Context, userID int64, title, model, pagePath string) (*AdminChatSession, error) {
	var out AdminChatSession
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO admin_chat_sessions (user_id, title, model, page_path)
		VALUES ($1, $2, $3, $4)
		RETURNING id, user_id, title, model, page_path, created_at, updated_at
	`, userID, title, model, pagePath).Scan(
		&out.ID, &out.UserID, &out.Title, &out.Model, &out.PagePath, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Store) ListAdminChatSessions(ctx context.Context, userID int64, limit int) ([]AdminChatSession, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT s.id, s.user_id, s.title, s.model, s.page_path, s.created_at, s.updated_at,
		       (SELECT COUNT(*) FROM admin_chat_messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS message_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'pending' AND c.expires_at > now()) AS pending_count
		FROM admin_chat_sessions s
		WHERE s.user_id = $1 AND s.deleted_at IS NULL
		ORDER BY s.updated_at DESC, s.id DESC
		LIMIT $2
	`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatSession{}
	for rows.Next() {
		var item AdminChatSession
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.Title, &item.Model, &item.PagePath,
			&item.CreatedAt, &item.UpdatedAt, &item.MessageCount, &item.PendingCount,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) GetAdminChatSession(ctx context.Context, userID, sessionID int64) (*AdminChatSession, error) {
	var item AdminChatSession
	err := s.db.QueryRowContext(ctx, `
		SELECT s.id, s.user_id, s.title, s.model, s.page_path, s.created_at, s.updated_at,
		       (SELECT COUNT(*) FROM admin_chat_messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS message_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'pending' AND c.expires_at > now()) AS pending_count
		FROM admin_chat_sessions s
		WHERE s.id = $1 AND s.user_id = $2 AND s.deleted_at IS NULL
	`, sessionID, userID).Scan(
		&item.ID, &item.UserID, &item.Title, &item.Model, &item.PagePath,
		&item.CreatedAt, &item.UpdatedAt, &item.MessageCount, &item.PendingCount,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &item, nil
}

func (s *Store) UpdateAdminChatSession(ctx context.Context, userID, sessionID int64, title, model, pagePath *string) (*AdminChatSession, error) {
	cur, err := s.GetAdminChatSession(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	if title != nil {
		cur.Title = *title
	}
	if model != nil {
		cur.Model = *model
	}
	if pagePath != nil {
		cur.PagePath = *pagePath
	}
	_, err = s.db.ExecContext(ctx, `
		UPDATE admin_chat_sessions
		SET title = $3, model = $4, page_path = $5, updated_at = now()
		WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
	`, sessionID, userID, cur.Title, cur.Model, cur.PagePath)
	if err != nil {
		return nil, err
	}
	return s.GetAdminChatSession(ctx, userID, sessionID)
}

// DeleteAdminChatSession 软归档会话：管理员个人侧栏不可见，但完整对话记录继续永久保留供审计回放。
func (s *Store) DeleteAdminChatSession(ctx context.Context, userID, sessionID int64) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE admin_chat_sessions
		SET deleted_at = now()
		WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
	`, sessionID, userID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// PruneAdminChatSessions 对话记录受审计留痕保护，不再做物理清理。
func (s *Store) PruneAdminChatSessions(_ context.Context, _ int) (int64, error) {
	return 0, nil
}

func (s *Store) AppendAdminChatMessage(ctx context.Context, m *AdminChatMessage) error {
	var calls any
	if len(m.ToolCalls) > 0 {
		b, err := json.Marshal(m.ToolCalls)
		if err != nil {
			return err
		}
		calls = b
	}
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO admin_chat_messages (session_id, role, content, tool_calls, tool_call_id, tool_name, is_error)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		RETURNING id, created_at
	`, m.SessionID, m.Role, m.Content, calls, m.ToolCallID, m.ToolName, m.IsError).Scan(&m.ID, &m.CreatedAt)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `UPDATE admin_chat_sessions SET updated_at = now() WHERE id = $1`, m.SessionID)
	return err
}

func (s *Store) ListAdminChatMessages(ctx context.Context, userID, sessionID int64) ([]AdminChatMessage, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.id, m.session_id, m.role, m.content, m.tool_calls, m.tool_call_id, m.tool_name, m.is_error, m.created_at
		FROM admin_chat_messages m
		JOIN admin_chat_sessions s ON s.id = m.session_id
		WHERE m.session_id = $1 AND s.user_id = $2 AND s.deleted_at IS NULL
		ORDER BY m.id ASC
	`, sessionID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatMessage{}
	for rows.Next() {
		var m AdminChatMessage
		var rawCalls []byte
		if err := rows.Scan(&m.ID, &m.SessionID, &m.Role, &m.Content, &rawCalls, &m.ToolCallID, &m.ToolName, &m.IsError, &m.CreatedAt); err != nil {
			return nil, err
		}
		if len(rawCalls) > 0 {
			_ = json.Unmarshal(rawCalls, &m.ToolCalls)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) CreateAdminChatConfirmation(ctx context.Context, c *AdminChatConfirmation) error {
	if len(c.ArgsJSON) == 0 {
		c.ArgsJSON = json.RawMessage(`{}`)
	}
	return s.db.QueryRowContext(ctx, `
		INSERT INTO admin_chat_confirmations
			(id, session_id, user_id, tool_call_id, tool_name, action, effect, summary, preview, args_json, args_hash, status, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12)
		RETURNING created_at
	`, c.ID, c.SessionID, c.UserID, c.ToolCallID, c.ToolName, c.Action, c.Effect, c.Summary, c.Preview, []byte(c.ArgsJSON), c.ArgsHash, c.ExpiresAt).Scan(&c.CreatedAt)
}

func scanAdminConfirmation(sc interface{ Scan(...any) error }) (*AdminChatConfirmation, error) {
	var c AdminChatConfirmation
	var rawArgs []byte
	var decided sql.NullTime
	if err := sc.Scan(
		&c.ID, &c.SessionID, &c.UserID, &c.ToolCallID, &c.ToolName, &c.Action, &c.Effect,
		&c.Summary, &c.Preview, &rawArgs, &c.ArgsHash, &c.Status, &c.ResultText,
		&c.CreatedAt, &c.ExpiresAt, &decided,
	); err != nil {
		return nil, err
	}
	c.ArgsJSON = json.RawMessage(rawArgs)
	if decided.Valid {
		t := decided.Time
		c.DecidedAt = &t
	}
	if c.Status == "pending" && !c.ExpiresAt.After(time.Now().UTC()) {
		c.Status = "expired"
	}
	return &c, nil
}

const adminConfirmationCols = `id, session_id, user_id, tool_call_id, tool_name, action, effect, summary, preview, args_json, args_hash, status, result_text, created_at, expires_at, decided_at`

func (s *Store) ListAdminChatConfirmations(ctx context.Context, userID, sessionID int64) ([]AdminChatConfirmation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+adminConfirmationCols+`
		FROM admin_chat_confirmations
		WHERE session_id = $1 AND user_id = $2
		ORDER BY created_at ASC, id ASC
	`, sessionID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatConfirmation{}
	for rows.Next() {
		c, err := scanAdminConfirmation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *c)
	}
	return out, rows.Err()
}

func (s *Store) GetAdminChatConfirmation(ctx context.Context, userID int64, id string) (*AdminChatConfirmation, error) {
	c, err := scanAdminConfirmation(s.db.QueryRowContext(ctx, `
		SELECT `+adminConfirmationCols+`
		FROM admin_chat_confirmations
		WHERE id = $1 AND user_id = $2
	`, id, userID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return c, err
}

// ClaimAdminChatConfirmation 原子将一条待确认记录抢占为 executing，防止并发/双击重复执行写操作。
func (s *Store) ClaimAdminChatConfirmation(ctx context.Context, userID int64, id string) (*AdminChatConfirmation, error) {
	c, err := scanAdminConfirmation(s.db.QueryRowContext(ctx, `
		UPDATE admin_chat_confirmations
		SET status = 'executing'
		WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > now()
		RETURNING `+adminConfirmationCols, id, userID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return c, err
}

func (s *Store) FinishAdminChatConfirmation(ctx context.Context, id, status, resultText string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE admin_chat_confirmations
		SET status = $2, result_text = $3, decided_at = now()
		WHERE id = $1
	`, id, status, resultText)
	return err
}

func (s *Store) RejectAdminChatConfirmation(ctx context.Context, userID int64, id, resultText string) (*AdminChatConfirmation, error) {
	c, err := scanAdminConfirmation(s.db.QueryRowContext(ctx, `
		UPDATE admin_chat_confirmations
		SET status = 'rejected', result_text = $3, decided_at = now()
		WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > now()
		RETURNING `+adminConfirmationCols, id, userID, resultText))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return c, err
}

// ListAuditAdminChatSessions 返回全企业管理员的 AI 对话审计列表（含软归档会话，只读不可删）。
func (s *Store) ListAuditAdminChatSessions(ctx context.Context, f AdminChatAuditFilter) ([]AdminChatSessionAudit, error) {
	where := []string{"1 = 1"}
	var args []any
	if f.ActorID > 0 {
		args = append(args, f.ActorID)
		where = append(where, fmt.Sprintf("s.user_id = $%d", len(args)))
	}
	if f.Before > 0 {
		args = append(args, f.Before)
		where = append(where, fmt.Sprintf("s.id < $%d", len(args)))
	}
	if strings.TrimSpace(f.Query) != "" {
		q := "%" + escapeLike(strings.TrimSpace(f.Query)) + "%"
		args = append(args, q)
		p := len(args)
		where = append(where, fmt.Sprintf(`(
			s.title ILIKE $%d OR s.model ILIKE $%d OR COALESCE(u.username, '') ILIKE $%d OR COALESCE(u.display_name, '') ILIKE $%d
			OR EXISTS (SELECT 1 FROM admin_chat_messages mm WHERE mm.session_id = s.id AND mm.content ILIKE $%d)
			OR EXISTS (SELECT 1 FROM admin_chat_confirmations cc WHERE cc.session_id = s.id AND (cc.preview ILIKE $%d OR cc.result_text ILIKE $%d))
		)`, p, p, p, p, p, p, p))
	}
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, `
		SELECT s.id, s.user_id, s.title, s.model, s.page_path, s.created_at, s.updated_at, s.deleted_at,
		       COALESCE(u.username, ''), COALESCE(u.display_name, ''), COALESCE(u.department, ''),
		       (SELECT COUNT(*) FROM admin_chat_messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS message_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'pending' AND c.expires_at > now()) AS pending_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id) AS confirm_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'approved') AS approved_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'rejected') AS rejected_count
		FROM admin_chat_sessions s
		LEFT JOIN users u ON u.id = s.user_id
		WHERE `+strings.Join(where, " AND ")+fmt.Sprintf(`
		ORDER BY s.updated_at DESC, s.id DESC
		LIMIT $%d`, len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatSessionAudit{}
	for rows.Next() {
		var item AdminChatSessionAudit
		var deletedAt sql.NullTime
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.Title, &item.Model, &item.PagePath,
			&item.CreatedAt, &item.UpdatedAt, &deletedAt,
			&item.ActorName, &item.ActorDisplayName, &item.ActorDepartment,
			&item.MessageCount, &item.PendingCount,
			&item.ConfirmCount, &item.ApprovedCount, &item.RejectedCount,
		); err != nil {
			return nil, err
		}
		if deletedAt.Valid {
			t := deletedAt.Time
			item.DeletedAt = &t
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// GetAuditAdminChatSession 按会话 ID 查审计详情（不限本人，包含软归档会话）。
func (s *Store) GetAuditAdminChatSession(ctx context.Context, sessionID int64) (*AdminChatSessionAudit, error) {
	var item AdminChatSessionAudit
	var deletedAt sql.NullTime
	err := s.db.QueryRowContext(ctx, `
		SELECT s.id, s.user_id, s.title, s.model, s.page_path, s.created_at, s.updated_at, s.deleted_at,
		       COALESCE(u.username, ''), COALESCE(u.display_name, ''), COALESCE(u.department, ''),
		       (SELECT COUNT(*) FROM admin_chat_messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS message_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'pending' AND c.expires_at > now()) AS pending_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id) AS confirm_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'approved') AS approved_count,
		       (SELECT COUNT(*) FROM admin_chat_confirmations c WHERE c.session_id = s.id AND c.status = 'rejected') AS rejected_count
		FROM admin_chat_sessions s
		LEFT JOIN users u ON u.id = s.user_id
		WHERE s.id = $1
	`, sessionID).Scan(
		&item.ID, &item.UserID, &item.Title, &item.Model, &item.PagePath,
		&item.CreatedAt, &item.UpdatedAt, &deletedAt,
		&item.ActorName, &item.ActorDisplayName, &item.ActorDepartment,
		&item.MessageCount, &item.PendingCount,
		&item.ConfirmCount, &item.ApprovedCount, &item.RejectedCount,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if deletedAt.Valid {
		t := deletedAt.Time
		item.DeletedAt = &t
	}
	return &item, nil
}

// ListAuditAdminChatMessages 审计回放用：按会话 ID 查全部消息（含软归档会话）。
func (s *Store) ListAuditAdminChatMessages(ctx context.Context, sessionID int64) ([]AdminChatMessage, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, session_id, role, content, tool_calls, tool_call_id, tool_name, is_error, created_at
		FROM admin_chat_messages
		WHERE session_id = $1
		ORDER BY id ASC
	`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatMessage{}
	for rows.Next() {
		var m AdminChatMessage
		var rawCalls []byte
		if err := rows.Scan(&m.ID, &m.SessionID, &m.Role, &m.Content, &rawCalls, &m.ToolCallID, &m.ToolName, &m.IsError, &m.CreatedAt); err != nil {
			return nil, err
		}
		if len(rawCalls) > 0 {
			_ = json.Unmarshal(rawCalls, &m.ToolCalls)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListAuditAdminChatConfirmations 审计回放用：按会话 ID 查全部写操作确认单。
func (s *Store) ListAuditAdminChatConfirmations(ctx context.Context, sessionID int64) ([]AdminChatConfirmation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+adminConfirmationCols+`
		FROM admin_chat_confirmations
		WHERE session_id = $1
		ORDER BY created_at ASC, id ASC
	`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdminChatConfirmation{}
	for rows.Next() {
		c, err := scanAdminConfirmation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *c)
	}
	return out, rows.Err()
}
