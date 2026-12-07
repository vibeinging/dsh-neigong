// Package sqlconn implements a strict read-only PostgreSQL connector for adaptive field
// integration when an enterprise legacy system only exposes read-only database views/tables.
package sqlconn

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
)

const (
	DefaultMaxRows    = 200
	HardMaxRows       = 1000
	DefaultTimeoutSec = 15
	HardMaxTimeoutSec = 60
)

var identRe = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

var forbiddenSQLKeywords = map[string]bool{
	"INSERT":              true,
	"UPDATE":              true,
	"DELETE":              true,
	"MERGE":               true,
	"DROP":                true,
	"ALTER":               true,
	"TRUNCATE":            true,
	"CREATE":              true,
	"GRANT":               true,
	"REVOKE":              true,
	"COPY":                true,
	"EXECUTE":             true,
	"EXEC":                true,
	"CALL":                true,
	"DO":                  true,
	"SET":                 true,
	"RESET":               true,
	"LOCK":                true,
	"VACUUM":              true,
	"ANALYZE":             true,
	"CLUSTER":             true,
	"REINDEX":             true,
	"COMMENT":             true,
	"INTO":                true,
	"FOR":                 true,
	"PG_SLEEP":            true,
	"PG_READ_FILE":        true,
	"PG_READ_BINARY_FILE": true,
	"PG_LS_DIR":           true,
	"PG_STAT_FILE":        true,
	"LO_IMPORT":           true,
	"LO_EXPORT":           true,
	"DBLINK":              true,
	"DBLINK_EXEC":         true,
}

type Config struct {
	Dialect        string
	Schema         string
	AllowedTables  []string
	MaxRows        int
	TimeoutSec     int
	RowScopeColumn string
	RowScopeValue  string
}

type ColumnSchema struct {
	Name     string `json:"name"`
	DataType string `json:"data_type"`
	Nullable bool   `json:"nullable"`
}

type TableSchema struct {
	Schema  string         `json:"schema"`
	Name    string         `json:"name"`
	Columns []ColumnSchema `json:"columns"`
}

type SchemaInfo struct {
	Dialect string        `json:"dialect"`
	Schema  string        `json:"schema"`
	Tables  []TableSchema `json:"tables"`
}

type QueryResult struct {
	Columns    []string         `json:"columns"`
	Rows       []map[string]any `json:"rows"`
	RowCount   int              `json:"row_count"`
	Truncated  bool             `json:"truncated"`
	DurationMs int64            `json:"duration_ms"`
}

func ValidateIdentifier(s string) bool {
	return identRe.MatchString(s)
}

func normalizeConfig(cfg Config) (Config, error) {
	if cfg.Dialect == "" {
		cfg.Dialect = "postgres"
	}
	if strings.ToLower(strings.TrimSpace(cfg.Dialect)) != "postgres" {
		return cfg, fmt.Errorf("当前仅支持 postgres 只读连接（收到 %q）", cfg.Dialect)
	}
	cfg.Schema = strings.TrimSpace(cfg.Schema)
	if cfg.Schema == "" {
		cfg.Schema = "public"
	}
	if !ValidateIdentifier(cfg.Schema) {
		return cfg, fmt.Errorf("非法的 schema 名称：%q", cfg.Schema)
	}
	for _, tbl := range cfg.AllowedTables {
		if !ValidateIdentifier(strings.TrimSpace(tbl)) {
			return cfg, fmt.Errorf("非法的表名白名单项：%q", tbl)
		}
	}
	if cfg.RowScopeColumn != "" && !ValidateIdentifier(cfg.RowScopeColumn) {
		return cfg, fmt.Errorf("非法的行级隔离列名：%q", cfg.RowScopeColumn)
	}
	if cfg.MaxRows <= 0 {
		cfg.MaxRows = DefaultMaxRows
	}
	if cfg.MaxRows > HardMaxRows {
		cfg.MaxRows = HardMaxRows
	}
	if cfg.TimeoutSec <= 0 {
		cfg.TimeoutSec = DefaultTimeoutSec
	}
	if cfg.TimeoutSec > HardMaxTimeoutSec {
		cfg.TimeoutSec = HardMaxTimeoutSec
	}
	return cfg, nil
}

