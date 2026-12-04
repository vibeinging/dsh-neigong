import type { McpBridge } from "./bridge.js";
import type { PluginConfig } from "./dsh.js";
import type { HttpClient } from "./http.js";

export interface WhoamiViewData {
  username: string;
  department: string;
  token_prefix: string;
  expires_at?: string;
  client_name?: string;
  admin_live?: boolean;
  admin_until?: string;
}

export interface UsageViewData {
  quota: {
    monthly_token_limit: number | null;
    month_tokens: number;
  };
  current_token?: {
    monthly_token_limit: number | null;
    month_tokens: number;
  };
}

/** 每条企业连接的健康状态：名字、标题、工具数（启用/总数） */
export interface ConnectionStatusView {
  slug: string;
  title: string;
  toolsTotal: number;
  toolsEnabled: number;
}

export interface EnterpriseOverview {
  me: WhoamiViewData;
  usage?: UsageViewData;
  models: string[];
  default_model?: string;
  version: string;
  latest_version?: string;
  connections?: ConnectionStatusView[];
}

/** 读不到企业账号的原因，面板据此提示是该登录还是该查网络或访问地址。 */
export interface OverviewFailure {
  reason: "auth" | "server" | "unreachable";
  base: string;
  detail: string;
}

export function overviewFailure(config: PluginConfig, error: unknown): OverviewFailure {
  const err = error as { message?: string; name?: string; cause?: { code?: string; message?: string } };
  const message = String(err?.message ?? error);
  if (message === "HTTP 401") return { reason: "auth", base: config.base, detail: message };
  if (/^HTTP \d+$/.test(message)) return { reason: "server", base: config.base, detail: message };
  const detail = err?.name === "TimeoutError" ? "连接超时" : err?.cause?.code || err?.cause?.message || message;
  return { reason: "unreachable", base: config.base, detail };
}

async function bridgeJson(bridge: McpBridge, name: string, args: unknown): Promise<any> {
  const result = await bridge.callTool(name, args);
  if (result?.isError) throw new Error("企业工具调用失败");
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((part: any) => part.type === "text")?.text;
  if (typeof text !== "string") throw new Error("企业工具没有返回 JSON");
  return JSON.parse(text);
}

export async function readEnterpriseOverview(config: PluginConfig, http: HttpClient, bridge: McpBridge): Promise<EnterpriseOverview> {
  const me = await http.json<WhoamiViewData>("/api/agent/whoami");
  const [usage, modelList, doctor, connList] = await Promise.all([
    bridgeJson(bridge, "ent_me", { action: "usage" }).catch(() => undefined),
    http.json<{ data: { id: string }[] }>("/v1/models").catch(() => undefined),
    bridgeJson(bridge, "ent_doctor", { action: "check" }).catch(() => undefined),
    readConnectionStatus(http).catch(() => undefined),
  ]);
  return {
    me,
    usage,
    models: modelList?.data?.map((model) => model.id) ?? [],
    default_model: doctor?.default_model,
    version: config.version,
    latest_version: doctor?.connect_version,
    connections: connList,
  };
}

/** 从 /api/me/connections 读连接清单并折成健康面板要的形状 */
async function readConnectionStatus(http: HttpClient): Promise<ConnectionStatusView[] | undefined> {
  const r = await http.json<{ items?: Array<{ slug: string; spec?: { title?: string }; tools?: Array<{ enabled?: boolean }> }> }>("/api/me/connections");
  if (!r?.items) return undefined;
  return r.items.map((c) => ({
    slug: c.slug,
    title: c.spec?.title || c.slug,
    toolsTotal: c.tools?.length ?? 0,
    toolsEnabled: c.tools?.filter((t) => t.enabled).length ?? 0,
  }));
}
