import type { HttpClient } from './http.js'
import type { JsonValue } from './types.js'

async function parseError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: string }
      if (typeof parsed?.error === 'string' && parsed.error.trim()) return parsed.error.trim()
    } catch {
      // fall through to raw status
    }
  }
  return `HTTP ${response.status}`
}

async function fetchJson<T = JsonValue>(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const scope = await http.scope()
  if (!scope.token) throw new Error('请先登录企业账号')
  const headers: Record<string, string> = {}
  if (init?.body !== undefined) headers['content-type'] = 'application/json'
  const res = await http.fetch(path, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) } }, 12_000, scope)
  if (!res.ok) throw new Error(await parseError(res))
  if (res.status === 204) return { ok: true } as T
  return await res.json() as T
}

interface CreateFeatureRequestInput {
  feature: string
  scope_type?: string
  scope_id?: number
  reason: string
  requested_days?: number
}

interface ScopedGrantInput {
  feature: string
  target_type: 'department' | 'project' | 'user' | 'global_role'
  target_id: number
  effect: 'allow' | 'deny'
  include_descendants?: boolean
  scoped_role_id?: number | null
  bound_scope_type?: string
  bound_scope_id?: number
  expires_at?: string | null
  reason?: string
}

export function listMyFeatureRequests(http: Pick<HttpClient, 'fetch' | 'scope'>): Promise<JsonValue> {
  return fetchJson(http, '/api/me/feature-requests')
}

export function createMyFeatureRequest(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  req: CreateFeatureRequestInput,
): Promise<JsonValue> {
  return fetchJson(http, '/api/me/feature-requests', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}

export function cancelMyFeatureRequest(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  id: number,
): Promise<JsonValue> {
  if (!Number.isInteger(id) || id <= 0) return Promise.reject(new Error('申请编号无效'))
  return fetchJson(http, `/api/me/feature-requests/${id}`, { method: 'DELETE' })
}

export function readScopedMyScopes(http: Pick<HttpClient, 'fetch' | 'scope'>): Promise<JsonValue> {
  return fetchJson(http, '/api/scoped/my-scopes')
}

export function readScopedMembers(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  params: { scope_type: string; scope_id: number; include_descendants?: boolean },
): Promise<JsonValue> {
  const qs = new URLSearchParams({
    scope_type: String(params?.scope_type ?? ''),
    scope_id: String(params?.scope_id ?? ''),
  })
  if (params?.include_descendants) qs.set('include_descendants', 'true')
  return fetchJson(http, `/api/scoped/members?${qs.toString()}`)
}

export function createScopedGrant(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  req: ScopedGrantInput,
): Promise<JsonValue> {
  return fetchJson(http, '/api/scoped/grants', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}

export function revokeScopedGrant(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  id: number,
): Promise<JsonValue> {
  if (!Number.isInteger(id) || id <= 0) return Promise.reject(new Error('授权编号无效'))
  return fetchJson(http, `/api/scoped/grants/${id}`, { method: 'DELETE' })
}

export function readScopedRequests(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  params?: { status?: string; scope_type?: string; scope_id?: number },
): Promise<JsonValue> {
  const qs = new URLSearchParams()
  if (params?.status) qs.set('status', params.status)
  if (params?.scope_type) qs.set('scope_type', params.scope_type)
  if (params?.scope_id && params.scope_id > 0) qs.set('scope_id', String(params.scope_id))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return fetchJson(http, `/api/scoped/requests${suffix}`)
}

export function decideScopedRequest(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  id: number,
  body: { action: 'approve' | 'reject'; note?: string; days?: number },
): Promise<JsonValue> {
  if (!Number.isInteger(id) || id <= 0) return Promise.reject(new Error('申请编号无效'))
  return fetchJson(http, `/api/scoped/requests/${id}`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function readMyNotifications(http: Pick<HttpClient, 'fetch' | 'scope'>): Promise<JsonValue> {
  return fetchJson(http, '/api/me/notifications?unread_only=1&limit=20')
}

export function markMyNotificationsRead(
  http: Pick<HttpClient, 'fetch' | 'scope'>,
  body: { ids?: number[]; all?: boolean },
): Promise<JsonValue> {
  return fetchJson(http, '/api/me/notifications/read', {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  })
}
