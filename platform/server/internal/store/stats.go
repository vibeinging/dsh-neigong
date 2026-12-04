package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// 运营统计。「安装」指插件包（声明了 dsh.bundle 的包）的 tarball 下载；依赖包的下载另计为 downloads。
// 按天分组时用调用方给的时区偏移（分钟，东八区为 480），偏移在 SQL 里是整数常量。

// StatsRange 是统计窗口：From 起（UTC），按 OffsetMin 时区分天。
type StatsRange struct {
	From      time.Time
	OffsetMin int
}

func (r StatsRange) dayExpr(col string) string {
	return fmt.Sprintf("date_trunc('day', %s + make_interval(mins => %d))", col, r.OffsetMin)
}

type DailyStat struct {
	Date            string `json:"date"`
	Installs        int    `json:"installs"`
	InstallUsers    int    `json:"install_users"`
	Downloads       int    `json:"downloads"`
	Calls           int    `json:"calls"`
	CallErrors      int    `json:"call_errors"`
	CallUsers       int    `json:"call_users"`
	Tokens          int64  `json:"tokens"`
	ReasoningTokens int64  `json:"reasoning_tokens"`
	CachedTokens    int64  `json:"cached_tokens"`
}

// Daily 按天汇总安装与模型调用；没有数据的日子不返回，由调用方补零。
func (s *Store) Daily(ctx context.Context, r StatsRange) (map[string]*DailyStat, error) {
	out := map[string]*DailyStat{}
	day := func(t time.Time) *DailyStat {
		k := t.Format("2006-01-02")
		if out[k] == nil {
			out[k] = &DailyStat{Date: k}
		}
		return out[k]
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+r.dayExpr("d.created_at")+` AS day, COUNT(*),
		  COALESCE(SUM(CASE WHEN p.is_plugin = TRUE THEN 1 ELSE 0 END), 0),
		  COUNT(DISTINCT CASE WHEN p.is_plugin = TRUE THEN d.user_id END)
		FROM npm_downloads d LEFT JOIN npm_packages p ON p.name = d.name
		WHERE d.created_at >= $1 GROUP BY day`, r.From)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var t time.Time
		var downloads, installs, users int
		if err := rows.Scan(&t, &downloads, &installs, &users); err != nil {
			rows.Close()
			return nil, err
		}
		d := day(t)
		d.Downloads, d.Installs, d.InstallUsers = downloads, installs, users
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = s.db.QueryContext(ctx, `SELECT `+r.dayExpr("created_at")+` AS day, COUNT(*),
		  COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0),
		  COUNT(DISTINCT user_id), COALESCE(SUM(total_tokens), 0), COALESCE(SUM(reasoning_tokens), 0), COALESCE(SUM(cached_tokens), 0)
		FROM usage_logs WHERE created_at >= $1 GROUP BY day`, r.From)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var t time.Time
		var calls, errs, users int
		var tokens, reasoning, cached int64
		if err := rows.Scan(&t, &calls, &errs, &users, &tokens, &reasoning, &cached); err != nil {
			return nil, err
		}
		d := day(t)
		d.Calls, d.CallErrors, d.CallUsers, d.Tokens = calls, errs, users, tokens
		d.ReasoningTokens, d.CachedTokens = reasoning, cached
	}
	return out, rows.Err()
}

type PluginStat struct {
	Name     string `json:"name"`
	Title    string `json:"title"`
	Origin   string `json:"origin"`
	Installs int    `json:"installs"`
	Users    int    `json:"users"`
}

// TopPlugins 是窗口内安装最多的插件。
func (s *Store) TopPlugins(ctx context.Context, from time.Time, limit int) ([]PluginStat, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT d.name, MAX(p.title), MAX(p.origin), COUNT(*) AS n, COUNT(DISTINCT d.user_id)
		FROM npm_downloads d JOIN npm_packages p ON p.name = d.name
		WHERE d.created_at >= $1 AND p.is_plugin = TRUE
		GROUP BY d.name ORDER BY n DESC, d.name LIMIT $2`, from, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PluginStat{}
	for rows.Next() {
		var p PluginStat
		if err := rows.Scan(&p.Name, &p.Title, &p.Origin, &p.Installs, &p.Users); err != nil {
			return nil, err
		}
		if p.Title == "" {
			p.Title = p.Name
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type ModelStat struct {
	CallErrors int    `json:"call_errors"`
	Model      string `json:"model"`
	Calls      int    `json:"calls"`
	Users      int    `json:"users"`
	Tokens     int64  `json:"tokens"`
}

// ModelUsage 按模型对外名称汇总所选时间范围内的调用。
func (s *Store) ModelUsage(ctx context.Context, from time.Time) ([]ModelStat, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT model, COUNT(*), COUNT(DISTINCT user_id), COALESCE(SUM(total_tokens), 0) AS t, COUNT(*) FILTER (WHERE status_code >= 400)
		FROM usage_logs WHERE created_at >= $1
		GROUP BY model ORDER BY t DESC, model`, from)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ModelStat{}
	for rows.Next() {
		var m ModelStat
		if err := rows.Scan(&m.Model, &m.Calls, &m.Users, &m.Tokens, &m.CallErrors); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

type TokenStat struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	Username    string `json:"username"`
	AccountType string `json:"account_type"`
	Tokens      int64  `json:"tokens"`
}

