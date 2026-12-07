import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { registerApproval } from '../src/approval.js'
import type { McpBridge } from '../src/bridge.js'
import { documentLink, documentText, paginateDocumentText } from '../src/document-source.js'
import { MeetingCLI } from '../src/meeting-cli.js'
import { registerDocumentConnectors } from '../src/document-connectors.js'
import { registerExpertSessions } from '../src/expert-sessions.js'
import { accountKey, type HttpClient } from '../src/http.js'
import type { DshContext, PluginConfig } from '../src/dsh.js'

const openBrowser = vi.hoisted(() => vi.fn())
vi.mock('../src/device.js', () => ({ openBrowser }))

it('recognizes docs, wikis, spreadsheets, and bases while rejecting lookalikes and paginating oversized text safely', () => {
  expect(documentLink('https://team.feishu.cn/docx/Doc123?utm=share')).toEqual({
    source: 'feishu-docs', kind: 'doc', token: 'Doc123', url: 'https://team.feishu.cn/docx/Doc123',
  })
  expect(documentLink('https://team.feishu.cn/docs/OldDoc1')).toEqual({
    source: 'feishu-docs', kind: 'doc', token: 'OldDoc1', url: 'https://team.feishu.cn/docs/OldDoc1',
  })
  expect(documentLink('https://team.larksuite.com/wiki/Wiki123#sec1')).toEqual({
    source: 'feishu-docs', kind: 'wiki', token: 'Wiki123', url: 'https://team.larksuite.com/wiki/Wiki123#sec1',
  })
  expect(documentLink('https://bytedance.larkoffice.com/docx/OfficeDoc1')).toEqual({
    source: 'feishu-docs', kind: 'doc', token: 'OfficeDoc1', url: 'https://bytedance.larkoffice.com/docx/OfficeDoc1',
  })
  expect(documentLink('https://team.feishu.cn/sheets/Sheet123?sheet=s1abc')).toEqual({
    source: 'feishu-docs', kind: 'sheet', token: 'Sheet123', url: 'https://team.feishu.cn/sheets/Sheet123', subId: 's1abc',
  })
  expect(documentLink('https://team.feishu.cn/base/Base123?table=tbl999')).toEqual({
    source: 'feishu-docs', kind: 'bitable', token: 'Base123', url: 'https://team.feishu.cn/base/Base123', subId: 'tbl999',
  })
  expect(documentLink('https://docs.qq.com/sheet/SheetQQ?tab=BB08J2')).toEqual({
    source: 'tencent-docs', kind: 'sheet', token: 'SheetQQ', url: 'https://docs.qq.com/sheet/SheetQQ', subId: 'BB08J2',
  })
  expect(documentLink('https://docs.qq.com/smartsheet/Smart1?tab=t1')).toEqual({
    source: 'tencent-docs', kind: 'smartsheet', token: 'Smart1', url: 'https://docs.qq.com/smartsheet/Smart1', subId: 't1',
  })
  expect(documentLink('https://docs.qq.com/slide/Slide1')).toEqual({
    source: 'tencent-docs', kind: 'slide', token: 'Slide1', url: 'https://docs.qq.com/slide/Slide1',
  })
  for (const bad of ['https://docs.qq.com.fake/doc/AAA', 'https://docs.qq.com@fake.test/doc/B', 'https://docs.qq.com/form/ID',
    'https://team.feishu.cn/minutes/abc', 'http://docs.qq.com/doc/Test', 'https://docs.qq.com:444/aio/Test']) {
    expect(documentLink(bad)).toBeUndefined()
  }
  expect(() => documentText('中'.repeat(44000))).toThrow('上限')

  // Multi-byte UTF-8 pagination splits cleanly and reconstructs exact original text.
  const longText = Array.from({ length: 400 }, (_, i) => `第${i + 1}条：合同审核重点条款与验收标准说明。`).join('\n')
  const firstPage = paginateDocumentText(longText, { maxBytes: 4096 })
  const offsetMatch = /offset=(\d+)/.exec(firstPage)
  expect(offsetMatch).not.toBeNull()
  const nextOffset = Number(offsetMatch![1])
  const body1 = firstPage.replace(/\n\n\[文档分段：[^\]]+\]$/, '')
  expect(body1).not.toContain('\uFFFD')

  let cursor = nextOffset
  const chunks = [body1]
  while (cursor > 0) {
    const page = paginateDocumentText(longText, { offset: cursor, maxBytes: 4096 })
    chunks.push(page.replace(/\n\n\[文档分段：[^\]]+\]$/, ''))
    const m = /offset=(\d+)/.exec(page)
    cursor = m ? Number(m[1]) : 0
  }
  expect(chunks.join('')).toBe(longText)
})

