/**
 * 全局搜索（⌘K）里的设置项：每项指向一个页面里的一节（元素 id）。
 * 页面本身由菜单自动列出，不用登记；这里只登记「页面里的某一项设置」，以及搜索时用到的别名。
 * 新增设置分节时：给那一节加 id，在这里加一行，在 i18n 的 searchItems 里写标题。
 */
import type { PageKey } from "./page-meta";

export interface SearchItem {
  /** 也是目标元素的 id 和 searchItems 的文案键。 */
  id: string;
  /** 所在页面；菜单里没有这个页面（没权限）时不显示。account 是固定路由。 */
  page: PageKey | "account";
  keywords: string[];
  permission?: string;
}

export const SEARCH_ITEMS: SearchItem[] = [
  { id: "project-groups", page: "admin-departments", keywords: ["项目组", "跨部门", "project groups"] },
  { id: "review-delegations", page: "admin-departments", keywords: ["限期审核代理", "review delegation"] },
  { id: "default-model", page: "admin-providers", keywords: ["默认模型", "default model"] },
  { id: "model-usage", page: "admin-stats", keywords: ["模型用量", "月报", "model usage", "monthly report"] },
  { id: "role-governance", page: "admin-roles", keywords: ["管理约束", "双人审批", "approvals", "constraints"] },
  { id: "release-mirrors", page: "admin-distribution", permission: "distribution.manage", keywords: ["镜像", "客户端", "mirror", "release"] },
  { id: "package-maintenance", page: "admin-distribution", permission: "upstream.manage", keywords: ["指定版本", "离线包", "offline", "import"] },
  { id: "package-signing", page: "admin-distribution", permission: "registry.manage", keywords: ["签名", "package signing"] },
  { id: "brand-basics", page: "admin-brand", keywords: ["品牌", "访问地址", "域名", "base URL", "名称", "名字", "企业名", "brand", "name"] },
  { id: "brand-logo", page: "admin-brand", keywords: ["logo", "图标", "标志", "上传", "圆形", "icon"] },
  { id: "settings-write-confirm", page: "admin-brand", keywords: ["写操作", "二次确认", "确认链接", "审批", "write confirm", "security"] },
  { id: "settings-connect", page: "admin-brand", keywords: ["接入应用", "终端", "令牌有效期", "刷新令牌", "续期", "签名", "connect", "device token", "refresh token"] },
  { id: "auth-ldap", page: "admin-auth", keywords: ["ldap", "ad", "域账号", "目录", "同步", "登录", "active directory"] },
  { id: "auth-oidc", page: "admin-auth", keywords: ["oidc", "sso", "单点登录", "统一登录", "keycloak", "authing", "azure", "飞书", "钉钉"] },
  { id: "im-channels", page: "admin-im", keywords: ["im", "飞书", "钉钉", "企业微信", "企微", "机器人", "长连接", "stream", "feishu", "dingtalk", "wecom", "bot"] },
  { id: "proactive-tasks", page: "admin-proactive", keywords: ["主动巡检", "定时", "晨报", "个人分身", "proactive", "cron", "webhook", "sentinel", "personal agent"] },
  { id: "account", page: "account", keywords: ["密码", "账号", "个人", "password", "profile"] },
];