func (s *Store) TokenStats(ctx context.Context, from time.Time, limit int) ([]TokenStat, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT t.id, t.name, u.username, u.account_type, COALESCE(SUM(l.total_tokens), 0) AS tokens
		FROM usage_logs l JOIN access_tokens t ON t.id = l.token_id JOIN users u ON u.id = t.user_id
		WHERE l.created_at >= $1 GROUP BY t.id, t.name, u.username, u.account_type ORDER BY tokens DESC, t.id LIMIT $2`, from, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TokenStat{}
	for rows.Next() {
		var stat TokenStat
		if err := rows.Scan(&stat.ID, &stat.Name, &stat.Username, &stat.AccountType, &stat.Tokens); err != nil {
			return nil, err
		}
		out = append(out, stat)
	}
	return out, rows.Err()
}

type DepartmentStat struct {
	DepartmentID int64  `json:"department_id"`
	CallErrors   int    `json:"call_errors"`
	Department   string `json:"department"`
	Users        int    `json:"users"`
	ActiveUsers  int    `json:"active_users"`
	Installs     int    `json:"installs"`
	Calls        int    `json:"calls"`
	Tokens       int64  `json:"tokens"`
}

// Departments 按当前主岗和完整部门路径汇总，每人只计一次。
func (s *Store) Departments(ctx context.Context, from time.Time) ([]*DepartmentStat, error) {
	rows, err := s.db.QueryContext(ctx, `WITH RECURSIVE paths AS (
		SELECT id, name::text AS path FROM departments WHERE parent_id IS NULL
		UNION ALL SELECT d.id, p.path || ' / ' || d.name FROM departments d JOIN paths p ON p.id = d.parent_id
	), downloads AS (
		SELECT d.user_id, COUNT(*) FILTER (WHERE p.is_plugin) AS installs
		FROM npm_downloads d LEFT JOIN npm_packages p ON p.name = d.name
		WHERE d.created_at >= $1 GROUP BY d.user_id
	), calls AS (
		SELECT user_id, COUNT(*) AS calls, COUNT(*) FILTER (WHERE status_code >= 400) AS errors,
			SUM(total_tokens) AS tokens FROM usage_logs WHERE created_at >= $1 GROUP BY user_id
	)
	SELECT COALESCE(p.id, 0), COALESCE(p.path, ''), COUNT(*) FILTER (WHERE NOT u.disabled),
		COUNT(*) FILTER (WHERE d.user_id IS NOT NULL OR c.user_id IS NOT NULL),
		COALESCE(SUM(d.installs), 0), COALESCE(SUM(c.calls), 0), COALESCE(SUM(c.errors), 0), COALESCE(SUM(c.tokens), 0)
	FROM users u LEFT JOIN active_department_appointments a ON a.user_id = u.id AND a.is_primary
	LEFT JOIN paths p ON p.id = a.department_id
	LEFT JOIN downloads d ON d.user_id = u.id LEFT JOIN calls c ON c.user_id = u.id
	WHERE NOT u.disabled OR d.user_id IS NOT NULL OR c.user_id IS NOT NULL
	GROUP BY p.id, p.path ORDER BY p.path NULLS LAST, p.id`, from)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []*DepartmentStat{}
	for rows.Next() {
		var d DepartmentStat
		if err := rows.Scan(&d.DepartmentID, &d.Department, &d.Users, &d.ActiveUsers, &d.Installs, &d.Calls, &d.CallErrors, &d.Tokens); err != nil {
			return nil, err
		}
		result = append(result, &d)
	}
	return result, rows.Err()
}

type PlatformStat struct {
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	Users    int    `json:"users"`
	Installs int    `json:"installs"`
}

// Platforms 是窗口内下载过包的终端系统与架构（来自 npm 客户端的 User-Agent）。
// Users 按账号去重；匿名下载只计入 Installs。
func (s *Store) Platforms(ctx context.Context, from time.Time) ([]PlatformStat, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT os, arch, COUNT(DISTINCT user_id) AS u, COUNT(*) AS n
		FROM npm_downloads WHERE created_at >= $1
		GROUP BY os, arch ORDER BY u DESC, n DESC`, from)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PlatformStat{}
	for rows.Next() {
		var p PlatformStat
		if err := rows.Scan(&p.OS, &p.Arch, &p.Users, &p.Installs); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type Totals struct {
	Users       int `json:"users"`
	ActiveUsers int `json:"active_users"`
}

func (s *Store) UserTotals(ctx context.Context, from time.Time) (Totals, error) {
	var t Totals
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM users WHERE disabled = FALSE").Scan(&t.Users); err != nil {
		return t, err
	}
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM (
		  SELECT user_id FROM npm_downloads WHERE created_at >= $1 AND user_id IS NOT NULL
		  UNION SELECT user_id FROM usage_logs WHERE created_at >= $2
		) x`, from, from).Scan(&t.ActiveUsers)
	return t, err
}

type StorageStat struct {
	Origin   string `json:"origin"`
	Versions int    `json:"versions"`
	Bytes    int64  `json:"bytes"`
}

// Storage 按来源（hosted / upstream）统计已存的 tarball。
func (s *Store) Storage(ctx context.Context) ([]StorageStat, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT p.origin, COUNT(*), COALESCE(SUM(v.size), 0)
		FROM npm_versions v JOIN npm_packages p ON p.name = v.name GROUP BY p.origin`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageStat{}
	for rows.Next() {
		var st StorageStat
		if err := rows.Scan(&st.Origin, &st.Versions, &st.Bytes); err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

// ---- 个人视角 ----

type InstalledPlugin struct {
	Name        string    `json:"name"`
	Version     string    `json:"version"`
	InstalledAt time.Time `json:"installed_at"`
}

// UserInstalls 是用户装过的插件，每个插件取最近一次下载的版本。
// 只有下载记录，卸载不会通知服务端，所以这是「装过」而不是「当前已装」。
func (s *Store) UserInstalls(ctx context.Context, userID int64, limit int) ([]InstalledPlugin, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT d.name, d.version, d.created_at FROM npm_downloads d
		JOIN (
		  SELECT x.name, MAX(x.id) AS mid FROM npm_downloads x
		  JOIN npm_packages p ON p.name = x.name AND p.is_plugin = TRUE
		  WHERE x.user_id = $1 GROUP BY x.name
		) m ON m.mid = d.id
		ORDER BY d.created_at DESC LIMIT $2`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []InstalledPlugin{}
	for rows.Next() {
		var p InstalledPlugin
		if err := rows.Scan(&p.Name, &p.Version, &p.InstalledAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type PluginUsers struct {
	Name  string `json:"name"`
	Users int    `json:"users"`
}

// TeamPicks 是同部门同事窗口内装得最多、而这个用户还没装过的插件；department 为空时按全公司算。
func (s *Store) TeamPicks(ctx context.Context, userID int64, department string, from time.Time, limit int) ([]PluginUsers, error) {
	deptCond, args := "", []any{userID, from, userID}
	if department != "" {
		deptCond = fmt.Sprintf(" AND u.department = $%d", len(args)+1)
		args = append(args, department)
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, `SELECT d.name, COUNT(DISTINCT d.user_id) AS n FROM npm_downloads d
		JOIN users u ON u.id = d.user_id
		JOIN npm_packages p ON p.name = d.name AND p.is_plugin = TRUE
		WHERE d.user_id <> $1 AND d.created_at >= $2
		  AND NOT EXISTS (SELECT 1 FROM npm_downloads m WHERE m.user_id = $3 AND m.name = d.name)`+deptCond+fmt.Sprintf(`
		GROUP BY d.name ORDER BY n DESC, d.name LIMIT $%d`, len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PluginUsers{}
	for rows.Next() {
		var p PluginUsers
		if err := rows.Scan(&p.Name, &p.Users); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// PackageUsers 统计这些包被多少位其他同事装过（按账号去重，不含 exclude 本人）。
func (s *Store) PackageUsers(ctx context.Context, names []string, exclude int64) (map[string]int, error) {
	out := map[string]int{}
	if len(names) == 0 {
		return out, nil
	}
	args := []any{exclude}
	for _, n := range names {
		args = append(args, n)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT name, COUNT(DISTINCT user_id) FROM npm_downloads
		WHERE user_id IS NOT NULL AND user_id <> $1 AND name IN (`+placeholders(len(names), 2)+`) GROUP BY name`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n string
		var c sql.NullInt64
		if err := rows.Scan(&n, &c); err != nil {
			return nil, err
		}
		out[n] = int(c.Int64)
	}
	return out, rows.Err()
}

// DistinctPackageUsers 统计装过这些包中任意一个的其他同事人数（不含 exclude 本人）。
func (s *Store) DistinctPackageUsers(ctx context.Context, names []string, exclude int64) (int, error) {
	if len(names) == 0 {
		return 0, nil
	}
	args := []any{exclude}
	for _, n := range names {
		args = append(args, n)
	}
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(DISTINCT user_id) FROM npm_downloads
		WHERE user_id IS NOT NULL AND user_id <> $1 AND name IN (`+placeholders(len(names), 2)+`)`, args...).Scan(&n)
	return n, err
}
