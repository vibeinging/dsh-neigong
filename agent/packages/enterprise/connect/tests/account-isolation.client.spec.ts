import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TokenManager } from '../src/token.js'
import { AppBindings } from '../src/app-bindings.js'
import { registerAppSessions } from '../src/app-sessions.js'
import { normalizeConfig } from '../src/config.js'
import { accountKey } from '../src/http.js'
import { registerSkills, type CatalogApp } from '../src/skills.js'

const app: CatalogApp = { name: 'workbench', title: '工作台', description: '', launch: 'resume', starters: [], version: 1 }

describe('enterprise workspace identity in the Ent plugin', () => {
  it('keeps each employee’s session through restart and token rotation, including identical IDs on different servers', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-identity-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      const first = accountKey('http://a.local', 7, 'old-login')
      expect(accountKey('http://a.local/', 7, 'new-login')).toBe(first)
      let owner = first
      const report = { ...app, name: 'weekly-report' }
      const directory = async () => ({ apps: [app, report], available: [], owner })
      const hooks = new Map<string, (...args: unknown[]) => unknown>()
      const ctx = { on: (name: string, fn: (...args: unknown[]) => unknown) => hooks.set(name, fn),
        effect: () => {}, get: () => ({ create: async (input: { sessionId: string }) => input }) }
      new AppBindings().bind(app.name, 'legacy-blank')
      let service = registerAppSessions(ctx, directory)
      const open = (resumeId?: string) => service.open({ name: app.name, owner, workspaceId: 'w', ...(resumeId ? { resumeId } : {}) })
      const reportSession = (resumeId?: string) => service.open({ name: report.name, owner, workspaceId: 'w', ...(resumeId ? { resumeId } : {}) })
      const firstReport = await reportSession()
      const a = await open('legacy-blank')
      expect(a).not.toBe('legacy-blank')
      for (const other of [accountKey('http://a.local', 8, 'b'), accountKey('http://b.local', 7, 'a')]) {
        owner = other
        expect(service.bindings(owner).list()).toEqual({})
        expect(await open(a)).not.toBe(a)
        expect(await reportSession(firstReport)).not.toBe(firstReport)
        await expect(hooks.get('agent/pre-step')!({ agent: { id: a }, step: 1 }, () => true)).rejects.toThrow('账号')
        expect(hooks.get('api-session/reserved')!(a)).toBe(true)
        const hidden = new Set<string>()
        await hooks.get('api-session/filter-visible')!([a, 'ordinary-chat'], hidden)
        expect([...hidden]).toEqual([a])
        await expect(hooks.get('agent/pre-step')!({ agent: { id: a }, step: 2 }, () => true)).rejects.toThrow('账号')
      }
      owner = first
      service = registerAppSessions(ctx, directory)
      expect(await open(a)).toBe(a)
      expect(await reportSession(firstReport)).toBe(firstReport)
      expect(new AppBindings().list().workbench?.sessionId).toBe('legacy-blank')
    } finally {
      vi.unstubAllEnvs()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps the credential with its issuing server when testing or switching addresses', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-login-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      const config = normalizeConfig({ base: 'http://a.local' })
      const tokens = new TokenManager({ get: () => undefined } as unknown as ConstructorParameters<typeof TokenManager>[0], config)
      await tokens.set('fixture-a')
      expect(await tokens.resolve('http://b.local')).toBeUndefined()
      config.base = 'http://b.local'
      expect(await tokens.resolve()).toBeUndefined()
      await tokens.set('fixture-b')
      expect((await tokens.resolve())?.value).toBe('fixture-b')
      expect(await tokens.resolve('http://a.local')).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('discards old responses and does not reuse a previous identity’s catalog when the new server is offline', async () => {
    let login = 'a'
    let online = true
    let slow = false
    let deliver!: () => void
    const config = normalizeConfig({ base: 'http://a.local', autoInstall: false })
    const http = {
      scope: async () => ({ key: login + config.base, token: login, base: config.base }),
      fetch: async () => {
        const title = login
        if (!online) throw new Error('offline')
        if (slow) await new Promise<void>((resolve) => { deliver = resolve })
        const experts = title === 'a' ? [{ ...app, name: 'review', title: 'A 的专家', enabled: true }] : undefined
        return Response.json({ user_id: 1, apps: [{ ...app, title }], experts, skills: [], required_plugins: [] })
      },
    }
    const handle = await registerSkills(
      { skills: { registerProvider() {} }, effect: () => {} } as unknown as Parameters<typeof registerSkills>[0],
      config,
      http as unknown as Parameters<typeof registerSkills>[2],
    )
    const first = await handle.directory()
    expect(first.apps[0]?.title).toBe('a')
    expect(first.apps.filter(app => app.launch === 'dedicated').map(app => app.title)).toEqual(['A 的专家'])
    slow = true
    const late = handle.directory()
    await vi.waitFor(() => expect(deliver).toBeTypeOf('function'))
    login = 'b'
    config.base = 'http://b.local'
    slow = false
    online = false
    await expect(handle.directory()).rejects.toThrow()
    deliver()
    await expect(late).rejects.toThrow()
    online = true
    expect((await handle.directory()).apps[0]?.title).toBe('b')
    online = false
    const cached = await handle.directory()
    expect(cached.apps[0]?.title).toBe('b')
    expect(cached.apps.map(app => app.title)).toEqual(['b'])
  })
})
