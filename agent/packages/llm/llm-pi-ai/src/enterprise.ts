import type { Context } from '@deepseek-ai/cordis'
import { attributionHeaders, LlmAdapter, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import { PiAiAdapter } from './adapter.ts'
import { resolveProfiles } from './config.ts'
import type { PiAiModelProfile } from './config.ts'

interface GatewayCatalog {
  base: string
  account: string
  headers: Record<string, string>
  models: PiAiModelProfile[]
  defaultModel?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only access to the current enterprise account. */
    enterpriseModelGateway: {
      catalog(signal?: AbortSignal): Promise<GatewayCatalog>
      credential(account: string): Promise<string>
    }
  }
}

const provider = 'dsh-neigong'

/** Each prepared call binds the enterprise endpoint, model and account together. */
export class EnterpriseAdapter extends LlmAdapter {
  constructor(private readonly ctx: Context) { super() }

  override providerInfo() { return { id: provider, name: '企业模型' } }

  override async listModels() {
    const catalog = await this.ctx.enterpriseModelGateway.catalog()
    const entries = catalog.models.map(({ id, name }) => ({ provider, id, name: name || id }))
    const preferred = entries.find(entry => entry.id === catalog.defaultModel) ?? entries[0]
    if (preferred) entries.unshift({ provider, id: '@enterprise-default', name: `企业默认（${preferred.name}）` })
    return entries
  }

  override async prepareCall(_provider: string, requested: string, signal?: AbortSignal) {
    const gateway = this.ctx.enterpriseModelGateway
    const catalog = await gateway.catalog(signal)
    const model = requested === '@enterprise-default' ? catalog.defaultModel ?? catalog.models[0]?.id : requested
    const entry = catalog.models.find(item => item.id === model)
    if (!entry) throw new LlmError('当前企业账号没有此模型的使用权限，请重新选择企业模型。', 'UNKNOWN_MODEL')
    const profiles = resolveProfiles({ [provider]: {
      api: 'openai-completions', baseURL: catalog.base + '/v1', cacheRetention: 'short', models: [entry],
    } })
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      fetch: async (input, init) => {
        const endpoint = catalog.base + '/v1/chat/completions'
        const url = input instanceof Request ? input.url : String(input)
        if (url !== endpoint) throw new Error('模型请求地址与企业网关不一致')
        const token = await gateway.credential(catalog.account)
        return fetch(endpoint, {
          ...init, redirect: 'error',
          headers: {
            ...attributionHeaders(), ...catalog.headers, 'Content-Type': 'application/json',
            Accept: 'text/event-stream', Authorization: `Bearer ${token}`,
          },
        })
      },
      resolveApiKey: () => gateway.credential(catalog.account),
      auth: {
        credentials: {
          read: async () => undefined, list: async () => [],
          modify: async () => { throw new Error('请使用企业账号登录') },
          delete: async () => {},
        },
        authContext: { env: async () => undefined, fileExists: async () => false },
      },
      resolveAttachments: () => this.ctx.get('attachments'),
      resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
        attachments, path => this.ctx.get('fs')?.processPathFromHostPath(path), ref,
      ),
    })
    const prepared = await adapter.prepareCall(provider, entry.id, signal)
    return {
      model: { ...prepared.model, id: requested },
      stream: (options: GenerateOptions) => prepared.stream({ ...options, model: entry.id }),
    }
  }

  override async resolveModel(route: string, model: string, signal?: AbortSignal) {
    return (await this.prepareCall(route, model, signal)).model
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* (await this.prepareCall(options.provider, options.model, options.signal)).stream(options)
  }
}
