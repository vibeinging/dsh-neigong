import type { McpBridge } from './bridge.js'
import type { DesktopUpdateManager, DesktopUpdateStatus } from './desktop-update.js'
import type { PluginConfig } from './dsh.js'
import type { HttpClient } from './http.js'

export interface FeatureTraceView {
  feature: string
  allowed: boolean
  source_type: string
  effect: string
  scope_label?: string
  reason?: string
}

export interface ScopedAdminGrantView {
  id: number
  user_id: number
  username?: string
  display_name?: string
  scope_type: 'department' | 'project'
  scope_id: number
  scope_name?: string
  include_descendants: boolean
  delegated_features: string[]
  can_approve_requests: boolean
  starts_at?: string
  expires_at?: string
  reason?: string
}

export interface UserNotificationView {
  id: number
  user_id: number
  kind: 'feature_request.pending' | 'feature_request.approved' | 'feature_request.rejected' | 'feature_grant.assigned' | string
  title: string
  body: string
  action_target?: string
  ref_type?: string
  ref_id?: number
  read_at?: string | null
  created_at: string
}

export interface WhoamiViewData {
  user_id?: number
  owner?: string
  username: string
  department: string
  token_prefix: string
  expires_at?: string
  client_name?: string
  admin_live?: boolean
  admin_until?: string
  can_connect?: boolean
  can_publish_apps?: boolean
  can_creative?: boolean
  can_manage_scoped_permissions?: boolean
  pending_scoped_approvals?: number
  unread_notifications?: number
  notifications?: UserNotificationView[]
  features?: Record<string, FeatureTraceView>
  scoped_admin_grants?: ScopedAdminGrantView[]
}

export interface UsageViewData {
  quota: {
    monthly_token_limit: number | null
    month_tokens: number
    monthly_cost_limit_fen?: number | null
    month_cost_fen?: number
  }
  current_token?: {
    monthly_token_limit: number | null
    month_tokens: number
  }
}

export interface EnterpriseOverview {
  me: WhoamiViewData
  usage?: UsageViewData
  models: string[]
  model_error?: 'auth' | 'denied' | 'quota_expired' | 'unavailable'
  default_model?: string
  version: string
  latest_version?: string
  desktop_update?: DesktopUpdateStatus
}

/** 读不到企业账号的原因，面板据此提示是该登录还是该查网络或访问地址。 */
export interface OverviewFailure {
  reason: 'auth' | 'server' | 'unreachable'
  base: string
  detail: string
}

export interface OverviewSnapshot {
  data?: EnterpriseOverview
  failed: boolean
  failure?: OverviewFailure
  busy: boolean
}

export function overviewFailure(config: PluginConfig, error: unknown): OverviewFailure {
  const err = error as { message?: string; name?: string; cause?: { code?: string; message?: string } }
  const message = String(err?.message ?? error)
  if (message === 'HTTP 401') return { reason: 'auth', base: config.base, detail: message }
  if (/^HTTP \d+$/.test(message)) return { reason: 'server', base: config.base, detail: message }
  const detail = err?.name === 'TimeoutError' ? '连接超时' : err?.cause?.code || err?.cause?.message || message
  return { reason: 'unreachable', base: config.base, detail }
}

async function bridgeJson(bridge: Pick<McpBridge, 'callTool'>, name: string, args: unknown): Promise<any> {
  const result = await bridge.callTool(name, args)
  if (result?.isError) throw new Error('企业工具调用失败')
  if (result?.structuredContent) return result.structuredContent
  const text = result?.content?.find((part: any) => part.type === 'text')?.text
  if (typeof text !== 'string') throw new Error('企业工具没有返回 JSON')
  return JSON.parse(text)
}

/** Employee-scoped data from the same overview and asset handlers as the web workbench. */
export async function readEmployeeWorkbench(http: Pick<HttpClient, 'json'>, bridge: Pick<McpBridge, 'callTool'>) {
  const [me, activity, authored] = await Promise.all([
    http.json<WhoamiViewData>('/api/agent/whoami'),
    bridgeJson(bridge, 'ent_me', { action: 'overview' }).catch(() => null),
    bridgeJson(bridge, 'ent_hub', { action: 'search', kind: 'app', only: 'mine', limit: 6 }).catch(() => null),
  ])
  return { me, activity, authored }
}

async function readModels(http: Pick<HttpClient, 'fetch'>): Promise<Pick<EnterpriseOverview, 'models' | 'model_error'>> {
  try {
    const response = await http.fetch('/v1/models', {}, 8_000)
    if (!response.ok) {
      // The gateway packages model errors as HTTP 400 for the connect client.
      const body = await response.json().catch(() => null) as { error?: { code?: string } } | null
      const code = body?.error?.code
      if (code === 'ent_login_required' || response.status === 401) return { models: [], model_error: 'auth' }
      if (code === 'ent_allowance_expired' || code === 'quota_expired') return { models: [], model_error: 'quota_expired' }
      if (code === 'ent_forbidden' || code === 'ent_model_denied' || response.status === 403) {
        return { models: [], model_error: 'denied' }
      }
      return { models: [], model_error: 'unavailable' }
    }
    const { data } = await response.json() as { data: { id: string }[] }
    return { models: data.map(model => model.id) }
  } catch {
    return { models: [], model_error: 'unavailable' }
  }
}

export async function readEnterpriseOverview(
  config: PluginConfig,
  http: Pick<HttpClient, 'fetch' | 'json'>,
  bridge: Pick<McpBridge, 'callTool'>,
  desktopUpdate?: DesktopUpdateManager,
): Promise<EnterpriseOverview> {
  const me = await http.json<WhoamiViewData>('/api/agent/whoami')
  const [usage, modelList, doctor] = await Promise.all([
    bridgeJson(bridge, 'ent_me', { action: 'usage' }).catch(() => undefined),
    readModels(http),
    bridgeJson(bridge, 'ent_doctor', { action: 'check' }).catch(() => undefined),
  ])
  return {
    me,
    usage,
    ...modelList,
    default_model: doctor?.default_model,
    version: config.version,
    latest_version: doctor?.connect_version,
    ...(desktopUpdate ? { desktop_update: desktopUpdate.status() } : {}),
  }
}
