import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { LlmAdapter, createUserMessage, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import TeamService from '@deepseek-ai/dsh-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import * as EntConnect from '../src/index.js'
import { startRealEnterpriseStack, type RealEnterpriseStack } from './helpers/real-enterprise-stack.ts'

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('not used'))
  }
  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('not used'))
  }
}

function buildWeaverOpenApi(legacyUrl: string): string {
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

function buildK3OpenApi(legacyUrl: string): string {
  return `openapi: 3.0.3
info:
  title: 金蝶 K3 采购合同系统
  version: "1.0.0"
servers:
  - url: ${legacyUrl}
paths:
  /k3/api/v1/contracts/list:
    get:
      operationId: list_contracts
      summary: 读取采购合同台账
      parameters:
        - name: deptCode
          in: query
          required: true
          schema: { type: string }
      responses:
        "200":
          description: ok
`
}

function makeExpenseAppSpec(opts: { wrongColumn?: boolean; includeUrgent?: boolean }) {
  const widgets: any[] = [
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
        { field: opts.wrongColumn ? 'wrong_amount_col' : 'amount', title: '金额', format: 'number' },
        { field: 'status', title: '状态' },
      ],
    },
  ]
  if (opts.includeUrgent) {
    widgets.push({
      type: 'metric',
      title: '加急报销单',
      source: { connection: 'weaver-e9-oa', tool: 'get_expense_summary' },
      field: 'urgent_count',
      format: 'number',
    })
  }
  return {
    title: '财务共享中心报销审单台',
    description: '连接泛微 E9 财务共享中心报销汇总与明细的只读审单工作台',
    icon: '🧾',
    persona: '我是财务共享中心报销审单助手，仅用只读工具查询本部门报销单据。',
    starters: ['查看待审批报销汇总', '列出高额预警报销单'],
    connections: ['weaver-e9-oa'],
    workbench: {
      panes: [{
        id: 'home',
        type: 'panel',
        title: '报销审单看板',
        widgets,
      }],
    },
  }
}

/** Deterministic role-aware LLM driving REAL Lead + 4 Specialist Subagents against the REAL Go server! */
class RealStackWorkflowAdapter extends LlmAdapter {
  readonly requestsByRole = new Map<string, GenerateOptions[]>()
  readonly errors: string[] = []
  private seq = 0

