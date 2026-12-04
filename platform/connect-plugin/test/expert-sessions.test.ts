import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerExpertSessions } from '../src/expert-sessions.js'
import type { DshContext, PluginConfig } from '../src/dsh.js'
import type { HttpClient } from '../src/http.js'

test('专家角色绑定在专用会话中，重启后恢复并检查当前权限', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ent-expert-session-'))
  const original = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    let allowed = true
    let sameEmployee = true
    const config: PluginConfig = {
      base: 'http://127.0.0.1:18190', org: '企业', serverName: 'ent', tokenRef: 'ENT_TOKEN', autoInstall: false, version: 'test', scopes: [],
    }
    const http = {
      async fetch(resource: string) {
        if (!allowed) return new Response(null, { status: 404 })
        if (resource.endsWith('?check=1')) return Response.json({ asset_id: 9, user_id: sameEmployee ? 2 : 7 })
        return Response.json({ title: '会议专家', content: '用会议复盘的方法工作。', version: 3, asset_id: 9, user_id: 2 })
      },
    } as HttpClient
    const mount = () => {
      const hooks = new Map<string, (...args: any[]) => any>()
      let prompt: (input: { agent: { id: string } }) => string = () => ''
      const ctx: DshContext = {
        on: (name, listener) => { hooks.set(name, listener) },
        effect: run => { run() },
        get(name) {
          if (name === 'systemPrompt') return { section: (section: { text: typeof prompt }) => { prompt = section.text } }
          if (name === 'sessionController') return {
            async create(input: { sessionId: string; workspaceId?: string }) {
              assert.equal(input.workspaceId, 'workspace-1')
              assert.equal(hooks.get('api-session/reserved')?.(input.sessionId), true)
              return input
            },
          }
        },
      }
      return { service: registerExpertSessions(ctx, config, http), prompt: (id: string) => prompt({ agent: { id } }), hooks }
    }
    const boot = mount()
    const id = await boot.service.start('meeting-expert', 'workspace-1')
    assert.equal(boot.prompt(id), '用会议复盘的方法工作。')
    assert.equal(boot.prompt('ordinary-session'), '')
    assert.equal(boot.hooks.get('api-session/reserved')?.('ordinary-session'), undefined)

    const restored = mount()
    assert.deepEqual(restored.service.label(id), { title: '会议专家', version: 3 })
    assert.equal(restored.prompt(id), boot.prompt(id))
    const admit = restored.hooks.get('agent/pre-step')!
    const next = () => 'accepted'
    assert.equal(await admit({ agent: { id }, step: 1 }, next), 'accepted')
    sameEmployee = false
    await assert.rejects(admit({ agent: { id }, step: 1 }, next), /另一个企业账号/)
    allowed = false
    await assert.rejects(admit({ agent: { id }, step: 1 }, next), /不再可用/)
    assert.equal(await admit({ agent: { id: 'ordinary-session' }, step: 1 }, next), 'accepted')
  } finally {
    if (original === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = original
    rmSync(home, { recursive: true, force: true })
  }
})
