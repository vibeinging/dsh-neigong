import { dshHost } from './http.js'
import type { HttpClient, HttpScope } from './http.js'

interface ModelRow {
  id: string
  display_name?: string
  capabilities?: {
    input_modalities?: string[]
    context_window?: number
    max_output_tokens?: number
    reasoning?: false | Record<string, string>
  }
}

/** 只在宿主内部提供。令牌不经过渲染进程，切换企业或账号会使已准备的请求失效。 */
export function modelGateway(http: Pick<HttpClient, 'scope' | 'fetch'>, version: string) {
  async function read(scope: HttpScope, signal?: AbortSignal) {
    const response = await http.fetch('/v1/models', { signal, redirect: 'error' }, 8_000, scope)
    if (!response.ok) throw new Error(`无法读取企业授权的模型（HTTP ${response.status}）`)
    const body = await response.json() as { data: ModelRow[]; default_model?: string }
    const models = body.data.map(({ id, display_name, capabilities }) => ({
      id, name: display_name || id, input: capabilities?.input_modalities,
      contextWindow: capabilities?.context_window, maxTokens: capabilities?.max_output_tokens,
      reasoningEfforts: capabilities?.reasoning,
    }))
    if ((await http.scope()).key !== scope.key) throw new Error('企业账号已切换')
    return {
      base: scope.base, account: scope.key, models,
      defaultModel: models.find(model => model.id === body.default_model)?.id ?? models[0]?.id,
      headers: { 'X-Ent-Client': `dsh-enterprise-connect/${version}`, 'X-Ent-Host': dshHost() },
    }
  }
  // 同一账号同时查询多个模型的能力时共享正在进行的目录请求，完成后不缓存授权。
  const pending = new Map<string, ReturnType<typeof read>>()
  return {
    async catalog(signal?: AbortSignal) {
      const scope = await http.scope()
      if (!scope.token) throw new Error('请先登录企业账号')
      if (signal) return read(scope, signal)
      let request = pending.get(scope.key)
      if (!request) {
        request = read(scope).finally(() => pending.delete(scope.key))
        pending.set(scope.key, request)
      }
      return request
    },
    async credential(account: string) {
      const current = await http.scope()
      if (!current.token || current.key !== account) throw new Error('企业登录状态已变化，请重新选择模型')
      return current.token
    },
  }
}
