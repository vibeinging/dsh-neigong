import { fetchAppSession } from './expert-sessions.js'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome } from './config.js'
import { documentLink, documentNames, taskLinks, type DocumentSource } from './document-source.js'
import type { DshContext } from './dsh.js'
import { accountKey, type HttpClient } from './http.js'
import type { MeetingCLI } from './meeting-cli.js'
import { TencentDocuments } from './tencent-documents.js'
import type { DocumentConnectionRequest } from './types.js'

type Expert = { base: string; user_id: number; asset_id: number; name: string; document_sources?: DocumentSource[] }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function registerDocumentConnectors(ctx: DshContext, http: HttpClient, meetings: MeetingCLI,
  expertFor: (id: string) => Expert | undefined, isApp: (id: string) => boolean, publishedSources: () => Promise<string[]>) {
  const home = path.join(dshHome(), 'dsh-ent')
  const tencent = new TencentDocuments(() => ctx.get('credentials'))
  ctx.effect(() => () => tencent.dispose())
  const pending = new Map<string, Set<Promise<void>>>()
  const sessionDir = (id: string) => path.join(home, 'document-links', digest(id))
  const eligible = (id: string) => /^session-[a-f0-9-]{36}$/.test(id) && !isApp(id)

  async function access(source: DocumentSource, signal?: AbortSignal) {
    const scope = await http.scope()
    const res = await http.fetch('/api/agent/connections', { signal }, 10000, scope)
    if (!res.ok) throw new Error('无法读取企业连接器，请检查企业登录后重试。')
    const list = await res.json() as { user_id: number; connections: { document_source?: string; enabled: boolean }[] }
    if (!Number.isSafeInteger(list.user_id) || list.user_id < 1 || scope.key !== (await http.scope()).key)
      throw new Error('企业账号或服务已变化，请刷新后重试。')
    if (!list.connections.some(row => row.document_source === source && row.enabled))
      throw new Error('当前账号无权使用' + documentNames[source] + '。请到能力中心的连接器目录查看开通状态。')
    return accountKey(scope.base, list.user_id, '')
  }

  ctx.on('session/event', (session, event) => {
    const id = session.id
    if (event.type !== 'user/message' || event.data.source?.kind !== 'user' || !Array.isArray(event.data.content) || !eligible(id)) return
    const urls = new Set<string>()
    for (const part of event.data.content) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue
      for (const raw of taskLinks(part.text)) {
        const link = documentLink(raw)
        if (link) urls.add(link.url)
      }
    }
    if (!urls.size) return
    // Pin the submitting employee before allowing any tool to use this message.
    const remember = async () => {
      const scope = await http.scope()
      const res = await http.fetch('/api/agent/whoami', {}, 10000, scope)
      if (!res.ok) return
      const { user_id } = await res.json() as { user_id: number }
      if (!Number.isSafeInteger(user_id) || user_id < 1 || scope.key !== (await http.scope()).key) return
      const dir = path.join(sessionDir(id), accountKey(scope.base, user_id, ''))
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      for (const url of urls) fs.closeSync(fs.openSync(path.join(dir, digest(url)), 'a', 0o600))
    }
    const jobs = pending.get(id) ?? new Set<Promise<void>>()
    pending.set(id, jobs)
    const job = remember().catch(() => {}).finally(() => {
      jobs.delete(job)
      if (!jobs.size) pending.delete(id)
    })
    jobs.add(job)
  })

  if (ctx.tools) ctx.effect(() => ctx.tools.register({
    name: 'read_shared_document',
    description: '用户在当前会话发送腾讯文档、飞书文档或飞书知识库文字页面链接时，使用本工具读取正文，再按用户的要求回答。',
    parameters: { type: 'object', properties: { url: { type: 'string', description: '本会话中用户提供的文档链接' } }, required: ['url'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    execute: async ({ url }: { url: string }, { agent, signal }: { agent: { id: string }; signal: AbortSignal }) => {
      const id = agent.id, link = documentLink(url)
      if (!eligible(id) || !link) throw new Error('请在普通或应用会话中提供飞书文档或腾讯文档的文字页面链接。')
      const expert = expertFor(id)
      if (expert && !expert.document_sources?.includes(link.source)) throw new Error('此应用未配置该文档连接器。')
      await Promise.all(pending.get(id) ?? [])
      const check = async () => {
        const owner = await access(link.source, signal)
        if (expert) {
          const scope = await http.scope()
          const res = await fetchAppSession(http, expert.name, 'document', signal, scope)
          const data = res.ok ? await res.json() as Expert : undefined
          if (!data || owner !== accountKey(expert.base, expert.user_id, '') || scope.base !== expert.base || data.user_id !== expert.user_id
            || data.asset_id !== expert.asset_id || !data.document_sources?.includes(link.source) || scope.key !== (await http.scope()).key)
            throw new Error('当前账号或应用无权使用该文档连接器。')
        }
        return owner
      }
      const owner = await check()
      const marker = path.join(sessionDir(id), owner, digest(link.url))
      // Existing expert sessions already recorded these digests under their pinned account.
      const legacy = expert && path.join(home, 'expert-sessions', id + '.documents', digest(link.url))
      if (!fs.existsSync(marker) && !(legacy && fs.existsSync(legacy))) throw new Error('请将需要读取的文档链接发到本会话。')
      const content = link.source === 'feishu-docs' ? await meetings.document(owner, link, signal) : await tencent.read(owner, link.token, signal)
      if (await check() !== owner) throw new Error('企业账号已切换，请重新发送链接。')
      return content
    },
  }, { when: async ({ agent }: { agent: { id: string } }) => {
    if (!eligible(agent.id)) return false
    const expert = expertFor(agent.id)
    // The host admits tools before it records the first user message of a turn.
    const published = await publishedSources().catch(() => [])
    return published.some(source => Object.hasOwn(documentNames, source) && (!expert || expert.document_sources?.includes(source as DocumentSource)))
  } }))

  return async ({ owner, source, connect, disconnect, cancel }: DocumentConnectionRequest) => {
    if (!Object.hasOwn(documentNames, source)) throw new Error('文档来源无效')
    const check = async () => { if (await access(source) !== owner) throw new Error('企业账号已切换，请刷新后重试。') }
    await check()
    const result = source === 'feishu-docs' ? await meetings.connection(owner, source, connect)
      : await tencent.connection(owner, disconnect ? 'disconnect' : cancel ? 'cancel' : connect ? 'connect' : 'status', check)
    await check()
    return result
  }
}