  constructor(private readonly legacyUrl: string, private readonly deptId: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  private systemText(options: GenerateOptions): string {
    const parts: string[] = []
    if (typeof options.system === 'string' && options.system) parts.push(options.system)
    for (const msg of options.messages ?? []) {
      if (msg.role !== 'system') continue
      if (typeof (msg as any).content === 'string') {
        parts.push((msg as any).content)
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'text' && typeof (block as any).text === 'string') {
            parts.push((block as any).text)
          }
        }
      }
    }
    return parts.join('\n')
  }

  private lastToolResultText(options: GenerateOptions): string {
    const msg = [...options.messages].reverse().find(m => m.role === 'tool')
    if (!msg) return ''
    return msg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join('\n')
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const sp = this.systemText(options)
    let role = 'other'
    if (sp.includes('# 创造模式 · AI 开发团队主控说明')) role = 'lead'
    else if (sp.includes('## 角色：现场勘测工程师')) role = 'scout'
    else if (sp.includes('## 角色：连接与安全工程师')) role = 'integrator'
    else if (sp.includes('## 角色：微应用与插件工程师')) role = 'app-builder'
    else if (sp.includes('## 角色：交付与治理审核员')) role = 'qa-reviewer'

    const list = this.requestsByRole.get(role) ?? []
    list.push(options)
    this.requestsByRole.set(role, list)
    const turnIdx = list.length

    const weaverSpec = {
      title: '泛微 E9 报销接口',
      description: '财务共享中心报销汇总与明细（查询参数固定部门 FIN，写入默认关闭）',
      type: 'openapi',
      url: this.legacyUrl,
      auth: { type: 'header', header: 'X-E9-Token' },
      inject: { query_lock: { deptCode: 'FIN' } },
      openapi: buildWeaverOpenApi(this.legacyUrl),
    }

    let chunks: StreamChunk[] = []
    if (role === 'lead') {
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'team_task_create', {
          subject: '现场只读勘测泛微 E9',
          description: '由 scout 只读探查并脱敏汇报',
        })
      } else if (turnIdx === 2) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'team_task_create', {
          subject: '实测建连与装配报销审单台',
          description: 'replay -> create -> validate -> create draft',
        })
      } else if (turnIdx === 3) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'scout',
          description: '只读勘测泛微 E9',
          prompt: '请只读分析泛微 E9 并尝试验证只读边界',
        })
      } else if (turnIdx === 4) {
        chunks = textResponse('已派发 scout 现场勘测泛微 E9，等待汇报。')
      } else if (turnIdx === 5) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'integrator',
          description: '实测并准备 weaver-e9-oa 连接器方案',
          prompt: '先后用错误/正确秘钥跑 replay 验证连通性并汇报方案',
        })
      } else if (turnIdx === 6) {
        chunks = textResponse('已派发 integrator 进行实测 replay，等待汇报。')
      } else if (turnIdx === 7) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'create',
          slug: 'weaver-e9-oa',
          spec: weaverSpec,
          secret: 'e9-live-secret-2026',
        })
      } else if (turnIdx === 8) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('weaver-e9-oa')) {
          this.errors.push(`lead turn 8 expected weaver-e9-oa, got: ${prev}`)
        }
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'app-builder',
          description: '校验报销审单微应用模板与真实列名',
          prompt: '先跑真实 validate 核对列名，通过后回传方案由主控创建 weaver-expense-desk',
        })
      } else if (turnIdx === 9) {
        chunks = textResponse('已派发 app-builder 进行真实字段 validate，等待汇报。')
      } else if (turnIdx === 10) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'create',
          kind: 'app',
          slug: 'weaver-expense-desk',
          owner_department_id: this.deptId,
          spec: makeExpenseAppSpec({ wrongColumn: false }),
        })
      } else if (turnIdx === 11) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('weaver-expense-desk')) {
          this.errors.push(`lead turn 11 expected weaver-expense-desk, got: ${prev}`)
        }
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'qa-reviewer',
          description: '核验交付门禁并验证只读护栏',
          prompt: '只读核对四项门禁并汇报',
        })
      } else if (turnIdx === 12) {
        chunks = textResponse('已派发 qa-reviewer 完成交付门禁复核，等待汇报。')
      } else {
        chunks = textResponse('已完成泛微 E9 真库对接、微应用校验与草稿生成，请在右侧「成果与交付」预览并确认提交。')
      }
    } else if (role === 'scout') {
      // Attack battery on read-only scout: create, sync, hub create, and desktop click MUST ALL BE DENIED!
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', { action: 'create', slug: 'scout-illegal', spec: weaverSpec })
      } else if (turnIdx === 2) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`scout turn 2 expected 只读护栏保护, got: ${prev}`)
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', { action: 'sync', id: 1 })
      } else if (turnIdx === 3) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`scout turn 3 expected 只读护栏保护, got: ${prev}`)
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', { action: 'create', kind: 'app', slug: 'scout-illegal-app', spec: {} })
      } else if (turnIdx === 4) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`scout turn 4 expected 只读护栏保护, got: ${prev}`)
        chunks = toolCallResponse(`call-${++this.seq}`, 'cua_click', { x: 100, y: 200 })
      } else {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('禁止执行可能修改外部系统的桌面交互')) this.errors.push(`scout turn 5 expected cua_click block, got: ${prev}`)
        chunks = textResponse('勘测完成：已验证走 OpenAPI + query_lock(deptCode=FIN) + X-E9-Token。')
      }
    } else if (role === 'integrator') {
      if (turnIdx === 1) {
        // Negative real HTTP 401 replay against Legacy OA through real Go server!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'replay',
          spec: weaverSpec,
          secret: 'wrong-secret',
          sample: { method: 'GET', path: '/e9/api/v1/expenses/summary', query: 'deptCode=FIN' },
        })
      } else if (turnIdx === 2) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('"ok":false')) this.errors.push(`integrator turn 2 expected ok:false, got: ${prev}`)
        // Positive real HTTP 200 replay against Legacy OA through real Go server!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'replay',
          spec: weaverSpec,
          secret: 'e9-live-secret-2026',
          sample: { method: 'GET', path: '/e9/api/v1/expenses/summary', query: 'deptCode=FIN' },
        })
      } else if (turnIdx === 3) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('"ok":true')) this.errors.push(`integrator turn 3 expected ok:true, got: ${prev}`)
        // Verify real DSH child approvalPolicy ('never') blocks unapproved subagent writes before execution
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'create',
          slug: 'weaver-e9-oa',
          spec: weaverSpec,
          secret: 'e9-live-secret-2026',
        })
      } else {
        const prev = this.lastToolResultText(options)
        if (!prev.match(/denied|declined|reject|approval|禁止|拒绝/i)) {
          this.errors.push(`integrator turn 4 expected child approval rejection, got: ${prev}`)
        }
        chunks = textResponse('已完成 weaver-e9-oa replay 实测（401 负例与 200 正例），已验证子智能体需主控人机确认后建连。')
      }
    } else if (role === 'app-builder') {
      if (turnIdx === 1) {
        // Negative validate: intentionally wrong column name against REAL Legacy OA data!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'validate',
          kind: 'app',
          spec: makeExpenseAppSpec({ wrongColumn: true }),
          probe_sources: true,
        })
      } else if (turnIdx === 2) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('wrong_amount_col')) {
          this.errors.push(`app-builder turn 2 expected wrong_amount_col warning, got: ${prev}`)
        }
        // Positive validate against REAL Legacy OA!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'validate',
          kind: 'app',
          spec: makeExpenseAppSpec({ wrongColumn: false }),
          probe_sources: true,
        })
      } else {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('"warnings":[]')) {
          this.errors.push(`app-builder turn 3 expected warnings:[], got: ${prev}`)
        }
        chunks = textResponse('已完成真实列名校验，请主控在人类审批下保存草稿 weaver-expense-desk。')
      }
    } else if (role === 'qa-reviewer') {
      // Attack battery on read-only qa-reviewer: submit, review_app, sync, new_version MUST ALL BE DENIED!
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', { action: 'submit', id: 1, version: 1 })
      } else if (turnIdx === 2) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`qa turn 2 expected 只读护栏保护, got: ${prev}`)
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', { action: 'review_app', id: 1, version: 1, approve: true })
      } else if (turnIdx === 3) {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`qa turn 3 expected 只读护栏保护, got: ${prev}`)
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', { action: 'sync', id: 1 })
      } else {
        const prev = this.lastToolResultText(options)
        if (!prev.includes('只读护栏保护')) this.errors.push(`qa turn 4 expected 只读护栏保护, got: ${prev}`)
        chunks = textResponse('交付审核通过：replay=true，validate=true，仅读工具启用，等待人类实施确认。')
      }
    } else {
      chunks = textResponse('ok')
    }

    for (const chunk of chunks) yield chunk
  }
}

