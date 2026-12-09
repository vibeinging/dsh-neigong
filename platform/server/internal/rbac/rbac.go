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
	// 可控功能权限（默认策略 + 多维度授权 + 一级下放）
	CreativeUse = "creative.use"
)

const (
	PermKindAdmin   = "admin"
	PermKindFeature = "feature"

	DefaultPolicyWhitelist = "whitelist"
	DefaultPolicyAllExcept = "all_except"
)

type Permission struct {
	Code        string
	Name        string
	Group       string
	Description string
	// 首次出现时自动授予的角色（按角色 code）。
	DefaultRoles []string
	// 权限分类：""（基础员工能力）、PermKindAdmin（管理后台权限）、PermKindFeature（可控功能权限）
	Kind string
	// 功能权限的默认启用模式（"whitelist" 或 "all_except"，仅 PermKindFeature 使用）
	DefaultMode string
	// 是否允许通过一级权限下放授予（scoped_admin_grants / feature_grants）
	Delegatable bool
}

// Catalog 是代码内置的全部权限点，顺序即展示顺序。
var Catalog = []Permission{
	{Code: PortalView, Name: "使用工作台", Group: "工作台", Description: "在 PC / Web 客户端中使用工作台、微应用、能力中心与企业连接", DefaultRoles: []string{RoleMember}},
	{Code: LLMUse, Name: "调用大模型", Group: "工作台", Description: "通过企业模型网关调用已开放的模型服务", DefaultRoles: []string{RoleMember}},
	{Code: KeysSelf, Name: "管理个人令牌", Group: "工作台", Description: "查看个人额度、管理自己的接入设备与个人凭据", DefaultRoles: []string{RoleMember}},
	{Code: RegistryUse, Name: "安装能力", Group: "工作台", Description: "从企业源安装已授权的插件、技能与微应用", DefaultRoles: []string{RoleMember}},
	{Code: RegistryPublish, Name: "发布能力", Group: "工作台", Description: "将做好的微应用、连接、技能或插件包提交审核、发布到企业能力中心共享", DefaultRoles: []string{RoleMember}, Kind: PermKindFeature, DefaultMode: DefaultPolicyAllExcept, Delegatable: true},

	{Code: CreativeUse, Name: "使用创造模式", Group: "功能权限", Description: "召唤 AI 开发团队（含看屏探针、老系统勘测、扩展开发与个人草稿连接/微应用创建）", Kind: PermKindFeature, DefaultMode: DefaultPolicyWhitelist, Delegatable: true},

	{Code: UsersView, Name: "查看员工", Group: "用户与权限", Description: "查看员工列表、部门成员与额度明细", Kind: PermKindAdmin},
	{Code: UsersManage, Name: "管理员工与部门", Group: "用户与权限", Description: "新建/停用员工、管理邀请码、维护部门层级、成员归属与部门变更", Kind: PermKindAdmin},
	{Code: RolesManage, Name: "管理角色与权限", Group: "用户与权限", Description: "新建和编辑角色、给员工分配全局/部门角色、指定审核人与项目组", Kind: PermKindAdmin},

	{Code: ProvidersManage, Name: "管理模型接入", Group: "大模型", Description: "配置上游模型供应商、密钥与对外模型映射", Kind: PermKindAdmin},
	{Code: QuotasManage, Name: "分配额度", Group: "大模型", Description: "设置员工月度 token 额度、可用模型范围与有效期", Kind: PermKindAdmin},
	{Code: KeysManage, Name: "管理企业令牌与客户端", Group: "大模型", Description: "查看、签发和吊销全员访问令牌与 API 客户端", Kind: PermKindAdmin},
	{Code: TokensDeptManage, Name: "本部门令牌管理", Group: "大模型", Description: "查看、下发和吊销本部门机器人账号的令牌", Kind: PermKindAdmin},

	{Code: DashboardView, Name: "查看总览与用量", Group: "能力与分发", Description: "查看后台总览、模型用量统计与月度报告", Kind: PermKindAdmin},
	{Code: AuditView, Name: "查看审计日志", Group: "能力与分发", Description: "查看登录、账号、组织变更、权限、审核与设置等审计记录", Kind: PermKindAdmin},
	{Code: PluginsManage, Name: "管理应用商城与审核", Group: "能力与分发", Description: "审核应用/技能/插件版本，管理上下架、可见范围与下发方式", Kind: PermKindAdmin},
	{Code: ConnectionsManage, Name: "管理企业连接", Group: "能力与分发", Description: "接入企业 MCP 服务与业务 API，托管凭据、配置工具与角色授权", Kind: PermKindAdmin},
	{Code: RegistryManage, Name: "管理企业插件源", Group: "能力与分发", Description: "维护企业私有源策略、作用域与同步配置", Kind: PermKindAdmin},
	{Code: UpstreamManage, Name: "管理上游同步", Group: "能力与分发", Description: "从上游源在线同步或离线导入能力包", Kind: PermKindAdmin},
	{Code: DistributionManage, Name: "管理客户端分发", Group: "能力与分发", Description: "维护 PC 客户端安装包镜像、推荐版本与自动更新", Kind: PermKindAdmin},
	{Code: SettingsManage, Name: "管理系统设置", Group: "能力与分发", Description: "维护企业品牌信息、登录认证、通讯录同步与全局设置", Kind: PermKindAdmin},
	{Code: FieldsManage, Name: "管理约束与审批", Group: "用户与权限", Description: "管理扩展字段、访问控制规则、管理约束与双人审批", Kind: PermKindAdmin},
}

var catalogByCode = func() map[string]Permission {
	m := make(map[string]Permission, len(Catalog))
	for _, p := range Catalog {
		m[p.Code] = p
	}
	return m
}()

// PermissionByCode 返回内置权限点定义。
func PermissionByCode(code string) (Permission, bool) {
	p, ok := catalogByCode[code]
	return p, ok
}

// ControllableFeatures 返回全部可控功能权限点（Kind == PermKindFeature），按业务心智排序：先造（使用创造模式），再发（发布能力）。
func ControllableFeatures() []Permission {
	codes := []string{CreativeUse, RegistryPublish}
	out := make([]Permission, 0, len(codes))
	for _, c := range codes {
		if p, ok := catalogByCode[c]; ok && p.Kind == PermKindFeature {
			out = append(out, p)
		}
	}
	return out
}

// IsControllableFeature 报告权限点是否为可下放的可控功能权限。
func IsControllableFeature(code string) bool {
	p, ok := catalogByCode[code]
	return ok && p.Kind == PermKindFeature && p.Delegatable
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
type FeatureTrace struct {
	Feature    string `json:"feature"`
	Allowed    bool   `json:"allowed"`
	SourceType string `json:"source_type"` // global_role | user | department | project | policy | denied | super
	Effect     string `json:"effect"`      // allow | deny
	ScopeLabel string `json:"scope_label,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

type Access struct {
	Projects                   []ProjectMembership
	DelegatedReviewDepartments []int64
	Appointments               []Appointment
	// Used only to match audiences. Route authorization uses Has and Perms.
	AccountPermissions map[string]bool
	FeatureTraces      map[string]FeatureTrace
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
