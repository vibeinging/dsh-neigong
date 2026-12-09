/** 插件在私有市场里的来源：从上游（dshfind / npm）预载，或企业员工内部发布。 */
export type PluginOrigin = "upstream" | "internal";

/** 审核状态（与 npm 源一致）：pending 待审 / published 已上架 / rejected 已驳回 / unpublished 已下架。 */
export type PluginStatus = "pending" | "published" | "rejected" | "unpublished";

export type Visibility = "company" | "department" | "private";

/**
 * 能力形态：企业资产封装成插件后的几种样子。
 * skill 流程与规范 / connector 信息系统连接器 / plugin 通用插件（含上游社区插件）。
 */
export type PluginKind = "skill" | "connector" | "plugin";

export interface Plugin {
  name: string;
  title: string;
  description: string;
  author: string;
  icon: string | null;
  homepage: string | null;
  repository: string | null;
  category: string;
  kind?: PluginKind;
  featured: boolean;
  stars: number;
  /** dshfind 上游评分 0-100；内部插件没有。 */
  score: number | null;
  version: string;
  publishedAt: number;
  origin: PluginOrigin;
  /** 企业内安装次数（来自 registry tarball 下载日志）。 */
  installs: number;
  /** 依赖闭包里的包数。 */
  depCount: number;
  /** 插件加依赖闭包的总大小。 */
  sizeKb: number;
  /** 依赖闭包能否在无外网时装好（无 postinstall 下载二进制等）。 */
  offlineReady: boolean;
  hasInstallScript: boolean;
  status: PluginStatus;
  /** 企业托管包的负责人（用户名）。 */
  owner?: string;
  /** 待审核的版本数（管理端）。 */
  pending?: number;
  visibility?: Visibility;
  department?: string;
  /** 员工评分（1-5），仅在开启员工评分时展示。 */
  rating?: number;
  ratingCount?: number;
  submittedAt?: number;
}

export type AgentTarget = "mac-arm64" | "mac-x64" | "win-x64";
export type AgentReleaseState = "available" | "downloading" | "mirrored" | "failed" | "removed";
export type AgentPushMode = "off" | "notify" | "auto_download";

export interface AgentRelease {
  id: number;
  target: AgentTarget;
  kind: "zip" | "dmg" | "exe";
  version: string;
  released_at: string;
  size: number;
  sha512: string;
  recommended: boolean;
  verified: boolean;
  source?: "official" | "import";
  download_url: string;
  file?: string;
  state?: AgentReleaseState;
  downloaded?: number;
  error?: string;
}

export interface AgentFleetClient {
  username: string;
  department: string;
  client_name: string;
  last_client: string;
  last_host: string;
  host_kind: "neigong_desktop" | "upstream_dsh" | "desktop" | "cli" | "unknown";
  version: string;
  target: string;
  recommended_version: string;
  status: "up_to_date" | "outdated" | "upstream" | "unknown";
  last_used_at: string | null;
}

export interface AgentFleetResponse {
  push_mode: AgentPushMode;
  push_note: string;
  summary: { total: number; up_to_date: number; outdated: number; upstream?: number; unknown: number };
  recommended: Record<string, string>;
  clients: AgentFleetClient[];
}

export interface AgentClient {
  client_name: string;
  last_client: string;
  last_host: string;
  last_used_at: string;
}

export interface ExternalReadOnlySource {
  id: string;
  name: string;
  url: string;
  kind?: "npm" | "neigong-market";
  scopes?: string[];
  enabled: boolean;
}

export interface Settings {
  orgName: string;
  baseUrl: string;
  scope: string;
  admissionMode: "allowlist" | "open";
  scoring: {
    enabled: boolean;
    showUpstreamScore: boolean;
    allowEmployeeRating: boolean;
    minPreloadScore: number;
  };
  upstream: {
    mode: "online" | "offline";
    dshfindFeed: boolean;
    registry: "npmjs" | "npmmirror" | "neigong-market" | "custom" | "none";
    customRegistry: string;
    readOnlySources?: ExternalReadOnlySource[];
    autoSync: "auto" | "review" | "off";
  };
  distribution: {
    enabled: boolean;
    autoSync: "off" | "notify" | "mirror";
    keepVersions: number;
    offerDmg: boolean;
    pushMode?: AgentPushMode;
    pushNote?: string;
  };
  brand: {
    enabled: boolean;
    name: string;
    logoRev: string;
    /** logo 外形：circle 圆形裁切 / rounded 圆角方形 / plain 原样（网页展示 logo 用）。 */
    logoShape: BrandLogoShape;
  };
  auth: "local" | "ldap" | "oidc";
  /** Agent 终端接入插件（<主作用域>/dsh-enterprise-connect）：由 dsh-neigong 生成并发布到自己的 npm 源。 */
  connect: {
    enabled: boolean;
    /** 把 dsh-neigong 的模型网关加为 Agent 终端的模型提供方并设为默认。 */
    model: boolean;
    defaultModel: string;
    /** 预置企业插件索引。 */
    market: boolean;
    /** 自动安装设为「自动安装」的插件与微应用依赖的插件。 */
    installRequired: boolean;
    upgradeRequired: boolean;
    requireSigned: boolean;
    pollSeconds: number;
    deviceTokenDays: number;
    allowManualTokens: boolean;
    /** Agent 总开关：关闭后 Agent 终端里不再有 ee_* 工具与系统技能。 */
    agentEnabled: boolean;
    /** 设备登录签短的访问令牌 + 刷新令牌（自动续期），只对会刷新的接入应用生效。 */
    refreshTokens: boolean;
    /** 访问令牌有效多少分钟。 */
    refreshAccessMinutes: number;
  };
  registry: {
    /** 企业作用域之外的包：按需回源上游并缓存，或只提供已预载 / 已审核的包。 */
    proxyMode: "cache" | "preloaded";
    /** 主作用域（scope）之外的其它内部作用域，同样永不回源。 */
    extraScopes: string[];
    /** 安装（读取）也要求令牌；关闭后只有发布需要令牌。 */
    requireToken: boolean;
  };
}

/** 基于 Agent 终端运行的企业微应用：界面由 dsh-neigong 托管，推理与工具调用交给员工本机 Agent 终端。 */
export interface MicroApp {
  id: string;
  title: string;
  description: string;
  department: string;
  owner: string;
  /** 依赖的企业能力（插件包名），打开微应用时由 Agent 终端按需安装。 */
  uses: string[];
  /** 近 14 天运行次数。 */
  runs: number;
  status: "online" | "beta";
  updatedAt: string;
}

export type AuditAction = "run" | "install" | "publish" | "approve" | "yank";

export interface AuditEvent {
  at: string;
  user: string;
  department: string;
  action: AuditAction;
  target: string;
  /** 执行端：Agent 终端版本与操作系统。 */
  client: string;
}

export type BrandLogoShape = "circle" | "rounded" | "plain";
