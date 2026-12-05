import { randomUUID } from 'node:crypto'
import type { DshContext, PluginConfig } from './dsh.js'
import { DeviceFlow, RegisteredNeedLoginError, openBrowser } from './device.js'
import type { AccountCommandResult, AccountRequest, AuthMethodsInfo, BrowserLoginStart } from './types.js'
import type { TokenManager } from './token.js'
import type { HttpClient } from './http.js'

export type CommandResult = AccountCommandResult

export interface CommandsHandle {
  authenticate: (request: AccountRequest) => Promise<CommandResult>
  authMethods: () => Promise<AuthMethodsInfo>
  startBrowserLogin: () => Promise<BrowserLoginStart>
  waitBrowserLogin: (request: { id: string }) => Promise<CommandResult>
  cancelBrowserLogin: () => Promise<void>
  logout: () => Promise<CommandResult>
}

interface PendingBrowserLogin {
  id: string
  base: string
  deviceCode: string
  interval: number
  controller: AbortController
}

export function registerCommands(
  ctx: DshContext,
  config: PluginConfig,
  tokens: TokenManager,
  onLogin: () => Promise<void> = async () => {},
  options: { http?: HttpClient; onLogout?: () => Promise<void> } = {},
): CommandsHandle {
  // 只有凭据库可用时才要刷新令牌：退回 .env 的环境每次读到的都是启动时的那一个，续期换出来的新令牌它拿不到
  const wantsRefresh = () => tokens.hasCredentialStore()
  /** 登录成功后把刷新令牌（如果服务端签了）和它的有效时长记下来。存不下就撤掉访问令牌：一小时就过期的那枚留着也没用。 */
  const keepGrant = async (grant: { access_token: string; refresh_token?: string; expires_in?: number }, base: string) => {
    await tokens.set(grant.access_token, base)
    if (!grant.refresh_token) return
    try {
      await tokens.setRefresh(grant.refresh_token, base, grant.expires_in)
    } catch (error) {
      await tokens.unset(grant.access_token).catch(() => undefined)
      throw error
    }
  }
  let authenticating = false
  let pendingBrowser: PendingBrowserLogin | undefined

  const cancelPendingBrowser = () => {
    if (!pendingBrowser) return
    pendingBrowser.controller.abort()
    pendingBrowser = undefined
  }

  const finishGrant = async (grant: { access_token: string; refresh_token?: string; expires_in?: number; user: { username: string } }, base: string): Promise<CommandResult> => {
    if (config.base !== base) throw new Error('企业连接已切换，请重新登录。')
    await keepGrant(grant, base)
    await tokens.syncNpmrc(grant.access_token)
    await onLogin().catch(() => undefined)
    return { kind: 'success', text: `已登录 ${grant.user.username}` }
  }

  const authenticate = async (request: AccountRequest): Promise<CommandResult> => {
    if (!request || !['login', 'register', 'trial'].includes(request.mode)) {
      return { kind: 'error', text: '不支持的登录方式。' }
    }
    if (request.mode === 'trial') {
      if (typeof request.trial_code !== 'string' || !request.trial_code.trim()) {
        return { kind: 'error', text: '请输入专属体验码（微信扫码加群获取）。' }
      }
    } else if (typeof request.username !== 'string' || !request.username.trim() || typeof request.password !== 'string' || !request.password) {
      return { kind: 'error', text: '请填写用户名和密码。' }
    }
    const base = config.base
    if (!base) return { kind: 'error', text: '请先在企业连接设置中填写服务器地址。' }
    if (request.base !== base) return { kind: 'error', text: '企业服务器地址已改变，请重新打开账号表单。' }
    if (authenticating) {
      return { kind: 'error', text: '正在处理另一笔登录，请稍后重试。' }
    }
    cancelPendingBrowser()
    authenticating = true
    try {
      const grant = await new DeviceFlow({ ...config }).authenticate(request, wantsRefresh())
      return await finishGrant(grant, base)
    } catch (error) {
      if (error instanceof RegisteredNeedLoginError) {
        return { kind: 'error', text: error.message, registered: true }
      }
      return { kind: 'error', text: error instanceof TypeError || !(error instanceof Error)
        ? '无法连接企业服务器，请检查网络后重试。' : error.message }
    } finally {
      authenticating = false
    }
  }

  const authMethods = async (): Promise<AuthMethodsInfo> => {
    const base = config.base
    if (!base) return { ldap: false, oidc: null, demo: null }
    try {
      const response = await fetch(`${base}/api/auth/methods`, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) return { ldap: false, oidc: null, demo: null }
      const body = await response.json().catch(() => null) as {
        ldap?: boolean
        oidc?: { name?: string } | null
        demo?: {
          username?: string
          password?: string
          reset?: string
          trial_code_required?: boolean
          trial_budget_yuan?: number
          group_passcode_enabled?: boolean
          feishu_qr_url?: string
          wechat_qr_url?: string
          wechat_tip?: string
        } | null
      } | null
      const demo = body?.demo && (body.demo.trial_code_required || (body.demo.username && body.demo.password))
        ? {
            username: body.demo.username ?? '',
            password: body.demo.password ?? '',
            ...(body.demo.reset ? { reset: body.demo.reset } : {}),
            ...(body.demo.trial_code_required ? { trial_code_required: true } : {}),
            ...(typeof body.demo.trial_budget_yuan === 'number' ? { trial_budget_yuan: body.demo.trial_budget_yuan } : {}),
            ...(body.demo.group_passcode_enabled ? { group_passcode_enabled: true } : {}),
            ...(body.demo.feishu_qr_url ? { feishu_qr_url: body.demo.feishu_qr_url } : {}),
            ...(body.demo.wechat_qr_url ? { wechat_qr_url: body.demo.wechat_qr_url } : {}),
            ...(body.demo.wechat_tip ? { wechat_tip: body.demo.wechat_tip } : {}),
          }
        : null
      return {
        ldap: body?.ldap === true,
        oidc: body?.oidc?.name ? { name: body.oidc.name } : null,
        demo,
      }
    } catch {
      return { ldap: false, oidc: null, demo: null }
    }
  }

  const startBrowserLogin = async (): Promise<BrowserLoginStart> => {
    const base = config.base
    if (!base) throw new Error('请先在企业连接设置中填写服务器地址。')
    if (authenticating) throw new Error('正在处理另一笔登录，请稍后重试。')
    cancelPendingBrowser()
    const flow = new DeviceFlow({ ...config })
    const start = await flow.startDevice(wantsRefresh())
    const url = start.verification_uri_complete || `${base}/device?code=${encodeURIComponent(start.user_code)}`
    const id = randomUUID()
    pendingBrowser = {
      id,
      base,
      deviceCode: start.device_code,
      interval: start.interval,
      controller: new AbortController(),
    }
    try {
      openBrowser(url)
    } catch {
      // 无桌面环境（例如远程终端）允许用户手动点开或复制链接
    }
    return {
      id,
      user_code: start.user_code,
      verification_uri_complete: url,
      expires_in: start.expires_in,
    }
  }

  const waitBrowserLogin = async (request: { id: string }): Promise<CommandResult> => {
    const active = pendingBrowser
    if (!active || active.id !== request?.id) {
      return { kind: 'error', text: '浏览器登录会话已取消或已失效，请重新发起。' }
    }
    try {
      const grant = await new DeviceFlow({ ...config, base: active.base }).wait(
        active.deviceCode,
        active.interval,
        600_000,
        active.controller.signal,
      )
      return await finishGrant(grant, active.base)
    } catch (error) {
      return {
        kind: 'error',
        text: error instanceof TypeError || !(error instanceof Error)
          ? '无法连接企业服务器，请检查网络后重试。'
          : error.message,
      }
    } finally {
      if (pendingBrowser?.id === active.id) pendingBrowser = undefined
    }
  }

  const cancelBrowserLogin = async (): Promise<void> => {
    cancelPendingBrowser()
  }

  const logout = async (): Promise<CommandResult> => {
    cancelPendingBrowser()
    // 先续期再读：退出登录后刷新令牌跟着作废，拿过期的那一枚去退，服务端只会回 401
    const current = await tokens.resolve()
    if (!current) {
      await options.onLogout?.().catch(() => undefined)
      return { kind: 'success', text: '当前没有登录企业账号' }
    }
    const revoked = await (options.http
      ? options.http.fetch('/api/agent/logout', { method: 'POST' }, 30_000)
      : fetch(`${config.base}/api/agent/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${current.value}` },
          signal: AbortSignal.timeout(30_000),
        })
    ).then(response => response.ok, () => false)
    await tokens.unset(current.value)
    await options.onLogout?.().catch(() => undefined)
    // unset 只能清掉 DSH 凭据库里的值；令牌若来自环境变量或 $DSH_HOME/.env，DSH 仍会读到它
    const left = await tokens.stored()
    if (left?.value === current.value) {
      return {
        kind: 'error',
        text: `${revoked ? '已在服务端吊销该令牌，' : ''}但它来自环境变量或 $DSH_HOME/.env（${config.tokenRef}），请手动删除后重启 Agent 终端`,
      }
    }
    return { kind: 'success', text: revoked ? '已退出企业账号' : '本机已退出；连不上 dsh-neigong，令牌未能在服务端吊销，可在网页「我的令牌」里吊销' }
  }

  const commands = ctx.get('commands')
  if (commands) {
    const register = (definition: any) => {
      const dispose = commands.register(definition)
      ctx.effect(() => dispose)
    }
    register({
      name: 'ee-status',
      description: '查看企业登录状态',
      handler: async () => {
        // resolve 读之前会先续期：自动续期的令牌每小时换一次，拿一枚过期的去问会被回「登录已失效」
        const current = await tokens.resolve()
        if (!current) return { kind: 'success', text: '未登录，请在工作台登录' }
        let response: Response
        try {
          response = options.http
            ? await options.http.fetch('/api/agent/whoami', {}, 30_000)
            : await fetch(`${config.base}/api/agent/whoami`, { headers: { Authorization: `Bearer ${current.value}` }, signal: AbortSignal.timeout(30_000) })
        } catch {
          return { kind: 'error', text: '连不上 dsh-neigong，请检查网络或 VPN 后重试' }
        }
        if (!response.ok) {
          if (response.status === 401) return { kind: 'success', text: '登录已失效，请在工作台登录' }
          return { kind: 'error', text: `dsh-neigong 返回 HTTP ${response.status}，稍后再试（不是登录失效）` }
        }
        const me = await response.json() as { username: string; department: string; token_prefix: string; expires_at?: string; refresh_expires_at?: string; client_name?: string }
        const latest = (await tokens.stored())?.value ?? current.value
        const matches = await tokens.npmrcMatches(latest)
        // 会自动续期的令牌，访问令牌本身的到期时间没有意义，看它最晚能续到什么时候
        const expiry = me.refresh_expires_at
          ? ` · 自动续期至 ${new Date(me.refresh_expires_at).toLocaleString()}`
          : me.expires_at ? ` · ${new Date(me.expires_at).toLocaleDateString()} 到期` : ' · 长期有效'
        return { kind: 'success', text: `已登录 ${me.username}（${me.department}）· 令牌 ${me.token_prefix}${expiry} · 插件 ${config.version} · npmrc ${matches ? '一致' : '不一致'}` }
      },
    })
    register({
      name: 'ee-logout',
      description: '退出企业账号',
      handler: logout,
    })
  }
  return { authenticate, authMethods, startBrowserLogin, waitBrowserLogin, cancelBrowserLogin, logout }
}
