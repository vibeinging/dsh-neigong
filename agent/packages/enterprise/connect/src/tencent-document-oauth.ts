import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { openBrowser } from './device.js'

const origin = 'https://docs.qq.com'
export const tencentDocsEndpoint = origin + '/openapi/mcp'
const readScope = 'docs:read'
const writeScope = 'docs:write'
const grantLifetime = 5 * 60_000

export interface TencentGrant {
  id: string
  clientId: string
  tokenEndpoint: string
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[]
}

export class ExpiredDocumentGrant extends Error {
  constructor() { super('腾讯文档授权已失效，请重新授权。') }
}

function official(value: unknown) {
  if (typeof value !== 'string') throw new Error('腾讯文档授权地址不可用。')
  const url = new URL(value)
  if (url.origin !== origin || url.username || url.password || url.hash) throw new Error('腾讯文档授权地址无效。')
  return url.href
}

async function oauthRequest(url: string, init: RequestInit, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(official(url), { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body || body.error) {
    if (body?.error === 'invalid_grant' || body?.error === 'invalid_client') throw new ExpiredDocumentGrant()
    throw new Error('腾讯文档授权服务暂时不可用，请重试。')
  }
  return body
}

async function exchange(
  base: Pick<TencentGrant, 'id' | 'clientId' | 'tokenEndpoint'>,
  params: Record<string, string>,
  requestedScopes: string[],
  signal?: AbortSignal,
  previousRefresh?: string,
  previousScopes?: string[],
): Promise<TencentGrant> {
  const value = await oauthRequest(base.tokenEndpoint, {
    method: 'POST',
    body: new URLSearchParams({ ...params, client_id: base.clientId, resource: tencentDocsEndpoint }),
  }, signal)
  const returnedScopes = typeof value.scope === 'string'
    ? value.scope.trim().split(/\s+/).filter(Boolean)
    : undefined
  if (
    typeof value.access_token !== 'string' ||
    !/^[!-~]+$/.test(value.access_token) ||
    value.token_type?.toLowerCase() !== 'bearer' ||
    (returnedScopes !== undefined && (!returnedScopes.includes(readScope) || !returnedScopes.every((s: string) => requestedScopes.includes(s))))
  ) {
    throw new Error('腾讯未返回有效的文档授权。')
  }
  const scopes = returnedScopes ?? previousScopes ?? requestedScopes
  return {
    ...base,
    accessToken: value.access_token,
    refreshToken: value.refresh_token || previousRefresh,
    expiresAt: Number(value.expires_in) > 0 ? Date.now() + Number(value.expires_in) * 1000 : undefined,
    scopes,
  }
}

export function refreshTencentGrant(grant: TencentGrant, signal?: AbortSignal) {
  if (!grant.refreshToken) throw new ExpiredDocumentGrant()
  const requested = grant.scopes?.length ? grant.scopes : [readScope]
  return exchange(grant, { grant_type: 'refresh_token', refresh_token: grant.refreshToken }, requested, signal, grant.refreshToken, grant.scopes)
}

type Waiting = { state: 'waiting'; url: string; flow: string }
type Commit = (grant: TencentGrant, signal: AbortSignal) => Promise<void>

/** The verifier and listener belong to one local employee and expire together. */
export class TencentDocumentOAuth {
  private pending = new Map<string, { controller: AbortController; link: Promise<Waiting> }>()
  private notices = new Map<string, string>()

  current(owner: string) { return this.pending.get(owner)?.link }
  notice(owner: string) { return this.notices.get(owner) }

  cancel(owner: string) {
    this.pending.get(owner)?.controller.abort()
    this.notices.delete(owner)
  }

  dispose() {
    for (const key of this.pending.keys()) this.cancel(key)
    this.notices.clear()
  }

  start(owner: string, check: () => Promise<void>, commit: Commit): Promise<Waiting> {
    const existing = this.current(owner)
    if (existing) return existing
    this.notices.delete(owner)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      this.notices.set(owner, '腾讯文档授权已超时，可以重新授权。')
      controller.abort()
    }, grantLifetime)
    timer.unref()
    controller.signal.addEventListener('abort', () => {
      clearTimeout(timer)
      this.pending.delete(owner)
    }, { once: true })
    const link = this.listen(owner, controller, check, commit).catch((error) => { controller.abort(); throw error })
    this.pending.set(owner, { controller, link })
    return link
  }

  private async listen(owner: string, controller: AbortController, check: () => Promise<void>, commit: Commit): Promise<Waiting> {
    const signal = controller.signal
    const meta = await oauthRequest(origin + '/.well-known/oauth-authorization-server', {}, signal)
    const supported: string[] = Array.isArray(meta.scopes_supported) ? meta.scopes_supported : []
    if (meta.issuer !== origin || !meta.code_challenge_methods_supported?.includes('S256') || !supported.includes(readScope)) {
      throw new Error('腾讯文档暂未提供桌面只读授权。')
    }
    const requestedScopes = supported.includes(writeScope) ? [readScope, writeScope] : [readScope]
    const scope = requestedScopes.join(' ')
    const auth = new URL(official(meta.authorization_endpoint))
    const tokenEndpoint = official(meta.token_endpoint)
    const registration = official(meta.registration_endpoint)
    const server = createServer()
    const listening = once(server, 'listening', { signal })
    server.listen({ host: '127.0.0.1', port: 0, signal })
    await listening
    server.unref()
    const host = '127.0.0.1:' + (server.address() as AddressInfo).port
    const redirectUri = 'http://' + host + '/oauth/callback'
    const client = await oauthRequest(registration, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Ent Desktop', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none', scope }),
    }, signal)
    if (typeof client.client_id !== 'string' || !client.client_id || !client.redirect_uris?.includes(redirectUri)) throw new Error('腾讯文档未接受本机回调地址。')
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    const flow = randomUUID()
    const params = { response_type: 'code', scope, resource: tencentDocsEndpoint, redirect_uri: redirectUri, client_id: client.client_id,
      state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }
    for (const [name, value] of Object.entries(params)) auth.searchParams.set(name, value)
    let claimed = false
    server.on('request', async (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      let callback: URL
      try { callback = new URL(req.url || '/', redirectUri) } catch { res.writeHead(400).end(); return }
      if (req.method !== 'GET' || req.headers.host !== host || callback.origin !== 'http://' + host || callback.pathname !== '/oauth/callback'
        || callback.searchParams.get('state') !== state || claimed || signal.aborted) {
        res.writeHead(400).end('授权请求无效。'); return
      }
      claimed = true
      let failure = '腾讯文档授权未完成，请返回 Ent 重试。'
      try {
        const code = callback.searchParams.get('code')
        if (callback.searchParams.has('error') || !code) {
          failure = '腾讯文档授权未获同意，可以返回 Ent 重新授权。'
          throw new Error()
        }
        await check()
        const grant = await exchange({ id: flow, clientId: client.client_id, tokenEndpoint },
          { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, requestedScopes, signal)
        await commit(grant, signal)
        res.end('腾讯文档已连接。请返回 Ent 继续任务，可以关闭此页。')
      } catch {
        if (!signal.aborted) this.notices.set(owner, failure)
        res.writeHead(400).end(failure)
      } finally { controller.abort() }
    })
    await check()
    signal.throwIfAborted()
    openBrowser(auth.href)
    return { state: 'waiting', url: auth.href, flow }
  }
}
