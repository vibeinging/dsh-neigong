// Package store 是唯一写 SQL 的地方。只用 PostgreSQL 支持的语法；
// 以后接其它方言时，只需要改这一层。
package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib" // 注册 database/sql 驱动 "pgx"
	"github.com/jackc/pgx/v5/pgconn"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

var ErrNotFound = errors.New("not found")

type Store struct {
	db *sql.DB
	// 超级管理员被关掉了（docs/access-control.md §3.1）：UserAccess 里 Super 永远是 false
	superOff     atomic.Bool
	featureCache featurePolicyCache
}

// SetSuperDisabled 打开或关掉「超级管理员」这个内置角色。
func (s *Store) SetSuperDisabled(off bool) { s.superOff.Store(off) }

// SuperDisabled 报告超级管理员是不是关掉了。
func (s *Store) SuperDisabled() bool { return s.superOff.Load() }

// Open 连接数据库；库不存在时（PG 错误 3D000 invalid_catalog_name）先连
// postgres 库创建，再连目标库，方便本地开发。会话时区统一设为 UTC。
func Open(ctx context.Context, dsn string) (*Store, error) {
	dsn = withUTCTimezone(dsn)
	dbName, err := databaseName(dsn)
	if err != nil {
		return nil, fmt.Errorf("解析 DSN: %w", err)
	}

	db, err := connect(ctx, dsn)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "3D000" && dbName != "" {
		if err := createDatabase(ctx, dsn, dbName); err != nil {
			return nil, err
		}
		db, err = connect(ctx, dsn)
	}
	if err != nil {
		return nil, err
	}
	return &Store{db: db}, nil
}

func connect(ctx context.Context, dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(32)
	db.SetMaxIdleConns(8)
	db.SetConnMaxLifetime(30 * time.Minute)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// withUTCTimezone 给 DSN 追加连接期参数 TimeZone=UTC：libpq 会把不认识的
// 参数当运行时参数随启动包发给服务端，等价于对池里每条连接 SET TIMEZONE TO 'UTC'
//（连接池下逐条连接执行 SET 不可靠，所以走 DSN）。
func withUTCTimezone(dsn string) string {
	if u, err := url.Parse(dsn); err == nil && u.Scheme != "" {
		q := u.Query()
		if q.Get("TimeZone") != "" {
			return dsn
		}
		q.Set("TimeZone", "UTC")
		u.RawQuery = q.Encode()
		return u.String()
	}
	if strings.Contains(dsn, "TimeZone") {
		return dsn
	}
	return dsn + " TimeZone=UTC"
}

// databaseName 从 DSN 里取库名：URL 形式取 path 段，keyword=value 形式取 dbname。
func databaseName(dsn string) (string, error) {
	if u, err := url.Parse(dsn); err == nil && u.Scheme != "" {
		return strings.TrimPrefix(u.Path, "/"), nil
	}
	for _, kv := range strings.Fields(dsn) {
		if v := strings.TrimPrefix(kv, "dbname="); v != kv {
			return strings.Trim(v, `"'`), nil
		}
	}
	return "", nil
}

// adminDSN 把 DSN 的库名换成 postgres，用于建库。
func adminDSN(dsn string) (string, error) {
	if u, err := url.Parse(dsn); err == nil && u.Scheme != "" {
		u.Path = "/postgres"
		return u.String(), nil
	}
	return "", fmt.Errorf("只支持 URL 形式的 DSN（postgres://user:pass@host:port/db）")
}

func createDatabase(ctx context.Context, dsn, dbName string) error {
	if !validDBName(dbName) {
		return fmt.Errorf("非法的库名 %q", dbName)
	}
	admin, err := adminDSN(dsn)
	if err != nil {
		return err
	}
	db, err := connect(ctx, admin)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.ExecContext(ctx, `CREATE DATABASE "`+dbName+`"`)
	var pgErr *pgconn.PgError
	if err != nil && !(errors.As(err, &pgErr) && pgErr.Code == "42P04") { // 42P04: 库已存在（并发创建）
		return fmt.Errorf("创建数据库 %s: %w", dbName, err)
	}
	return nil
}

func validDBName(name string) bool {
	if name == "" {
		return false
	}
	for _, r := range name {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_'
		if !ok {
			return false
		}
	}
	return true
}

func (s *Store) Close() error { return s.db.Close() }

// DB 仅供测试清理使用。
func (s *Store) DB() *sql.DB { return s.db }

// Migrate 按文件名顺序执行未执行过的迁移。每个文件执行完才记版本；
// 中途失败需要人工检查后重跑。
func (s *Store) Migrate(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version    VARCHAR(64)     NOT NULL,
		applied_at TIMESTAMPTZ(3)  NOT NULL,
		PRIMARY KEY (version)
	)`); err != nil {
		return fmt.Errorf("创建 schema_migrations: %w", err)
	}

	applied := map[string]bool{}
	rows, err := s.db.QueryContext(ctx, "SELECT version FROM schema_migrations")
	if err != nil {
		return err
	}
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			rows.Close()
			return err
		}
		applied[v] = true
	}
	rows.Close()

	files, err := fs.Glob(migrationFS, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(files)
	for _, f := range files {
		version := strings.TrimSuffix(strings.TrimPrefix(f, "migrations/"), ".sql")
		if applied[version] {
			continue
		}
		body, err := migrationFS.ReadFile(f)
		if err != nil {
			return err
		}
		for _, stmt := range splitStatements(string(body)) {
			if _, err := s.db.ExecContext(ctx, stmt); err != nil {
				return fmt.Errorf("迁移 %s: %w\n%s", version, err, stmt)
			}
		}
		if _, err := s.db.ExecContext(ctx, "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", version, now()); err != nil {
			return err
		}
	}
	return nil
}

// splitStatements 按行尾分号切分，并保留 PostgreSQL 美元引号（$$ ... $$）内的函数体完整性。
func splitStatements(sqlText string) []string {
	var out []string
	var cur strings.Builder
	inDollar := false
	for _, line := range strings.Split(sqlText, "\n") {
		trimmed := strings.TrimSpace(line)
		if !inDollar && (trimmed == "" || strings.HasPrefix(trimmed, "--")) {
			continue
		}
		if strings.Count(line, "$$")%2 == 1 {
			inDollar = !inDollar
		}
		cur.WriteString(line)
		cur.WriteString("\n")
		if !inDollar && strings.HasSuffix(trimmed, ";") {
			stmt := strings.TrimSuffix(strings.TrimSpace(cur.String()), ";")
			out = append(out, stmt)
			cur.Reset()
		}
	}
	if rest := strings.TrimSpace(cur.String()); rest != "" {
		out = append(out, rest)
	}
	return out
}

func now() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
