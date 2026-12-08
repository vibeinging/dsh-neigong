import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'

function startEnterpriseFixtureServer() {
  const state = {
    role: 'normal' as 'normal' | 'engineer',
    connectionsCreated: [] as string[],
    appsCreated: [] as string[],
    appStatus: 'draft' as 'draft' | 'pending',
    mcpCalls: [] as { name: string; args: Record<string, unknown> }[],
  }

  const workbench = {
    panes: [{
      id: 'home',
      type: 'panel',
      title: '部门报销智能审单台',
      widgets: [{
        type: 'metric',
        title: '待审批报销单',
        source: { connection: 'weaver-oa', tool: 'list_expenses' },
        field: 'count',
        format: 'number',
      }],
    }],
  }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const json = raw ? JSON.parse(raw) : {}
    const auth = req.headers.authorization ?? ''
    const isNormal = auth.includes('normal') || state.role === 'normal'

    if (req.url === '/api/agent/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(isNormal
        ? { user_id: 1, username: 'normal-emp', department: '市场部', can_connect: false, can_develop_extensions: false, can_publish_apps: false }
        : { user_id: 7, username: 'chen-eng', department: '交付中心', can_connect: true, can_develop_extensions: true, can_publish_apps: true }))
      return
    }

    if (req.url === '/api/agent/catalog') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ user_id: isNormal ? 1 : 7, apps: [], experts: [], skills: [], required_plugins: [] }))
      return
    }

    if (req.url === '/api/agent/overview') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        user_id: isNormal ? 1 : 7,
        username: isNormal ? 'normal-emp' : 'chen-eng',
        department: isNormal ? '市场部' : '交付中心',
        apps: [],
        connections: [],
      }))
      return
    }

    if (req.url === '/api/agent/connections') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        connections: state.connectionsCreated.map((slug, idx) => ({
          id: 10 + idx,
          slug,
          title: '泛微 E9 报销接口',
          description: 'L2 部门隔离',
          enabled: true,
          tools: ['list_expenses'],
        })),
        requestable: [],
        requests: [],
      }))
      return
    }

    if (req.url === '/mcp' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(': ok\n\n')
      req.on('close', () => { res.end() })
      return
    }

    if (req.url === '/mcp' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mcp-web-e2e-1' })
      if (json.method === 'initialize') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock-ent', version: '1.0' } },
        }))
        return
      }
      if (json.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: {
            tools: [
              {
                name: 'ent_connect',
                description: 'Manage enterprise connections',
                inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
              },
              {
                name: 'ent_hub',
                description: 'Manage micro-apps',
                inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
              },
              {
                name: 'weaver-oa__list_expenses',
                description: 'Read department expenses',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        }))
        return
      }
      if (json.method === 'tools/call') {
        const name = String(json.params?.name ?? '')
        const args = (json.params?.arguments ?? {}) as Record<string, unknown>
        state.mcpCalls.push({ name, args })
        let payload: unknown = { ok: true }
        if (name === 'ent_connect' && args.action === 'replay') {
          payload = { ok: true, slug: args.slug ?? 'weaver-oa', status: 200 }
        } else if (name === 'ent_connect' && args.action === 'create') {
          const slug = String(args.slug ?? 'weaver-oa')
          if (!state.connectionsCreated.includes(slug)) state.connectionsCreated.push(slug)
          payload = { ok: true, slug }
        } else if (name === 'ent_hub' && args.action === 'validate') {
          payload = { ok: true }
        } else if (name === 'ent_hub' && args.action === 'create') {
          const slug = String(args.slug ?? 'weaver-expense')
          if (!state.appsCreated.includes(slug)) state.appsCreated.push(slug)
          payload = { id: 88, slug, status: state.appStatus, version: 1 }
        } else if (name === 'ent_hub' && args.action === 'search') {
          payload = {
            assets: state.appsCreated.map(slug => ({
              id: 88,
              slug,
              title: '部门报销智能审单台',
              status: state.appStatus,
            })),
          }
        } else if (name === 'ent_hub' && args.action === 'detail') {
          payload = {
            id: 88,
            slug: 'weaver-expense',
            title: '部门报销智能审单台',
            description: '财务部门专属报销初审台',
            latest_version: 1,
            latest_status: state.appStatus,
            latest_spec: { starters: ['列出待审批报销单'], workbench },
          }
        } else if (name === 'ent_hub' && args.action === 'submit') {
          state.appStatus = 'pending'
          payload = { id: 88, status: 'pending' }
        } else if (name === 'weaver-oa__list_expenses') {
          payload = { count: 12 }
        }
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        }))
        return
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: {} }))
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  return new Promise<{
    baseUrl: string
    state: typeof state
    close: () => Promise<void>
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => new Promise<void>(done => { server.close(() => done()) }),
      })
    })
  })
}

