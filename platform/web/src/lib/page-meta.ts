/** 后台页面及业务链接使用的名称和固定路径。 */
export interface PageMeta {
  title: string;
  /** 菜单里没有这个页面时，站内链接回退到这个路由。 */
  defaultPath: string;
  description: string;
}

const META = {
  "admin-dashboard": { title: "总览", defaultPath: "/admin", description: "企业 AI 控制面总览：待办审核、员工活跃、模型调用与审计动态" },
  "admin-users": { title: "员工管理", defaultPath: "/admin/users", description: "账号、邀请、任职、可用模型与月度额度" },
  "admin-departments": { title: "部门管理", defaultPath: "/admin/departments", description: "部门层级、负责人、审核代理与项目组" },
  "admin-providers": { title: "模型接入", defaultPath: "/admin/providers", description: "上游模型服务、企业 key 与默认模型" },
  "admin-stats": { title: "模型用量", defaultPath: "/admin/stats", description: "按部门和模型查看用量、失败数及月报" },
  "admin-plugins": { title: "应用商城管理", defaultPath: "/admin/apps", description: "应用、技能与插件上下架及共享范围" },
  "admin-review": { title: "应用审核", defaultPath: "/admin/review", description: "部门应用、能力资产与共享范围审核队列" },
  "dev-connections": { title: "企业连接", defaultPath: "/admin/connections", description: "接入企业 MCP 服务与 HTTP 接口，托管凭据，配置工具与授权" },
  "admin-proactive": { title: "主动巡检", defaultPath: "/admin/proactive", description: "24×7 主动巡检、个人分身、晨报聚合与写前安全确认" },
  "admin-audit": { title: "审计日志", defaultPath: "/admin/audit", description: "登录、权限、设置、发布与审核等操作记录" },
  "admin-brand": { title: "企业信息", defaultPath: "/admin/company", description: "企业名称、访问地址、标志、安全确认与终端接入策略" },
  "admin-auth": { title: "登录与通讯录", defaultPath: "/admin/auth", description: "本地登录、LDAP / AD 与企业统一登录（OIDC）" },
  "admin-im": { title: "IM 渠道", defaultPath: "/admin/im", description: "开箱即用接入飞书、钉钉、企业微信长连接机器人与员工自绑定" },
  "admin-roles": { title: "角色与权限", defaultPath: "/admin/roles", description: "角色、权限点、管理约束与审批" },
  "admin-distribution": { title: "客户端安装与更新", defaultPath: "/admin/distribution", description: "Agent 客户端分发、镜像、离线包与包签名" },
} satisfies Record<string, PageMeta>;

export type PageKey = keyof typeof META;

/** 按任意字符串取页面信息（菜单里的 page_key 来自数据库，可能不在目录里）。 */
export const PAGE_META: Record<string, PageMeta> = META;
