import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { startRealEnterpriseStack } from '../../../packages/enterprise/connect/tests/helpers/real-enterprise-stack.ts'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'

const ARTIFACT_SCRATCH_DIR = '/Users/Four/.gemini/antigravity/brain/6cdbd124-88b4-417a-ad81-e33449757b77/scratch'

function weaverOpenApiYaml(legacyUrl: string): string {
  return `openapi: 3.0.3
info:
  title: 泛微 E9 财务报销系统
  version: "1.0.0"
servers:
  - url: ${legacyUrl}
paths:
  /e9/api/v1/expenses/summary:
    get:
      operationId: get_expense_summary
      summary: 读取部门报销汇总
      parameters:
        - name: deptCode
          in: query
          required: true
          schema: { type: string }
      responses:
        "200":
          description: ok
  /e9/api/v1/expenses/list:
    get:
      operationId: list_expenses
      summary: 查询部门待审批报销单明细
      parameters:
        - name: deptCode
          in: query
          required: true
          schema: { type: string }
      responses:
        "200":
          description: ok
  /e9/api/v1/expenses/{id}/approve:
    post:
      operationId: approve_expense
      summary: 审批报销单（写接口，默认关闭）
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
      responses:
        "200":
          description: ok
`
}

function makeExpenseSpec(wrongColumn: boolean) {
  return {
    title: '财务共享中心报销审单台',
    description: '直连泛微 E9 只读汇总与明细表（部门 FIN 锁定）',
    icon: '🧾',
    persona: '我是财务共享中心报销审单助手，仅用只读工具查报销单据。',
    starters: ['查看本部门待审批报销单'],
    connections: ['weaver-e9-oa'],
    workbench: {
      panes: [{
        id: 'home',
        type: 'panel',
        title: '报销审单看板',
        widgets: [
          {
            type: 'metric',
            title: '待审批报销单',
            home: true,
            source: { connection: 'weaver-e9-oa', tool: 'get_expense_summary', args: { deptCode: 'MKT' } },
            field: 'pending_count',
            format: 'number',
          },
          {
            type: 'table',
            title: '部门待审批明细',
            home: true,
            source: { connection: 'weaver-e9-oa', tool: 'list_expenses', args: { deptCode: 'MKT' } },
            rows: 'items',
            columns: [
              { field: 'id', title: '单号' },
              { field: 'applicant', title: '申请人' },
              { field: 'title', title: '事由' },
              { field: wrongColumn ? 'wrong_amount_col' : 'amount', title: '金额', format: 'number' },
              { field: 'status', title: '状态' },
            ],
          },
        ],
      }],
    },
  }
}

async function dismissWelcomeNoticeIfVisible(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: '继续', exact: true })
  if (await btn.isVisible().catch(() => false)) {
    await btn.click()
  }
}

async function allowApprovalOnceIfPrompted(page: Page, work: Promise<any>) {
  let done = false
  work.finally(() => { done = true }).catch(() => {})
  while (!done) {
    const allowBtn = page.getByRole('button', { name: '允许一次' }).first()
    if (await allowBtn.isVisible().catch(() => false)) {
      await allowBtn.click().catch(() => {})
    }
    await new Promise(r => setTimeout(r, 120))
  }
  return await work
}