// ValidateReadOnlySQL strips comments, rejects stacked queries, dollar-quoting, and mutation keywords,
// and ensures the SQL statement starts strictly with SELECT or WITH. Returns cleaned query without trailing ';'.
func ValidateReadOnlySQL(query string) (string, error) {
	if strings.TrimSpace(query) == "" {
		return "", errors.New("SQL 查询语句不能为空")
	}
	if len(query) > 32<<10 {
		return "", errors.New("SQL 查询语句过长（上限 32 KB）")
	}

	var (
		cleaned        strings.Builder
		tokens         []string
		curTok         strings.Builder
		inSingleQuote  bool
		inDoubleQuote  bool
		semicolonSeen  bool
		nonSpaceAfter  bool
	)

	flushTok := func() {
		if curTok.Len() > 0 {
			tokens = append(tokens, strings.ToUpper(curTok.String()))
			curTok.Reset()
		}
	}

	n := len(query)
	for i := 0; i < n; i++ {
		ch := query[i]
		if ch == '\x00' {
			return "", errors.New("SQL 包含非法空字节")
		}

		if inSingleQuote {
			cleaned.WriteByte(ch)
			if ch == '\'' {
				if i+1 < n && query[i+1] == '\'' {
					cleaned.WriteByte(query[i+1])
					i++
				} else {
					inSingleQuote = false
				}
			}
			continue
		}

		if inDoubleQuote {
			cleaned.WriteByte(ch)
			if ch == '"' {
				if i+1 < n && query[i+1] == '"' {
					cleaned.WriteByte(query[i+1])
					i++
				} else {
					inDoubleQuote = false
				}
			}
			continue
		}

		// Line comment --
		if ch == '-' && i+1 < n && query[i+1] == '-' {
			flushTok()
			for i < n && query[i] != '\n' {
				i++
			}
			cleaned.WriteByte(' ')
			continue
		}

		// Block comment /* ... */
		if ch == '/' && i+1 < n && query[i+1] == '*' {
			flushTok()
			closed := false
			for i += 2; i+1 < n; i++ {
				if query[i] == '*' && query[i+1] == '/' {
					i++
					closed = true
					break
				}
			}
			if !closed {
				return "", errors.New("SQL 块注释未闭合")
			}
			cleaned.WriteByte(' ')
			continue
		}

		if ch == '$' {
			// Disallow dollar-quoted blocks ($tag$...$tag$) outside string literals.
			return "", errors.New("出于安全隔离策略，只读 SQL 不允许使用 $ 符号/美元符块")
		}

		if semicolonSeen && !unicode.IsSpace(rune(ch)) {
			nonSpaceAfter = true
		}

		if ch == '\'' {
			flushTok()
			inSingleQuote = true
			cleaned.WriteByte(ch)
			continue
		}
		if ch == '"' {
			flushTok()
			inDoubleQuote = true
			cleaned.WriteByte(ch)
			continue
		}
		if ch == ';' {
			flushTok()
			if semicolonSeen {
				return "", errors.New("只读 SQL 禁止多语句堆叠（分号分隔）")
			}
			semicolonSeen = true
			continue // omit trailing semicolon in cleaned query
		}

		cleaned.WriteByte(ch)
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' {
			curTok.WriteByte(ch)
		} else {
			flushTok()
		}
	}
	flushTok()

	if inSingleQuote || inDoubleQuote {
		return "", errors.New("SQL 引号未闭合")
	}
	if nonSpaceAfter {
		return "", errors.New("只读 SQL 禁止分号后拼接多条语句")
	}
	if len(tokens) == 0 {
		return "", errors.New("SQL 查询语句为空")
	}
	if tokens[0] != "SELECT" && tokens[0] != "WITH" {
		return "", fmt.Errorf("只读 SQL 仅允许 SELECT / WITH 查询（不允许 %s）", tokens[0])
	}
	for _, tok := range tokens {
		if forbiddenSQLKeywords[tok] {
			return "", fmt.Errorf("只读 SQL 禁止使用关键字：%s", tok)
		}
	}
	return strings.TrimSpace(cleaned.String()), nil
}

func openReadOnlyConn(ctx context.Context, dsn string, timeoutSec int) (*pgx.Conn, error) {
	if strings.TrimSpace(dsn) == "" {
		return nil, errors.New("未配置数据库连接 DSN")
	}
	cCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()
	conn, err := pgx.Connect(cCtx, dsn)
	if err != nil {
		return nil, fmt.Errorf("连接只读数据库失败：%w", err)
	}
	return conn, nil
}

