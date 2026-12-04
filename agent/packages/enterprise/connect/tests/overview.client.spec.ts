import { describe, expect, it, vi } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { readEnterpriseOverview } from '../src/overview.js'

const config = normalizeConfig({ base: 'https://enterprise.example' })
const bridge = { callTool: vi.fn().mockResolvedValue({ structuredContent: {} }) }

function overview(response: Response) {
  return readEnterpriseOverview(config, {
    fetch: async () => response,
    json: vi.fn().mockResolvedValue({ username: 'employee' }),
  }, bridge)
}

describe('enterprise model overview', () => {
  it.each([
    ['ent_login_required', 'auth'],
    ['ent_forbidden', 'denied'],
    ['ent_model_denied', 'denied'],
    ['ent_allowance_expired', 'quota_expired'],
    ['other_error', 'unavailable'],
  ] as const)('preserves the gateway error %s when it uses HTTP 400', async (code, status) => {
    await expect(overview(Response.json({ error: { code } }, { status: 400 }))).resolves.toMatchObject({
      models: [],
      model_error: status,
    })
  })

  it('returns the allowed catalog on success', async () => {
    const result = await overview(Response.json({ data: [{ id: 'company-chat' }] }))
    expect(result.models).toEqual(['company-chat'])
    expect(result.model_error).toBeUndefined()
  })
})
