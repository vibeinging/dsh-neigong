import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AppBindings } from './app-bindings.js'
import { dshHome } from './config.js'
import type { DshContext } from './dsh.js'
import type { HttpClient } from './http.js'
import type { AppDirectory } from './skills.js'

export interface OpenAppRequest {
  owner: string
  name: string
  workspaceId: string
  resumeId?: string
}

interface AppSessionRecord {
  owner: string
  name: string
  title?: string
  version?: number
  asset_id?: number
  document_sources?: import('./document-source.js').DocumentSource[]
  content?: string
}

export function registerAppSessions(
  ctx: DshContext,
  directory: () => Promise<Pick<AppDirectory, 'owner' | 'apps'>>,
  http?: HttpClient,
) {
  const root = path.join(dshHome(), 'dsh-ent')
  const records = path.join(root, 'app-sessions')
  const bindings = (owner: string) => {
    if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('无法确认企业账号')
    return new AppBindings(path.join(root, 'accounts', owner, 'apps.json'))
  }
  function record(id: string): AppSessionRecord | undefined {
    if (!/^session-[a-f0-9-]{36}$/.test(id)) return
    try {
      return JSON.parse(fs.readFileSync(path.join(records, id), 'utf8')) as AppSessionRecord
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      if (error instanceof SyntaxError) return undefined
      throw error
    }
  }
  const fetchAppContent = async (name: string): Promise<string> => {
    if (!http) return ''
    try {
      const response = await http.fetch(`/api/agent/skills/${encodeURIComponent(name)}`, {}, 15_000)
      if (!response.ok) return ''
      const body = await response.json() as { content?: unknown }
      return typeof body?.content === 'string' ? body.content : ''
    } catch {
      return ''
    }
  }
  const changed = () => new Error('企业账号已切换，请重新打开应用')
  const matches = (owner: string, name: string, id: string) => {
    const saved = record(id)
    return saved?.owner === owner && saved.name === name
  }
  // Keep old unowned blank sessions out of the ordinary new-chat reuse pool.
  const legacy = new Set(Object.values(new AppBindings().list()).map(binding => binding.sessionId))
  ctx.on('api-session/reserved', (id: string) => {
    if (record(id) || legacy.has(id)) return true
  })
  ctx.on('api-session/filter-visible', async (ids: string[], hidden: Set<string>) => {
    const owned = ids.map(id => ({ id, saved: record(id) })).filter(row => row.saved)
    if (!owned.length) return
    const owner = await directory().then(current => current.owner, () => '')
    for (const row of owned) if (row.saved?.owner !== owner) hidden.add(row.id)
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const saved = record(agent.id)
    if (saved && saved.owner !== (await directory()).owner) throw changed()
    return next()
  })
  // 自动把微应用的完整角色与企业系统说明注入系统提示词，输入框无需暴露英文 /slug 即可直接以中文对话。
  const prompt = ctx.get('systemPrompt')
  if (prompt && typeof prompt.section === 'function') {
    ctx.effect(() => prompt.section({
      name: 'dsh-ent:app',
      order: 10000,
      interpolate: false,
      text: ({ agent }: { agent?: { id: string } }) => agent ? record(agent.id)?.content ?? '' : '',
    }))
  }
  return {
    bindings, matches,
    binding: (id: string) => record(id),
    isAppSession: (id: string) => !!record(id) || legacy.has(id),
    ownerOf: (id: string) => record(id)?.owner ?? '',
    label: (id: string) => {
      const saved = record(id)
      if (!saved?.title) return null
      return {
        name: saved.name,
        title: saved.title,
        version: saved.version ?? 1,
        owner: saved.owner,
        dedicated: false,
      }
    },
    async open({ owner, name, workspaceId, resumeId }: OpenAppRequest) {
      const current = await directory()
      if (owner !== current.owner) throw changed()
      const app = current.apps.find(item => item.name === name && item.launch !== 'dedicated')
      if (!app) throw new Error('当前账号没有这个应用')
      const store = bindings(owner)
      if (resumeId && store.list()[name]?.sessionId === resumeId && matches(owner, name, resumeId)) {
        const saved = record(resumeId)
        if (saved && saved.version === app.version) {
          if (!saved.content || !saved.title || saved.asset_id !== app.asset_id || JSON.stringify(saved.document_sources ?? null) !== JSON.stringify(app.document_sources ?? null)) {
            const content = saved.content || await fetchAppContent(name)
            const updated: AppSessionRecord = {
              owner, name,
              title: saved.title || app.title,
              version: app.version,
              ...(app.asset_id ? { asset_id: app.asset_id } : {}),
              ...(app.document_sources?.length ? { document_sources: app.document_sources } : {}),
              ...(content ? { content } : {}),
            }
            const file = path.join(records, resumeId)
            const tmp = `${file}.${process.pid}.tmp`
            fs.writeFileSync(tmp, JSON.stringify(updated), { mode: 0o600 })
            fs.renameSync(tmp, file)
          }
          return resumeId
        }
      }
      const sessions = ctx.get('sessionController')
      if (!sessions) throw new Error('请升级 Agent 后打开企业应用')
      const content = await fetchAppContent(name)
      const id = `session-${randomUUID()}`
      const payload: AppSessionRecord = {
        owner, name,
        title: app.title,
        version: app.version,
        ...(app.asset_id ? { asset_id: app.asset_id } : {}),
        ...(app.document_sources?.length ? { document_sources: app.document_sources } : {}),
        ...(content ? { content } : {}),
      }
      fs.mkdirSync(records, { recursive: true, mode: 0o700 })
      const file = path.join(records, id)
      fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600, flag: 'wx' })
      try {
        const created = await sessions.create({ sessionId: id, workspaceId })
        if (created.sessionId !== id) throw new Error('宿主未能创建独立的应用会话')
        if (owner !== (await directory()).owner) throw changed()
        store.bind(name, id)
        return id
      } catch (error) {
        fs.rmSync(file, { force: true })
        throw error
      }
    },
  }
}
