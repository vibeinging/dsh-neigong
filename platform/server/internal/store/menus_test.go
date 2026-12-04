package store

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

// 0012 之前的默认菜单（「工作台」一组装着员工页面）。
var menusBefore0012 = []rbac.Menu{
	{Kind: "group", Title: "工作台", Children: []rbac.Menu{
		{Kind: "page", Title: "我的工作台", Path: "/workbench", PageKey: "workbench", Permission: rbac.PortalView},
		{Kind: "page", Title: "微应用", Path: "/apps", PageKey: "apps", Permission: rbac.PortalView},
		{Kind: "page", Title: "能力中心", Path: "/hub", PageKey: "market", Permission: rbac.PortalView},
		{Kind: "page", Title: "下载 Agent 端", Path: "/agent-download", PageKey: "agent-download", Permission: rbac.PortalView},
		{Kind: "page", Title: "接入指南", Path: "/setup", PageKey: "setup", Permission: rbac.PortalView},
		{Kind: "page", Title: "分享能力", Path: "/publish", PageKey: "publish", Permission: rbac.PortalView},
		{Kind: "page", Title: "我的令牌", Path: "/tokens", PageKey: "my-keys", Permission: rbac.KeysSelf},
	}},
	{Kind: "group", Title: "管理", Children: []rbac.Menu{
		{Kind: "page", Title: "总览", Path: "/admin", PageKey: "admin-dashboard", Permission: rbac.DashboardView},
	}},
}

// 已有部署升级到 0012：还是默认值的菜单按「用 / 造 / 接入」重排，管理员改过的不动。
func TestMigrateMenusToBuild(t *testing.T) {
	ctx := context.Background()
	for _, renamed := range []bool{false, true} {
		st := openTokenTestStore(t)
		if err := st.ResetMenus(ctx, menusBefore0012); err != nil {
			t.Fatal(err)
		}
		if renamed {
			if _, err := st.DB().ExecContext(ctx, "UPDATE menus SET title = '应用广场' WHERE page_key = 'apps'"); err != nil {
				t.Fatal(err)
			}
		}
		// 退回到 0012 之前，再迁移一次
		for _, q := range []string{
			"ALTER TABLE assets DROP COLUMN pending_scope",
			"ALTER TABLE assets DROP COLUMN scope_requested_at",
			"ALTER TABLE assets DROP COLUMN scope_note",
			"DELETE FROM schema_migrations WHERE version = '0012_build'",
		} {
			if _, err := st.DB().ExecContext(ctx, q); err != nil {
				t.Fatal(err)
			}
		}
		if err := st.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
		ms, err := st.ListMenus(ctx)
		if err != nil {
			t.Fatal(err)
		}
		byID := map[int64]*Menu{}
		byKey := map[string]*Menu{}
		var groups []string
		for _, m := range ms {
			byID[m.ID] = m
			if m.Kind == "group" {
				groups = append(groups, m.Title)
			} else {
				byKey[m.PageKey] = m
			}
		}
		if !slices.Equal(groups, []string{"用", "造", "接入", "管理"}) {
			t.Fatalf("分组：%v", groups)
		}
		parent := func(key string) string {
			m := byKey[key]
			if m == nil || m.ParentID == nil {
				return ""
			}
			return byID[*m.ParentID].Title
		}
		if byKey["market"] != nil {
			t.Fatal("默认的「能力中心」应去掉")
		}
		for key, want := range map[string]string{"apps": "用", "workbench": "用", "app-new": "造", "build": "造", "templates": "造", "publish": "造", "agent-download": "接入", "setup": "接入", "my-keys": "接入"} {
			if got := parent(key); got != want {
				t.Fatalf("%s 应在「%s」里，实际「%s」", key, want, got)
			}
		}
		if byKey["publish"].Visible || byKey["publish"].Title != "分享插件" {
			t.Fatalf("上传插件的页面应隐藏：%+v", byKey["publish"])
		}
		if renamed {
			if byKey["apps"].Title != "应用广场" {
				t.Fatalf("管理员改过的标题不应覆盖：%+v", byKey["apps"])
			}
		} else if byKey["apps"].Title != "企业应用" {
			t.Fatalf("默认标题应更新：%+v", byKey["apps"])
		}
		if byKey["apps"].Sort >= byKey["workbench"].Sort {
			t.Fatal("企业应用应排在我的工作台前面（默认首页）")
		}
	}
}

