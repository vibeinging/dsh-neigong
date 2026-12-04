import { expect, it, vi } from 'vitest'
import { DeviceFlow } from '../src/device.js'
import { normalizeConfig } from '../src/config.js'

const config = normalizeConfig({ base: 'https://enterprise.example' })
const account = { mode: 'register' as const, base: config.base, username: 'employee', password: 'test-password', invite_code: 'test-invite' }
const device = () => Response.json({ user_code: 'TEST-CODE', device_code: 'test-device', interval: 1 })
const session = () => Response.json({}, { headers: { 'set-cookie': 'dsh_ent_session=test-session; HttpOnly; Path=/' } })

it('uses the temporary session only to approve the local device and sign out', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(device()).mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json({ status: 'approved' }))
    .mockResolvedValueOnce(Response.json({ access_token: 'device-grant', user: { username: 'employee' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await expect(new DeviceFlow(config, fetcher).authenticate(account, true)).resolves.toMatchObject({ access_token: 'device-grant' })
  const calls = fetcher.mock.calls.map(([url, init]) => ({
    path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)),
    cookie: new Headers(init?.headers).get('cookie'), redirect: init?.redirect,
  }))
  expect(calls.map(call => call.path)).toEqual(['/api/device/code', '/api/auth/register', '/api/device/TEST-CODE', '/api/device/token', '/api/auth/logout'])
  expect(calls[0]?.body.refresh).toBe(true)
  expect(calls[1]).toMatchObject({ body: { username: 'employee', password: 'test-password', invite_code: 'test-invite' }, redirect: 'error' })
  expect(calls.map(call => call.cookie)).toEqual([null, null, 'dsh_ent_session=test-session', null, 'dsh_ent_session=test-session'])
  expect(calls[3]?.body).toEqual({ device_code: 'test-device' })
})

it('reports a declined invite before any device approval', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(device())
    .mockResolvedValueOnce(Response.json({ error: '邀请码已过期' }, { status: 400 }))
  await expect(new DeviceFlow(config, fetcher).authenticate(account, false)).rejects.toThrow('邀请码已过期')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('keeps a successful registration distinct from a later device error', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(device()).mockResolvedValueOnce(session())
    .mockResolvedValueOnce(Response.json({ error: '确认码已过期' }, { status: 400 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await expect(new DeviceFlow(config, fetcher).authenticate(account, false)).rejects.toThrow('账号已注册')
  expect(fetcher.mock.calls.at(-1)?.[0]).toBe(config.base + '/api/auth/logout')
})
