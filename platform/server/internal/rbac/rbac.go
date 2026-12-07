// Package rbac 定义代码内置的权限点目录与默认菜单。
//
// 权限点随版本演进：启动时同步进数据库，新出现的权限点自动授予 DefaultRoles 里的角色；
// 后台导航固定，服务端根据当前账号的权限和部门任职返回可见页面。
package rbac

import "time"

// 内置角色。
const (
	RoleSuper  = "admin"
	RoleMember = "member"
)

// 权限点。接口处理函数通过这些常量检查权限。
const (
	PortalView      = "portal.view"
	LLMUse          = "llm.use"
	KeysSelf        = "keys.self"
	RegistryUse     = "registry.use"
	RegistryPublish = "registry.publish"

	UsersView   = "users.view"
	UsersManage = "users.manage"
	RolesManage = "roles.manage"

	ProvidersManage  = "providers.manage"
	QuotasManage     = "quotas.manage"
	KeysManage       = "keys.manage"
	TokensDeptManage = "tokens.dept_manage"

	DashboardView      = "dashboard.view"
	AuditView          = "audit.view"
	PluginsManage      = "plugins.manage"
	ConnectionsManage  = "connections.manage"
	RegistryManage     = "registry.manage"
	UpstreamManage     = "upstream.manage"
	DistributionManage = "distribution.manage"
	SettingsManage     = "settings.manage"

	// 扩展字段和访问规则（docs/access-control.md）
	FieldsManage = "fields.manage"
	// 写扩展、跑开发命令（docs/agent-dev.md §7）
	ExtensionsDevelop = "extensions.develop"
)

type Permission struct {
	Code        string
	Name        string
	Group       string
	Description string
	// 首次出现时自动授予的角色（按角色 code）。
	DefaultRoles []string
}

// Catalog 是代码内置的全部权限点，顺序即展示顺序。
var Catalog = []Permission{
	{PortalView, "使用工作台", "工作台", "在 PC / Web 客户端中使用工作台、微应用、能力中心与企业连接", []string{RoleMember}},
	{LLMUse, "调用大模型", "工作台", "通过企业模型网关调用已开放的模型服务", []string{RoleMember}},
	{KeysSelf, "管理个人令牌", "工作台", "查看个人额度、管理自己的接入设备与个人凭据", []string{RoleMember}},
	{RegistryUse, "安装能力", "工作台", "从企业源安装已授权的插件、技能与微应用", []string{RoleMember}},
	{RegistryPublish, "发布能力", "工作台", "发布技能、提示词、微应用或插件包并提交审核", []string{RoleMember}},

	{UsersView, "查看员工", "用户与权限", "查看员工列表、部门成员与额度明细", nil},
	{UsersManage, "管理员工与部门", "用户与权限", "新建/停用员工、管理邀请码、维护部门层级、成员归属与部门变更", nil},
	{RolesManage, "管理角色与权限", "用户与权限", "新建和编辑角色、给员工分配全局/部门角色、指定审核人与项目组", nil},

	{ProvidersManage, "管理模型接入", "大模型", "配置上游模型供应商、密钥与对外模型映射", nil},
	{QuotasManage, "分配额度", "大模型", "设置员工月度 token 额度、可用模型范围与有效期", nil},
	{KeysManage, "管理企业令牌与客户端", "大模型", "查看、签发和吊销全员访问令牌与 API 客户端", nil},
	{TokensDeptManage, "本部门令牌管理", "大模型", "查看、下发和吊销本部门机器人账号的令牌", nil},

	{DashboardView, "查看总览与用量", "能力与分发", "查看后台总览、模型用量统计与月度报告", nil},
	{AuditView, "查看审计日志", "能力与分发", "查看登录、账号、组织变更、权限、审核与设置等审计记录", nil},
	{PluginsManage, "管理应用商城与审核", "能力与分发", "审核应用/技能/插件版本，管理上下架、可见范围与下发方式", nil},
	{ConnectionsManage, "管理企业连接", "能力与分发", "接入企业 MCP 服务与业务 API，托管凭据、配置工具与角色授权", nil},
	{RegistryManage, "管理企业插件源", "能力与分发", "维护企业私有源策略、作用域与同步配置", nil},
	{UpstreamManage, "管理上游同步", "能力与分发", "从上游源在线同步或离线导入能力包", nil},
	{DistributionManage, "管理客户端分发", "能力与分发", "维护 PC 客户端安装包镜像、推荐版本与自动更新", nil},
	{SettingsManage, "管理系统设置", "能力与分发", "维护企业品牌信息、登录认证、通讯录同步与全局设置", nil},
	{FieldsManage, "管理约束与审批", "用户与权限", "管理扩展字段、访问控制规则、管理约束与双人审批", nil},
	{ExtensionsDevelop, "开发扩展", "能力与分发", "获取扩展开发与老系统黑盒勘测技能及命令行说明（ent-extension-dev、ent-legacy-probe）", nil},
}

