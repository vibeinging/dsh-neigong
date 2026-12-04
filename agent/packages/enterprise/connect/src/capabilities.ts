import type { CatalogApp } from './skills.js'
import type { HttpClient } from './http.js'
import type { PluginConfig } from './dsh.js'
import { capabilityName } from './expert-sessions.js'

export interface CatalogExpert extends CatalogApp {
  meeting_sources?: import('./meeting-source.js').MeetingSource[]
  document_sources?: import('./document-source.js').DocumentSource[]
  enabled: boolean
  dependencies?: ExpertDependency[]
}

interface CatalogResponse {
  applications?: CatalogExpert[]
  apps?: CatalogApp[]
  available_apps?: CatalogApp[]
  experts?: CatalogExpert[]
  skill_library?: CatalogLibrarySkill[]
  skills?: (CatalogLibrarySkill & { kind: string })[]
}

export function catalogApplications(catalog: CatalogResponse): CatalogExpert[] {
  if (catalog.applications) return catalog.applications
  return [
    ...(catalog.apps ?? []).map(app => ({ ...app, enabled: true })),
    ...(catalog.available_apps ?? []).map(app => ({ ...app, enabled: false })),
    ...(catalog.experts ?? []).map(app => ({ ...app, launch: 'dedicated' as const })),
  ]
}

export interface ExpertDependency {
  kind: 'skill' | 'connection'
  name: string
  title: string
  state: ConnectionEntry['state'] | 'enable' | 'unavailable'
  asset_id?: number
  detail_url?: string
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
  const result = await http.json<CatalogResponse>('/api/agent/catalog')
  if (base !== config.base) throw new Error('企业连接已切换，请刷新后重试')
  return {
    applications: catalogApplications(result).map(expert => ({ ...expert,
      dependencies: expert.dependencies?.map(dep => ({ ...dep, detail_url: dep.asset_id ? `${base}/assets/${dep.asset_id}` : undefined })),
    })),
    skills: result.skill_library ?? result.skills?.filter(skill => skill.kind === 'skill').map(skill => ({ ...skill, enabled: true })) ?? [],
  }
}

interface ConnectionEntry {
  document_source?: import('./document-source.js').DocumentSource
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
    document_source?: ConnectionEntry['document_source']
    state?: ConnectionEntry['state']
    tools: string[]
    credential?: { filled: boolean; mode: string }
  }[]
  requestable: (Pick<ConnectionEntry, 'slug' | 'title' | 'description'> & { state?: 'pending' | 'request' })[]
  requests: { slug: string; status: string }[]
}

export async function readConnections(http: HttpClient, config: PluginConfig): Promise<ConnectionEntry[]> {
  const base = config.base
  const response = await http.fetch('/api/agent/connections')
  if (response.status === 404) return []
  if (!response.ok || base !== config.base) throw new Error('无法读取企业连接，请刷新后重试')
  const data = await response.json() as ConnectionsResponse
  const pending = new Set(data.requests.filter(request => request.status === 'pending').map(request => request.slug))
  const known: ConnectionEntry[] = data.connections.map(({ id, slug, title, description, enabled, tools, credential, document_source, state: reported }) => {
    let state: ConnectionEntry['state'] = 'ready'
    if (!enabled) state = 'disabled'
    else if (!tools.length) state = 'no-tools'
    else if (credential && credential.mode !== 'ee_jwt') state = credential.filled ? 'authorized' : 'authorize'
    return { id, slug, title, description, state: reported ?? state, document_source, detail_url: `${base}/assets/${id}` }
  })
  return [...known, ...data.requestable.map(item => ({ ...item, state: item.state ?? (pending.has(item.slug) ? 'pending' as const : 'request' as const) }))]
}

export interface AccessRequest {
  slug: string
  reason: string
  kind?: ExpertDependency['kind']
  app?: string
}

export async function requestAccess(http: HttpClient, { slug, reason, kind, app }: AccessRequest): Promise<void> {
  if (typeof slug !== 'string' || slug.length > 48 || !capabilityName.test(slug)
    || typeof reason !== 'string' || !reason.trim() || Array.from(reason).length > 500) throw new Error('请填写申请用途，最多 500 个字符')
  if (kind && kind !== 'skill' && kind !== 'connection') throw new Error('未知的权限类型')
  const endpoint = kind ? '/api/agent/access-requests' : '/api/agent/connection-requests'
  const response = await http.fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug, reason, kind, app }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(body?.error ?? '申请失败，请刷新后重试')
  }
}
