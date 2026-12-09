import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { startRealEnterpriseStack } from '../../../packages/enterprise/connect/tests/helpers/real-enterprise-stack.ts'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'

const ARTIFACT_DIR = '/Users/Four/.gemini/antigravity/brain/6cdbd124-88b4-417a-ad81-e33449757b77'

async function dismissWelcomeNoticeIfVisible(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: '继续', exact: true })
  if (await btn.isVisible().catch(() => false)) {
    await btn.click()
  }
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

async function seedTurn(scaffold: WebScaffold, agent: any, userText: string, assistantText: string): Promise<void> {
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: userText }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  agent.session.append('step/start', { turn: 1, step: 1 })
  agent.session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: assistantText }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  agent.session.append('step/end', { turn: 1, step: 1 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await (scaffold.ctx as any).sessions.flush(agent.session)
}

describe('web e2e REAL FULL-STACK: Feature Permissions, First-Level Delegation, In-App Team Console & Transfer Auto-Revocation', () => {
  const cleanups: (() => Promise<void>)[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('exercises HQ Web Admin delegation, DSH Creative Mode gate, self-service request, in-app manager approval, real-time unlock, and transfer auto-revocation', async () => {
    mkdirSync(ARTIFACT_DIR, { recursive: true })

    const stack = await startRealEnterpriseStack()
    cleanups.push(stack.close)

    const harnessHome = mkdtempSync(join(tmpdir(), 'dsh-web-feature-perms-home-'))
    tempDirs.push(harnessHome)
    mkdirSync(join(harnessHome, 'dsh-ent'), { recursive: true })
    const setToken = (tok: string) => writeFileSync(join(harnessHome, 'dsh-ent', 'token'), tok, 'utf8')
    setToken(stack.tokens.normal)

    vi.stubEnv('ENT_SERVER_URL', stack.serverUrl)
    vi.stubEnv('DSH_HOME', harnessHome)
    vi.stubEnv('NPM_CONFIG_USERCONFIG', join(harnessHome, '.npmrc'))

    const scaffold: WebScaffold = await launchWebScaffold({ harnessHome, deepSeekMissingCredential: true })
    cleanups.push(scaffold.close)

    await vi.waitFor(() => {
      expect(scaffold.ctx.get('dshEnt' as any)).toBeTruthy()
    }, { timeout: 15_000 })

    const runPreStep = (agent: any, turn: number) =>
      agentEvents(scaffold.ctx as any, agent).waterfall(
        'agent/pre-step',
        {
          messages: [],
          turn,
          step: 1,
          signal: new AbortController().signal,
          modelSelection: { provider: 'mock', model: 'mock' } as any,
        },
        async () => ({ kind: 'enter' as const, messages: [] }),
      )

    const browser: Browser = await chromium.launch()
    cleanups.push(() => browser.close())

    // Context 1: HQ Web Admin UI
    const adminCtx = await browser.newContext({
      viewport: { width: 1680, height: 1000 },
      locale: ZH_BROWSER_LOCALE,
      timezoneId: 'Asia/Shanghai',
    })
    cleanups.push(() => adminCtx.close())
    await adminCtx.addInitScript(() => {
      localStorage.setItem('dsh-neigong:lang', 'zh-CN')
    })
    const adminPage: Page = await adminCtx.newPage()
    const adminErrors: string[] = []
    adminPage.on('pageerror', err => adminErrors.push(`pageerror: ${err.message}`))
    adminPage.on('response', res => {
      if (res.status() >= 500) adminErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`)
    })

    // Context 2: DSH Client App UI
    const dshCtx = await browser.newContext({
      viewport: { width: 1680, height: 1000 },
      locale: ZH_BROWSER_LOCALE,
      timezoneId: 'Asia/Shanghai',
    })
    cleanups.push(() => dshCtx.close())
    const dshPage: Page = await dshCtx.newPage()
    const tripwire = watchConsole(dshPage)

    try {
      // =========================================================================
      // 1. HQ Web Admin: Feature Policies & Multi-Dimensional Grants
      // =========================================================================
      await adminPage.goto(`${stack.serverUrl}/login`, { waitUntil: 'load' })
      await adminPage.locator('input[autocomplete=username]').fill('admin')
      await adminPage.locator('input[type=password]').fill('TestAdminPass!2026')
      await adminPage.locator('button[type=submit]').click()
      await adminPage.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 15_000 })

      await adminPage.goto(`${stack.serverUrl}/admin/roles`, { waitUntil: 'load' })
      await adminPage.getByText('使用创造模式').first().waitFor({ state: 'visible', timeout: 15_000 })
      expect(await adminPage.getByRole('tab').count()).toBe(2)
      await adminPage.getByRole('tab', { name: '员工功能权限' }).waitFor({ state: 'visible', timeout: 5_000 })
      await adminPage.getByRole('tab', { name: '后台管理员' }).waitFor({ state: 'visible', timeout: 5_000 })
      await adminPage.getByText(/暂无待审批的员工功能申请/).waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByText('发布能力').first().waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByText('默认全员关闭', { exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByText('默认对全员开放', { exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 })
      expect(await adminPage.getByText('使用桌面探针').count()).toBe(0)
      expect(await adminPage.getByText('自助创建企业连接').count()).toBe(0)
      expect(await adminPage.getByText('开发扩展').count()).toBe(0)
      await adminPage.getByText('第一步：全公司默认状态', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByText('第二步：添加特殊名单', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByRole('button', { name: '添加到开通名单' }).waitFor({ state: 'visible', timeout: 10_000 })

      await adminPage.screenshot({
        path: join(ARTIFACT_DIR, '01-hq-admin-feature-policies.png'),
        fullPage: false,
      })

      // =========================================================================
      // 2. HQ Web Admin: Delegate 财务共享中心 to 王审核 (same page, #scoped-delegations)
      // =========================================================================
      const delegationsSection = adminPage.locator('#scoped-delegations')
      await delegationsSection.scrollIntoViewIfNeeded()
      await delegationsSection.getByLabel('目标部门').waitFor({ state: 'visible', timeout: 10_000 })
      await delegationsSection.getByLabel('目标部门').selectOption(String(stack.deptId))
      await delegationsSection.getByLabel('受托人（须在该范围任职/成员中）').selectOption(String(stack.users.reviewerId))
      expect(await delegationsSection.getByRole('checkbox', { name: '使用桌面探针', exact: true }).count()).toBe(0)
      await delegationsSection.getByRole('checkbox', { name: '发布能力', exact: true }).check()
      await delegationsSection.getByLabel('委派备注（可选）').fill('财务共享中心试点创造模式与发布能力一级下放')
      await delegationsSection.getByRole('button', { name: '保存委派' }).click()

      const delegationRow = delegationsSection.locator('tbody tr').filter({ hasText: '王审核' }).first()
      await delegationRow.waitFor({ state: 'visible', timeout: 15_000 })
      expect(await delegationRow.innerText()).toContain('财务共享中心')
      expect(await delegationRow.innerText()).toContain('可审批申请')
      await delegationsSection.scrollIntoViewIfNeeded()

      await adminPage.screenshot({
        path: join(ARTIFACT_DIR, '02-hq-admin-scoped-delegation.png'),
        fullPage: false,
      })

      // =========================================================================
      // 2b. HQ Web Admin: Purified 后台管理员 view (zero duplicate employee perms)
      // =========================================================================
      await adminPage.getByRole('tab', { name: '后台管理员' }).click()
      await adminPage.getByRole('button', { name: /员工/ }).first().click()
      await adminPage.getByText('管理员工与部门', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByText(/内置全员基础身份/).waitFor({ state: 'visible', timeout: 10_000 })
      expect(await adminPage.getByRole('checkbox', { name: /使用创造模式/ }).count()).toBe(0)
      expect(await adminPage.getByRole('checkbox', { name: /发布能力/ }).count()).toBe(0)
      expect(await adminPage.getByRole('checkbox', { name: /使用工作台/ }).count()).toBe(0)
      expect(await adminPage.getByRole('checkbox', { name: /开发扩展/ }).count()).toBe(0)
      await adminPage.getByText('高级安全设置（防自授与双人审批）').waitFor({ state: 'visible', timeout: 10_000 })

      await adminPage.screenshot({
        path: join(ARTIFACT_DIR, '08-hq-admin-roles-purified.png'),
        fullPage: false,
      })

      // =========================================================================
      // 3. DSH App: Ordinary Employee (emp-normal) -> Zero Clutter + Gate + Request
      // =========================================================================
      await dshPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await connectFreshWorkspaceZh(dshPage, scaffold.workspaceCwd, 'workspace', false)
      await dismissWelcomeNoticeIfVisible(dshPage)

      await dshPage.getByText('emp-normal').waitFor({ state: 'visible', timeout: 15_000 })
      await dshPage.getByRole('button', { name: '工作台', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      expect(await dshPage.getByRole('button', { name: '团队权限', exact: true }).count()).toBe(0)

      // Host hard gate: builder.create() rejects when creative.use is false
      await expect(
        (scaffold.ctx.get('dshEnt' as any)).createBuilderProject({
          workspaceId: 'ws-1',
          mission: 'build-app',
          title: '未授权创造项目',
        }),
      ).rejects.toThrow(/尚未开通.*创造模式/)

      const empSessionId = await switchHeroPresetToCordis(dshPage)
      await vi.waitFor(() => {
        const a = (scaffold.ctx as any).agents.get(empSessionId)
        expect(a).toBeTruthy()
        expect((scaffold.ctx as any).agentPresets.presetForSession(a.session)).toBe('cordis')
      }, { timeout: 10_000 })
      const empAgent = (scaffold.ctx as any).agents.get(empSessionId)
      expect(empAgent).toBeTruthy()

      // Host hard gate: agent/pre-step blocks execution on cordis preset when creative.use is false
      await expect(runPreStep(empAgent, 1)).rejects.toThrow(/尚未开通.*创造模式/)

      const userPrompt = '帮我给财务共享小组做个报销单自动核对看板'
      await seedTurn(
        scaffold,
        empAgent,
        userPrompt,
        '当前账号尚未开通「使用创造模式」权限，请点击顶部「申请创造模式权限」向部门权限受托人提交开通申请。',
      )
      await dshPage.getByText('请点击顶部「申请创造模式权限」').waitFor({ state: 'visible', timeout: 10_000 })

      const requestPill = dshPage.getByRole('button', { name: '申请创造模式权限' }).first()
      await requestPill.waitFor({ state: 'visible', timeout: 10_000 })
      expect(await dshPage.getByRole('button', { name: '成果与交付' }).count()).toBe(0)
      expect(await dshPage.getByRole('button', { name: /^本地能力 / }).count()).toBe(0)

      await requestPill.click()
      const dialog = dshPage.getByRole('dialog', { name: '申请功能权限' })
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.locator('textarea').fill('需要为财务共享小组定制泛微报销单自动核对看板')
      await dialog.getByRole('button', { name: '提交申请' }).click()
      await dialog.getByText(/申请已提交/).waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.getByText('待审批').first().waitFor({ state: 'visible', timeout: 10_000 })

      await dshPage.screenshot({
        path: join(ARTIFACT_DIR, '03-dsh-employee-creative-gate-request.png'),
        fullPage: false,
      })

      await dialog.getByRole('button', { name: '关闭' }).click()
      await dialog.waitFor({ state: 'hidden', timeout: 5_000 })

      // Verify HQ Admin /admin/roles auto-expands pending inbox and shows badge
      await adminPage.goto(`${stack.serverUrl}/admin/roles`, { waitUntil: 'load' })
      await adminPage.getByText('待审批的员工申请（1）').waitFor({ state: 'visible', timeout: 10_000 })
      await adminPage.getByRole('tab', { name: /员工功能权限.*1 待审/ }).waitFor({ state: 'visible', timeout: 10_000 })

      // =========================================================================
      // 4. DSH App: Delegated Manager (王审核 / dept-reviewer) -> In-App Team Console
      // =========================================================================
      setToken(stack.tokens.reviewer)
      await dshPage.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(dshPage)
      await dshPage.getByText('dept-reviewer').waitFor({ state: 'visible', timeout: 15_000 })

      const teamPermsNav = dshPage.getByRole('button', { name: '团队权限', exact: true })
      await teamPermsNav.waitFor({ state: 'visible', timeout: 15_000 })
      await teamPermsNav.click()

      await dshPage.getByRole('heading', { name: '团队功能权限管理' }).waitFor({ state: 'visible', timeout: 15_000 })
      await dshPage.getByRole('tab', { name: /财务共享中心/ }).waitFor({ state: 'visible', timeout: 10_000 })
      await dshPage.getByText('1 待审').first().waitFor({ state: 'visible', timeout: 10_000 })

      const empRow = dshPage.locator('tbody tr').filter({ hasText: '普通员工小张' }).first()
      await empRow.waitFor({ state: 'visible', timeout: 10_000 })
      expect(await empRow.innerText()).toContain('未开通 · 未开通')

      await dshPage.screenshot({
        path: join(ARTIFACT_DIR, '04-dsh-inapp-team-permissions-matrix.png'),
        fullPage: false,
      })

      // =========================================================================
      // 5. DSH App: Manager Approves Employee Request In-App
      // =========================================================================
      await dshPage.getByRole('button', { name: /权限申请审批/ }).click()
      await dshPage.getByText('需要为财务共享小组定制泛微报销单自动核对看板').waitFor({ state: 'visible', timeout: 10_000 })
      await dshPage.getByPlaceholder('审批意见（可选）').fill('同意财务共享小组试点开通 30 天')

      await dshPage.screenshot({
        path: join(ARTIFACT_DIR, '05-dsh-inapp-request-approval.png'),
        fullPage: false,
      })

      await dshPage.getByRole('button', { name: '批准开通' }).click()
      await dshPage.getByText('已批准该申请，权限已实时推送生效').waitFor({ state: 'visible', timeout: 10_000 })

      await dshPage.getByRole('button', { name: /成员与授权/ }).click()
      const empRowAfter = dshPage.locator('tbody tr').filter({ hasText: '普通员工小张' }).first()
      await empRowAfter.getByText('已开通 · 个人授权').first().waitFor({ state: 'visible', timeout: 10_000 })
      await dshPage.getByText('当前生效的团队与成员授权规则（1）').waitFor({ state: 'visible', timeout: 10_000 })

      // =========================================================================
      // 6. DSH App: Ordinary Employee Real-Time Unlock
      // =========================================================================
      setToken(stack.tokens.normal)
      await dshPage.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(dshPage)
      await dshPage.getByText('emp-normal').waitFor({ state: 'visible', timeout: 15_000 })
      expect(await dshPage.getByRole('button', { name: '团队权限', exact: true }).count()).toBe(0)

      await dshPage.getByText(userPrompt).first().click()
      const deliverableBtn = dshPage.getByRole('button', { name: '成果与交付' }).first()
      await deliverableBtn.waitFor({ state: 'visible', timeout: 15_000 })
      await dshPage.getByRole('button', { name: /^本地能力 / }).first().waitFor({ state: 'visible', timeout: 10_000 })
      expect(await dshPage.getByRole('button', { name: '申请创造模式权限' }).count()).toBe(0)

      const unlockedAgent = (scaffold.ctx as any).agents.get(empSessionId)
      expect(unlockedAgent).toBeTruthy()
      const preStepDecision = await runPreStep(unlockedAgent, 2)
      expect(preStepDecision.kind).toBe('enter')

      await deliverableBtn.click()
      const deliverablePane = dshPage.locator('[data-ent-ui="builder-deliverable"]:visible')
      await deliverablePane.getByText('创造模式已就绪').waitFor({ state: 'visible', timeout: 10_000 })

      await dshPage.screenshot({
        path: join(ARTIFACT_DIR, '06-dsh-employee-creative-unlocked.png'),
        fullPage: false,
      })

      // =========================================================================
      // 7. Transfer Auto-Revocation: Move emp-normal to 行政后勤部 -> Bound Grant Auto-Expires
      // =========================================================================
      const newDeptRes = await stack.adminPost('POST', '/api/admin/org/departments', { name: '行政后勤部' })
      expect(newDeptRes.status).toBe(201)
      const newDeptId = Number(newDeptRes.data.id)
      const transferRes = await stack.adminPost('PUT', `/api/admin/org/users/${stack.users.normalId}/appointments`, {
        appointments: [{ department_id: newDeptId, is_primary: true, can_review: false }],
      })
      expect(transferRes.status).toBe(200)

      await expect(
        (scaffold.ctx.get('dshEnt' as any)).createBuilderProject({
          workspaceId: 'ws-1',
          mission: 'build-app',
          title: '转岗后测试',
        }),
      ).rejects.toThrow(/尚未开通.*创造模式/)

      await expect(runPreStep((scaffold.ctx as any).agents.get(empSessionId), 3)).rejects.toThrow(/尚未开通.*创造模式/)

      await dshPage.reload({ waitUntil: 'load' })
      await dismissWelcomeNoticeIfVisible(dshPage)
      await dshPage.getByText('emp-normal').waitFor({ state: 'visible', timeout: 15_000 })
      await dshPage.getByText(userPrompt).first().click()

      await dshPage.getByRole('button', { name: '申请创造模式权限' }).first().waitFor({ state: 'visible', timeout: 15_000 })
      expect(await dshPage.getByRole('button', { name: '成果与交付' }).count()).toBe(0)
      expect(await dshPage.getByRole('button', { name: /^本地能力 / }).count()).toBe(0)

      await dshPage.screenshot({
        path: join(ARTIFACT_DIR, '07-dsh-transfer-auto-revoked.png'),
        fullPage: false,
      })

      // =========================================================================
      // 8. HQ Admin /admin/distribution: Push Policy & 30-day Fleet Version Board
      // =========================================================================
      await adminPage.goto(`${stack.serverUrl}/admin/distribution`, { waitUntil: 'load' })
      await adminPage.getByText('员工机版本推送').first().waitFor({ state: 'visible', timeout: 15_000 })
      await adminPage.getByText('员工机版本分布（近 30 天活跃）').first().waitFor({ state: 'visible', timeout: 15_000 })
      await adminPage.getByLabel('推送策略').selectOption('auto_download')
      await adminPage.getByLabel('升级说明（可选，最多 200 字）').fill('安全更新，请本周完成桌面端升级')
      await adminPage.getByRole('button', { name: '保存推送策略' }).click()
      await adminPage.getByText('已保存员工机版本推送策略').first().waitFor({ state: 'visible', timeout: 10_000 })

      expect(tripwire.pageErrors).toEqual([])
      expect(adminErrors).toEqual([])
    } catch (err) {
      await saveFailureShot(dshPage, 'feature-permissions-real-dsh-failure').catch(() => {})
      await saveFailureShot(adminPage, 'feature-permissions-real-admin-failure').catch(() => {})
      throw err
    }
  }, 180_000)
})