async function currentRenderedSessionId(page: Page): Promise<string> {
  const loc = page.locator('[data-conversation-session]').last()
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

describe('web e2e REAL FULL-STACK: PostgreSQL + Compiled Go dsh-neigong + Real Legacy OA + Chromium (Option A)', () => {
  const cleanups: (() => Promise<void>)[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('runs complete Option A native Creative Mode conversation, auto-opening deliverable canvas, live OA preview, submit flow, upgrade, and cross-account sidebar isolation against real Go + PG + Chromium', async () => {
    const stack = await startRealEnterpriseStack()
    cleanups.push(stack.close)

    const harnessHome = mkdtempSync(join(tmpdir(), 'dsh-web-real-fullstack-home-'))
    tempDirs.push(harnessHome)
    mkdirSync(join(harnessHome, 'dsh-ent'), { recursive: true })
    const setToken = (tok: string) => writeFileSync(join(harnessHome, 'dsh-ent', 'token'), tok, 'utf8')
    setToken(stack.tokens.alice)

    vi.stubEnv('ENT_SERVER_URL', stack.serverUrl)
    vi.stubEnv('DSH_HOME', harnessHome)
    vi.stubEnv('NPM_CONFIG_USERCONFIG', join(harnessHome, '.npmrc'))

    const scaffold: WebScaffold = await launchWebScaffold({ harnessHome, deepSeekMissingCredential: true })
    cleanups.push(scaffold.close)

    await vi.waitFor(() => {
      expect(scaffold.ctx.get('dshEnt' as any)).toBeTruthy()
      expect((scaffold.ctx as any).tools.get('mcp__dsh__ent_connect')).toBeTruthy()
      expect((scaffold.ctx as any).tools.get('mcp__dsh__ent_hub')).toBeTruthy()
    }, { timeout: 15_000 })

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

      // 1. Everyone uses native 创造模式 in the conversation composer (NO standalone sidebar panel tab!)
      setToken(stack.tokens.normal)
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('emp-normal').waitFor({ timeout: 15_000 })
      await page.getByRole('button', { name: '工作台', exact: true }).waitFor({ timeout: 15_000 })
      expect(await page.locator('aside, nav').getByRole('button', { name: '创造模式', exact: true }).count()).toBe(0)

      const empSessionId = await switchHeroPresetToCordis(page)
      await vi.waitFor(() => {
        const a = scaffold.ctx.agents.get(empSessionId as any)
        expect(a).toBeTruthy()
        expect((scaffold.ctx as any).agentTeams.isEnabled(a)).toBe(true)
      }, { timeout: 10_000 })
      expect(await page.locator('[data-ent-ui="builder-deliverable"]:visible').count()).toBe(0)

      // 2. Switch to eng-alice -> open native 创造模式 conversation & verify pure conversation does NOT auto-pop right pane
      setToken(stack.tokens.alice)
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('eng-alice').waitFor({ timeout: 15_000 })
      expect(await page.locator('aside, nav').getByRole('button', { name: '创造模式', exact: true }).count()).toBe(0)

      const e9SessionId = await switchHeroPresetToCordis(page)
      await vi.waitFor(() => {
        const a = scaffold.ctx.agents.get(e9SessionId as any)
        expect(a).toBeTruthy()
        expect((scaffold.ctx as any).agentTeams.isEnabled(a)).toBe(true)
      }, { timeout: 10_000 })

      const leadAgent = (scaffold.ctx as any).agents.get(e9SessionId)!

      // Seed Turn 1 to exit blank hero chrome -> native 创造模式 header label + 成果与交付 + 本地能力 appear!
      leadAgent.session.append('turn/start', { turn: 1 })
      leadAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '对接泛微 E9 并搭财务报销审单工作台' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      leadAgent.session.append('step/start', { turn: 1, step: 1 })
      leadAgent.session.append('assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: '已拉起创造模式 AI 开发团队，正在实测泛微 E9 接口并校验工作台组件字段。' }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        }),
      }, { surfaceOp: 'append' })
      leadAgent.session.append('step/end', { turn: 1, step: 1 })
      leadAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await (scaffold.ctx as any).sessions.flush(leadAgent.session)
      await page.getByText('已拉起创造模式 AI 开发团队，正在实测泛微 E9 接口并校验工作台组件字段。').waitFor({ timeout: 10_000 })

      expect(await page.locator('[data-ent-ui="builder-deliverable"]:visible').count()).toBe(0)
      await page.getByRole('button', { name: '成果与交付' }).first().waitFor({ state: 'visible', timeout: 10_000 })
      const capPill = page.getByRole('button', { name: /^本地能力 / }).first()
      await capPill.waitFor({ state: 'visible', timeout: 10_000 })
      await capPill.hover()
      const capDialog = page.getByRole('dialog', { name: '本机 Host 武器库体检' })
      await capDialog.waitFor({ state: 'visible', timeout: 5_000 })
      expect(await capDialog.innerText()).toContain('AI 开发团队 · 协作与创造')
      await page.keyboard.press('Escape')

      // Capture calm native Creative Mode chat view before enterprise artifacts trigger right canvas
      mkdirSync(ARTIFACT_SCRATCH_DIR, { recursive: true })
      await page.screenshot({ path: join(ARTIFACT_SCRATCH_DIR, 'builder-option-a-native-chat.png'), fullPage: false })

      const weaverSpec = {
        title: '泛微 E9 报销接口',
        description: '财务共享中心报销汇总与明细',
        type: 'openapi',
        url: stack.legacyUrl,
        auth: { type: 'header', header: 'X-E9-Token' },
        inject: { query_lock: { deptCode: 'FIN' } },
        openapi: weaverOpenApiYaml(stack.legacyUrl),
      }

      const execInTurn = async (turn: number, callId: string, name: string, args: Record<string, unknown>, promptToApprove = false) => {
        leadAgent.session.append('turn/start', { turn })
        leadAgent.session.append('step/start', { turn, step: 1 })
        try {
          const work = (scaffold.ctx as any).tools.execute({
            agent: leadAgent,
            signal: new AbortController().signal,
            log: { turn, step: 1 },
            calls: [{
              type: 'tool-call',
              id: brandString<ToolCallId>(callId),
              name,
              arguments: JSON.stringify(args),
            }],
          })
          return promptToApprove ? await allowApprovalOnceIfPrompted(page, work) : await work
        } finally {
          leadAgent.session.append('step/end', { turn, step: 1 })
          leadAgent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
        }
      }

      // 3. Drive REAL failed replay -> Right Deliverable pane AUTOMATICALLY opens & shows red failure gate!
      await execInTurn(2, 'fail-replay-1', 'mcp__dsh__ent_connect', {
        action: 'replay',
        spec: weaverSpec,
        secret: 'bad-token',
        sample: { method: 'GET', path: '/e9/api/v1/expenses/summary', query: 'deptCode=FIN' },
      })
      const activeDeliv = page.locator('[data-ent-ui="builder-deliverable"]:visible')
      await activeDeliv.waitFor({ state: 'visible', timeout: 15_000 })
      await activeDeliv.getByText('失败').first().waitFor({ state: 'visible', timeout: 10_000 })
      expect(await activeDeliv.getByLabel('交付门禁检查').innerText()).toContain('失败')

      // 4. Drive REAL passing replay + REAL ent_connect create (approving real DSH card in Chromium!)
      await execInTurn(3, 'pass-replay-1', 'mcp__dsh__ent_connect', {
        action: 'replay',
        spec: weaverSpec,
        secret: 'e9-live-secret-2026',
        sample: { method: 'GET', path: '/e9/api/v1/expenses/summary', query: 'deptCode=FIN' },
      })

      const connExecRes = await execInTurn(4, 'create-conn-1', 'mcp__dsh__ent_connect', {
        action: 'create',
        slug: 'weaver-e9-oa',
        spec: weaverSpec,
        secret: 'e9-live-secret-2026',
      }, true)
      expect(connExecRes.results[0].result.isError).toBe(false)

      // 5. Drive REAL failed ent_hub validate (wrong column -> Go probes Legacy OA -> Chromium shows 未过 + warning!)
      await execInTurn(5, 'fail-val-1', 'mcp__dsh__ent_hub', {
        action: 'validate',
        kind: 'app',
        spec: makeExpenseSpec(true),
        probe_sources: true,
      })
      await activeDeliv.getByRole('button', { name: '刷新成果预览' }).click()
      await activeDeliv.getByText('未过').first().waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText(/wrong_amount_col/).first().waitFor({ state: 'visible', timeout: 10_000 })

      // 6. Drive REAL passing ent_hub validate + REAL ent_hub create + 2 REAL Team tasks
      await (scaffold.ctx as any).agentTeams.createTask(leadAgent, { subject: '只读勘测泛微 E9', description: '脱敏接口清单' })
      await (scaffold.ctx as any).agentTeams.createTask(leadAgent, { subject: '生成审单工作台草稿', description: 'validate + create' })

      await execInTurn(6, 'pass-val-1', 'mcp__dsh__ent_hub', {
        action: 'validate',
        kind: 'app',
        spec: makeExpenseSpec(false),
        probe_sources: true,
      })

      const appExecRes = await execInTurn(7, 'create-app-1', 'mcp__dsh__ent_hub', {
        action: 'create',
        kind: 'app',
        slug: 'weaver-expense-desk',
        owner_department_id: stack.deptId,
        spec: makeExpenseSpec(false),
      }, true)
      expect(appExecRes.results[0].result.isError).toBe(false)

      // Refresh Deliverable pane in Chromium -> assert LIVE OA data (`14`, `张敏`, `赵磊`, `陈晓`), ZERO MKT leak, 0 approve calls!
      await activeDeliv.getByRole('button', { name: '刷新成果预览' }).click()
      await activeDeliv.getByRole('heading', { name: '财务共享中心报销审单台' }).waitFor({ state: 'visible', timeout: 15_000 })
      await activeDeliv.getByText('待审批报销单').waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('14').first().waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('张敏').first().waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('赵磊').first().waitFor({ state: 'visible', timeout: 10_000 })
      await activeDeliv.getByText('陈晓').first().waitFor({ state: 'visible', timeout: 10_000 })

      const bodyText = await page.locator('body').innerText()
      expect(bodyText).not.toContain('BX-MKT-1')
      expect(bodyText).not.toContain('SECRET_DO_NOT_LEAK')
      expect(stack.legacyState.approveCalls).toBe(0)

      const gateText = await activeDeliv.getByLabel('交付门禁检查').innerText()
      expect(gateText).toContain('通过')
      expect(gateText).toContain('1 个已建连')
      expect(gateText).toContain('weaver-expense-desk')

      // Capture visual verification screenshot of Option A native conversation + top pills + auto-opened live preview!
      await page.screenshot({ path: join(ARTIFACT_SCRATCH_DIR, 'builder-option-a-live-preview.png'), fullPage: false })

      // Two-step submit to real Go backend!
      await activeDeliv.getByRole('button', { name: '提交审核上架' }).click()
      await activeDeliv.getByRole('button', { name: '确认提交 v1' }).click()
      await activeDeliv.getByText('待管理员审核 v1').first().waitFor({ state: 'visible', timeout: 10_000 })

      // 7. Workspace sidebar stays consistent on reload for alice, and HIDES alice's artifact session when switched to bob!
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('对接泛微 E9 并搭财务报销审单工作台').first().waitFor({ state: 'visible', timeout: 10_000 })

      setToken(stack.tokens.bob)
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('eng-bob').waitFor({ timeout: 15_000 })
      expect(await page.getByText('对接泛微 E9 并搭财务报销审单工作台').count()).toBe(0)

      // 8. Switch back to alice -> start a second native 创造模式 conversation via `+ 新会话` -> zero cross-project hijack & pure-conversation upgrade!
      setToken(stack.tokens.alice)
      await page.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(page)
      await page.getByText('eng-alice').waitFor({ timeout: 15_000 })

      await openNewWorkspaceSession(page, 'workspace')
      const upgradeSessionId = await switchHeroPresetToCordis(page)
      const upgradeAgent = (scaffold.ctx as any).agents.get(upgradeSessionId)!
      expect(upgradeAgent).toBeTruthy()
      expect((scaffold.ctx as any).agentTeams.isEnabled(upgradeAgent)).toBe(true)

      upgradeAgent.session.append('turn/start', { turn: 1 })
      upgradeAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我给财务共享中心报销审单台加一列报销日期' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      upgradeAgent.session.append('step/start', { turn: 1, step: 1 })
      upgradeAgent.session.append('assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: '正在只读检查财务共享中心报销审单台的现有配置并准备增量升级。' }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        }),
      }, { surfaceOp: 'append' })
      upgradeAgent.session.append('step/end', { turn: 1, step: 1 })
      upgradeAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await (scaffold.ctx as any).sessions.flush(upgradeAgent.session)
      await page.getByText('正在只读检查财务共享中心报销审单台的现有配置并准备增量升级。').waitFor({ timeout: 10_000 })

      // Clicking header `成果与交付` before inspecting any app shows calm empty state (NOT weaver-expense-desk!)
      await page.getByRole('button', { name: '成果与交付' }).first().click()
      const upgradeDeliv = page.locator('[data-ent-ui="builder-deliverable"]:visible')
      await upgradeDeliv.getByText('创造模式已就绪').waitFor({ state: 'visible', timeout: 10_000 })

      const authoredApps = (await (scaffold.ctx.get('dshEnt' as any)).builderDeliverables({}))?.apps ?? []
      const targetAppId = authoredApps.find((a: any) => a.slug === 'weaver-expense-desk')?.id
      expect(targetAppId).toBeGreaterThan(0)

      upgradeAgent.session.append('turn/start', { turn: 2 })
      upgradeAgent.session.append('step/start', { turn: 2, step: 1 })
      await (scaffold.ctx as any).tools.execute({
        agent: upgradeAgent,
        signal: new AbortController().signal,
        log: { turn: 2, step: 1 },
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>('detail-app-1'),
          name: 'mcp__dsh__ent_hub',
          arguments: JSON.stringify({ action: 'detail', id: targetAppId }),
        }],
      })
      upgradeAgent.session.append('step/end', { turn: 2, step: 1 })
      upgradeAgent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      await upgradeDeliv.getByRole('button', { name: '刷新成果预览' }).click()
      await upgradeDeliv.getByRole('heading', { name: '财务共享中心报销审单台' }).waitFor({ state: 'visible', timeout: 15_000 })
      await upgradeDeliv.getByText('14').first().waitFor({ state: 'visible', timeout: 10_000 })
      await upgradeDeliv.getByText('张敏').first().waitFor({ state: 'visible', timeout: 10_000 })
      expect(await upgradeDeliv.getByText('Replay 实测').count()).toBe(0)

      expect(tripwire.pageErrors).toEqual([])
    } catch (err) {
      await saveFailureShot(page, 'builder-studio-real-e2e-failure')
      throw err
    }
  }, 150_000)
})
