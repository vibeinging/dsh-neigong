import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { MeetingCLI } from '../src/meeting-cli.js'
import { documentLink } from '../src/document-source.js'
import { meetingLink } from '../src/meeting-source.js'
import { registerExpertSessions } from '../src/expert-sessions.js'
import { accountKey, type HttpClient } from '../src/http.js'
import type { DshContext, PluginConfig } from '../src/dsh.js'

it('denies a desktop meeting call after account switch or withdrawal of the expert’s meeting source', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-meeting-access-'))
  vi.stubEnv('DSH_HOME', home)
  let user = 1, sources = ['tencent']
  const base = 'http://example.test'
  const http = {
    scope: async () => ({ key: String(user), base }),
    fetch: async () => Response.json({ user_id: user, asset_id: 7, version: 1, title: '专家', content: '整理记录', meeting_sources: sources }),
  } as unknown as HttpClient
  let tool!: { execute: (args: { url: string }, exec: { agent: { id: string }; signal: AbortSignal }) => Promise<string> }
  const ctx: DshContext = {
    get: service => service === 'sessionController' ? { create: async (s: { sessionId: string }) => s } : { section() {} },
    tools: { register: (value: typeof tool) => { tool = value; return () => {} } }, on() {}, effect: (f) => { void f() },
  }
  try {
    const service = registerExpertSessions(ctx, { base } as PluginConfig, http, new MeetingCLI(home))
    const id = await service.start('coach')
    const read = () => tool.execute({ url: 'https://meeting.tencent.com/crm/abc' }, { agent: { id }, signal: AbortSignal.timeout(1000) })
    user = 2
    await expect(read()).rejects.toThrow('无权使用')
    await expect(service.meetingConnection({ name: 'coach', owner: accountKey(base, 1, ''), source: 'tencent', connect: true })).rejects.toThrow('无权使用')
    user = 1; sources = []
    await expect(read()).rejects.toThrow('无权使用')
  } finally { vi.unstubAllEnvs(); await fs.rm(home, { recursive: true, force: true }) }
})

it('accepts recorded meetings on provider domains and rejects invitations and lookalike domains', () => {
  expect(meetingLink('https://work.feishu.cn/minutes/obc123')?.source).toBe('feishu')
  expect(meetingLink('https://meeting.tencent.com/recording/demo?a=b')?.source).toBe('tencent')
  for (const url of ['https://meeting.tencent.com/dm/demo', 'https://meeting.tencent.com.attacker.example/crm/abc',
    'https://meeting.tencent.com@other.example/crm/a', 'http://team.feishu.cn/minutes/abc']) expect(meetingLink(url)).toBeUndefined()
})

it.skipIf(process.platform === 'win32')('completes the local authorization and reads both vendors under a separate employee profile', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-test-meetings-'))
  const bin = path.join(root, 'bin')
  const cli = new MeetingCLI(root)
  try {
    await fs.mkdir(bin)
    const fixture = await fs.readFile(new URL('./fixtures/meeting-provider.cjs', import.meta.url), 'utf8')
    for (const name of ['lark-cli', 'tmeet']) await fs.writeFile(path.join(bin, name), '#!' + process.execPath + '\n' + fixture, { mode: 0o700 })
    vi.stubEnv('PATH', bin)
    const a = '1'.repeat(64), b = '2'.repeat(64)
    for (const url of ['https://acme.feishu.cn/minutes/obc123', 'https://meeting.tencent.com/crm/demo']) {
      const link = meetingLink(url)!
      const status = async () => (await cli.connection(a, link.source)).state
      if (link.source === 'feishu') {
        expect(await status()).toBe('setup')
        expect((await cli.connection(a, link.source, true)).url).toContain('open.feishu.cn')
        await vi.waitFor(async () => { expect(await status()).toBe('authorize') })
      }
      expect(await status()).toBe('authorize')
      const pending = await cli.connection(a, link.source, true)
      expect(pending.state).toBe('waiting')
      expect(await cli.connection(a, link.source, true)).toEqual(pending)
      await vi.waitFor(async () => { expect(await status()).toBe('ready') }, { timeout: 4000 })
      const text = await cli.transcript(a, link, AbortSignal.timeout(8000))
      expect(text).toBe(link.source === 'feishu' ? '林澈：周五提交验收清单。' : '苏宁：周五完成联调。\n苏宁：周一确认上线窗口。')
      await expect(cli.transcript(b, link, AbortSignal.timeout(5000))).rejects.toThrow('连接')
      if (link.source === 'feishu') {
        const doc = documentLink('https://acme.feishu.cn/wiki/TestWiki')!
        const source = doc.source
        if (source !== 'feishu-docs') throw new Error('expected a Feishu document')
        expect((await cli.connection(a, source)).state).toBe('authorize')
        await cli.connection(a, source, true)
        await vi.waitFor(async () => { expect((await cli.connection(a, source)).state).toBe('ready') })
        expect(await cli.document(a, doc, AbortSignal.timeout(5000))).toContain('冻结需求')
        expect((await cli.connection(a, 'feishu')).state).toBe('ready')
        await expect(cli.document(b, doc, AbortSignal.timeout(5000))).rejects.toThrow('连接飞书文档')
      }
      expect(await fs.readdir(path.join(root, a, link.source))).not.toContainEqual(expect.stringMatching(/^reading-/))
    }
  } finally {
    cli.dispose()
    vi.unstubAllEnvs()
    await fs.rm(root, { recursive: true, force: true })
  }
})
