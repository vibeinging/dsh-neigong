import { createHash } from 'node:crypto'
import { detectDesktopTarget, detectDesktopVersion, isNeigongDesktop } from './desktop-update.js'
import type { TokenManager } from './token.js'

export function accountKey(base: string, userId: unknown, credentialKey: string): string {
  // Older servers do not report an employee ID. Isolate each login in that case.
  const subject = Number.isSafeInteger(userId) && Number(userId) > 0 ? ['user', userId] : ['credential', credentialKey]
  return createHash('sha256').update(JSON.stringify([new URL(base).href, ...subject])).digest('hex')
}

export function dshHost(
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  env: Record<string, string | undefined> = process.env,
): string {
  const electron = versions.electron
  if (!electron) return 'cli'
  const prefix = isNeigongDesktop(versions, env) ? 'neigong-desktop' : 'dsh-desktop'
  const version = detectDesktopVersion(versions, env) || 'unknown'
  const target = detectDesktopTarget(platform, arch)
  return target ? `${prefix}/${version}/${target}` : `${prefix}/${version}`
}

/** 一次请求所用的账号：哪个企业、哪枚令牌、账号指纹。多步操作把它从第一步带到后面几步，保证前后是同一个账号。 */
export interface HttpScope {
  base: string
  token?: string
  key: string
}

export class HttpClient {
  constructor(private tokens: TokenManager) {}

  async scope(): Promise<HttpScope> {
    const base = this.tokens.config.base
    // resolve 读之前会先续期：这里的令牌每次都是现在能用的那枚
    const current = await this.tokens.resolve()
    if (base !== this.tokens.config.base) throw new Error('企业连接已切换，请刷新后重试')
    const token = current?.value
    // 账号指纹用登录标识算：同一次登录续期会换访问令牌，但那不是换了账号。
    // 没有登录标识的（不是经登录得到的令牌）退回到用令牌算，和以前一样
    const identity = (token ? await this.tokens.resolveLoginId() : undefined) ?? token
    return { base, token, key: createHash('sha256').update(JSON.stringify([base, identity ?? ''])).digest('hex') }
  }

  async fetch(path: string, init: RequestInit = {}, timeoutMs = 30_000, scope?: HttpScope): Promise<Response> {
    // 发请求前先让访问令牌保持新鲜（resolve 读之前会先续期）：作用域里那枚可能已经过期（电脑睡了一觉，或者上一步用了很久）。
    // 续期失败（比如断网）就用手里的令牌照常发，由服务端裁决
    const current = await this.scope()
    // 调用方指定了账号（多步操作的前几步），而现在登录的是另一个账号：不能拿别人的身份发这一步
    if (scope && scope.key !== current.key) throw new Error('企业账号已切换，请刷新后重试')
    const { base } = current
    if (!base) throw new Error('请先在企业连接设置中填写服务器地址。')
    let token = current.token
    let response = await this.send(base, path, init, timeoutMs, token)
    if (response.status === 401 && token) {
      const code = (await response.clone().json().catch(() => null) as { code?: string } | null)?.code
      if (code === 'token_expired' && (await this.tokens.resolveRefresh()) !== undefined) {
        // 本地记的过期时间可能有偏差：强制续一次期再重试一遍。
        // 被拒的话 forceRefresh 已经把这次登录清掉并返回 undefined，那就把 401 原样交回去；
        // 断网的话令牌保留，这里也不清——刷新令牌多半还有效，下次再续
        const renewed = await this.tokens.forceRefresh().catch(() => undefined)
        if (renewed) {
          const again = await this.scope()
          if (again.key === current.key) {
            token = renewed
            response = await this.send(again.base, path, init, timeoutMs, token)
          }
        }
      } else if (code?.startsWith('token_') && base === this.tokens.config.base) {
        // 没有刷新令牌的长期令牌失效，或者令牌被吊销、账号被停用：清掉这次登录
        await this.tokens.invalidate(token)
      }
    }
    return response
  }

  private async send(base: string, path: string, init: RequestInit, timeoutMs: number, token: string | undefined): Promise<Response> {
    const headers = new Headers(init.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    const config = this.tokens.config
    if (!headers.has('X-Ent-Client')) headers.set('X-Ent-Client', `dsh-enterprise-connect/${config.version || 'dev'}`)
    if (!headers.has('X-Ent-Host')) headers.set('X-Ent-Host', dshHost())
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const signal = init.signal && timeout ? AbortSignal.any([init.signal, timeout]) : (timeout ?? init.signal ?? undefined)
    return fetch(`${base}${path}`, { ...init, headers, signal })
  }

  async json<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
    const response = await this.fetch(path, init, timeoutMs)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json() as Promise<T>
  }
}
