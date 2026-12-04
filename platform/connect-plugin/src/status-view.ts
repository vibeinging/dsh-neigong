import type { EnterpriseOverview, OverviewFailure, UsageViewData } from "./overview.js";

export const enterpriseTabId = "__ENT_CONNECT_PACKAGE__";

export interface DoctorViewData {
  summary: string;
  checks: { id: string; status: "ok" | "warn" | "fail"; title: string; detail?: string; fix?: string }[];
}

export interface EnterprisePanelState {
  data?: EnterpriseOverview;
  failed: boolean;
  failure?: OverviewFailure;
  busy?: boolean;
  notice?: string;
  doctor?: DoctorViewData;
}

export interface EnterprisePanelActions {
  login: () => void;
  refresh: () => void;
  doctor: () => void;
}

export interface QuotaViewData {
  used: number;
  limit: number;
  remainingPercent: number;
  usedRatio: number;
}

export function effectiveQuota(usage?: UsageViewData): QuotaViewData | null | undefined {
  if (!usage) return undefined;
  const quotas = [usage.quota, ...(usage.current_token ? [usage.current_token] : [])].filter((quota) => quota.monthly_token_limit !== null && quota.monthly_token_limit !== undefined);
  if (!quotas.length) return null;
  const selected = quotas.reduce((best, quota) => {
    const limit = quota.monthly_token_limit as number;
    const remaining = Math.max(0, limit - quota.month_tokens);
    const bestRemaining = Math.max(0, (best.monthly_token_limit as number) - best.month_tokens);
    return remaining < bestRemaining ? quota : best;
  });
  const limit = selected.monthly_token_limit as number;
  const used = selected.month_tokens;
  return {
    used,
    limit,
    remainingPercent: limit > 0 ? Math.max(0, Math.floor(((limit - used) / limit) * 100)) : 0,
    usedRatio: limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 1,
  };
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}m`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
  return String(value);
}

export function adminRemaining(me: EnterpriseOverview["me"], now = Date.now()): string {
  if (!me.admin_live || !me.admin_until) return me.admin_live ? "已开启" : "未开启";
  const minutes = Math.max(0, Math.ceil((new Date(me.admin_until).getTime() - now) / 60_000));
  if (minutes >= 60) return `还剩 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  return `还剩 ${minutes} 分钟`;
}

function button(createElement: (...args: any[]) => any, label: string, onClick: () => void, busy = false) {
  return createElement("button", {
    type: "button",
    onClick,
    disabled: busy,
    style: { padding: "6px 10px", border: "1px solid currentColor", borderRadius: 6, background: "transparent", color: "inherit", cursor: busy ? "wait" : "pointer", opacity: busy ? 0.55 : 1 },
  }, label);
}

function section(createElement: (...args: any[]) => any, title: string, ...children: any[]) {
  return createElement("section", { style: { marginTop: 18, paddingTop: 14, borderTop: "1px solid color-mix(in srgb, currentColor 14%, transparent)" } },
    createElement("h3", { style: { margin: "0 0 10px", fontSize: 13 } }, title),
    ...children,
  );
}

function failureText(failure?: OverviewFailure): string {
  switch (failure?.reason) {
    case "auth": return "还没有登录企业账号，或登录已失效，请登录。";
    case "server": return `dsh-neigong 返回错误（${failure.detail}），请稍后刷新。`;
    case "unreachable": return `连不上 dsh-neigong（${failure.base}，${failure.detail}）。请确认这台电脑能在浏览器里打开这个地址；地址不对的话，在 Agent 终端的「设置 → 企业连接」里改成能打开的地址并测试。`;
    default: return "未登录或连接不可用，请重新登录。";
  }
}

