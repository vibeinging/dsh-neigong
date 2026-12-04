import { expect, it, vi } from 'vitest'
import { modelGateway } from '../src/model-gateway.js'

it('binds the authorized catalog and the inference token to the same account and server', async () => {
  let account = { base: 'https://one.example', key: 'one', token: 'grant-one' }
  const fetch = vi.fn(async () => Response.json({
    data: [{ id: 'first' }, { id: 'preferred', capabilities: { context_window: 32000 } }],
    default_model: 'preferred',
  }))
  const gateway = modelGateway({ scope: async () => account, fetch }, 'test')
  const [catalog] = await Promise.all([gateway.catalog(), gateway.catalog()])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(catalog.defaultModel).toBe('preferred')
  expect(catalog.models[1]?.contextWindow).toBe(32000)
  expect(await gateway.credential(catalog.account)).toBe('grant-one')
  account = { base: 'https://two.example', key: 'two', token: 'grant-two' }
  await expect(gateway.credential(catalog.account)).rejects.toThrow()
  fetch.mockResolvedValue(Response.json({ data: [], default_model: 'withdrawn' }))
  expect((await gateway.catalog()).models).toEqual([])
  account.token = ''
  await expect(gateway.catalog()).rejects.toThrow('请先登录企业账号')
  expect(fetch).toHaveBeenCalledTimes(2)
})
