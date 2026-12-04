import { dshHost } from "./config.js";
import type { TokenManager } from "./token.js";

export { dshHost } from "./config.js";

export class HttpClient {
  constructor(private tokens: TokenManager) {}

  async fetch(path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
    // 发请求前先让访问令牌保持新鲜（resolve 读之前会先续期）。续期失败（比如断网）就用手里的令牌照常发，由服务端裁决
    const first = await this.tokens.resolve();
    let sent = first?.value;
    let response = await this.send(path, init, timeoutMs, sent);
    if (response.status === 401 && sent) {
      const code = (await response.clone().json().catch(() => null) as { code?: string } | null)?.code;
      if (code === "token_expired" && (await this.tokens.resolveRefresh()) !== undefined) {
        // 本地记的过期时间可能有偏差（电脑睡了一觉醒来）：强制续一次期再重试一遍。
        // 被拒的话 forceRefresh 已经把这次登录清掉并返回 undefined，那就把 401 原样交回去；
        // 断网的话令牌保留，这里也不清——刷新令牌多半还有效，下次再续
        const renewed = await this.tokens.forceRefresh().catch(() => undefined);
        if (renewed) {
          sent = renewed;
          response = await this.send(path, init, timeoutMs, sent);
        }
      } else if (code?.startsWith("token_")) {
        // 没有刷新令牌的长期令牌失效，或者令牌被吊销、账号被停用：清掉这次登录
        await this.tokens.invalidate(sent);
      }
    }
    return response;
  }

  private async send(path: string, init: RequestInit, timeoutMs: number, token: string | undefined): Promise<Response> {
    const config = (this.tokens as any).config;
    const headers = new Headers(init.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (!headers.has("X-Ent-Client")) headers.set("X-Ent-Client", `dsh-enterprise-connect/${config.version || "dev"}`);
    if (!headers.has("X-Ent-Host")) headers.set("X-Ent-Host", dshHost());
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = init.signal && timeout ? AbortSignal.any([init.signal, timeout]) : (timeout ?? init.signal ?? undefined);
    return fetch(`${config.base}${path}`, { ...init, headers, signal });
  }

  async json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.fetch(path, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }
}
