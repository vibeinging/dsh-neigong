import type { CatalogApp } from './skills.js'
import type { HttpClient } from './http.js'
import type { PluginConfig } from './dsh.js'
import { capabilityName } from './expert-sessions.js'

export interface CatalogExpert extends CatalogApp {
  enabled: boolean
}

export interface CatalogLibrarySkill {
  name: string
  title: string
  description: string
  when_to_use?: string
  delivery?: 'auto' | 'optional'
  enabled: boolean
  asset_id?: number
}

export async function readCapabilityCatalog(http: HttpClient, config: PluginConfig) {
  const base = config.base
  const result = await http.json<{
    experts?: CatalogExpert[]
    skill_library?: CatalogLibrarySkill[]
    skills?: (CatalogLibrarySkill & { kind: string })[]
  }>('/api/agent/catalog')
  if (base !== config.base) throw new Error('企业连接已切换，请刷新后重试')
  return {
    experts: result.experts ?? [],
    skills: result.skill_library ?? result.skills?.filter(skill => skill.kind === 'skill').map(skill => ({ ...skill, enabled: true })) ?? [],
  }
}

interface ConnectionEntry {
  id?: number
  slug: string
  title: string
  description: string
  state: 'ready' | 'authorized' | 'authorize' | 'disabled' | 'request' | 'pending' | 'no-tools'
  detail_url?: string
}

interface ConnectionsResponse {
  connections: {
    id: number
    slug: string
    title: string
    description: string
    enabled: boolean
    tools: string[]
    credential?: { filled: boolean; mode: string }
  }[]
  requestable: Pick<ConnectionEntry, 'slug' | 'title' | 'description'>[]
  requests: { slug: string; status: string }[]
}

export async function readConnections(http: HttpClient, config: PluginConfig): Promise<ConnectionEntry[]> {
  const base = config.base
  const response = await http.fetch('/api/agent/connections')
  if (response.status === 404) return []
  if (!response.ok || base !== config.base) throw new Error('无法读取企业连接，请刷新后重试')
  const data = await response.json() as ConnectionsResponse
  const pending = new Set(data.requests.filter(request => request.status === 'pending').map(request => request.slug))
  const known: ConnectionEntry[] = data.connections.map(({ id, slug, title, description, enabled, tools, credential }) => {
    let state: ConnectionEntry['state'] = 'ready'
    if (!enabled) state = 'disabled'
    else if (!tools.length) state = 'no-tools'
    else if (credential && credential.mode !== 'ee_jwt') state = credential.filled ? 'authorized' : 'authorize'
    return { id, slug, title, description, state, detail_url: `${base}/assets/${id}` }
  })
  return [...known, ...data.requestable.map(item => ({ ...item, state: pending.has(item.slug) ? 'pending' as const : 'request' as const }))]
}

export async function requestConnection(http: HttpClient, slug: string, reason: string): Promise<void> {
  if (typeof slug !== 'string' || slug.length > 48 || !capabilityName.test(slug)
    || typeof reason !== 'string' || !reason.trim() || Array.from(reason).length > 500) throw new Error('请填写申请用途，最多 500 个字符')
  const response = await http.fetch('/api/agent/connection-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug, reason }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(body?.error ?? '申请失败，请刷新后重试')
  }
}