// 0019 之前的默认管理菜单：「账号与模型」「管理」两组。
var menusBefore0019 = []rbac.Menu{
	{Kind: "group", Title: "用", Children: []rbac.Menu{
		{Kind: "page", Title: "企业应用", Path: "/apps", PageKey: "apps", Permission: rbac.PortalView},
	}},
	{Kind: "group", Title: "账号与模型", Children: []rbac.Menu{
		{Kind: "page", Title: "用户", Path: "/admin/users", PageKey: "admin-users", Permission: rbac.UsersView},
		{Kind: "page", Title: "角色与权限", Path: "/admin/roles", PageKey: "admin-roles", Permission: rbac.RolesManage},
		{Kind: "page", Title: "菜单与页面", Path: "/admin/menus", PageKey: "admin-menus", Permission: "menus.manage"},
		{Kind: "page", Title: "模型接入", Path: "/admin/providers", PageKey: "admin-providers", Permission: rbac.ProvidersManage},
		{Kind: "page", Title: "额度分配", Path: "/admin/quotas", PageKey: "admin-quotas", Permission: rbac.QuotasManage},
		{Kind: "page", Title: "令牌管理", Path: "/admin/tokens", PageKey: "admin-keys", Permission: rbac.KeysManage},
	}},
	{Kind: "group", Title: "管理", Children: []rbac.Menu{
		{Kind: "page", Title: "总览", Path: "/admin", PageKey: "admin-dashboard", Permission: rbac.DashboardView},
		{Kind: "page", Title: "运营数据", Path: "/admin/stats", PageKey: "admin-stats", Permission: rbac.DashboardView},
		{Kind: "page", Title: "审计日志", Path: "/admin/audit", PageKey: "admin-audit", Permission: rbac.AuditView},
		{Kind: "page", Title: "能力管理", Path: "/admin/plugins", PageKey: "admin-plugins", Permission: rbac.PluginsManage},
		{Kind: "page", Title: "企业连接", Path: "/admin/connections", PageKey: "admin-connections", Permission: rbac.ConnectionsManage},
		{Kind: "page", Title: "待审核", Path: "/admin/review", PageKey: "admin-review", Permission: rbac.PluginsManage},
		{Kind: "page", Title: "npm 源", Path: "/admin/registry", PageKey: "admin-registry", Permission: rbac.RegistryManage},
		{Kind: "page", Title: "上游预载", Path: "/admin/upstream", PageKey: "admin-upstream", Permission: rbac.UpstreamManage},
		{Kind: "page", Title: "Agent 分发", Path: "/admin/distribution", PageKey: "admin-distribution", Permission: rbac.DistributionManage},
		{Kind: "page", Title: "系统设置", Path: "/admin/settings", PageKey: "admin-settings", Permission: rbac.SettingsManage},
	}},
}

