import { execFile } from "node:child_process";
import os from "node:os";
import type { PluginConfig } from "./dsh.js";

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  interval: number;
}

/** 设备登录最后交回来的一对令牌。后四个字段只在服务端签了刷新令牌时才有。 */
export interface DeviceGrant {
  access_token: string;
  scopes: string[];
  user: { username: string; department: string };
  expires_at?: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_expires_in?: number;
}

export class DeviceFlow {
  constructor(private config: PluginConfig, private fetchImpl: typeof fetch = fetch) {}

  /**
   * setupCode：网页「开始使用」页给的接入码，带上后这次登录会出现在那个页面上，可以就地确认。
   * refresh：声明自己会刷新令牌。服务端开了自动续期时签一对短的访问令牌 + 刷新令牌；没开、或是旧服务端，照旧回长期令牌。
   */
  async start(setupCode = "", options: { refresh?: boolean } = {}): Promise<DeviceStart> {
    const body = {
      client_name: os.hostname(), client_os: `${process.platform} ${os.release()}`, client_version: this.config.version,
      ...(setupCode ? { setup_code: setupCode } : {}), ...(options.refresh ? { refresh: true } : {}),
    };
    const post = (payload: typeof body) => this.fetchImpl(`${this.config.base}/api/device/code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify(payload),
    });
    let response = await post(body);
    if (!response.ok && options.refresh && response.status === 400) {
      // 旧服务端对多出来的字段是严格拒绝的。它不认识 refresh，也就不会签刷新令牌：去掉这个字段重来一次。
      // 读副本，把响应体留给下面原样报错
      const error = await response.clone().json().catch(() => null) as { error?: string } | null;
      if (String(error?.error ?? "").includes("unknown field")) response = await post({ ...body, refresh: undefined });
    }
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(error?.error ? `设备登录发起失败：${error.error}` : `设备登录发起失败：HTTP ${response.status}`);
    }
    return response.json() as Promise<DeviceStart>;
  }

  async wait(deviceCode: string, intervalSeconds = 5, timeoutMs = 600_000, signal?: AbortSignal): Promise<DeviceGrant> {
    const deadline = Date.now() + timeoutMs;
    let interval = Math.max(1, intervalSeconds) * 1000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("设备登录已取消");
      const response = await this.fetchImpl(`${this.config.base}/api/device/token`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_code: deviceCode }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });
      const body = await response.json() as (Partial<DeviceGrant> & { error?: string });
      if (body.access_token) return body as DeviceGrant;
      // slow_down / rate_limited 都是「慢一点再来」，不算失败
      if (body.error === "slow_down" || body.error === "rate_limited") {
        interval += 5000;
      } else if (body.error !== "authorization_pending") {
        throw new Error(body.error || `设备登录失败：HTTP ${response.status}`);
      }
      let onAbort: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, interval);
          onAbort = () => { clearTimeout(timer); reject(new Error("设备登录已取消")); };
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    }
    throw new Error("设备登录超时");
  }
}

export function openBrowser(url: string): void {
  // start 是 cmd 的内置命令，不能直接 execFile；空字符串占位窗口标题
  if (process.platform === "win32") execFile("cmd", ["/c", "start", "", url], () => {});
  else execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], () => {});
}
