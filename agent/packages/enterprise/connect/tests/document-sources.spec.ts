import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { documentLink, documentText } from '../src/document-source.js'
import { MeetingCLI } from '../src/meeting-cli.js'
import { registerDocumentConnectors } from '../src/document-connectors.js'
import { registerExpertSessions } from '../src/expert-sessions.js'
import { accountKey, type HttpClient } from '../src/http.js'
import type { DshContext, PluginConfig } from '../src/dsh.js'

const openBrowser = vi.hoisted(() => vi.fn())
vi.mock('../src/device.js', () => ({ openBrowser }))

it('recognizes text documents, rejects lookalikes, and limits complete results in UTF-8 bytes', () => {
  expect(documentLink('https://team.feishu.cn/docx/Doc123?utm=share')?.url).toBe('https://team.feishu.cn/docx/Doc123')
  expect(documentLink('https://team.larksuite.com/wiki/Wiki123')?.source).toBe('feishu-docs')
  for (const bad of ['https://docs.qq.com.fake/doc/AAA', 'https://docs.qq.com@fake.test/doc/B', 'https://docs.qq.com/sheet/ID',
    'https://team.feishu.cn/minutes/abc', 'http://docs.qq.com/doc/Test', 'https://docs.qq.com:444/aio/Test']) expect(documentLink(bad)).toBeUndefined()
  expect(() => documentText('中'.repeat(44000))).toThrow('上限')
})

