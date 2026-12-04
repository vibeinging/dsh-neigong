import { documentText } from './document-source.js'

import { ExpiredDocumentGrant, refreshTencentGrant, TencentDocumentOAuth, tencentDocsEndpoint, type TencentGrant } from './tencent-document-oauth.js'

type Stored = { kind: 'api-key'; key: string } | { kind: 'grant'; payload: TencentGrant }
interface Credentials {
  readRecord(key: string): Promise<Stored | undefined>
  modifyRecord(key: string, change: (current: Stored | undefined) => Promise<Stored | undefined>): Promise<Stored | undefined>
  deleteRecord(key: string): Promise<void>
}

async function request(token: string, method: 'tools/list' | 'tools/call', params: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000)
  const response = await fetch(tencentDocsEndpoint, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (response.status === 401) throw new ExpiredDocumentGrant()
    throw new Error('腾讯文档暂时无法读取，请确认网络和文档查看权限。')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 4 * 1024 * 1024) {
      await reader.cancel()
      throw new Error('腾讯文档返回的内容过大，请提供需要处理的章节。')
    }
    chunks.push(value)
  }
  const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (reply.id !== 1 || reply.error || !reply.result) throw new Error('腾讯文档接口返回错误，请检查连接后重试。')
  return reply.result
}

export class TencentDocuments {
  private oauth = new TencentDocumentOAuth()
  constructor(private credentials: () => Credentials | undefined) {}
  dispose() { this.oauth.dispose() }

  private store(owner: string) {
    const store = this.credentials()
    if (!/^[0-9a-f]{64}$/.test(owner) || !store?.readRecord) throw new Error('此终端无法保存个人文档授权。')
    return { store, key: 'dsh-ent/tencent-docs-' + owner }
  }

  private async authorized<T>(owner: string, action: (header: string) => Promise<T>, signal?: AbortSignal) {
    const { key, store } = this.store(owner)
    const stored = await store.readRecord(key)
    if (!stored) throw new ExpiredDocumentGrant()
    if (stored.kind === 'api-key') {
      const result = await action(stored.key)
      const latest = await store.readRecord(key)
      if (latest?.kind !== 'api-key' || latest.key !== stored.key) throw new Error('腾讯文档连接已变更，请重试。')
      return { result, flow: undefined }
    }
    let grant = stored.payload
    const renew = async () => {
      const updated = await store.modifyRecord(key, async (current) => {
        if (current?.kind !== 'grant' || current.payload.id !== grant.id) throw new ExpiredDocumentGrant()
        if (current.payload.accessToken !== grant.accessToken) return undefined
        return { kind: 'grant', payload: await refreshTencentGrant(current.payload, signal) }
      })
      if (updated?.kind !== 'grant' || updated.payload.id !== grant.id) throw new ExpiredDocumentGrant()
      grant = updated.payload
    }
    if (grant.expiresAt && grant.expiresAt <= Date.now() + 15000 && (grant.refreshToken || grant.expiresAt <= Date.now())) await renew()
    let result: T
    try { result = await action('Bearer ' + grant.accessToken) }
    catch (error) {
      if (!(error instanceof ExpiredDocumentGrant)) throw error
      await renew()
      result = await action('Bearer ' + grant.accessToken)
    }
    const latest = await store.readRecord(key)
    if (latest?.kind !== 'grant' || latest.payload.id !== grant.id) throw new Error('腾讯文档连接已变更，请重试。')
    return { result, flow: grant.id }
  }

  async connection(owner: string, action: 'status' | 'connect' | 'cancel' | 'disconnect', check: () => Promise<void>) {
    const { key, store } = this.store(owner)
    if (action === 'cancel' || action === 'disconnect') this.oauth.cancel(owner)
    if (action === 'disconnect') {
      await store.deleteRecord(key)
      return { state: 'authorize' as const }
    }
    const verify = async (header: string, signal?: AbortSignal) => {
      const result = await request(header, 'tools/list', {}, signal)
      if (!Array.isArray(result.tools) || !result.tools.some((tool: { name: string }) => tool.name === 'get_content')) {
        throw new Error('该腾讯文档账号尚未开通读取正文的能力。')
      }
    }
    if (action === 'connect') return this.oauth.start(owner, check, async (grant, signal) => {
      await verify('Bearer ' + grant.accessToken, signal)
      await store.modifyRecord(key, async () => {
        await check()
        signal.throwIfAborted()
        return { kind: 'grant', payload: grant }
      })
    })
    const pending = this.oauth.current(owner)
    if (pending) return pending
    const message = this.oauth.notice(owner)
    try {
      const { flow } = await this.authorized(owner, verify)
      return { state: 'ready' as const, ...(flow ? { flow } : {}), ...(message ? { message } : {}) }
    } catch (error) {
      if (error instanceof ExpiredDocumentGrant) return { state: 'authorize' as const, ...(message ? { message } : {}) }
      throw error
    }
  }

  async read(owner: string, fileId: string, signal: AbortSignal) {
    // Tencent's D-prefixed share URLs encode the MCP file_id in base64url.
    const decoded = fileId.startsWith('D') ? Buffer.from(fileId.slice(1), 'base64url').toString('utf8') : ''
    const canonical = /^[a-zA-Z0-9_-]+$/.test(decoded) && Buffer.from(decoded).toString('base64url') === fileId.slice(1) ? decoded : fileId
    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: 'get_content', arguments: { file_id: canonical } }, signal), signal).catch((error) => {
      if (error instanceof ExpiredDocumentGrant) throw new Error('请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。')
      throw error
    })
    const denied = '腾讯文档未返回正文，请打开原文向所有者申请查看权限，或检查该账号的文档服务权限。'
    if (result.isError) throw new Error(denied)
    let doc = result.structuredContent
    if (!doc) {
      try { doc = JSON.parse(result.content?.[0]?.text) } catch { throw new Error(denied) }
    }
    if (!doc || doc.error || (doc.code && doc.code !== 0)) throw new Error(denied)
    return documentText(doc.content)
  }
}