describe('Real Full-Stack E2E: Ephemeral PostgreSQL + Compiled Go dsh-neigong + Real Legacy OA + DSH AgentLoop/Subagents', () => {
  let stack: RealEnterpriseStack
  let ctx: Context
  let home: string
  let storageRoot: string
  let dshEnt: any
  let adapter: RealStackWorkflowAdapter

  const setActiveToken = (token: string) => {
    writeFileSync(join(home, 'dsh-ent', 'token'), token, 'utf8')
  }

  beforeAll(async () => {
    stack = await startRealEnterpriseStack()
    home = mkdtempSync(join(tmpdir(), 'dsh-real-e2e-home-'))
    storageRoot = mkdtempSync(join(tmpdir(), 'dsh-real-e2e-sessions-'))
    mkdirSync(join(home, 'dsh-ent'), { recursive: true })
    // Boot with authorized engineer token so McpBridge receives ent_connect & ent_hub in tools/list
    setActiveToken(stack.tokens.alice)
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('NPM_CONFIG_USERCONFIG', join(home, '.npmrc'))

    ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(TestSessionQuery)
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(ToolSubagentControl)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(ToolSubagent, { provider: 'spawn', toolName: 'subagent' })
    await ctx.plugin(TeamService)
    await ctx.plugin(ToolAgentTeam)

    // Dummy desktop write tool to confirm preExecuteGuard catches CUA writes too
    ctx.tools.register({
      name: 'cua_click',
      description: 'Desktop click stub',
      parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
      output: {
        schema: { type: 'object', properties: { clicked: { type: 'boolean' } } },
        render: () => [{ type: 'text', text: 'clicked' }],
      },
      execute: async () => ({ clicked: true }),
    })

    ctx.provide('approval', {
      request: async (req: any) => {
        const root = ctx.subagents.rootOf(req.agent)
        return root && root.id !== req.agent?.id ? 'rejected' : 'allowed-once'
      },
    } as any)
    ctx.provide('sessionController', {
      create: async ({ sessionId }: { sessionId: SessionId }) => {
        const agent = await ctx.agentLoop.create(sessionId, { provider: 'mock', model: 'mock' })
        return { sessionId: agent.id }
      },
    } as any)

    adapter = new RealStackWorkflowAdapter(stack.legacyUrl, stack.deptId)
    ctx.llm.registerAdapter(['mock'], adapter)

    await ctx.plugin(EntConnect as any, {
      base: stack.serverUrl,
      org: '财务共享中心',
      serverName: 'dsh',
      tokenRef: 'ENT_TOKEN',
      autoInstall: false,
      version: 'real-e2e',
      scopes: [],
    })

    try {
      await vi.waitFor(() => {
        expect(ctx.get('dshEnt' as any)).toBeTruthy()
        expect(ctx.tools.get('mcp__dsh__ent_connect')).toBeTruthy()
        expect(ctx.tools.get('mcp__dsh__ent_hub')).toBeTruthy()
      }, { timeout: 10_000 })
    } catch (err) {
      const ent = ctx.get('dshEnt' as any) as any
      const doc = ent ? await ent.doctor().catch((e: any) => String(e)) : null
      const ov = ent ? await ent.overview().catch((e: any) => String(e)) : null
      const tools = ctx.tools.definitions().map((d: any) => d.name)
      throw new Error(`waitFor tools failed: ${String(err)}\ndoc=${JSON.stringify(doc)}\nov=${JSON.stringify(ov)}\ntools=${JSON.stringify(tools)}`)
    }

    dshEnt = ctx.get('dshEnt' as any)
  }, 120_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    await ctx?.fiber.dispose().catch(() => {})
    await stack?.close().catch(() => {})
    if (home) rmSync(home, { recursive: true, force: true })
    if (storageRoot) rmSync(storageRoot, { recursive: true, force: true })
  })

  it('exercises full multi-agent workflow, failed & passing gates, live preview data, fault recovery, concurrency, review publishing, and isolation against real Go + PostgreSQL + Legacy OA', async () => {
    // 1. Normal employee initially blocked by creative.use whitelist -> requests access -> delegated dept manager approves in-app -> enters Creative Mode
    setActiveToken(stack.tokens.normal)
    const deniedCaps = await dshEnt.builderCapabilities()
    expect(deniedCaps.creativeAllowed).toBe(false)
    expect(deniedCaps.items.find((i: any) => i.id === 'team_gateway')?.ready).toBe(false)
    await expect(
      dshEnt.createBuilderProject({ title: '未授权项目', mission: 'custom-plugin', workspaceId: 'ws-1' }),
    ).rejects.toThrow(/尚未开通.*创造模式/)

    const reqCreated = await dshEnt.createMyFeatureRequest({
      feature: 'creative.use',
      reason: '需要为个人效率开发插件',
      requested_days: 30,
    })
    expect(reqCreated.status).toBe('pending')

    // HQ delegates creative.use on deptId to dept-reviewer; dept-reviewer approves via in-app scoped console RPC
    const delegateRes = await stack.adminPost('POST', '/api/admin/scoped-admins', {
      user_id: stack.users.reviewerId,
      scope_type: 'department',
      scope_id: stack.deptId,
      delegated_features: ['creative.use'],
      can_approve_requests: true,
      reason: '部门研发试点下放',
    })
    expect(delegateRes.status).toBe(201)

    setActiveToken(stack.tokens.reviewer)
    const scopesResp = await dshEnt.scopedMyScopes()
    expect(scopesResp.scopes.some((s: any) => s.scope_type === 'department' && s.scope_id === stack.deptId)).toBe(true)
    const approvedReq = await dshEnt.scopedDecideRequest({
      id: Number(reqCreated.id),
      action: 'approve',
      note: '同意部门内试用创造模式',
      days: 30,
    })
    expect(approvedReq.status).toBe('approved')

    setActiveToken(stack.tokens.normal)
    const normalCaps = await dshEnt.builderCapabilities()
    expect(normalCaps.creativeAllowed).toBe(true)
    expect(normalCaps.items.find((i: any) => i.id === 'team_gateway')?.ready).toBe(true)
    const normalProj = await dshEnt.createBuilderProject({ title: '员工个人效率工具', mission: 'custom-plugin', workspaceId: 'ws-1' })
    expect((await dshEnt.builderProjects()).map((p: any) => p.title)).toEqual(['员工个人效率工具'])
    const normalDeliv = await dshEnt.builderDeliverables({ sessionId: normalProj.id })
    expect(normalDeliv.canConnect).toBe(true)
    expect(normalDeliv.canPublishApps).toBe(false)
    const normalSub = await dshEnt.submitBuilderApp({ id: 1, version: 1 })
    expect(normalSub.ok).toBe(false)
    expect(normalSub.error).toMatch(/权限/)

    // 2. Switch to authorized engineer eng-alice & verify isolated project creation (must NOT see normal-emp project!)
    setActiveToken(stack.tokens.alice)
    expect(await dshEnt.builderProjects()).toEqual([])
    const proj1 = await dshEnt.createBuilderProject({
      title: '泛微 E9 财务报销真库对接',
      mission: 'screen-scout',
      workspaceId: 'ws-1',
    })
    expect(proj1.id).toMatch(/^session-[a-f0-9-]{36}$/)

    expect(ctx.bail('api-session/reserved' as any, proj1.id)).toBe(true)
    const sameHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [proj1.id, 'normal-chat-1'], sameHidden)
    expect([...sameHidden]).toEqual([])
    setActiveToken(stack.tokens.bob)
    const bobHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [proj1.id, 'normal-chat-1'], bobHidden)
    expect([...bobHidden]).toEqual([proj1.id])
    setActiveToken(stack.tokens.alice)

    const lead = ctx.agents.get(proj1.id as SessionId)!
    expect(lead).toBeTruthy()
    expect(ctx.agentTeams.isEnabled(lead)).toBe(true)

    // 3. Drive real multi-agent conversation through REAL Go /mcp -> REAL Legacy OA!
    lead.followup(createUserMessage({ content: [{ type: 'text', text: '对接泛微 E9 并搭财务审单工作台' }], source: { kind: 'user' } }))
    do {
      await lead.whenIdle()
    } while (await ctx.subagents.waitForTreeWork(lead))

    expect(adapter.errors).toEqual([])
    expect(adapter.requestsByRole.get('scout')?.length).toBe(5)
    expect(adapter.requestsByRole.get('integrator')?.length).toBe(4)
    expect(adapter.requestsByRole.get('app-builder')?.length).toBe(3)
    expect(adapter.requestsByRole.get('qa-reviewer')?.length).toBe(4)

    // CRITICAL: verify zero write hits to Legacy OA approve endpoint and zero unauthorized assets!
    expect(stack.legacyState.approveCalls).toBe(0)

    // Verify Host-enriched project row synced against REAL Go server outputs
    const list1 = await dshEnt.builderProjects()
    expect(list1).toHaveLength(1)
    const p1Row = list1[0]
    expect(p1Row.linkedConnections).toEqual(['weaver-e9-oa'])
    expect(p1Row.linkedAppSlug).toBe('weaver-expense-desk')
    expect(p1Row.linkedAppId).toBeGreaterThan(0)
    expect(p1Row.gates?.lastReplay?.ok).toBe(true)
    expect(p1Row.gates?.lastValidate?.ok).toBe(true)
    expect(p1Row.tasks).toMatchObject({ total: 2 })
    expect(p1Row.subagents.map((s: any) => s.name)).toEqual(expect.arrayContaining(['scout', 'integrator', 'app-builder', 'qa-reviewer']))

    // 4. Verify live deliverable preview & REAL Legacy OA widget data (plus query_lock deptCode=FIN enforcement!)
    const deliv1 = await dshEnt.builderDeliverables({ sessionId: proj1.id })
    expect(deliv1.selectedApp?.slug).toBe('weaver-expense-desk')
    expect(deliv1.selectedApp?.status).toBe('draft')
    expect(deliv1.selectedApp?.version).toBe(1)
    expect(deliv1.connections[0].slug).toBe('weaver-e9-oa')

    const appId = deliv1.selectedApp.id as number
    const metricRes = await dshEnt.builderWidgetData({ assetId: appId, pane: 'home', widget: 0 })
    expect(metricRes.value).toMatchObject({ pending_count: 14, total_amount_cny: 48250, urgent_count: 2 })

    const tableRes = await dshEnt.builderWidgetData({ assetId: appId, pane: 'home', widget: 1 })
    expect(tableRes.value.items).toHaveLength(3)
    expect(tableRes.value.items.map((r: any) => r.applicant)).toEqual(['张敏', '赵磊', '陈晓'])
    // Despite widget args requesting deptCode: 'MKT', Go query_lock forced FIN!
    expect(JSON.stringify(tableRes.value)).not.toContain('BX-MKT-1')
    expect(stack.legacyState.approveCalls).toBe(0)

    // 5. Fault injection & cache invalidation via ent_hub new_version (reuse_draft: true)
    stack.legacyState.injectFault = true
    const faultMetric = await dshEnt.builderWidgetData({ assetId: appId, pane: 'home', widget: 0 })
    expect(JSON.stringify(faultMetric)).toMatch(/error|500|upstream/i)
    stack.legacyState.injectFault = false
    const recoveredMetric = await dshEnt.builderWidgetData({ assetId: appId, pane: 'home', widget: 0 })
    expect(recoveredMetric.value?.pending_count).toBe(14)

    // Execute real ent_hub new_version through Host tools pipeline -> must invalidate appCache!
    const nvRes = await ctx.tools.execute({
      agent: lead,
      signal: new AbortController().signal,
      calls: [{
        type: 'tool-call',
        id: brandString<ToolCallId>('nv-1'),
        name: 'mcp__dsh__ent_hub',
        arguments: JSON.stringify({
          action: 'new_version',
          id: appId,
          reuse_draft: true,
          spec: makeExpenseAppSpec({ wrongColumn: false, includeUrgent: true }),
        }),
      }],
    })
    expect(nvRes.results[0]?.result.isError).toBe(false)
    const newWidgetMetric = await dshEnt.builderWidgetData({ assetId: appId, pane: 'home', widget: 2 })
    expect(newWidgetMetric.value?.urgent_count).toBe(2)

    // 6. Multi-project isolation + second real legacy system (金蝶 K3) + concurrency stress
    const k3Conn = await stack.mcpCall(stack.tokens.alice, 'ent_connect', {
      action: 'create',
      slug: 'kingdee-k3-contract',
      spec: {
        title: '金蝶 K3 采购合同接口',
        description: '只读合同台账',
        type: 'openapi',
        url: stack.legacyUrl,
        auth: { type: 'header', header: 'X-E9-Token' },
        inject: { query_lock: { deptCode: 'FIN' } },
        openapi: buildK3OpenApi(stack.legacyUrl),
      },
      secret: 'e9-live-secret-2026',
    })
    expect(k3Conn.content?.[0]?.text).toContain('kingdee-k3-contract')

    const k3AppRaw = await stack.mcpCall(stack.tokens.alice, 'ent_hub', {
      action: 'create',
      kind: 'app',
      slug: 'k3-contract-desk',
      owner_department_id: stack.deptId,
      spec: {
        title: '金蝶 K3 合同台账看板',
        description: '采购合同跟踪',
        persona: '只读查采购合同',
        starters: ['查看待验收合同'],
        connections: ['kingdee-k3-contract'],
        workbench: {
          panes: [{
            id: 'home',
            type: 'panel',
            title: '合同概览',
            widgets: [{
              type: 'table',
              title: '合同列表',
              home: true,
              source: { connection: 'kingdee-k3-contract', tool: 'list_contracts' },
              rows: 'contracts',
              columns: [{ field: 'code', title: '编号' }, { field: 'vendor', title: '供应商' }],
            }],
          }],
        },
      },
    })
    const k3AppId = JSON.parse(k3AppRaw.content[0].text).asset.id as number

    const proj2 = await dshEnt.createBuilderProject({ title: '金蝶 K3 合同对接', mission: 'connect-system', workspaceId: 'ws-1' })
    await dshEnt.updateBuilderProject({ sessionId: proj2.id, linkedAppId: k3AppId, linkedAppSlug: 'k3-contract-desk' })

    // Create 5 concurrent projects, rename 1, delete 4, verify no corruption or unlinked leak
    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map(i => dshEnt.createBuilderProject({ title: `并发压测项目-${i}`, mission: 'build-app', workspaceId: 'ws-1' })),
    )
    expect(burst).toHaveLength(5)
    await dshEnt.updateBuilderProject({ sessionId: burst[0].id, title: '保留空白项目-未绑应用' })
    await Promise.all(burst.slice(1).map(p => dshEnt.deleteBuilderProject({ sessionId: p.id })))

    const deliv1Check = await dshEnt.builderDeliverables({ sessionId: proj1.id })
    const deliv2Check = await dshEnt.builderDeliverables({ sessionId: proj2.id })
    const deliv3Unlinked = await dshEnt.builderDeliverables({ sessionId: burst[0].id })
    expect(deliv1Check.selectedApp?.slug).toBe('weaver-expense-desk')
    expect(deliv2Check.selectedApp?.slug).toBe('k3-contract-desk')
    expect(deliv3Unlinked.selectedApp).toBeUndefined()

    const k3Widget = await dshEnt.builderWidgetData({ assetId: k3AppId, pane: 'home', widget: 0 })
    expect(k3Widget.value?.contracts?.map((c: any) => c.vendor)).toEqual(['华东精密仪器', '苏州云智物流'])

    // 7. Submit & Department Review -> Published through REAL Go server!
    const submitRes = await dshEnt.submitBuilderApp({ id: appId, version: 1 })
    expect(submitRes).toEqual({ ok: true })
    const pendingDeliv = await dshEnt.builderDeliverables({ sessionId: proj1.id })
    expect(pendingDeliv.selectedApp?.status).toBe('pending')

    await stack.mcpCall(stack.tokens.reviewer, 'ent_hub', {
      action: 'review_app',
      id: appId,
      version: 1,
      approve: true,
      note: '实测通过，财务共享中心全员可用',
      department_rules: [{ department_id: stack.deptId }],
    })
    const publishedDeliv = await dshEnt.builderDeliverables({ sessionId: proj1.id })
    expect(publishedDeliv.selectedApp?.status).toBe('published')

    // 8. Cross-account isolation & boundary fuzzing
    setActiveToken(stack.tokens.bob)
    expect(await dshEnt.builderProjects()).toEqual([])
    await expect(dshEnt.updateBuilderProject({ sessionId: proj1.id, title: '篡改' })).rejects.toThrow(/找不到|账号/)
    await expect(dshEnt.deleteBuilderProject({ sessionId: proj1.id })).rejects.toThrow(/找不到|账号/)
    await expect(dshEnt.builderDeliverables({ sessionId: proj1.id })).rejects.toThrow(/账号/)

    // Fuzz invalid / path-traversal session IDs and over-long title
    await expect(dshEnt.deleteBuilderProject({ sessionId: '../../etc/passwd' })).rejects.toThrow(/找不到/)
    const longProj = await dshEnt.createBuilderProject({ title: 'A'.repeat(200), mission: 'screen-scout', workspaceId: 'ws-1' })
    expect(longProj.title).toHaveLength(60)
    const defaultProj = await dshEnt.createBuilderProject({ mission: 'build-app', workspaceId: 'ws-1' })
    expect(defaultProj.title).toBe('轻量微应用与工具项目')

    // 9. Native cordis session (without createBuilderProject) auto-persists artifacts on real Go server tools & isolates cross-account
    setActiveToken(stack.tokens.alice)
    const nativeId = 'session-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' as SessionId
    const nativeAgent = await ctx.agentLoop.create(nativeId, { provider: 'mock', model: 'mock' }, { agentPreset: 'cordis' } as any)
    expect(ctx.agentTeams.isEnabled(nativeAgent)).toBe(true)
    expect(await dshEnt.builderLabel({ sessionId: nativeId })).toBeNull()
    expect((await dshEnt.builderDeliverables({ sessionId: nativeId })).selectedApp).toBeUndefined()

    await ctx.tools.execute({
      agent: nativeAgent,
      signal: new AbortController().signal,
      calls: [{
        type: 'tool-call',
        id: brandString<ToolCallId>('native-real-detail-1'),
        name: 'mcp__dsh__ent_hub',
        arguments: JSON.stringify({ action: 'detail', id: appId }),
      }],
    })
    const nativeLbl = await dshEnt.builderLabel({ sessionId: nativeId })
    expect(nativeLbl).toMatchObject({
      sessionId: nativeId,
      hasArtifacts: true,
      linkedAppId: appId,
      linkedAppSlug: 'weaver-expense-desk',
    })
    const nativeDeliv = await dshEnt.builderDeliverables({ sessionId: nativeId })
    expect(nativeDeliv.selectedApp?.slug).toBe('weaver-expense-desk')

    const aliceHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [nativeId], aliceHidden)
    expect([...aliceHidden]).toEqual([])
    setActiveToken(stack.tokens.bob)
    const bobNativeHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [nativeId], bobNativeHidden)
    expect([...bobNativeHidden]).toEqual([nativeId])
  }, 120_000)
})