it('connects Tencent Docs per employee, restricts reads to supplied URLs, and rechecks access after the provider returns', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-documents-'))
  vi.stubEnv('DSH_HOME', home)
  const base = 'https://ent.test', owner = accountKey(base, 1, '')
  let user = 1, enabled = true, revokeDuringRead = false
  type DocumentTool = {
    execute(args: { url: string }, exec: { agent: { id: string }; signal: AbortSignal }): Promise<string>
    when(exec: { agent: { id: string } }): Promise<boolean>
  }
  const records = new Map<string, unknown>()
  const hooks = new Map<string, (...args: unknown[]) => unknown>(), tools = new Map<string, DocumentTool>()
  const http = { scope: async () => ({ key: String(user), base }),
    fetch: async (route: string) => route === '/api/agent/connections'
      ? Response.json({ user_id: user, connections: [{ document_source: 'tencent-docs', enabled }] })
      : Response.json({ user_id: user, asset_id: 5, version: 2, title: '需求专家', content: '评审需求', document_sources: enabled ? ['tencent-docs'] : [] }),
  } as unknown as HttpClient
  const localFetch = globalThis.fetch
  const calls: string[] = []
  let denyFirstAccess = false, refreshes = 0
  let authorization: URL
  const remote = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('oauth-authorization-server')) return Response.json({
      issuer: 'https://docs.qq.com', authorization_endpoint: 'https://docs.qq.com/scenario/open-claw.html?authType=2',
      token_endpoint: 'https://docs.qq.com/openapi/mcp/oauth/token', registration_endpoint: 'https://docs.qq.com/openapi/mcp/oauth/register',
      code_challenge_methods_supported: ['S256'], scopes_supported: ['docs:read'] })
    const body = init.body instanceof URLSearchParams ? init.body.toString() : init.body
    if (typeof body !== 'string') throw new Error('expected a serialized request body')
    if (url.endsWith('/oauth/register')) {
      const reg = JSON.parse(body) as { scope: string; redirect_uris: string[] }
      expect(reg.scope).toBe('docs:read')
      return Response.json({ client_id: 'ent-test', redirect_uris: reg.redirect_uris }, { status: 201 })
    }
    if (url.endsWith('/oauth/token')) {
      const params = new URLSearchParams(body)
      expect(params.get('client_id')).toBe('ent-test')
      expect(params.get('resource')).toBe('https://docs.qq.com/openapi/mcp')
      if (params.get('grant_type') === 'refresh_token') {
        expect(params.get('refresh_token')).toBe('refresh-1')
        refreshes++
        return Response.json({ access_token: 'second', token_type: 'Bearer', scope: 'docs:read', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      expect(params.get('redirect_uri')).toBe(authorization.searchParams.get('redirect_uri'))
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(authorization.searchParams.get('code_challenge'))
      return Response.json({ access_token: 'first', token_type: 'Bearer', scope: 'docs:read', refresh_token: 'refresh-1', expires_in: 3600 })
    }
    expect(url).toBe('https://docs.qq.com/openapi/mcp')
    expect(init.redirect).toBe('error')
    const req = JSON.parse(body) as { method: string; params: { name: string; arguments: { file_id: string } } }
    const header = new Headers(init.headers).get('authorization') ?? ''
    if (!['existing-key', 'Bearer first', 'Bearer second'].includes(header) || (denyFirstAccess && header === 'Bearer first')) return new Response(null, { status: 401 })
    if (req.method === 'tools/list') return Response.json({ id: 1, result: { tools: [{ name: 'get_content' }] } })
    expect(req.params.name).toBe('get_content')
    calls.push(req.params.arguments.file_id)
    if (revokeDuringRead) enabled = false
    return Response.json({ id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ content: '本周五完成验收。', error: '' }) }] } })
  })
  vi.stubGlobal('fetch', remote)
  const ctx: DshContext = {
    get: s => s === 'credentials' ? {
      readRecord: async (k: string) => records.get(k),
      modifyRecord: async (k: string, change: (current: unknown) => unknown) => {
        const next = await change(records.get(k)); if (next) records.set(k, next); return records.get(k)
      },
      deleteRecord: async (k: string) => records.delete(k),
    }
      : s === 'sessionController' ? { create: async (s: unknown) => s } : { section() {} },
    tools: {
      register: (tool: { name: string; execute: DocumentTool['execute'] }, activation: Pick<DocumentTool, 'when'>) => {
        tools.set(tool.name, { ...tool, ...activation }); return () => tools.delete(tool.name)
      },
    },
    on(name, f) { hooks.set(name, f) }, effect: (f) => { void f() },
  }
  try {
    const meetings = new MeetingCLI(home)
    const expert = registerExpertSessions(ctx, { base } as PluginConfig, http, meetings)
    const documentConnection = registerDocumentConnectors(ctx, http, meetings, expert.binding, () => false, async () => enabled ? ['tencent-docs'] : [])
    const started: unknown = await expert.start('coach')
    if (typeof started !== 'string') throw new Error('expected an expert session ID')
    let id = started
    const connection = { name: 'coach', source: 'tencent-docs' as const, owner }
    const url = 'https://docs.qq.com/aio/DRGpWbERId3FWVnpz'
    const tool = tools.get('read_shared_document')
    if (!tool) throw new Error('document tool was not registered')
    const run = () => tool.execute({ url }, { agent: { id }, signal: AbortSignal.timeout(2000) })
    const start = async () => {
      const value = await documentConnection({ ...connection, connect: true })
      if (value.state !== 'waiting' || !value.url || !('flow' in value) || typeof value.flow !== 'string') throw new Error('missing consent')
      authorization = new URL(value.url)
      expect(authorization.searchParams.get('scope')).toBe('docs:read')
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
      return value
    }
    const callback = async (params: Record<string,string>) => {
      const url = new URL(authorization.searchParams.get('redirect_uri')!)
      url.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, ...params }).toString()
      return localFetch(url)
    }
    // Employees upgrading from the old connector keep their existing connection.
    records.set('dsh-ent/tencent-docs-' + owner, { kind: 'api-key', key: 'existing-key' })
    expect(await documentConnection(connection)).toEqual({ state: 'ready' })
    const pending = await start()
    expect(await start()).toEqual(pending)
    expect(openBrowser).toHaveBeenCalledTimes(1)
    expect((await callback({ state: 'wrong', code: 'fixture' })).status).toBe(400)
    expect((await callback({ error: 'access_denied' })).status).toBe(400)
    const declined = await documentConnection(connection)
    expect(declined.state).toBe('ready')
    if (!('message' in declined)) throw new Error('missing declined authorization message')
    expect(declined.message).toContain('未获同意')
    await start()
    user = 2
    expect((await callback({ code: 'fixture' })).status).toBe(400)
    user = 1
    expect((await documentConnection(connection)).state).toBe('ready')
    await start()
    expect(await documentConnection({ ...connection, cancel: true })).toEqual({ state: 'ready' })
    await expect(callback({ code: 'fixture' })).rejects.toThrow()
    const accepted = await start()
    expect((await callback({ code: 'fixture' })).status).toBe(200)
    expect(await documentConnection(connection)).toMatchObject({ state: 'ready', flow: accepted.flow })
    const post = (kind: string) => hooks.get('session/event')!({ id }, { type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: '整理 '+url }] } })
    post('tool')
    await expect(run()).rejects.toThrow('发到本会话')
    post('user')
    denyFirstAccess = true
    expect(await run()).toBe('本周五完成验收。')
    expect(refreshes).toBe(1)
    expect(calls).toEqual(['DjVlDHwqVVzs'])
    user = 2
    await expect(run()).rejects.toThrow('无权')
    expect(await documentConnection({ ...connection, owner: accountKey(base, 2, '') })).toEqual({ state: 'authorize' })
    id = 'session-11111111-1111-4111-8111-111111111111'
    user = 1
    const visible = () => tool.when({ agent: { id } })
    expect(await visible()).toBe(true)
    enabled = false
    expect(await visible()).toBe(false)
    enabled = true
    await expect(run()).rejects.toThrow('发到本会话')
    post('user')
    expect(await run()).toBe('本周五完成验收。')
    user = 2
    await expect(run()).rejects.toThrow('发到本会话')
    user = 1; revokeDuringRead = true
    await expect(run()).rejects.toThrow('无权')
    enabled = true
    expect(await documentConnection({ ...connection, disconnect: true })).toEqual({ state: 'authorize' })
    await expect(run()).rejects.toThrow('连接腾讯文档')
  } finally {
    vi.unstubAllEnvs(); vi.unstubAllGlobals()
    await fs.rm(home, { recursive: true, force: true })
  }
})
