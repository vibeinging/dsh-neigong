import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome } from './config.js'
import type { DshContext, PluginConfig } from './dsh.js'
import { accountKey, type HttpClient, type HttpScope } from './http.js'
import type { MeetingCLI } from './meeting-cli.js'
import { meetingLink, type MeetingSource } from './meeting-source.js'
import { type DocumentSource } from './document-source.js'

export const capabilityName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export async function fetchAppSession(http: HttpClient, name: string, check: '' | '1' | 'document' | 'meeting', signal?: AbortSignal, scope?: HttpScope) {
  const slug = encodeURIComponent(name)
  const query = check ? '?check=' + check : ''
  const options = signal ? { signal } : {}
  const timeout = check ? 10_000 : 30_000
  const response = await http.fetch('/api/agent/apps/' + slug + '/session' + query, options, timeout, scope)
  if (response.status !== 404) return response
  // Older enterprise servers expose the same guarded lookup under this route.
  return http.fetch('/api/agent/experts/' + slug + query, options, timeout, scope)
}

interface ExpertBinding {
  name: string
  title: string
  content: string
  version: number
  asset_id: number
  user_id: number
  base: string
  meeting_sources?: MeetingSource[]
  document_sources?: DocumentSource[]
}

export function registerExpertSessions(ctx: DshContext, config: PluginConfig, http: HttpClient, meetings: MeetingCLI) {
  const dir = path.join(dshHome(), 'dsh-ent', 'expert-sessions')
  const fileFor = (id: string) => path.join(dir, `${id}.json`)
  const read = (id: string): ExpertBinding | undefined => {
    if (typeof id !== 'string' || !/^session-[a-f0-9-]{36}$/.test(id)) return undefined
    try {
      const value = JSON.parse(fs.readFileSync(fileFor(id), 'utf8')) as ExpertBinding
      if (!value || !capabilityName.test(value.name) || typeof value.base !== 'string'
        || typeof value.title !== 'string' || typeof value.content !== 'string'
        || !Number.isInteger(value.version) || !Number.isInteger(value.asset_id) || !Number.isInteger(value.user_id)) {
        throw new Error('应用会话记录格式有误')
      }
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  ctx.on('api-session/reserved', (id: string) => {
    try {
      if (read(id)) return true
    } catch {
      return true
    }
  })
  ctx.on('api-session/filter-visible', async (ids: string[], hidden: Set<string>) => {
    const owned: { id: string; owner: string }[] = []
    for (const id of ids) {
      let expert: ExpertBinding | undefined
      try {
        expert = read(id)
      } catch {
        continue
      }
      if (expert) owned.push({ id, owner: accountKey(expert.base, expert.user_id, '') })
    }
    if (!owned.length) return
    const scope = await http.scope().catch(() => undefined)
    let currentOwner = ''
    if (scope?.token) {
      const res = await http.fetch('/api/agent/whoami', undefined, 5_000, scope).catch(() => undefined)
      const me = res?.ok ? await res.json().catch(() => undefined) as { user_id?: number } | undefined : undefined
      if (me?.user_id) currentOwner = accountKey(scope.base, me.user_id, '')
    }
    for (const row of owned) {
      if (!currentOwner || row.owner !== currentOwner) hidden.add(row.id)
    }
  })
  async function checkAccess(id: string, signal: AbortSignal): Promise<string | undefined> {
    const expert = read(id)
    if (!expert) return
    if (expert.base !== config.base) return '请切回创建此应用会话的企业服务'
    const access = await fetchAppSession(http, expert.name, '1', signal).catch(() => undefined)
    if (access && [401, 403, 404].includes(access.status)) return '此应用已不再可用，请检查企业登录和应用权限'
    if (access?.status === 409) return '请点会话顶部的应用名称，办理所需权限后继续。'
    if (!access?.ok) return '暂时无法检查应用权限，请重试'
    const identity = await access.json() as { asset_id: number; user_id: number }
    if (identity.asset_id !== expert.asset_id || identity.user_id !== expert.user_id) {
      return '这段应用会话属于另一个企业账号或旧应用'
    }
  }
  ctx.on('api-session/check-prompt', checkAccess)
  async function sourceAccess(name: string, owner: string, source: MeetingSource, signal?: AbortSignal, assetId?: number) {
    if (!capabilityName.test(name) || (source !== 'feishu' && source !== 'tencent')) throw new Error('来源无效')
    const scope = await http.scope()
    const res = await fetchAppSession(http, name, 'meeting', signal, scope)
    if (!res.ok) throw new Error('应用权限已变化，请刷新应用详情')
    const expert = await res.json() as ExpertBinding
    if (!Number.isSafeInteger(expert.user_id) || expert.user_id < 1 || accountKey(scope.base, expert.user_id, '') !== owner
      || (assetId !== undefined && expert.asset_id !== assetId)
      || !expert.meeting_sources?.includes(source)
      || scope.key !== (await http.scope()).key) throw new Error('当前账号或应用无权使用该来源')
  }
  if (ctx.tools) ctx.effect(() => ctx.tools.register({
    name: 'read_meeting_transcript',
    description: '读取员工提供的飞书妙记或腾讯会议录制链接的逐字稿。原文可用于复盘决策和整理行动项。',
    parameters: { type: 'object', properties: { url: { type: 'string', description: '员工提供的会后录制或妙记链接' } }, required: ['url'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    execute: async ({ url }: { url: string }, exec: { agent: { id: string }; signal: AbortSignal }) => {
      const expert = read(exec.agent.id)
      const link = meetingLink(url)
      if (!link) throw new Error('请提供飞书妙记或腾讯会议录制分享链接。也可以直接粘贴会议笔记。')
      if (!expert?.meeting_sources?.includes(link.source)) throw new Error('此应用未启用该会议来源')
      const owner = accountKey(expert.base, expert.user_id, '')
      const check = () => sourceAccess(expert.name, owner, link.source, exec.signal, expert.asset_id)
      await check()
      const text = await meetings.transcript(owner, link, exec.signal)
      await check()
      return text
    },
  }, { when: ({ agent }: { agent: { id: string } }) => !!read(agent.id)?.meeting_sources?.length }))
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    if (step === 1) {
      const reason = await checkAccess(agent.id, signal)
      if (reason) throw new Error(reason)
    }
    return next()
  })
  const prompt = ctx.get('systemPrompt')
  if (prompt) ctx.effect(() => prompt.section({
    name: 'dsh-ent:expert',
    order: 10000,
    interpolate: false,
    text: ({ agent }: { agent?: { id: string } }) => agent ? read(agent.id)?.content ?? '' : '',
  }))

  return {
    async meetingConnection({ name, owner, source, connect }: { name: string; owner: string; source: 'feishu' | 'tencent'; connect: boolean }) {
      if (source !== 'feishu' && source !== 'tencent') throw new Error('会议来源无效')
      await sourceAccess(name, owner, source)
      const result = await meetings.connection(owner, source, connect)
      await sourceAccess(name, owner, source)
      return result
    },
    binding: read,
    async start(name: string, workspaceId?: string) {
      if (typeof name !== 'string' || name.length > 48 || !capabilityName.test(name)) throw new Error('应用名称不合法')
      const sessions = ctx.get('sessionController')
      if (!prompt || !sessions) throw new Error('此版本的 Agent 暂不支持应用会话')
      const scope = await http.scope()
      const base = scope.base
      const response = await fetchAppSession(http, name, '', undefined, scope)
      if (response.status === 409) throw new Error('所需能力有变化，请刷新应用详情后继续')
      if (!response.ok) throw new Error('无法打开此应用，请刷新后重试')
      const detail = await response.json() as ExpertBinding & { server_name?: string }
      if (scope.key !== (await http.scope()).key) throw new Error('企业账号已切换，请刷新后重试')
      const { title, version, asset_id, user_id } = detail
      const content = detail.server_name ? detail.content?.replaceAll(`mcp__${detail.server_name}__`, `mcp__${config.serverName}__`) : detail.content
      if (!title || !content || !Number.isInteger(version) || !Number.isInteger(asset_id) || !Number.isInteger(user_id)) {
        throw new Error('应用资料不完整')
      }
      const id = `session-${randomUUID()}`
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = fileFor(id)
      fs.writeFileSync(file, JSON.stringify({ name, title, content, version, asset_id, user_id, base, meeting_sources: detail.meeting_sources, document_sources: detail.document_sources }), { mode: 0o600, flag: 'wx' })
      try {
        const created = await sessions.create({ sessionId: id, workspaceId })
        if (created.sessionId !== id) throw new Error('宿主未能创建独立的应用会话')
        return id
      } catch (error) {
        fs.rmSync(file, { force: true })
        throw error
      }
    },
    label(id: string) {
      const expert = read(id)
      return expert ? { name: expert.name, title: expert.title, version: expert.version, owner: accountKey(expert.base, expert.user_id, ''), ...(expert.meeting_sources ? { meeting_sources: expert.meeting_sources } : {}), ...(expert.document_sources ? { document_sources: expert.document_sources } : {}) } : null
    },
  }
}