it('connects Tencent Docs per employee across normal/app/expert sessions, enforces write scopes & approvals, and blocks revoked access', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-documents-'))
  vi.stubEnv('DSH_HOME', home)
  const base = 'https://ent.test', owner = accountKey(base, 1, '')
  let user = 1, enabled = true, revokeDuringRead = false, includeWriteScope = false
  type RegisteredTool = {
    name: string
    execute(args: any, exec: { agent: { id: string }; signal: AbortSignal }): Promise<string>
    when(exec: { agent: { id: string } }): Promise<boolean>
    isConcurrencySafe?: () => boolean
  }
  const records = new Map<string, unknown>()
  const hooks = new Map<string, (...args: unknown[]) => unknown>()
  const tools = new Map<string, RegisteredTool>()
  const writes: { sessionId: string; tool: string; ok: boolean }[] = []
  let appDocSources: string[] = []
  let appRestricted = false
  const http = {
    scope: async () => ({ key: String(user), base }),
    fetch: async (route: string) => {
      if (route === '/api/agent/connections') {
        return Response.json({ user_id: user, connections: [{ document_source: 'tencent-docs', enabled }] })
      }
      if (route.includes('/api/agent/apps/normal-app/session')) {
        return Response.json({ user_id: user, asset_id: 9, document_sources: appDocSources, restricted: appRestricted })
      }
      return Response.json({ user_id: user, asset_id: 5, version: 2, title: '需求专家', content: '评审需求', document_sources: enabled ? ['tencent-docs'] : [] })
    },
  } as unknown as HttpClient
  const localFetch = globalThis.fetch
  const calls: string[] = []
  let denyFirstAccess = false, refreshes = 0
  let authorization: URL
  const longDocBody = '首段摘要。\n' + '明细条目：核对预算与报价明细。'.repeat(5000)
  let currentDocBody = '本周五完成验收。'
  const remote = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('oauth-authorization-server')) {
      return Response.json({
        issuer: 'https://docs.qq.com',
        authorization_endpoint: 'https://docs.qq.com/scenario/open-claw.html?authType=2',
        token_endpoint: 'https://docs.qq.com/openapi/mcp/oauth/token',
        registration_endpoint: 'https://docs.qq.com/openapi/mcp/oauth/register',
        code_challenge_methods_supported: ['S256'],
        scopes_supported: includeWriteScope ? ['docs:read', 'docs:write'] : ['docs:read'],
      })
    }
    const body = init.body instanceof URLSearchParams ? init.body.toString() : init.body
    if (typeof body !== 'string') throw new Error('expected a serialized request body')
    if (url.endsWith('/oauth/register')) {
      const reg = JSON.parse(body) as { scope: string; redirect_uris: string[] }
      expect(reg.scope).toBe(includeWriteScope ? 'docs:read docs:write' : 'docs:read')
      return Response.json({ client_id: 'ent-test', redirect_uris: reg.redirect_uris }, { status: 201 })
    }
    if (url.endsWith('/oauth/token')) {
      const params = new URLSearchParams(body)
      expect(params.get('client_id')).toBe('ent-test')
      expect(params.get('resource')).toBe('https://docs.qq.com/openapi/mcp')
      const scope = includeWriteScope ? 'docs:read docs:write' : 'docs:read'
      if (params.get('grant_type') === 'refresh_token') {
        expect(params.get('refresh_token')).toBe('refresh-1')
        refreshes++
        return Response.json({ access_token: 'second', token_type: 'Bearer', scope, refresh_token: 'refresh-2', expires_in: 3600 })
      }
      expect(params.get('redirect_uri')).toBe(authorization.searchParams.get('redirect_uri'))
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(authorization.searchParams.get('code_challenge'))
      return Response.json({ access_token: 'first', token_type: 'Bearer', scope, refresh_token: 'refresh-1', expires_in: 3600 })
    }
    expect(url).toBe('https://docs.qq.com/openapi/mcp')
    expect(init.redirect).toBe('error')
    const req = JSON.parse(body) as { method: string; params: { name: string; arguments: any } }
    const header = new Headers(init.headers).get('authorization') ?? ''
    if (!['existing-key', 'Bearer first', 'Bearer second'].includes(header) || (denyFirstAccess && header === 'Bearer first')) {
      return new Response(null, { status: 401 })
    }
    if (req.method === 'tools/list') {
      return Response.json({
        id: 1,
        result: {
          tools: [
            { name: 'get_content' },
            { name: 'search_space_file', inputSchema: { properties: { keyword: {}, page_size: {} } } },
            { name: 'create_smartcanvas_by_markdown', inputSchema: { properties: { title: {}, markdown: {} } } },
            { name: 'smartsheet.add_record', inputSchema: { properties: { file_id: {}, fields: {} } } },
          ],
        },
      })
    }
    if (req.params.name === 'search_space_file') {
      return Response.json({
        id: 1,
        result: {
          structuredContent: {
            files: [{ title: 'Q4采购比价表', doc_type: 'sheet', url: 'https://docs.qq.com/sheet/Sheet1' }],
          },
        },
      })
    }
    if (req.params.name === 'create_smartcanvas_by_markdown') {
      return Response.json({
        id: 1,
        result: {
          structuredContent: { url: 'https://docs.qq.com/doc/Created1', title: req.params.arguments.title },
        },
      })
    }
    if (req.params.name === 'smartsheet.add_record') {
      return Response.json({
        id: 1,
        result: { structuredContent: { record_id: 'rec_1' } },
      })
    }
    expect(req.params.name).toBe('get_content')
    calls.push(req.params.arguments.file_id)
    if (revokeDuringRead) enabled = false
    return Response.json({ id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ content: currentDocBody, error: '' }) }] } })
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
      register: (tool: RegisteredTool, activation: Pick<RegisteredTool, 'when'>) => {
        tools.set(tool.name, { ...tool, ...activation }); return () => tools.delete(tool.name)
      },
    },
    on(name, f) { hooks.set(name, f) }, effect: (f) => { void f() },
  }
  try {
    const meetings = new MeetingCLI(home)
    const expert = registerExpertSessions(ctx, { base } as PluginConfig, http, meetings)
    const normalAppSessionId = 'session-22222222-2222-4222-8222-222222222222'
    const appBinding = (id: string) => id === normalAppSessionId ? { owner, name: 'normal-app', asset_id: 9, document_sources: appDocSources as ('feishu-docs' | 'tencent-docs')[] } : undefined
    const documentConnection = registerDocumentConnectors(
      ctx,
      http,
      meetings,
      expert.binding,
      appBinding,
      async () => enabled ? ['tencent-docs'] : [],
      (sessionId, record) => writes.push({ sessionId, tool: record.tool, ok: record.ok }),
    )
    registerApproval(ctx, { approval: () => undefined } as unknown as McpBridge)

    const started: unknown = await expert.start('coach')
    if (typeof started !== 'string') throw new Error('expected an expert session ID')
    let id = started
    const connection = { name: 'coach', source: 'tencent-docs' as const, owner }
    const url = 'https://docs.qq.com/aio/DRGpWbERId3FWVnpz'
    const readTool = tools.get('read_shared_document')!
    const searchTool = tools.get('search_documents')!
    const createTool = tools.get('create_shared_document')!
    const updateTool = tools.get('update_shared_document')!
    expect(readTool).toBeDefined()
    expect(searchTool).toBeDefined()
    expect(createTool).toBeDefined()
    expect(updateTool).toBeDefined()
    expect(tools.get('comment_shared_document')).toBeDefined()

    const runRead = (extra: Record<string, unknown> = {}) => readTool.execute({ url, ...extra }, { agent: { id }, signal: AbortSignal.timeout(2000) })
    const start = async () => {
      const value = await documentConnection({ ...connection, connect: true })
      if (value.state !== 'waiting' || !value.url || !('flow' in value) || typeof value.flow !== 'string') throw new Error('missing consent')
      authorization = new URL(value.url)
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
      return value
    }
    const callback = async (params: Record<string, string>) => {
      const cb = new URL(authorization.searchParams.get('redirect_uri')!)
      cb.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, ...params }).toString()
      return localFetch(cb)
    }

    // Legacy api-key connections remain ready.
    records.set('dsh-ent/tencent-docs-' + owner, { kind: 'api-key', key: 'existing-key' })
    expect(await documentConnection(connection)).toEqual({ state: 'ready', writable: true })

    // Read-only OAuth flow (with legacy scope compatibility).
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
    await start()
    expect(await documentConnection({ ...connection, cancel: true })).toEqual({ state: 'ready', writable: true })
    await expect(callback({ code: 'fixture' })).rejects.toThrow()

    const accepted = await start()
    expect((await callback({ code: 'fixture' })).status).toBe(200)
    expect(await documentConnection(connection)).toMatchObject({ state: 'ready', flow: accepted.flow, writable: false })

    // Now works without requiring the user to pre-paste the link in chat!
    denyFirstAccess = true
    expect(await runRead()).toBe('本周五完成验收。')
    expect(refreshes).toBe(1)
    expect(calls).toEqual(['DjVlDHwqVVzs'])

    // Read-only grant rejects write tools with upgrade guidance.
    await expect(createTool.execute({ source: 'tencent-docs', title: '草稿', content: '正文' }, { agent: { id }, signal: AbortSignal.timeout(2000) }))
      .rejects.toThrow('重新授权')

    // Search works in expert session and ordinary session.
    expect(await searchTool.execute({ query: '采购' }, { agent: { id }, signal: AbortSignal.timeout(2000) }))
      .toContain('Q4采购比价表')

    // Re-authorize with docs:write and verify write + approval gate + WriteLog.
    denyFirstAccess = false
    includeWriteScope = true
    const writeGrant = await start()
    expect((await callback({ code: 'fixture' })).status).toBe(200)
    expect(await documentConnection(connection)).toMatchObject({ state: 'ready', flow: writeGrant.flow, writable: true })

    // Approval hook requires confirmation for write tools, passes read tools straight through.
    const preExecute = hooks.get('tools/pre-execute')!
    const nextAllow = vi.fn(async () => ({ kind: 'allow' }))
    expect(await preExecute({ name: 'read_shared_document', arguments: { url } }, nextAllow)).toEqual({ kind: 'allow' })
    expect(await preExecute({ name: 'search_documents', arguments: { query: '采购' } }, nextAllow)).toEqual({ kind: 'allow' })
    const askCreate = await preExecute({ name: 'create_shared_document', arguments: { source: 'tencent-docs', title: '评审草稿', content: '结论如下' } }, nextAllow) as any
    expect(askCreate.kind).toBe('ask')
    expect(askCreate.displayReason.zh).toContain('新建腾讯文档')
    const askUpdate = await preExecute({ name: 'update_shared_document', arguments: { url: 'https://docs.qq.com/smartsheet/Smart1', mode: 'record_upsert', fields: { Name: 'A' } } }, nextAllow) as any
    expect(askUpdate.kind).toBe('ask')

    expect(await createTool.execute({ source: 'tencent-docs', title: '评审草稿', content: '# 结论' }, { agent: { id }, signal: AbortSignal.timeout(2000) }))
      .toContain('https://docs.qq.com/doc/Created1')
    expect(await updateTool.execute({ url: 'https://docs.qq.com/smartsheet/Smart1', mode: 'record_upsert', fields: { Name: 'A' } }, { agent: { id }, signal: AbortSignal.timeout(2000) }))
      .toContain('已更新腾讯智能表记录')
    expect(writes.filter(w => w.sessionId === id && w.ok)).toHaveLength(2)

    // Oversized document paginates instead of throwing.
    currentDocBody = longDocBody
    const paged = await runRead({ max_bytes: 8192 })
    expect(paged).toContain('文档分段')
    expect(paged).toContain('offset=')
    currentDocBody = '本周五完成验收。'

    // Normal micro-app session works too!
    id = normalAppSessionId
    expect(await readTool.when({ agent: { id } })).toBe(true)
    expect(await runRead()).toBe('本周五完成验收。')
    // If normal micro-app restricts document_sources to feishu-docs, tencent-docs is blocked.
    appDocSources = ['feishu-docs']
    appRestricted = true
    expect(await readTool.when({ agent: { id } })).toBe(false)
    await expect(runRead()).rejects.toThrow('未配置该文档连接器')
    // Even if all configured sources are revoked on the server (document_sources: [], restricted: true), it must NOT fall back to unrestricted.
    appDocSources = []
    await expect(runRead()).rejects.toThrow('未配置该文档连接器')
    appRestricted = false

    // Ordinary session checks visibility and mid-read revocation.
    id = 'session-11111111-1111-4111-8111-111111111111'
    user = 1
    expect(await readTool.when({ agent: { id } })).toBe(true)
    enabled = false
    expect(await readTool.when({ agent: { id } })).toBe(false)
    enabled = true
    expect(await runRead()).toBe('本周五完成验收。')
    user = 2
    await expect(runRead()).rejects.toThrow('连接腾讯文档')
    user = 1
    revokeDuringRead = true
    await expect(runRead()).rejects.toThrow('无权')
    enabled = true
    expect(await documentConnection({ ...connection, disconnect: true })).toEqual({ state: 'authorize' })
    await expect(runRead()).rejects.toThrow('连接腾讯文档')
  } finally {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    await fs.rm(home, { recursive: true, force: true })
  }
})
