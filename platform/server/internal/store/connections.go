package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"
)

// ConnectionTool 是连接下的一个工具。
type ConnectionTool struct {
	AssetID     int64           `json:"asset_id"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
	// OpenAPI 导入的工具才有：调用时用来拼请求
	Operation json.RawMessage `json:"operation,omitempty"`
	ReadOnly  bool            `json:"read_only"`
	Enabled   bool            `json:"enabled"`
	// 额外限定的角色；空表示连接可用范围内的人都能用
	Roles []int64 `json:"roles"`
	// 额外限定的部门（含子部门）；空表示不按部门追加收紧
	DepartmentIDs []int64   `json:"department_ids"`
	UpdatedAt     time.Time `json:"updated_at"`
}

const connToolCols = "asset_id, name, description, input_schema, operation, read_only, enabled, roles, department_ids, updated_at"

func scanConnTool(row interface{ Scan(...any) error }) (*ConnectionTool, error) {
	var t ConnectionTool
	var schema string
	var op, roles, depts sql.NullString
	if err := row.Scan(&t.AssetID, &t.Name, &t.Description, &schema, &op, &t.ReadOnly, &t.Enabled, &roles, &depts, &t.UpdatedAt); err != nil {
		return nil, err
	}
	t.InputSchema = json.RawMessage(schema)
	if op.Valid && op.String != "" {
		t.Operation = json.RawMessage(op.String)
	}
	t.Roles = []int64{}
	if roles.Valid && roles.String != "" {
		_ = json.Unmarshal([]byte(roles.String), &t.Roles)
	}
	t.DepartmentIDs = []int64{}
	if depts.Valid && depts.String != "" {
		_ = json.Unmarshal([]byte(depts.String), &t.DepartmentIDs)
	}
	return &t, nil
}

// ConnectionTools 列出连接的工具；assetIDs 为空表示全部连接。
func (s *Store) ConnectionTools(ctx context.Context, assetIDs ...int64) ([]*ConnectionTool, error) {
	q := "SELECT " + connToolCols + " FROM connection_tools"
	var args []any
	if len(assetIDs) > 0 {
		q += " WHERE asset_id IN (" + placeholders(len(assetIDs), 1) + ")"
		for _, id := range assetIDs {
			args = append(args, id)
		}
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY asset_id, name", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ConnectionTool{}
	for rows.Next() {
		t, err := scanConnTool(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ReplaceConnectionTools 用新发现的工具替换清单。已存在的同名工具保留管理员设置的启用状态与角色限定；
// 新出现的工具按 defaultEnabled 决定是否启用（OpenAPI 的写操作默认关闭）。
func (s *Store) ReplaceConnectionTools(ctx context.Context, assetID int64, tools []*ConnectionTool) error {
	existing, err := s.ConnectionTools(ctx, assetID)
	if err != nil {
		return err
	}
	keep := map[string]*ConnectionTool{}
	for _, t := range existing {
		keep[t.Name] = t
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM connection_tools WHERE asset_id = $1", assetID); err != nil {
		return err
	}
	t0 := now()
	for _, t := range tools {
		if old := keep[t.Name]; old != nil {
			t.Roles = old.Roles
			t.DepartmentIDs = old.DepartmentIDs
			// 原来只读、现在成了写操作的工具不沿用「已启用」：等管理员确认后再打开（docs/plugins.md §9.4）
			if !old.ReadOnly || t.ReadOnly {
				t.Enabled = old.Enabled
			}
		}
		roles, _ := json.Marshal(nonNilIDs(t.Roles))
		depts, _ := json.Marshal(nonNilIDs(t.DepartmentIDs))
		var op any
		if len(t.Operation) > 0 {
			op = string(t.Operation)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO connection_tools (asset_id, name, description, input_schema, operation, read_only, enabled, roles, department_ids, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			assetID, t.Name, t.Description, string(t.InputSchema), op, t.ReadOnly, t.Enabled, string(roles), string(depts), t0); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func nonNilIDs(xs []int64) []int64 {
	if xs == nil {
		return []int64{}
	}
	return xs
}

// SetConnectionTool 修改一个工具的启用状态与角色限定（保留已有部门限定）。
func (s *Store) SetConnectionTool(ctx context.Context, assetID int64, name string, enabled bool, roles []int64) error {
	b, _ := json.Marshal(nonNilIDs(roles))
	res, err := s.db.ExecContext(ctx, "UPDATE connection_tools SET enabled = $1, roles = $2, updated_at = $3 WHERE asset_id = $4 AND name = $5",
		enabled, string(b), now(), assetID, name)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// SetConnectionToolPolicy 同时更新工具的启用状态、角色限定与部门限定。
func (s *Store) SetConnectionToolPolicy(ctx context.Context, assetID int64, name string, enabled bool, roles, departmentIDs []int64) error {
	rb, _ := json.Marshal(nonNilIDs(roles))
	db, _ := json.Marshal(nonNilIDs(departmentIDs))
	res, err := s.db.ExecContext(ctx, "UPDATE connection_tools SET enabled = $1, roles = $2, department_ids = $3, updated_at = $4 WHERE asset_id = $5 AND name = $6",
		enabled, string(rb), string(db), now(), assetID, name)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

type ConnectionCall struct {
	AssetID   int64
	Tool      string
	UserID    int64
	OK        bool
	Error     string
	LatencyMS int
	// 这次调用带的员工身份：空（只有共享凭据）/ ee_jwt / user_secret
	AuthMode string
	// 扩展装的连接：扩展的版本和清单摘要（作者/名字@版本#摘要前 12 位）
	Extension string
	// 这次用的是哪一份命名共享凭据；空是原连接默认的那一份
	SharedName string
}

func (s *Store) RecordConnectionCall(ctx context.Context, c ConnectionCall) error {
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO connection_calls (asset_id, tool, user_id, ok, error, latency_ms, auth_mode, extension, shared_name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
		c.AssetID, c.Tool, c.UserID, c.OK, truncateRunes(c.Error, 512), c.LatencyMS, c.AuthMode, truncateRunes(c.Extension, 160), c.SharedName, now())
	return err
}

// RecentCall 是连接调用日志的一条，管理页展示。
type RecentCall struct {
	Tool       string    `json:"tool"`
	Username   string    `json:"username"`
	OK         bool      `json:"ok"`
	Error      string    `json:"error"`
	LatencyMS  int       `json:"latency_ms"`
	AuthMode   string    `json:"auth_mode,omitempty"`
	Extension  string    `json:"extension,omitempty"`
	SharedName string    `json:"shared_name,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

func (s *Store) RecentConnectionCalls(ctx context.Context, assetID int64, limit int) ([]RecentCall, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT c.tool, COALESCE(u.username, ''), c.ok, c.error, c.latency_ms, c.auth_mode, c.extension, c.shared_name, c.created_at
		FROM connection_calls c LEFT JOIN users u ON u.id = c.user_id
		WHERE c.asset_id = $1 ORDER BY c.id DESC LIMIT $2`, assetID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RecentCall{}
	for rows.Next() {
		var c RecentCall
		if err := rows.Scan(&c.Tool, &c.Username, &c.OK, &c.Error, &c.LatencyMS, &c.AuthMode, &c.Extension, &c.SharedName, &c.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}