// 已有部署升级到 0019：管理菜单拆成六组，新增「品牌与外观」「登录方式」；管理员改过的项不动。
func TestMigrateMenusAdminNav(t *testing.T) {
	ctx := context.Background()
	for _, renamed := range []bool{false, true} {
		st := openTokenTestStore(t)
		if err := st.ResetMenus(ctx, menusBefore0019); err != nil {
			t.Fatal(err)
		}
		if renamed {
			if _, err := st.DB().ExecContext(ctx, "UPDATE menus SET title = '模型供应商' WHERE page_key = 'admin-providers'"); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := st.DB().ExecContext(ctx, "DELETE FROM schema_migrations WHERE version = '0019_admin_nav'"); err != nil {
			t.Fatal(err)
		}
		if err := st.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
		ms, err := st.ListMenus(ctx)
		if err != nil {
			t.Fatal(err)
		}
		byID := map[int64]*Menu{}
		byKey := map[string]*Menu{}
		var groups []*Menu
		for _, m := range ms {
			byID[m.ID] = m
			if m.Kind == "group" {
				groups = append(groups, m)
			} else {
				byKey[m.PageKey] = m
			}
		}
		slices.SortFunc(groups, func(a, b *Menu) int { return a.Sort - b.Sort })
		var titles []string
		for _, g := range groups {
			titles = append(titles, g.Title)
		}
		if !slices.Equal(titles, []string{"用", "运营", "账号与权限", "模型与额度", "能力与连接", "分发与源", "系统"}) {
			t.Fatalf("分组：%v", titles)
		}
		parent := func(key string) string {
			m := byKey[key]
			if m == nil || m.ParentID == nil {
				return ""
			}
			return byID[*m.ParentID].Title
		}
		want := map[string]string{
			"admin-dashboard": "运营", "admin-stats": "运营", "admin-audit": "运营",
			"admin-users": "账号与权限", "admin-roles": "账号与权限", "admin-menus": "账号与权限",
			"admin-providers": "模型与额度", "admin-quotas": "模型与额度", "admin-keys": "模型与额度",
			"admin-plugins": "能力与连接", "admin-review": "能力与连接", "admin-connections": "能力与连接",
			"admin-distribution": "分发与源", "admin-registry": "分发与源", "admin-upstream": "分发与源",
			"admin-settings": "系统", "admin-brand": "系统", "admin-auth": "系统",
		}
		if renamed {
			want["admin-providers"] = "账号与权限"
		}
		for key, g := range want {
			if got := parent(key); got != g {
				t.Fatalf("%s 应在「%s」里，实际「%s」", key, g, got)
			}
		}
		if b := byKey["admin-brand"]; b.Path != "/admin/brand" || b.Permission != rbac.SettingsManage || b.Sort >= byKey["admin-settings"].Sort {
			t.Fatalf("品牌与外观：%+v", b)
		}
		// 再跑一次不会重复插入
		if _, err := st.DB().ExecContext(ctx, "DELETE FROM schema_migrations WHERE version = '0019_admin_nav'"); err != nil {
			t.Fatal(err)
		}
		if err := st.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
		again, _ := st.ListMenus(ctx)
		if len(again) != len(ms) {
			t.Fatalf("重复迁移后菜单数 %d → %d", len(ms), len(again))
		}
	}
}

// 全新部署的默认菜单与迁移后的结构一致：管理页面都在管理分组里，用户页面都不在。
func TestDefaultMenusAdminGroups(t *testing.T) {
	for _, g := range rbac.DefaultMenus {
		admin := 0
		for _, c := range g.Children {
			if strings.HasPrefix(c.Path, "/admin") {
				admin++
			}
		}
		if admin != 0 && admin != len(g.Children) {
			t.Fatalf("分组「%s」混了管理页面和员工页面", g.Title)
		}
	}
}

// 0035 之前的形态：连接管理在管理后台的「能力与连接」组里，员工侧已有「造」组。
var menusBefore0035 = []rbac.Menu{
	{Kind: "group", Title: "用", Children: []rbac.Menu{
		{Kind: "page", Title: "企业应用", Path: "/apps", PageKey: "apps", Permission: rbac.PortalView},
	}},
	{Kind: "group", Title: "造", Children: []rbac.Menu{
		{Kind: "page", Title: "我的应用", Path: "/build", PageKey: "build", Permission: rbac.PortalView},
	}},
	{Kind: "group", Title: "能力与连接", Children: []rbac.Menu{
		{Kind: "page", Title: "能力管理", Path: "/admin/plugins", PageKey: "admin-plugins", Permission: rbac.PluginsManage},
		{Kind: "page", Title: "连接管理", Path: "/admin/connections", PageKey: "admin-connections", Permission: rbac.ConnectionsManage},
	}},
}

// 已有部署升级到 0035：连接管理挪进「造」并改为开发者页面键；管理组更名「能力与审核」；改过路径的行不动；幂等。
func TestMigrateDevConnectionsMenu(t *testing.T) {
	ctx := context.Background()
	st := openTokenTestStore(t)
	if err := st.ResetMenus(ctx, menusBefore0035); err != nil {
		t.Fatal(err)
	}
	// 管理员把另一个同键页面挪去了自定义路径：升级不应碰它
	if _, err := st.DB().ExecContext(ctx,
		"INSERT INTO menus (parent_id, kind, title, path, page_key, icon, permission, sort, visible, created_at, updated_at) "+
			"SELECT id, 'page', '自定义入口', '/custom/conn', 'admin-connections', '', '', 0, TRUE, now(), now() "+
			"FROM menus WHERE kind = 'group' AND title = '能力与连接'"); err != nil {
		t.Fatal(err)
	}
	rerun := func() {
		t.Helper()
		if _, err := st.DB().ExecContext(ctx, "DELETE FROM schema_migrations WHERE version = '0035_dev_connections_menu'"); err != nil {
			t.Fatal(err)
		}
		if err := st.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
	}
	rerun()
	ms, err := st.ListMenus(ctx)
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[string][]*Menu{}
	byTitle := map[string]*Menu{}
	for _, m := range ms {
		if m.Kind == "page" {
			byKey[m.PageKey] = append(byKey[m.PageKey], m)
		}
		if m.Kind == "group" {
			byTitle[m.Title] = m
		}
	}
	moved := byKey["dev-connections"]
	if len(moved) != 1 || moved[0].Path != "/build/connections" {
		t.Fatalf("连接管理应挪到 /build/connections：%+v", moved)
	}
	if g := byTitle["造"]; g == nil || moved[0].ParentID == nil || *moved[0].ParentID != g.ID {
		t.Fatal("连接管理应在「造」组里")
	}
	if byTitle["能力与审核"] == nil || byTitle["能力与连接"] != nil {
		t.Fatal("管理组应更名「能力与审核」")
	}
	if custom := byKey["admin-connections"]; len(custom) != 1 || custom[0].Path != "/custom/conn" || custom[0].Title != "自定义入口" {
		t.Fatalf("自定义路径的行不应被改动：%+v", custom)
	}
	rerun() // 幂等：不再命中，也不重复
	if again, err := st.ListMenus(ctx); err != nil {
		t.Fatal(err)
	} else if len(again) != len(ms) {
		t.Fatalf("重复执行后菜单数量变了：%d -> %d", len(ms), len(again))
	}
}
