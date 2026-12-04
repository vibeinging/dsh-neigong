import type { DshContext, PluginConfig } from "./dsh.js";
import { DeviceFlow, openBrowser } from "./device.js";
import type { TokenManager } from "./token.js";

/** /ee-login 后面跟的接入码（网页「开始使用」页给的），形如 ABCD-EFGH；没有就是空串。 */
export function parseSetupCode(rawInput: string | undefined): string {
  const code = String(rawInput ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(code) ? code : "";
}

export interface CommandResult {
  kind: "success" | "error";
  text: string;
}

export interface CommandsHandle {
  login: (rawInput?: string) => Promise<CommandResult>;
}

export function registerCommands(ctx: DshContext, config: PluginConfig, tokens: TokenManager, onLogin: () => Promise<void> = async () => {}): CommandsHandle {
  const flow = new DeviceFlow(config);
  // 只有凭据库可用时才要刷新令牌：退回 .env 的环境每次读到的都是启动时的那一个，续期换出来的新令牌它拿不到
  const start = (setupCode: string) => flow.start(setupCode, { refresh: tokens.hasCredentialStore() });
  let pending: { code: string; url: string; task: Promise<void> } | null = null;
  // flow.start 是网络请求；pending 要等它回来才赋值，中间这段用 starting 防并发。
  let starting = false;
  const login = async (rawInput?: string): Promise<CommandResult> => {
    if (pending) return { kind: "success", text: `请在浏览器确认，确认码 ${pending.code}，链接 ${pending.url}` };
    if (starting) return { kind: "success", text: "正在发起企业登录，请稍候…" };
    const setupCode = parseSetupCode(rawInput);
    if (String(rawInput ?? "").trim() && !setupCode) return { kind: "error", text: "接入码格式不对，应形如 ABCD-EFGH；不带接入码直接输入 /ee-login 也可以" };
    starting = true;
    let started;
    try {
      started = await start(setupCode);
    } finally {
      starting = false;
    }
    const url = started.verification_uri_complete;
    // 带接入码时网页「开始使用」页正开着，会自己显示确认按钮，不再另开浏览器
    if (!setupCode) openBrowser(url);
    const task = (async () => {
      try {
        const result = await flow.wait(started.device_code, started.interval);
        await tokens.set(result.access_token);
        if (result.refresh_token) {
          try {
            await tokens.setRefresh(result.refresh_token, result.expires_in);
          } catch (error) {
            // 存不下刷新令牌，这枚一小时就过期的访问令牌留着也没用
            await tokens.unset(result.access_token).catch(() => undefined);
            throw error;
          }
        }
        await tokens.syncNpmrc(result.access_token);
        // 立刻拉工具与技能，不等长连接退避重连和目录轮询
        await onLogin().catch(() => undefined);
      } finally {
        pending = null;
      }
    })();
    pending = { code: started.user_code, url, task };
    void task.catch(() => undefined);
    if (setupCode) return { kind: "success", text: `回到 dsh-neigong 网页的「开始使用」页，核对确认码 ${started.user_code} 后点「确认授权」（网页关了的话打开 ${url}）。确认后回到这里继续对话。` };
    return { kind: "success", text: `请在浏览器确认，确认码 ${started.user_code}，链接 ${url}` };
  };

  const commands = ctx.get("commands");
  if (commands) {
    const register = (definition: any) => {
      const dispose = commands.register(definition);
      ctx.effect(() => dispose);
    };
    register({
      name: "ee-login",
      description: "登录企业账号（可以带上网页「开始使用」页给的接入码）",
      input: { hint: "[接入码]" },
      handler: (invocation: any) => login(invocation?.rawInput),
    });
    register({
      name: "ee-status",
      description: "查看企业登录状态",
      handler: async () => {
        // resolve 读之前会先续期：自动续期的令牌每小时换一次，拿一枚过期的去问会被回「登录已失效」
        const current = await tokens.resolve();
        if (!current) return { kind: "success", text: "未登录，在对话框输入 /ee-login" };
        let response: Response;
        try {
          response = await fetch(`${config.base}/api/agent/whoami`, { headers: { Authorization: `Bearer ${current.value}` }, signal: AbortSignal.timeout(30_000) });
        } catch {
          return { kind: "error", text: "连不上 dsh-neigong，请检查网络或 VPN 后重试" };
        }
        if (!response.ok) {
          if (response.status === 401) return { kind: "success", text: "登录已失效，在对话框输入 /ee-login" };
          return { kind: "error", text: `dsh-neigong 返回 HTTP ${response.status}，稍后再试（不是登录失效）` };
        }
        const me = await response.json() as { username: string; department: string; token_prefix: string; expires_at?: string; refresh_expires_at?: string; client_name?: string };
        const matches = await tokens.npmrcMatches(current.value);
        const until = (iso: string) => new Date(iso).toLocaleString();
        // 会自动续期的令牌，访问令牌本身的到期时间没有意义，看它最晚能续到什么时候
        const expiry = me.refresh_expires_at
          ? ` · 自动续期至 ${until(me.refresh_expires_at)}`
          : me.expires_at ? ` · ${until(me.expires_at)} 到期` : " · 长期有效";
        return { kind: "success", text: `已登录 ${me.username}（${me.department}）· 令牌 ${me.token_prefix}${expiry} · 插件 ${config.version} · npmrc ${matches ? "一致" : "不一致"}` };
      },
    });
    register({
      name: "ee-logout",
      description: "退出企业账号",
      handler: async () => {
        // 同上，先续期再读：退出登录后刷新令牌跟着作废，拿过期的那一枚去退，服务端只会回 401
        const current = await tokens.resolve();
        if (!current) return { kind: "success", text: "当前没有登录企业账号" };
        const revoked = await fetch(`${config.base}/api/agent/logout`, { method: "POST", headers: { Authorization: `Bearer ${current.value}` }, signal: AbortSignal.timeout(30_000) })
          .then((response) => response.ok, () => false);
        await tokens.unset(current.value);
        // unset 只能清掉 DSH 凭据库里的值；令牌若来自环境变量或 $DSH_HOME/.env，DSH 仍会读到它
        const left = await tokens.stored();
        if (left?.value === current.value) {
          return {
            kind: "error",
            text: `${revoked ? "已在服务端吊销该令牌，" : ""}但它来自环境变量或 $DSH_HOME/.env（${config.tokenRef}），请手动删除后重启 Agent 终端`,
          };
        }
        return { kind: "success", text: revoked ? "已退出企业账号" : "本机已退出；连不上 dsh-neigong，令牌未能在服务端吊销，可在网页「我的令牌」里吊销" };
      },
    });
  }
  return { login };
}