async function dismissWelcomeNoticeIfVisible(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: '继续', exact: true })
  if (await btn.isVisible().catch(() => false)) {
    await btn.click()
  }
}

async function currentRenderedSessionId(page: Page, excludeId?: string): Promise<string> {
  const selector = excludeId
    ? `[data-conversation-session]:not([data-conversation-session="${excludeId}"])`
    : '[data-conversation-session]'
  const loc = page.locator(selector).last()
  await loc.waitFor({ state: 'visible', timeout: 10_000 })
  const sid = await loc.getAttribute('data-conversation-session')
  if (!sid) throw new Error('Missing data-conversation-session attribute')
  return sid
}

async function switchHeroPresetToCordis(page: Page): Promise<string> {
  const picker = page.getByTitle('选择新任务使用的 Agent 预设', { exact: true }).first()
  await picker.waitFor({ state: 'visible', timeout: 15_000 })
  const currentText = (await picker.innerText()).trim()
  if (!currentText.includes('创造模式')) {
    await picker.click()
    await page.getByRole('menuitem', { name: /创造模式/ }).click()
    await vi.waitFor(async () => {
      expect((await picker.innerText()).trim()).toContain('创造模式')
    }, { timeout: 10_000 })
  }
  return await currentRenderedSessionId(page)
}

async function openNewWorkspaceSession(page: Page, workspaceName = 'workspace'): Promise<void> {
  await page.getByText(workspaceName, { exact: true }).first().hover()
  const btn = page.getByRole('button', { name: `在“${workspaceName}”中新建会话` }).first()
  await btn.waitFor({ state: 'visible', timeout: 5_000 })
  await btn.click()
}

