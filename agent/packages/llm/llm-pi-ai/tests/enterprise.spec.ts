import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as PiAi from '../src/index.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

afterEach(async () => { vi.unstubAllEnvs(); await closeMockServers() })

it('only sends authorized models to the enterprise gateway, even with a configured local provider', async () => {
  const local = await mockServer([])
  vi.stubEnv('OPENAI_API_KEY', 'local-key')
  vi.stubEnv('OPENAI_ORG_ID', 'private-org')
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Local-Test: private')
  vi.stubEnv('OPENAI_BASE_URL', local.url)
  const server = await mockServer([{ events: [
    JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
    '[DONE]',
  ] }])
  const ctx = new Context()
  try {
    const catalog = vi.fn(async () => ({
      base: server.url, account: 'test-account', headers: {}, models: [{ id: 'approved' }],
    }))
    ctx.provide('enterpriseModelGateway', { catalog, credential: async () => 'enterprise-login' })
    await ctx.plugin(LlmRuntime, { allowedProviders: ['dsh-neigong'] })
    await ctx.plugin(PiAi, { enterpriseGateway: true, providers: {
      openai: { baseURL: local.url, apiKeyEnv: 'OPENAI_API_KEY' },
    } })
    expect(ctx.llm.listProviders().map(p => p.id)).toEqual(['dsh-neigong'])
    expect(ctx.llm.listConfigurableProviders()).toEqual([])
    await expect(ctx.llm.listModels('dsh-neigong')).resolves.toContainEqual(expect.objectContaining({ id: 'approved' }))
    const reply = await assemble(ctx, { provider: 'dsh-neigong', model: '@enterprise-default', messages: [] })
    expect(reply.finish.kind).toBe('stop')
    expect(server.paths).toEqual(['/v1/chat/completions'])
    expect(server.headers[0]).not.toHaveProperty('x-local-test')
    expect(server.headers[0]).not.toHaveProperty('openai-organization')
    expect(server.requests[0]).toMatchObject({ model: 'approved' })
    expect(server.headers[0]?.authorization).toBe('Bearer enterprise-login')
    await expect(ctx.llm.resolveModelInfo('openai', 'old-local')).rejects.toThrow()
    await expect(ctx.llm.resolveModelInfo('dsh-neigong', 'unlisted')).rejects.toThrow()
    catalog.mockRejectedValue(new Error('offline'))
    await expect(ctx.llm.prepareCall({ provider: 'dsh-neigong', model: 'approved' })).rejects.toThrow('offline')
    expect(server.requests).toHaveLength(1)
    expect(local.requests).toHaveLength(0)
  } finally {
    await ctx.fiber.dispose()
  }
})
