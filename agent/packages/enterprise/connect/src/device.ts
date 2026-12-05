import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dshHome } from './config.js'
import type { PluginConfig } from './dsh.js'
import type { AccountRequest } from './types.js'

/** 为当前设备生成并持久化稳定设备标识（用于群口令自动开通独立体验账号且跨重启/切换网络复用同一账号）。 */
function stableTrialDeviceId(): string {
  const file = path.join(dshHome(), 'enterprise-device-id')
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (/^[a-z0-9_-]{8,128}$/i.test(existing)) return existing
  } catch { /* first launch */ }
  const generated = randomBytes(16).toString('hex')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${generated}\n`, { mode: 0o600 })
    return generated
  } catch {
    return createHash('sha256').update(`${os.hostname()}|${process.platform}|${process.arch}|${os.homedir()}`).digest('hex').slice(0, 32)
  }
}

export interface DeviceStart {
  device_code: string
  user_code: string
  interval: number
  verification_uri?: string
  verification_uri_complete?: string
  expires_in?: number
}

/** Thrown when account registration succeeded on the server, but linking the device failed afterwards. */
export class RegisteredNeedLoginError extends Error {
  readonly registered = true
}

/** 设备登录最后交回来的一对令牌。后四个字段只在服务端签了刷新令牌时才有。 */
export interface DeviceGrant {
  access_token: string
  scopes: string[]
  user: { username: string; department: string }
  expires_at: string
  token_type?: string
  expires_in?: number
  refresh_token?: string
  refresh_expires_in?: number
}

export class DeviceFlow {
  constructor(private config: PluginConfig, private fetchImpl: typeof fetch = fetch) {}

  async startDevice(refresh: boolean): Promise<DeviceStart> {
    return this.start(refresh)
  }

  private async start(refresh: boolean): Promise<DeviceStart> {
    const body = {
      client_name: os.hostname(), client_os: `${process.platform} ${os.release()}`, client_version: this.config.version,
      ...(refresh ? { refresh: true } : {}),
    }
    const post = (payload: typeof body) => this.fetchImpl(`${this.config.base}/api/device/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify(payload),
    })
    let response = await post(body)
    if (!response.ok && refresh && response.status === 400) {
      // 旧服务端对多出来的字段是严格拒绝的。它不认识 refresh，也就不会签刷新令牌：去掉这个字段重来一次。
      // 读副本，把响应体留给下面原样报错
      const error = await response.clone().json().catch(() => null) as { error?: string } | null
      if (String(error?.error ?? '').includes('unknown field')) response = await post({ ...body, refresh: undefined })
    }
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { error?: string } | null
      throw new Error(error?.error ? `设备登录发起失败：${error.error}` : `设备登录发起失败：HTTP ${response.status}`)
    }
    return response.json() as Promise<DeviceStart>
  }

  /** Use a temporary web session to approve this device. Only the device grant leaves the host. */
  async authenticate(request: AccountRequest, refresh: boolean): Promise<DeviceGrant> {
    const base = this.config.base
    const post = (path: string, payload: object, cookie?: string) => this.fetchImpl(base + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(payload),
    })
    const requireOk = async (response: Response) => {
      if (response.ok) return
      const data = await response.json().catch(() => null) as { error?: string } | null
      throw new Error(data?.error || `企业服务器返回 HTTP ${response.status}`)
    }
    const device = await this.start(refresh)
    const trial = request.mode === 'trial'
    const registering = request.mode === 'register'
    const session = trial
      ? await post('/api/auth/trial-login', { code: request.trial_code?.trim() ?? '', device_id: stableTrialDeviceId() })
      : await post(registering ? '/api/auth/register' : '/api/auth/login', {
          username: request.username.trim(), password: request.password,
          ...(registering ? { invite_code: request.invite_code?.trim(), display_name: request.display_name?.trim() } : {}),
        })
    await requireOk(session)
    const cookie = session.headers.getSetCookie()
      .map(value => /^dsh_ent_session=[^;\s]+/.exec(value)?.[0]).find(Boolean)
    try {
      if (!cookie) throw new Error('企业服务器未返回登录凭据。')
      await requireOk(await post('/api/device/' + encodeURIComponent(device.user_code), { approve: true }, cookie))
      return await this.wait(device.device_code, device.interval, 30_000)
    } catch (error) {
      if (registering) throw new RegisteredNeedLoginError('账号已注册，请直接输入密码登录以连接设备。', { cause: error })
      throw error
    } finally {
      if (cookie) await post('/api/auth/logout', {}, cookie).catch(() => undefined)
    }
  }

  async wait(deviceCode: string, intervalSeconds = 5, timeoutMs = 600_000, signal?: AbortSignal): Promise<DeviceGrant> {
    const deadline = Date.now() + timeoutMs
    let interval = Math.max(1, intervalSeconds) * 1000
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('设备登录已取消')
      const response = await this.fetchImpl(`${this.config.base}/api/device/token`, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: deviceCode }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      })
      const body = await response.json() as (Partial<DeviceGrant> & { error?: string })
      if (body.access_token) return body as DeviceGrant
      // slow_down / rate_limited 都是「慢一点再来」，不算失败
      if (body.error === 'slow_down' || body.error === 'rate_limited') {
        interval += 5000
      } else if (body.error !== 'authorization_pending') {
        throw new Error(body.error || `设备登录失败：HTTP ${response.status}`)
      }
      let onAbort: (() => void) | undefined
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, interval)
          onAbort = () => { clearTimeout(timer); reject(new Error('设备登录已取消')) }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort)
      }
    }
    throw new Error('设备登录超时')
  }
}

/** 只允许 http(s) 地址，用固定命令名与参数列表打开默认浏览器，不经 shell。 */
export function openBrowser(rawUrl: string): void {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`openBrowser: 只允许 http(s) 地址，收到 ${parsed.protocol}`)
  const url = parsed.toString()
  if (process.platform === 'win32') {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], () => {})
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}
