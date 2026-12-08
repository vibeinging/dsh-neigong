import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('not used'))
  }
  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('not used'))
  }
}

function startFakeEnterpriseServer() {
  const state = {
    role: 'engineer' as 'normal' | 'engineer',
    mcpCalls: [] as { name: string; args: any }[],
    appStatus: 'draft' as 'draft' | 'pending',
    connectionsCreated: [] as string[],
    appsCreated: [] as string[],
  }

  const workbench = {
    panes: [{
      id: 'home',
      type: 'panel',
      title: '概览',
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
    for await (const c of req) chunks.push(c)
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

    if (req.url === '/api/agent/connections') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        connections: state.connectionsCreated.map((slug, i) => ({
          id: 10 + i,
          slug,
          title: '泛微 E9 报销接口',
          description: '部门隔离',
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
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mcp-e2e-1' })
      if (json.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock-ent', version: '1.0' } } }))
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
                _meta: { ent: { actions: { create: { e: 'write', zh: '创建连接', en: 'Create connection' } } } },
              },
              {
                name: 'ent_hub',
                description: 'Manage micro-apps',
                inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
                _meta: {
                  ent: {
                    actions: {
                      create: { e: 'write', zh: '创建微应用', en: 'Create app' },
                      submit: { e: 'write', zh: '提交审核', en: 'Submit app' },
                    },
                  },
                },
              },
              {
                name: 'weaver-oa__list_expenses',
                description: 'Read expenses',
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
        const args = json.params?.arguments ?? {}
        state.mcpCalls.push({ name, args })
        let payload: any = { ok: true }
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
            latest_version: 1,
            latest_status: state.appStatus,
            latest_spec: { title: '部门报销智能审单台', workbench },
          }
        } else if (name === 'ent_hub' && args.action === 'submit') {
          state.appStatus = 'pending'
          payload = { ok: true, status: 'pending' }
        } else if (name === 'weaver-oa__list_expenses') {
          payload = { count: 12 }
        }
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        }))
        return
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: {} }))
      return
    }

    res.writeHead(404).end('not found')
  })

  return new Promise<{ baseUrl: string; state: typeof state; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => new Promise<void>(r => server.close(() => r())),
      })
    })
  })
}

/** Deterministic role-aware LlmAdapter driving Lead + 4 real DSH child subagents. */
class BuilderWorkflowAdapter extends LlmAdapter {
  readonly requestsByRole = new Map<string, GenerateOptions[]>()
  private seq = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  private record(role: string, options: GenerateOptions) {
    const list = this.requestsByRole.get(role) ?? []
    list.push(options)
    this.requestsByRole.set(role, list)
  }

