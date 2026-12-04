import os from "node:os";
import path from "node:path";
import type { DshContext, PluginConfig } from "./dsh.js";

export function normalizeConfig(input: Partial<PluginConfig>): PluginConfig {
  const base = String(input.base ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("[dsh-neigong] base 必须是 http(s) 地址");
  return {
    base,
    org: input.org || "企业",
    serverName: input.serverName || "ent",
    tokenRef: input.tokenRef || "ENT_TOKEN",
    autoInstall: input.autoInstall !== false,
    pollSeconds: Math.max(15, Number(input.pollSeconds) || 60),
    version: input.version || "dev",
    scopes: Array.isArray(input.scopes) ? input.scopes.filter((s) => typeof s === "string" && s.startsWith("@")) : [],
  };
}

export function dshHome(): string {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

/** 上报给服务端的宿主类型：桌面版带版本号，命令行版是 cli。 */
export function dshHost(versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>): string {
  const electron = versions.electron;
  if (!electron) return "cli";
  return `desktop/${process.env.DSH_DESKTOP_VERSION || process.env.DSH_VERSION || electron}`;
}

/**
 * 企业源配置写在哪个 .npmrc：Agent 终端跑 pnpm 时的工作目录是 profile 目录，profile 里的 .npmrc 只对终端生效，
 * 不影响员工自己的 npm / pnpm。宿主没有提供 profileContext 时才退回用户级 .npmrc。
 */
export function npmrcPath(ctx: DshContext): string {
  const dir = ctx.get("profileContext")?.dir;
  if (typeof dir === "string" && dir) return path.join(dir, ".npmrc");
  return process.env.NPM_CONFIG_USERCONFIG || path.join(os.homedir(), ".npmrc");
}

/** dsh-neigong 在 .npmrc 里管的几行：各企业作用域指向 dsh-neigong 源，以及源的令牌。键 → 值。 */
export function npmrcEntries(config: PluginConfig, token: string): Map<string, string> {
  const registry = `${config.base}/npm/`;
  const entries = new Map<string, string>();
  for (const scope of config.scopes) entries.set(`${scope}:registry`, registry);
  entries.set(`${registry.replace(/^https?:/, "")}:_authToken`, token);
  return entries;
}