export function enterprisePanel(createElement: (...args: any[]) => any, org: string, state: EnterprisePanelState, actions: EnterprisePanelActions, AppsPanel?: any) {
  const { data, failed, failure, busy, notice, doctor } = state;
  const me = data?.me;
  const quota = effectiveQuota(data?.usage);
  const children: any[] = [createElement("h2", { key: "title", style: { margin: "0 0 16px", fontSize: 16 } }, org)];
  if (!data || !me) {
    children.push(createElement("p", { key: "state", style: { lineHeight: 1.6 } }, failed ? failureText(failure) : "正在读取企业账号…"));
    if (failed) children.push(createElement("div", { key: "actions", style: { display: "flex", gap: 8 } },
      button(createElement, busy ? "正在发起登录…" : "登录", actions.login, busy),
      button(createElement, "刷新", actions.refresh, busy),
    ));
  } else {
    const rows = [
      ["账号", me.username],
      ["部门", me.department || "未设置"],
      ["令牌有效期", me.expires_at ? `${me.expires_at.slice(0, 10)} 到期` : "长期有效"],
      ["管理模式", adminRemaining(me)],
    ];
    children.push(createElement("dl", { key: "account", style: { margin: 0, display: "grid", gridTemplateColumns: "80px 1fr", gap: "12px 8px" } },
      ...rows.flatMap(([label, value]) => [
        createElement("dt", { key: `${label}-label`, style: { opacity: 0.65 } }, label),
        createElement("dd", { key: `${label}-value`, style: { margin: 0 } }, value),
      ]),
    ));
    if (AppsPanel) children.push(createElement(AppsPanel, { key: "apps" }));
    children.push(section(createElement, "本月额度",
      quota === undefined ? "额度信息不可用" : quota === null ? "不限额" : createElement("div", {},
        createElement("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: 7 } },
          createElement("span", {}, `${formatTokens(quota.used)} / ${formatTokens(quota.limit)}`),
          createElement("span", { style: { color: quota.usedRatio >= 0.9 ? "#d97706" : "inherit" } }, `剩余 ${quota.remainingPercent}%`),
        ),
        createElement("div", { role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(quota.usedRatio * 100), style: { height: 6, borderRadius: 3, overflow: "hidden", background: "color-mix(in srgb, currentColor 12%, transparent)" } },
          createElement("div", { style: { width: `${quota.usedRatio * 100}%`, height: "100%", background: quota.usedRatio >= 0.9 ? "#d97706" : "#2563eb" } }),
        ),
      ),
    ));
    children.push(section(createElement, "企业模型",
      createElement("div", {}, `默认：${data.default_model || "未设置"}`),
      createElement("div", { style: { marginTop: 6, opacity: 0.75, lineHeight: 1.5 } }, data.models.length ? data.models.join("、") : "没有可用模型或模型列表不可用"),
    ));
    // 企业系统：每条连接的健康状态（工具启用数/总数）
    if (data.connections?.length) {
      children.push(section(createElement, `企业系统（${data.connections.length}）`,
        createElement("ul", { style: { margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 } },
          ...data.connections.map((conn) => {
            const healthy = conn.toolsEnabled > 0;
            const color = healthy ? "#22c55e" : conn.toolsTotal > 0 ? "#eab308" : "#9ca3af";
            return createElement("li", {
              key: conn.slug,
              style: { display: "flex", alignItems: "center", gap: 8 },
              title: `${conn.slug} · ${conn.toolsEnabled}/${conn.toolsTotal} 个工具`,
            },
              createElement("span", { style: { width: 7, height: 7, borderRadius: "50%", background: color, flexShrink: 0 } }),
              createElement("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, conn.title),
              createElement("span", { style: { marginLeft: "auto", flexShrink: 0, opacity: 0.6, fontSize: 12 } }, `${conn.toolsEnabled}/${conn.toolsTotal}`),
            );
          }),
        ),
      ));
    }
    children.push(section(createElement, "接入状态",
      createElement("div", { style: { lineHeight: 1.6 } }, `插件 ${data.version}${data.latest_version && data.latest_version !== data.version ? ` · 新版本 ${data.latest_version}` : " · 已是最新"}`),
      createElement("div", { style: { display: "flex", gap: 8, marginTop: 10 } },
        button(createElement, busy ? "诊断中…" : "诊断", actions.doctor, busy),
        button(createElement, "刷新", actions.refresh, busy),
      ),
    ));
  }
  if (notice) children.push(createElement("p", { key: "notice", role: "status", style: { lineHeight: 1.6, overflowWrap: "anywhere" } }, notice));
  if (doctor) children.push(section(createElement, `诊断结果：${doctor.summary}`,
    createElement("ul", { style: { margin: 0, paddingLeft: 18, lineHeight: 1.6 } },
      ...doctor.checks.map((check) => createElement("li", { key: check.id, style: { color: check.status === "ok" ? "inherit" : check.status === "warn" ? "#d97706" : "#d92d20" } }, `${check.title}${check.fix ? `；${check.fix}` : ""}`)),
    ),
  ));
  return createElement("main", {
    "data-ent-ui": "panel",
    "data-ent-state": data ? "connected" : failed ? "disconnected" : "loading",
    style: { padding: 16, color: "inherit", fontSize: 13 },
  }, ...children);
}

export function enterpriseHeader(createElement: (...args: any[]) => any, data: EnterpriseOverview | undefined, failed: boolean, onClick: () => void) {
  const me = data?.me;
  const quota = effectiveQuota(data?.usage);
  const label = !me ? failed ? "企业 · 未登录" : "企业 · 检查中" : me.admin_live ? `管理模式 · ${adminRemaining(me)}` : quota ? `企业模型 · 剩余 ${quota.remainingPercent}%` : `企业模型 · ${me.username}`;
  return createElement("button", {
    type: "button",
    onClick,
    "data-ent-ui": "header",
    "data-ent-state": me ? "connected" : failed ? "disconnected" : "loading",
    "aria-label": label,
    title: me ? `${me.username}${me.department ? `（${me.department}）` : ""}` : "重新登录企业账号",
    style: { whiteSpace: "nowrap", fontSize: 12, color: me ? "inherit" : failed ? "#d92d20" : "inherit", background: "transparent", border: 0, padding: 0, cursor: "pointer" },
  }, label);
}

export function registerEnterpriseStatus(ctx: any, org: string, EnterprisePanel: any, EnterpriseHeader: any): void {
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: enterpriseTabId,
    kind: "ent-enterprise",
    title: () => org,
    guide: [{ id: "open", order: 10, title: () => org, description: () => "查看企业账号、额度、模型与接入状态" }],
  }));
  ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register(
    { name: "sidebar.right.pane.tab", key: enterpriseTabId },
    EnterprisePanel,
  ));
  ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register(
    { name: "conversation.session.header.utilities", id: "ent-status", order: 100, label: org },
    EnterpriseHeader,
  ));
}
