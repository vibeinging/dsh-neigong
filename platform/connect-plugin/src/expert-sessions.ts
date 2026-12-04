import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome } from './config.js'
import type { DshContext, PluginConfig } from './dsh.js'
import type { HttpClient } from './http.js'

export const capabilityName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

interface ExpertBinding {
  name: string
  title: string
  content: string
  version: number
  asset_id: number
  user_id: number
  base: string
}

export function registerExpertSessions(ctx: DshContext, config: PluginConfig, http: HttpClient) {
  const dir = path.join(dshHome(), 'dsh-ent', 'expert-sessions')
  const fileFor = (id: string) => path.join(dir, `${id}.json`)
  const read = (id: string): ExpertBinding | undefined => {
    if (typeof id !== 'string' || !/^session-[a-f0-9-]{36}$/.test(id)) return undefined
    try {
      const value = JSON.parse(fs.readFileSync(fileFor(id), 'utf8')) as ExpertBinding
      if (!value || !capabilityName.test(value.name) || typeof value.base !== 'string'
        || typeof value.title !== 'string' || typeof value.content !== 'string'
        || !Number.isInteger(value.version) || !Number.isInteger(value.asset_id) || !Number.isInteger(value.user_id)) {
        throw new Error('专家会话记录格式有误')
      }
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  ctx.on('api-session/reserved', (id: string) => {
    if (read(id)) return true
  })
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    if (step !== 1) return next()
    const expert = read(agent.id)
    if (!expert) return next()
    if (expert.base !== config.base) throw new Error('请切回创建此专家会话的企业服务')
    const access = await http.fetch(`/api/agent/experts/${encodeURIComponent(expert.name)}?check=1`, { signal }, 10_000)
    if ([401, 403, 404].includes(access.status)) throw new Error('这位专家已不再可用，请检查企业登录和专家权限')
    if (!access.ok) throw new Error('暂时无法检查专家权限，请重试')
    const identity = await access.json() as { asset_id: number; user_id: number }
    if (identity.asset_id !== expert.asset_id || identity.user_id !== expert.user_id) {
      throw new Error('这段专家会话属于另一个企业账号或旧专家')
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
    async start(name: string, workspaceId?: string) {
      if (typeof name !== 'string' || name.length > 48 || !capabilityName.test(name)) throw new Error('专家名称不合法')
      const sessions = ctx.get('sessionController')
      if (!prompt || !sessions) throw new Error('此版本的 Agent 暂不支持专家会话')
      const base = config.base
      const response = await http.fetch(`/api/agent/experts/${encodeURIComponent(name)}`)
      if (!response.ok) throw new Error('无法打开这位专家，请刷新后重试')
      const detail = await response.json() as ExpertBinding
      if (base !== config.base) throw new Error('企业连接已切换，请刷新后重试')
      const { title, content, version, asset_id, user_id } = detail
      if (!title || !content || !Number.isInteger(version) || !Number.isInteger(asset_id) || !Number.isInteger(user_id)) {
        throw new Error('专家资料不完整')
      }
      const id = `session-${randomUUID()}`
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = fileFor(id)
      fs.writeFileSync(file, JSON.stringify({ name, title, content, version, asset_id, user_id, base }), { mode: 0o600, flag: 'wx' })
      try {
        const created = await sessions.create({ sessionId: id, workspaceId })
        if (created.sessionId !== id) throw new Error('宿主未能创建独立的专家会话')
        return id
      } catch (error) {
        fs.rmSync(file, { force: true })
        throw error
      }
    },
    label(id: string) {
      const expert = read(id)
      return expert ? { title: expert.title, version: expert.version } : null
    },
  }
}