  private lastToolResultText(options: GenerateOptions): string | undefined {
    const msg = [...options.messages].reverse().find(m => m.role === 'tool')
    if (!msg) return undefined
    return msg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join('\n')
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

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const sp = this.systemText(options)
    let role = 'other'
    if (sp.includes('# 创造模式 · AI 开发团队主控说明')) role = 'lead'
    else if (sp.includes('## 角色：现场勘测工程师')) role = 'scout'
    else if (sp.includes('## 角色：连接与安全工程师')) role = 'integrator'
    else if (sp.includes('## 角色：微应用与插件工程师')) role = 'app-builder'
    else if (sp.includes('## 角色：交付与治理审核员')) role = 'qa-reviewer'
    this.record(role, options)

    const turnIdx = (this.requestsByRole.get(role)?.length ?? 1)
    let chunks: StreamChunk[] = []

    if (role === 'lead') {
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'team_task_create', {
          subject: '现场勘测与建连',
          description: '只读看屏并搭建连接',
        })
      } else if (turnIdx === 2) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'team_task_create', {
          subject: '装配微应用并核验',
          description: '校验工作台并生成草稿',
        })
      } else if (turnIdx === 3) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'scout',
          description: '只读勘测老系统',
          prompt: '只读看屏并分析泛微 E9 接口',
        })
      } else if (turnIdx === 4) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'integrator',
          description: '实测并创建连接器',
          prompt: 'replay 并创建 weaver-oa 连接器',
        })
      } else if (turnIdx === 5) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'app-builder',
          description: '搭建微应用草稿',
          prompt: 'validate 并创建 weaver-expense 草稿',
        })
      } else if (turnIdx === 6) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'subagent', {
          name: 'qa-reviewer',
          description: '只读安全与交付核验',
          prompt: '核对交付检查单',
        })
      } else {
        chunks = textResponse('已完成对接与微应用草稿，可在右侧「成果与交付」预览并提交审核。')
      }
    } else if (role === 'scout') {
      if (turnIdx === 1) {
        // Deliberately test code-level read-only guardrail!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'create',
          slug: 'forbidden-from-scout',
          spec: { title: 'x' },
        })
      } else {
        const lastTool = this.lastToolResultText(options) ?? ''
        expect(lastTool).toContain('只读护栏保护')
        chunks = textResponse('勘测完成：推荐走带用户态的 OpenAPI，写入需交由 integrator 处理。')
      }
    } else if (role === 'integrator') {
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'replay',
          slug: 'weaver-oa',
          spec: { title: '泛微 E9 报销接口' },
        })
      } else if (turnIdx === 2) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_connect', {
          action: 'create',
          slug: 'weaver-oa',
          spec: { title: '泛微 E9 报销接口' },
        })
      } else {
        chunks = textResponse('已通过 replay 并创建连接器 weaver-oa。')
      }
    } else if (role === 'app-builder') {
      if (turnIdx === 1) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'validate',
          kind: 'app',
          slug: 'weaver-expense',
          spec: { title: '部门报销智能审单台' },
        })
      } else if (turnIdx === 2) {
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'create',
          kind: 'app',
          slug: 'weaver-expense',
          spec: { title: '部门报销智能审单台' },
        })
      } else {
        chunks = textResponse('已校验并保存微应用草稿 weaver-expense (id=88)。')
      }
    } else if (role === 'qa-reviewer') {
      if (turnIdx === 1) {
        // Deliberately verify qa-reviewer is ALSO read-only locked!
        chunks = toolCallResponse(`call-${++this.seq}`, 'mcp__dsh__ent_hub', {
          action: 'submit',
          id: 88,
          version: 1,
        })
      } else {
        const lastTool = this.lastToolResultText(options) ?? ''
        expect(lastTool).toContain('只读护栏保护')
        chunks = textResponse('安全审核通过：replay 与 validate 均已验证，等待实施人员确认提交。')
      }
    } else {
      chunks = textResponse('ok')
    }

    for (const chunk of chunks) yield chunk
  }
}