describe('web e2e: Option A Native Creative Mode (创造模式) browser journey', () => {
  const cleanups: (() => Promise<void>)[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('integrates Creative Mode + AI Dev Team into native conversations: no separate sidebar panel, header utilities on cordis only, on-demand auto deliverable canvas, and sidebar persistence', async () => {
    const server = await startEnterpriseFixtureServer()
    cleanups.push(server.close)

    const harnessHome = mkdtempSync(join(tmpdir(), 'dsh-web-builder-home-'))
    tempDirs.push(harnessHome)
    mkdirSync(join(harnessHome, 'dsh-ent'), { recursive: true })
    writeFileSync(join(harnessHome, 'dsh-ent', 'token'), 'ent_at_engineer', 'utf8')

    // Inject ENT_SERVER_URL before booting dsh-web-app bundle
    vi.stubEnv('ENT_SERVER_URL', server.baseUrl)
    vi.stubEnv('DSH_HOME', harnessHome)

    const scaffold: WebScaffold = await launchWebScaffold({ harnessHome, deepSeekMissingCredential: true })
    cleanups.push(scaffold.close)

    // Wait for dshEnt service + initial MCP tool sync in real Host
    await vi.waitFor(() => {
      expect(scaffold.ctx.get('dshEnt' as any)).toBeTruthy()
      expect(scaffold.ctx.tools.get('mcp__dsh__ent_connect')).toBeTruthy()
      expect(scaffold.ctx.tools.get('mcp__dsh__ent_hub')).toBeTruthy()
    }, { timeout: 10_000 })

    const browser: Browser = await chromium.launch()
    cleanups.push(() => browser.close())
    const page: Page = await browser.newPage({
      viewport: { width: 1680, height: 1000 },
      locale: ZH_BROWSER_LOCALE,
      timezoneId: 'Asia/Shanghai',
    })
    const tripwire = watchConsole(page)

    try {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await connectFreshWorkspaceZh(page, scaffold.workspaceCwd, 'workspace', false)
      await dismissWelcomeNoticeIfVisible(page)

      // 1. Normal employee sees NO standalone 创造模式 sidebar entry, CAN switch native session to 创造模式 -> Host auto-enables agentTeams!
      await page.getByText('normal-emp').waitFor({ timeout: 15_000 })
      await page.getByRole('button', { name: '工作台', exact: true }).waitFor({ timeout: 15_000 })
      expect(await page.locator('aside, nav').getByRole('button', { name: '创造模式', exact: true }).count()).toBe(0)

      const empSessionId = await switchHeroPresetToCordis(page)
      await vi.waitFor(() => {
        const a = scaffold.ctx.agents.get(empSessionId as any)
        expect(a).toBeTruthy()
        expect((scaffold.ctx as any).agentTeams.isEnabled(a)).toBe(true)
      }, { timeout: 10_000 })

      // Pure/blank cordis chat MUST NOT force-open right Deliverable pane
      expect(await page.locator('[data-ent-ui="builder-deliverable"]:visible').count()).toBe(0)

      // 2. Switch to authorized engineer: reload, start a fresh native 创造模式 conversation, and verify header utilities ONLY appear on cordis sessions
      server.state.role = 'engineer'
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('chen-eng').waitFor({ timeout: 15_000 })
      expect(await page.locator('aside, nav').getByRole('button', { name: '创造模式', exact: true }).count()).toBe(0)

      const engSessionId = await switchHeroPresetToCordis(page)
      await vi.waitFor(() => {
        const a = scaffold.ctx.agents.get(engSessionId as any)
        expect(a).toBeTruthy()
        expect((scaffold.ctx as any).agentTeams.isEnabled(a)).toBe(true)
      }, { timeout: 10_000 })

      const leadAgent = scaffold.ctx.agents.get(engSessionId as any)!

      // Seed first real turn so conversation exits blank hero mode -> header utilities mount (`成果与交付` + `本地能力`)
      leadAgent.session.append('turn/start', { turn: 1 })
      leadAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '泛微 E9 实测项目' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      leadAgent.session.append('step/start', { turn: 1, step: 1 })
      leadAgent.session.append('assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: '收到，已组织 4 人专家团队开始勘测、建连、校验并预览微应用草稿。' }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        }),
      }, { surfaceOp: 'append' })
      leadAgent.session.append('step/end', { turn: 1, step: 1 })
      leadAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await scaffold.ctx.sessions.flush(leadAgent.session)
      await page.getByText('收到，已组织 4 人专家团队开始勘测、建连、校验并预览微应用草稿。').waitFor({ timeout: 10_000 })

      // Still pure conversation -> right deliverable canvas NOT auto-opened, while header utilities ARE visible!
      expect(await page.locator('[data-ent-ui="builder-deliverable"]:visible').count()).toBe(0)
      await page.getByRole('button', { name: '成果与交付' }).first().waitFor({ state: 'visible', timeout: 10_000 })

      const capPill = page.getByRole('button', { name: /^本地能力 / }).first()
      await capPill.waitFor({ state: 'visible', timeout: 10_000 })
      await capPill.hover()
      const capDialog = page.getByRole('dialog', { name: '本机 Host 武器库体检' })
      await capDialog.waitFor({ state: 'visible', timeout: 5_000 })
      const capText = await capDialog.innerText()
      expect(capText).toContain('本机看屏 · Computer Use')
      expect(capText).toContain('浏览器探测 · DevTools')
      expect(capText).toContain('系统勘测 · legacy-probe')
      expect(capText).toContain('AI 开发团队 · 协作与创造')
      await page.mouse.move(10, 10)
      await capDialog.waitFor({ state: 'hidden', timeout: 3_000 })
      await capPill.click()
      await capDialog.waitFor({ state: 'visible', timeout: 3_000 })
      await page.keyboard.press('Escape')
      await capDialog.waitFor({ state: 'hidden', timeout: 3_000 })

      // Same-account workspace sidebar keeps this session visible
      await page.getByText('泛微 E9 实测项目').first().waitFor({ state: 'visible', timeout: 10_000 })

      // 3. Drive REAL native Team tasks & real MCP tools in Turn 2 -> Right Deliverable canvas AUTO-OPENS!
      const agentTeams = (scaffold.ctx as any).agentTeams
      await agentTeams.createTask(leadAgent, { subject: '现场只读勘测', description: '分析接口并脱敏' })
      await agentTeams.createTask(leadAgent, { subject: '建连与微应用', description: 'replay+validate' })

      leadAgent.session.append('turn/start', { turn: 2 })
      leadAgent.session.append('step/start', { turn: 2, step: 1 })
      await scaffold.ctx.tools.execute({
        agent: leadAgent,
        signal: new AbortController().signal,
        log: { turn: 2, step: 1 },
        calls: [
          { type: 'tool-call', id: brandString<ToolCallId>('c1'), name: 'mcp__dsh__ent_connect', arguments: JSON.stringify({ action: 'replay', slug: 'weaver-oa' }) },
          { type: 'tool-call', id: brandString<ToolCallId>('c2'), name: 'mcp__dsh__ent_connect', arguments: JSON.stringify({ action: 'create', slug: 'weaver-oa' }) },
          { type: 'tool-call', id: brandString<ToolCallId>('c3'), name: 'mcp__dsh__ent_hub', arguments: JSON.stringify({ action: 'validate', slug: 'weaver-expense' }) },
          { type: 'tool-call', id: brandString<ToolCallId>('c4'), name: 'mcp__dsh__ent_hub', arguments: JSON.stringify({ action: 'create', slug: 'weaver-expense' }) },
        ],
      })
      leadAgent.session.append('step/end', { turn: 2, step: 1 })
      leadAgent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      // Right Deliverable pane automatically pops open when artifacts exist & displays live widget value 12!
      const activeDeliv = page.locator('[data-ent-ui="builder-deliverable"]:visible')
      await activeDeliv.waitFor({ state: 'visible', timeout: 15_000 })
      await activeDeliv.getByRole('button', { name: '刷新成果预览' }).click()
      await activeDeliv.getByRole('heading', { name: '部门报销智能审单台' }).waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('待审批报销单').waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('12').first().waitFor({ state: 'visible', timeout: 10_000 })

      // Verify gate badges rendered cleanly
      const gatePanel = activeDeliv.getByLabel('交付门禁检查')
      expect(await gatePanel.innerText()).toContain('Replay 实测')
      expect(await gatePanel.innerText()).toContain('1 个已建连')
      expect(await gatePanel.innerText()).toContain('weaver-expense')

      // Two-step submit for admin review
      await activeDeliv.getByRole('button', { name: '提交审核上架' }).click()
      await activeDeliv.getByRole('button', { name: '确认提交 v1' }).click()
      await activeDeliv.getByText('待管理员审核').first().waitFor({ state: 'visible', timeout: 10_000 })
      expect(server.state.appStatus).toBe('pending')

      // 4. Open a second ordinary STANDARD session -> Creative Mode utilities disappear & never leak deliverables
      await openNewWorkspaceSession(page, 'workspace')
      await page.getByRole('button', { name: '标准模式', exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 })
      const stdSessionId = await currentRenderedSessionId(page, engSessionId)
      const stdAgent = scaffold.ctx.agents.get(stdSessionId as any)!
      stdAgent.session.append('turn/start', { turn: 1 })
      stdAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '普通闲聊问题' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      stdAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await scaffold.ctx.sessions.flush(stdAgent.session)
      await page.getByText('普通闲聊问题').first().waitFor({ timeout: 10_000 })
      expect(await page.getByRole('button', { name: '成果与交付' }).count()).toBe(0)
      expect(await page.getByRole('button', { name: /^本地能力 / }).count()).toBe(0)

      expect(tripwire.pageErrors).toEqual([])
    } catch (err) {
      await saveFailureShot(page, 'builder-studio-e2e-failure')
      throw err
    }
  }, 120_000)
})
