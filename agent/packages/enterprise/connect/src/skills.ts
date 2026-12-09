import type { DshContext, PluginConfig } from './dsh.js'
import { accountKey, type HttpClient } from './http.js'
import { RequiredPlugins } from './plugins.js'
import { catalogApplications } from './capabilities.js'
import type { DesktopUpdateManager } from './desktop-update.js'
import type { AppWorkbench } from './workbench.js'

export interface CatalogApp {
  name: string
  title: string
  description: string
  icon?: string
  starters: string[]
  launch: 'new' | 'resume' | 'dedicated'
  meeting_sources?: import('./meeting-source.js').MeetingSource[]
  document_sources?: import('./document-source.js').DocumentSource[]
  /** auto：默认生效，不能停用；optional：员工自己启用的。旧服务端没有这个字段 */
  delivery?: 'auto' | 'optional'
  version: number
  missing?: string[]
  asset_id?: number
  web_url?: string
  /** 网页上的应用详情（依赖与权限、一键申请） */
  detail_url?: string
  /** 开放了网页版：在网页查看时打开 /a/<名字>，而不是能力详情 */
  web?: boolean
  /** 分类标签（如 真实开源系统 / 经营治理 / 企业办公） */
  category?: string
  /** 「它能帮你做什么」亮点列表 */
  highlights?: string[]
  /** 绑定的企业系统连接 slug 列表 */
  connections?: string[]
  /** 右侧栏业务工作台；旧服务端没有这个字段 */
  workbench?: AppWorkbench
}

export interface AppDirectory {
  owner: string
  apps: CatalogApp[]
  available: CatalogApp[]
}

export interface SkillsHandle {
  documentSources: () => Promise<string[]>
  directory: () => Promise<AppDirectory>
  readBrand: () => Promise<any>
  readApps: () => Promise<CatalogApp[]>
  /** 范围内、自选、还没启用的微应用；旧服务端没有这一项，返回空数组 */
  readAvailableApps: () => Promise<CatalogApp[]>
  /** 立刻重新拉目录（登录或订阅变更后用），有变化就通知宿主刷新技能列表。force=true 时跳过复用正在进行的旧请求。 */
  refreshNow: (force?: boolean) => Promise<void>
  pluginWarnings: () => readonly string[]
}

export async function registerSkills(ctx: DshContext, config: PluginConfig, http: HttpClient, desktopUpdate?: DesktopUpdateManager): Promise<SkillsHandle> {
  type Snapshot = { scope: string; owner: string; base: string; etag: string; catalog: any }
  let cached: Snapshot | undefined
  let active = ''
  let pending: Promise<Snapshot | undefined> | undefined
  let invalidate: () => void = () => {}
  let required = new RequiredPlugins()
  const refresh = async (force = false): Promise<Snapshot | undefined> => {
    const scope = await http.scope()
    if (scope.key !== active) {
      active = scope.key
      cached = undefined
      pending = undefined
      required = new RequiredPlugins()
      invalidate()
    }
    if (!scope.token) {
      desktopUpdate?.clear()
      return undefined
    }
    if (pending) {
      if (!force) return pending
      await pending.catch(() => undefined)
    }
    const previous = force ? undefined : cached
    const read = async () => {
      let next: Snapshot | undefined
      try {
        const headers: Record<string, string> = previous?.etag ? { 'If-None-Match': previous.etag } : {}
        const response = await http.fetch('/api/agent/catalog', { headers }, 30_000, scope)
        if (response.status === 304) next = previous
        else if (response.ok) {
          const catalog = await response.json()
          next = { scope: scope.key, owner: accountKey(scope.base, catalog.user_id, scope.key), base: scope.base, etag: response.headers.get('etag') ?? '', catalog }
        } else if (response.status >= 500) next = previous
      } catch {
        next = previous
      }
      if (active !== scope.key || (await http.scope()).key !== scope.key) return undefined
      if (cached !== next) {
        cached = next
        invalidate()
      }
      if (next) {
        desktopUpdate?.applyCatalog(next.catalog?.desktop_update)
      }
      if (next && (previous !== next || required.warnings().length)) {
        await required.install(ctx, { ...config, base: scope.base }, next.catalog,
          (path, init) => http.fetch(path, init, 30_000, scope),
          async () => (await http.scope()).key === scope.key).catch(() => undefined)
        if (active !== scope.key || (await http.scope()).key !== scope.key) return undefined
      }
      return next
    }
    const flight = read()
    pending = flight
    try { return await flight } finally { if (pending === flight) pending = undefined }
  }
  ctx.effect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      await refresh().catch(() => undefined)
      if (alive) {
        timer = setTimeout(tick, (config.pollSeconds ?? 60) * 1000)
        timer.unref?.()
      }
    }
    void tick()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  })
  const directory = async (): Promise<AppDirectory> => {
    const state = await refresh()
    if (!state) throw new Error('请检查企业登录和连接后重试')
    const entries = (items: CatalogApp[] = []) => items.map(app => ({
      ...app, web_url: appWebUrl(state.base, app), detail_url: app.asset_id ? `${state.base}/assets/${app.asset_id}` : undefined,
    }))
    const apps = catalogApplications(state.catalog)
    return { owner: state.owner, apps: entries(apps.filter(app => app.enabled)), available: entries(apps.filter(app => !app.enabled)) }
  }
  ctx.skills.registerProvider((control: any) => {
    invalidate = () => control.invalidate()
    return {
      name: 'dsh-ent',
      async list() {
        const scope = await http.scope()
        const state = cached?.scope === scope.key ? cached : await refresh()
        return (state?.catalog.skills ?? []).map((skill: any) => ({
          name: skill.name,
          description: skill.description || skill.title,
          invocation: { modelInvocable: !!skill.model_invocable, userInvocable: !!skill.user_invocable },
          provider: 'dsh-ent',
          source: 'dsh-ent',
          rank: 350,
          locator: skill.name,
          metadata: { title: skill.title, kind: skill.kind, version: skill.version },
          ...(skill.when_to_use ? { whenToUse: skill.when_to_use } : {}),
        }))
      },
      async get(candidate: any, options: any) {
        const response = await http.fetch(`/api/agent/skills/${encodeURIComponent(String(candidate.locator))}`, { signal: options.signal }).catch(() => undefined)
        if (!response) return undefined
        if (!response.ok) return undefined
        const body = await response.json() as { content: string }
        const { rank: _rank, locator: _locator, ...summary } = candidate
        return { ...summary, content: body.content }
      },
    }
  })
  return {
    pluginWarnings: () => required.warnings(),
    directory,
    documentSources: async () => {
      const scope = await http.scope()
      if (!scope.token) return []
      const snapshot = cached?.scope === scope.key ? cached : await refresh()
      return snapshot?.scope === scope.key ? snapshot.catalog.document_sources ?? [] : []
    },
    readBrand: async () => (await refresh())?.catalog.brand ?? { enabled: true, name: config.org, logo_url: '', revision: '' },
    readApps: async () => (await directory()).apps,
    readAvailableApps: async () => (await directory()).available,
    refreshNow: async (force = false) => { await refresh(force) },
  }
}

/** 应用在 dsh-neigong 网页上的地址：开放了网页版的打开网页版，其余打开能力详情。 */
export function appWebUrl(base: string, app: Pick<CatalogApp, 'name' | 'asset_id' | 'web'>): string | undefined {
  if (app.web) return `${base}/a/${encodeURIComponent(app.name)}`
  return app.asset_id ? `${base}/assets/${app.asset_id}` : undefined
}