// IntrospectSchema discovers tables and columns inside the configured schema/whitelist under a read-only transaction.
func IntrospectSchema(ctx context.Context, dsn string, rawCfg Config) (*SchemaInfo, error) {
	cfg, err := normalizeConfig(rawCfg)
	if err != nil {
		return nil, err
	}
	conn, err := openReadOnlyConn(ctx, dsn, cfg.TimeoutSec)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(cfg.TimeoutSec)*time.Second)
	defer cancel()
	tx, err := conn.BeginTx(qCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	if _, err := tx.Exec(qCtx, fmt.Sprintf("SET LOCAL statement_timeout = '%dms'", cfg.TimeoutSec*1000)); err != nil {
		return nil, err
	}

	query := `
		SELECT c.table_name, c.column_name, c.data_type, (c.is_nullable = 'YES') AS nullable
		FROM information_schema.columns c
		JOIN information_schema.tables t
		  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
		WHERE c.table_schema = $1
		  AND t.table_type IN ('BASE TABLE', 'VIEW')
	`
	args := []any{cfg.Schema}
	if len(cfg.AllowedTables) > 0 {
		clean := make([]string, 0, len(cfg.AllowedTables))
		for _, t := range cfg.AllowedTables {
			clean = append(clean, strings.TrimSpace(t))
		}
		query += ` AND c.table_name = ANY($2)`
		args = append(args, clean)
	}
	query += ` ORDER BY c.table_name ASC, c.ordinal_position ASC LIMIT 1000`

	rows, err := tx.Query(qCtx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("读取数据库表结构失败：%w", err)
	}
	defer rows.Close()

	byName := map[string]*TableSchema{}
	var order []string
	for rows.Next() {
		var tName, cName, dType string
		var nullable bool
		if err := rows.Scan(&tName, &cName, &dType, &nullable); err != nil {
			return nil, err
		}
		tb := byName[tName]
		if tb == nil {
			tb = &TableSchema{Schema: cfg.Schema, Name: tName}
			byName[tName] = tb
			order = append(order, tName)
		}
		tb.Columns = append(tb.Columns, ColumnSchema{Name: cName, DataType: dType, Nullable: nullable})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.Strings(order)
	tables := make([]TableSchema, 0, len(order))
	for _, name := range order {
		tables = append(tables, *byName[name])
	}
	return &SchemaInfo{
		Dialect: cfg.Dialect,
		Schema:  cfg.Schema,
		Tables:  tables,
	}, nil
}

func normalizeSQLValue(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case time.Time:
		return x.UTC().Format(time.RFC3339)
	case []byte:
		return string(x)
	default:
		return x
	}
}

// ExecuteReadOnlyQuery runs a validated SELECT/WITH query inside a READ ONLY transaction with row caps and optional row-level isolation.
func ExecuteReadOnlyQuery(ctx context.Context, dsn string, rawCfg Config, rawQuery string) (*QueryResult, error) {
	cfg, err := normalizeConfig(rawCfg)
	if err != nil {
		return nil, err
	}
	cleanQuery, err := ValidateReadOnlySQL(rawQuery)
	if err != nil {
		return nil, err
	}
	if cfg.RowScopeColumn != "" && strings.TrimSpace(cfg.RowScopeValue) == "" {
		return nil, fmt.Errorf("已配置行级隔离字段 %q，但当前员工缺少对应归属值，已拒绝查询", cfg.RowScopeColumn)
	}

	conn, err := openReadOnlyConn(ctx, dsn, cfg.TimeoutSec)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(cfg.TimeoutSec)*time.Second)
	defer cancel()
	tx, err := conn.BeginTx(qCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	if _, err := tx.Exec(qCtx, fmt.Sprintf("SET LOCAL statement_timeout = '%dms'", cfg.TimeoutSec*1000)); err != nil {
		return nil, err
	}

	wrapped := fmt.Sprintf("SELECT * FROM (%s) AS _ng_sub LIMIT %d", cleanQuery, cfg.MaxRows+1)
	var args []any
	if cfg.RowScopeColumn != "" {
		wrapped = fmt.Sprintf(`SELECT * FROM (%s) AS _ng_sub WHERE _ng_sub."%s"::text = $1 LIMIT %d`, cleanQuery, cfg.RowScopeColumn, cfg.MaxRows+1)
		args = []any{cfg.RowScopeValue}
	}

	start := time.Now()
	rows, err := tx.Query(qCtx, wrapped, args...)
	if err != nil {
		return nil, fmt.Errorf("只读 SQL 执行失败：%w", err)
	}
	defer rows.Close()

	fds := rows.FieldDescriptions()
	cols := make([]string, len(fds))
	for i, fd := range fds {
		cols[i] = string(fd.Name)
	}

	outRows := make([]map[string]any, 0)
	truncated := false
	for rows.Next() {
		if len(outRows) >= cfg.MaxRows {
			truncated = true
			break
		}
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		rec := make(map[string]any, len(cols))
		for i, col := range cols {
			if i < len(vals) {
				rec[col] = normalizeSQLValue(vals[i])
			}
		}
		outRows = append(outRows, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return &QueryResult{
		Columns:    cols,
		Rows:       outRows,
		RowCount:   len(outRows),
		Truncated:  truncated,
		DurationMs: time.Since(start).Milliseconds(),
	}, nil
}