describe('Real DSH Runtime E2E: Builder Studio + Native Subagents + AgentTeam + MCP Server', () => {
  const cleanups: (() => Promise<void>)[] = []
  const dirs: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('runs a complete multi-agent integration workflow with real DSH subagent/team services, role SOPs, read-only guardrails, and gate tracking', async () => {
    const server = await startFakeEnterpriseServer()
    cleanups.push(server.close)

    const home = mkdtempSync(join(tmpdir(), 'dsh-builder-e2e-home-'))
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-builder-e2e-sessions-'))
    dirs.push(home, storageRoot)
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('ENT_TOKEN', 'ent_at_engineer')
    mkdirSync(join(home, 'dsh-ent'), { recursive: true })
    writeFileSync(join(home, 'dsh-ent', 'token'), 'ent_at_engineer', 'utf8')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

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

    // Auto-approve human write prompts (e.g. integrator's ent_connect create / app-builder's ent_hub create)
    ctx.provide('approval', { request: async () => 'allowed-once' } as any)

    // Minimal real sessionController delegating creation to real ctx.agentLoop.create
    ctx.provide('sessionController', {
      create: async ({ sessionId }: { sessionId: SessionId }) => {
        const agent = await ctx.agentLoop.create(sessionId, { provider: 'mock', model: 'mock' })
        return { sessionId: agent.id }
      },
    } as any)

    const adapter = new BuilderWorkflowAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)

    // Mount real dsh-enterprise-connect Host plugin
    await ctx.plugin(EntConnect, {
      base: server.baseUrl,
      org: '企业',
      serverName: 'dsh',
      tokenRef: 'ENT_TOKEN',
      autoInstall: false,
      version: 'e2e',
      scopes: [],
    })

    // DshEntClientService extends TypertRemoteService(ctx, 'dshEnt') -> registered on ctx.get('dshEnt')!
    await vi.waitFor(() => {
      expect(ctx.get('dshEnt' as any)).toBeTruthy()
      expect(ctx.tools.get('mcp__dsh__ent_connect')).toBeTruthy()
      expect(ctx.tools.get('mcp__dsh__ent_hub')).toBeTruthy()
    }, { timeout: 3000 })

    const dshEnt = ctx.get('dshEnt' as any) as any

    // 1. Ordinary employee CAN use Creative Mode (create/list isolated personal project) while org publish remains guarded
    server.state.role = 'normal'
    const empProj = await dshEnt.createBuilderProject({ title: '个人效率小工具', mission: 'custom-plugin', workspaceId: 'ws-1' })
    expect((await dshEnt.builderProjects()).map((p: any) => p.title)).toEqual(['个人效率小工具'])
    const empSub = await dshEnt.submitBuilderApp({ id: 1, version: 1 })
    expect(empSub.ok).toBe(false)

    // 2. Authorized engineer creates isolated project session & sees zero cross-account leakage from normal-emp
    server.state.role = 'engineer'
    expect(await dshEnt.builderProjects()).toEqual([])
    const project = await dshEnt.createBuilderProject({
      title: '泛微 E9 实测项目',
      mission: 'screen-scout',
      workspaceId: 'ws-1',
    })
    expect(project.id).toMatch(/^session-[a-f0-9-]{36}$/)

    // Verify reserved from blank pool, visible for SAME account, hidden for OTHER account
    expect(ctx.bail('api-session/reserved' as any, project.id)).toBe(true)
    const sameHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [project.id, 'normal-chat-1'], sameHidden)
    expect([...sameHidden]).toEqual([])
    server.state.role = 'normal'
    vi.stubEnv('ENT_TOKEN', 'ent_at_normal')
    writeFileSync(join(home, 'dsh-ent', 'token'), 'ent_at_normal', 'utf8')
    const otherHidden = new Set<string>()
    await ctx.parallel('api-session/filter-visible' as any, [project.id, 'normal-chat-1'], otherHidden)
    expect([...otherHidden]).toEqual([project.id])
    server.state.role = 'engineer'
    vi.stubEnv('ENT_TOKEN', 'ent_at_engineer')
    writeFileSync(join(home, 'dsh-ent', 'token'), 'ent_at_engineer', 'utf8')

    // Verify real capabilities preflight reflects real DSH subagent & team gateway readiness
    const caps = await dshEnt.builderCapabilities()
    expect(caps.subagentsReady).toBe(true)
    expect(caps.agentTeamsReady).toBe(true)
    expect(caps.items.find((i: any) => i.id === 'team_gateway')?.ready).toBe(true)

    // Verify DSH native Team mode was auto-enabled on the Lead agent by agent/created
    const lead = ctx.agents.get(project.id as SessionId)!
    expect(lead).toBeTruthy()
    expect(ctx.agentTeams.isEnabled(lead)).toBe(true)

    // 3. Drive real multi-agent conversation through AgentLoop + SubagentRuntime + AgentTeam + MCP
    lead.followup(createUserMessage({ content: [{ type: 'text', text: '帮我勘测泛微 E9 并搭报销审单台' }], source: { kind: 'user' } }))
    do {
      await lead.whenIdle()
    } while (await ctx.subagents.waitForTreeWork(lead))

    // Verify ALL 4 specialist subagents AND the Lead received their tailored system prompts
    expect(adapter.requestsByRole.get('lead')?.length).toBeGreaterThanOrEqual(7)
    expect(adapter.requestsByRole.get('scout')?.length).toBe(2)
    expect(adapter.requestsByRole.get('integrator')?.length).toBe(3)
    expect(adapter.requestsByRole.get('app-builder')?.length).toBe(3)
    expect(adapter.requestsByRole.get('qa-reviewer')?.length).toBe(2)

    // CRITICAL: verify scout & qa-reviewer write attempts NEVER reached the HTTP server!
    expect(server.state.mcpCalls.some(c => c.name === 'ent_connect' && c.args.slug === 'forbidden-from-scout')).toBe(false)
    expect(server.state.appStatus).toBe('draft')

    // Verify integrator + app-builder real MCP calls succeeded
    expect(server.state.connectionsCreated).toEqual(['weaver-oa'])
    expect(server.state.appsCreated).toEqual(['weaver-expense'])

    // 4. Verify Host-enriched project list exposes REAL DSH subagents, shared tasks, linked connections, and gates!
    const listed = await dshEnt.builderProjects()
    expect(listed).toHaveLength(1)
    const row = listed[0]
    expect(row.id).toBe(project.id)
    expect(row.running).toBe(false)
    expect(row.subagents.map((s: any) => s.name)).toEqual(expect.arrayContaining(['scout', 'integrator', 'app-builder', 'qa-reviewer']))
    expect(row.tasks.total).toBe(2)
    expect(row.linkedConnections).toEqual(['weaver-oa'])
    expect(row.linkedAppId).toBe(88)
    expect(row.linkedAppSlug).toBe('weaver-expense')
    expect(row.gates?.lastReplay?.ok).toBe(true)
    expect(row.gates?.lastValidate?.ok).toBe(true)

    // 5. Verify deliverable preview + live read-only widget query + submit flow over real MCP
    const deliv = await dshEnt.builderDeliverables({ sessionId: project.id })
    expect(deliv.selectedApp?.slug).toBe('weaver-expense')
    expect(deliv.selectedApp?.status).toBe('draft')
    expect(deliv.gates?.lastReplay?.ok).toBe(true)
    expect(deliv.gates?.lastValidate?.ok).toBe(true)
    expect(deliv.connections.map((c: any) => c.slug)).toEqual(['weaver-oa'])

    const metricValue = await dshEnt.builderWidgetData({ assetId: 88, pane: 'home', widget: 0 })
    expect(metricValue).toEqual({ value: { count: 12 } })

    const submitRes = await dshEnt.submitBuilderApp({ id: 88, version: 1 })
    expect(submitRes).toEqual({ ok: true })
    expect(server.state.appStatus).toBe('pending')

    const delivAfter = await dshEnt.builderDeliverables({ sessionId: project.id })
    expect(delivAfter.selectedApp?.status).toBe('pending')

    // 6. Native cordis session (without createBuilderProject) auto-enables agentTeams & auto-persists artifacts via builderLabel/deliverables
    const nativeId = 'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd' as SessionId
    const nativeCordis = await ctx.agentLoop.create(nativeId, { provider: 'mock', model: 'mock' }, { agentPreset: 'cordis' } as any)
    expect(ctx.agentTeams.isEnabled(nativeCordis)).toBe(true)
    expect(await dshEnt.builderLabel({ sessionId: nativeId })).toBeNull()
    expect((await dshEnt.builderDeliverables({ sessionId: nativeId })).selectedApp).toBeUndefined()

    await ctx.tools.execute({
      agent: nativeCordis,
      signal: new AbortController().signal,
      calls: [{
        type: 'tool-call',
        id: brandString<ToolCallId>('native-detail-1'),
        name: 'mcp__dsh__ent_hub',
        arguments: JSON.stringify({ action: 'detail', id: 88 }),
      }],
    })
    const nativeLbl = await dshEnt.builderLabel({ sessionId: nativeId })
    expect(nativeLbl).toMatchObject({ sessionId: nativeId, hasArtifacts: true, linkedAppId: 88, linkedAppSlug: 'weaver-expense' })
    const nativeDeliv = await dshEnt.builderDeliverables({ sessionId: nativeId })
    expect(nativeDeliv.selectedApp?.slug).toBe('weaver-expense')
  }, 20_000)
})