// Menu 是默认菜单树的一项。Kind: group / page / link。Hidden 的页面有路由、不在侧边栏显示。
type Menu struct {
	Kind       string
	Title      string
	Path       string
	PageKey    string
	Icon       string
	Permission string
	Hidden     bool
	Children   []Menu
}

// DefaultMenus 定义企业管理后台的固定导航。每个页面沿用其业务接口的授权。
var DefaultMenus = []Menu{
	{Kind: "page", Title: "总览", Path: "/admin", PageKey: "admin-dashboard", Icon: "LayoutDashboard", Permission: DashboardView},
	{Kind: "group", Title: "组织与员工", Children: []Menu{
		{Kind: "page", Title: "员工管理", Path: "/admin/users", PageKey: "admin-users", Icon: "Users", Permission: UsersView},
		{Kind: "page", Title: "部门管理", Path: "/admin/departments", PageKey: "admin-departments", Icon: "Network", Permission: UsersManage},
	}},
	{Kind: "group", Title: "模型", Children: []Menu{
		{Kind: "page", Title: "模型接入", Path: "/admin/providers", PageKey: "admin-providers", Icon: "Bot", Permission: ProvidersManage},
		{Kind: "page", Title: "模型用量", Path: "/admin/stats", PageKey: "admin-stats", Icon: "BarChart3", Permission: DashboardView},
	}},
	{Kind: "group", Title: "应用管理", Children: []Menu{
		{Kind: "page", Title: "应用商城管理", Path: "/admin/apps", PageKey: "admin-plugins", Icon: "Boxes", Permission: PluginsManage},
		{Kind: "page", Title: "应用审核", Path: "/admin/review", PageKey: "admin-review", Icon: "ClipboardCheck", Permission: PluginsManage},
		{Kind: "page", Title: "企业连接", Path: "/admin/connections", PageKey: "dev-connections", Icon: "Cable", Permission: ConnectionsManage},
		{Kind: "page", Title: "主动巡检", Path: "/admin/proactive", PageKey: "admin-proactive", Icon: "Bell", Permission: PluginsManage},
	}},
	{Kind: "page", Title: "审计日志", Path: "/admin/audit", PageKey: "admin-audit", Icon: "ScrollText", Permission: AuditView},
	{Kind: "group", Title: "设置", Children: []Menu{
		{Kind: "page", Title: "企业信息", Path: "/admin/company", PageKey: "admin-brand", Icon: "Palette", Permission: SettingsManage},
		{Kind: "page", Title: "登录与通讯录", Path: "/admin/auth", PageKey: "admin-auth", Icon: "LogIn", Permission: SettingsManage},
		{Kind: "page", Title: "IM 渠道", Path: "/admin/im", PageKey: "admin-im", Icon: "MessageSquare", Permission: SettingsManage},
		{Kind: "page", Title: "角色与权限", Path: "/admin/roles", PageKey: "admin-roles", Icon: "Users", Permission: RolesManage},
		{Kind: "page", Title: "客户端安装与更新", Path: "/admin/distribution", PageKey: "admin-distribution", Icon: "Download", Permission: DistributionManage},
	}},
}

// Access 是一个用户的有效权限。
type ProjectMembership struct {
	ProjectID   int64
	RoleIDs     []int64
	Permissions []string
}
type Access struct {
	Projects                   []ProjectMembership
	DelegatedReviewDepartments []int64
	Appointments               []Appointment
	// Used only to match audiences. Route authorization uses Has and Perms.
	AccountPermissions map[string]bool
	Super              bool
	RoleIDs            []int64
	RoleCodes          []string
	Perms              map[string]bool
}

// Appointment describes a person's authority in a single department.
// RoleIDs and Permissions here are never added to company-wide grants.
type Appointment struct {
	DepartmentID int64      `json:"department_id"`
	IsPrimary    bool       `json:"is_primary"`
	IsLead       bool       `json:"is_lead"`
	CanReview    bool       `json:"can_review"`
	Title        string     `json:"title"`
	RoleIDs      []int64    `json:"role_ids"`
	Permissions  []string   `json:"permissions"`
	AncestorIDs  []int64    `json:"ancestor_ids"`
	StartsAt     *time.Time `json:"starts_at,omitempty"`
	EndsAt       *time.Time `json:"ends_at,omitempty"`
}

// Has 判断是否拥有任一权限点；超级管理员拥有全部。空参数表示只要登录即可。
func (a *Access) Has(codes ...string) bool {
	if a == nil {
		return false
	}
	if a.Super || len(codes) == 0 {
		return true
	}
	for _, c := range codes {
		if a.Perms[c] {
			return true
		}
	}
	return false
}
