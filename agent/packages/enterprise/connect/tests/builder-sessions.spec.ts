import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuilderSessions } from '../src/builder-sessions.js'
import { normalizeConfig } from '../src/config.js'
import type { HttpClient } from '../src/http.js'

function createHarness(options?: {
  user?: { user_id: number; username: string; can_connect?: boolean; can_publish_apps?: boolean }
  token?: string
  tools?: string[]
  readOnlyTools?: string[]
  computerUse?: string
  browserUse?: string
  bundles?: { name: string; installed?: boolean; enabled?: boolean }[]
  withSubagentNames?: Record<string, { self: string }>
  withSubagents?: Record<string, any[]>
  withTasks?: { status: string }[]
  withAgentTeams?: boolean
  withAgentPresets?: { list?: { id: string; broken?: string }[]; sessionPresets?: Record<string, string | null> }
  bridgeCall?: (name: string, args: any) => Promise<any>
}) {
  const hooks = new Map<string, ((...args: any[]) => any)[]>()
  let promptFn: ((ctx: { agent?: { id: string } }) => string) | undefined
  const enabledTeams = new Set<string>()
  const setEnabled = vi.fn(async (agent: any, enabled = true) => {
    if (agent?.id) {
      if (enabled) enabledTeams.add(agent.id)
      else enabledTeams.delete(agent.id)
    }
  })
  const isEnabled = vi.fn((agent?: any) => Boolean(agent?.id && enabledTeams.has(agent.id)))
  const createdSessions: { sessionId: string; agentPreset?: string }[] = []

  const toolSet = new Set(options?.tools ?? ['ent_connect', 'ent_hub'])
  const roSet = new Set(options?.readOnlyTools ?? [])
  const userState = { ...(options?.user ?? { user_id: 7, username: 'chen-eng', can_connect: true, can_publish_apps: true }) }
  const tokenState = { token: options?.token ?? 'tok-1' }

  const ctx = {
    on: (name: string, fn: (...args: any[]) => any) => {
      const list = hooks.get(name) ?? []
      list.push(fn)
      hooks.set(name, list)
    },
    effect: (fn: () => void) => { fn() },
    tools: {
      definitions: () => [...toolSet].map(name => ({ name })),
    },
    get: (name: string): any => {
      if (name === 'sessionController') {
        return {
          create: async (input: { sessionId: string; agentPreset?: string }) => {
            createdSessions.push({ sessionId: input.sessionId, ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}) })
            return input
          },
        }
      }
      if (name === 'agentPresets' && options?.withAgentPresets) {
        return {
          list: async () => options.withAgentPresets!.list ?? [{ id: 'standard' }, { id: 'cordis' }],
          presetForSession: (session: any) => {
            if (!session) return null
            if (session.id && options.withAgentPresets!.sessionPresets && session.id in options.withAgentPresets!.sessionPresets) {
              return options.withAgentPresets!.sessionPresets[session.id] ?? null
            }
            return session?.header?.agentPreset ?? null
          },
        }
      }
      if (name === 'systemPrompt') {
        return { section: (cfg: { text: (c: { agent?: { id: string } }) => string }) => { promptFn = cfg.text } }
      }
      if (name === 'agentTeams' && options?.withAgentTeams !== false) {
        return {
          setEnabled,
          isEnabled,
          listTasks: () => options?.withTasks ?? [],
        }
      }
      if (name === 'agents') {
        return {
          get: (id: string) => createdSessions.some(s => s.sessionId === id) ? { id, status: 'idle' } : undefined,
        }
      }
      if (name === 'subagents') {
        return {
          rootOf: (agent: { id: string }) => {
            const mapped = options?.withSubagentNames?.[agent.id] as { self: string; rootId?: string } | undefined
            if (mapped) return { id: mapped.rootId ?? createdSessions[0]?.sessionId, session: { id: mapped.rootId ?? createdSessions[0]?.sessionId, header: { agentPreset: 'cordis' } } }
            return agent
          },
          namesOf: (agent: { id: string }) => options?.withSubagentNames?.[agent.id],
          listDescendants: async (rootId: string) => options?.withSubagents?.[rootId] ?? [],
        }
      }
      if (name === 'computerUse' && options?.computerUse) return { providerName: options.computerUse }
      if (name === 'browserUse' && options?.browserUse) return { providerName: options.browserUse }
      if (name === 'pluginManager' && options?.bundles) {
        return { listBundles: async () => options.bundles }
      }
      return undefined
    },
  }

  const config = normalizeConfig({ base: 'https://neigong.test' })
  const http = {
    scope: async () => ({ key: `${tokenState.token}:${config.base}`, token: tokenState.token, base: config.base }),
    fetch: async (url: string) => {
      if (url === '/api/agent/whoami') return Response.json(userState)
      if (url === '/api/agent/connections') {
        return Response.json({
          connections: [{ id: 11, slug: 'weaver-oa', title: '泛微 E9', description: '报销接口', enabled: true, tools: ['list_expenses'] }],
          requestable: [],
          requests: [],
        })
      }
      return Response.json({})
    },
  } as unknown as HttpClient

  const bridge = {
    hasTool: (name: string) => toolSet.has(name),
    isReadOnlyTool: (name: string) => roSet.has(name),
    waitInitialSync: async () => {},
    sync: vi.fn(async () => {}),
    approval: (fullName: string, args: any) => {
      if (fullName === 'mcp__ent__ent_connections' && args?.action === 'request_access') {
        return { effect: 'write' as const, zh: '申请连接', en: 'Request connection' }
      }
      return undefined
    },
    callTool: vi.fn(async (name: string, args: any) => {
      if (options?.bridgeCall) return options.bridgeCall(name, args)
      return { content: [{ type: 'text', text: '{}' }] }
    }),
  }

  const service = registerBuilderSessions(ctx, config, http, bridge)
  return { service, hooks, promptFn: () => promptFn, setEnabled, isEnabled, createdSessions, userState, tokenState, bridge, toolSet, roSet }
}

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('registerBuilderSessions (host-side isolation, DSH team auto-enable & preflight)', () => {
  it('enforces RBAC, hides projects from ordinary chat sidebar, and auto-enables native agentTeams on root sessions', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness()
    const project = await h.service.create({ title: '泛微 E9 对接', mission: 'screen-scout', workspaceId: 'ws-1' })
    expect(project.id).toMatch(/^session-[a-f0-9-]{36}$/)
    expect(h.createdSessions.map(s => s.sessionId)).toEqual([project.id])
    expect(h.service.ownerOf(project.id)).toBe(project.owner)

    // Reserved from blank reuse; visible in ordinary workspace sidebar for SAME account, hidden ONLY on cross-account / logged-out
    expect(h.hooks.get('api-session/reserved')?.[0]?.(project.id)).toBe(true)
    const sameAccountHidden = new Set<string>()
    await h.hooks.get('api-session/filter-visible')?.[0]?.([project.id, 'normal-chat-1'], sameAccountHidden)
    expect([...sameAccountHidden]).toEqual([])

    h.userState.user_id = 999
    h.tokenState.token = 'tok-other'
    const crossAccountHidden = new Set<string>()
    await h.hooks.get('api-session/filter-visible')?.[0]?.([project.id, 'normal-chat-1'], crossAccountHidden)
    expect([...crossAccountHidden]).toEqual([project.id])

    h.tokenState.token = ''
    const loggedOutHidden = new Set<string>()
    await h.hooks.get('api-session/filter-visible')?.[0]?.([project.id, 'normal-chat-1'], loggedOutHidden)
    expect([...loggedOutHidden]).toEqual([project.id])
    h.userState.user_id = 7
    h.tokenState.token = 'tok-1'

    // Lead system prompt injected ONLY into builder root session (not child subagents or normal chats)
    const pfn = h.promptFn()!
    expect(pfn({ agent: { id: project.id } })).toContain('subagent')
    expect(pfn({ agent: { id: project.id } })).toContain('team_task_create')
    expect(pfn({ agent: { id: 'child-subagent-1' } })).toBe('')
    expect(pfn({ agent: { id: 'normal-chat-1' } })).toBe('')

    // agent/created auto-enables agentTeams for builder root session, skips child subagents & ordinary chats
    const onCreated = h.hooks.get('agent/created')?.[0]!
    await onCreated({ agent: { id: 'normal-chat-1', session: { header: {} } } })
    await onCreated({ agent: { id: project.id, session: { header: { origin: 'subagent' } } } })
    expect(h.setEnabled).not.toHaveBeenCalled()

    await onCreated({ agent: { id: project.id, session: { header: {} } } })
    expect(h.setEnabled).toHaveBeenCalledTimes(1)

    // Rename & list & cross-account isolation
    await h.service.update({ sessionId: project.id, title: '泛微报销（已改名）', linkedAppId: 88, linkedAppSlug: 'weaver-expense' })
    expect((await h.service.list()).map(p => p.title)).toEqual(['泛微报销（已改名）'])

    h.userState.user_id = 999
    h.tokenState.token = 'tok-other'
    h.userState.can_connect = false
    await expect(h.hooks.get('agent/pre-step')?.[0]?.({ agent: { id: project.id } }, async () => 'ok')).rejects.toThrow(/账号/)
  })

  it('allows any signed-in normal employee to use Creative Mode + AI Dev Team while enforcing auth and enterprise output boundaries', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-rbac-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      user: { user_id: 2, username: 'normal-emp', can_connect: false, can_publish_apps: false },
      tools: [],
      withSubagentNames: {
        'emp-scout': { self: 'scout' },
      },
    })

    // Signed-in ordinary user can read capabilities, create personal/local projects, list projects, and load deliverables without crashing
    const caps = await h.service.capabilities()
    expect(caps.items.find(i => i.id === 'team_gateway')?.ready).toBe(true)

    const proj = await h.service.create({ title: '我的本机插件定制', mission: 'custom-plugin', workspaceId: 'ws-1' })
    expect(proj.mission).toBe('custom-plugin')
    expect((await h.service.list()).map(p => p.title)).toEqual(['我的本机插件定制'])

    const deliv = await h.service.deliverables({ sessionId: proj.id })
    expect(deliv.canConnect).toBe(false)
    expect(deliv.canPublishApps).toBe(false)
    expect(deliv.apps).toEqual([])
    expect(h.bridge.callTool).not.toHaveBeenCalled()

    // Read-only guardrail STILL protects normal employee's scout subagent
    const nextAllowed = vi.fn(async () => 'ok')
    const scoutClickDeny = await h.service.preExecuteGuard(
      { agent: { id: 'emp-scout' }, name: 'mcp__chrome-devtools__click', arguments: { uid: 'btn-1' } },
      nextAllowed,
    )
    expect(scoutClickDeny).toMatchObject({ kind: 'deny' })
    expect(nextAllowed).not.toHaveBeenCalled()

    // Output boundary: ordinary user without enterprise publish permission cannot submit apps to org catalog
    const sub = await h.service.submitApp({ id: 88, version: 1 })
    expect(sub.ok).toBe(false)
    expect(sub.error).toMatch(/权限/)

    // Signed-out user is strictly blocked from Creative Mode project APIs
    h.tokenState.token = ''
    await expect(h.service.list()).rejects.toThrow(/登录/)
    await expect(h.service.create({ title: '未登录', mission: 'build-app', workspaceId: 'ws-1' })).rejects.toThrow(/登录/)
  })

  it('applies native cordis preset on creation and injects unified AI Dev Team + guardrails into ad-hoc cordis composer sessions', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-cordis-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      withAgentPresets: {
        list: [{ id: 'standard' }, { id: 'cordis' }],
        sessionPresets: { 'adhoc-cordis': 'cordis' },
      },
      withSubagentNames: {
        'adhoc-scout': { self: 'scout', rootId: 'adhoc-cordis' } as any,
      },
    })

    const proj = await h.service.create({ title: '插件项目', mission: 'custom-plugin', workspaceId: 'ws-1' })
    expect(h.createdSessions[0]).toEqual({ sessionId: proj.id, agentPreset: 'cordis' })

    // Ad-hoc cordis session (e.g. from composer mode dropdown) stays visible for same account, while cross-account recorded project is hidden
    const adhocAgent = { id: 'adhoc-cordis', session: { id: 'adhoc-cordis', header: { agentPreset: 'cordis' } } }
    const sameHidden = new Set<string>()
    await h.hooks.get('api-session/filter-visible')?.[0]?.(['adhoc-cordis', proj.id], sameHidden)
    expect([...sameHidden]).toEqual([])
    h.userState.user_id = 999
    h.tokenState.token = 'tok-other'
    const otherHidden = new Set<string>()
    await h.hooks.get('api-session/filter-visible')?.[0]?.(['adhoc-cordis', proj.id], otherHidden)
    expect([...otherHidden]).toEqual([proj.id])
    h.userState.user_id = 7
    h.tokenState.token = 'tok-1'

    h.tokenState.token = ''
    const nextPre = vi.fn(async () => 'pre-ok')
    expect(await h.hooks.get('agent/pre-step')?.[0]?.({ agent: adhocAgent }, nextPre)).toBe('pre-ok')
    expect(nextPre).toHaveBeenCalledTimes(1)

    // Auto-enables native agentTeams and injects unified Lead/Scout SOP + scout read-only guardrail
    await h.hooks.get('agent/created')?.[0]?.({ agent: adhocAgent })
    expect(h.setEnabled).toHaveBeenCalledTimes(1)

    const pfn = h.promptFn()!
    expect(pfn({ agent: adhocAgent as any })).toContain('# 创造模式 · AI 开发团队主控说明')
    expect(pfn({ agent: { id: 'adhoc-scout' } })).toContain('## 角色：现场勘测工程师')

    const nextGuard = vi.fn(async () => 'allowed')
    const scoutDeny = await h.service.preExecuteGuard(
      { agent: { id: 'adhoc-scout' }, name: 'cua_click', arguments: {} },
      nextGuard,
    )
    expect(scoutDeny).toMatchObject({ kind: 'deny' })
    expect(nextGuard).not.toHaveBeenCalled()
  })

  it('probes real Host capabilities and reads draft deliverables safely via readWidgetData', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-cap-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      tools: ['ent_connect', 'ent_hub', 'weaver-oa__list_expenses'],
      readOnlyTools: ['weaver-oa__list_expenses'],
      computerUse: 'cua-macos',
      browserUse: 'chrome-devtools-mcp',
      bundles: [{ name: '@dsh-neigong/legacy-probe', installed: true, enabled: true }],
      bridgeCall: async (name, args) => {
        if (name === 'ent_hub' && args.action === 'search') {
          return { structuredContent: { assets: [{ id: 88, slug: 'weaver-expense', title: '部门报销台', status: 'draft' }] } }
        }
        if (name === 'ent_hub' && args.action === 'detail') {
          return {
            structuredContent: {
              id: 88,
              slug: 'weaver-expense',
              title: '部门报销台',
              latest_version: 2,
              latest_status: 'draft',
              latest_spec: {
                workbench: {
                  panes: [{
                    id: 'home',
                    type: 'panel',
                    title: '概览',
                    widgets: [{
                      type: 'metric',
                      title: '待审数量',
                      source: { connection: 'weaver-oa', tool: 'list_expenses' },
                      field: 'count',
                    }],
                  }],
                },
              },
            },
          }
        }
        if (name === 'weaver-oa__list_expenses') {
          return { structuredContent: { count: 12 } }
        }
        if (name === 'ent_hub' && args.action === 'submit') {
          return { structuredContent: { ok: true } }
        }
        return {}
      },
    })

    const caps = await h.service.capabilities()
    expect(caps.readyCount).toBe(4)
    expect(caps.totalCount).toBe(4)
    expect(caps.subagentsReady).toBe(true)
    expect(caps.agentTeamsReady).toBe(true)

    const project = await h.service.create({ title: '报销测试', mission: 'build-app', workspaceId: 'ws-1' })

    // Strict project-scoping: unlinked project must NOT hijack another project's apps[0] unless linked or explicitly selected
    const unlinked = await h.service.deliverables({ sessionId: project.id })
    expect(unlinked.selectedApp).toBeUndefined()

    // Bug #10 & #11: HTTP 200 { ok: false } replay & { valid: false / warnings } validate MUST fail gate!
    const onToolResult = h.hooks.get('tools/result')?.[0]!
    onToolResult(
      { agent: { id: project.id }, name: 'mcp__ent__ent_connect', arguments: { action: 'replay', slug: 'weaver-oa' } },
      { isError: false, value: { ok: false, status: 401, error: 'invalid token' } },
    )
    expect((await h.service.list())[0].gates?.lastReplay).toMatchObject({ ok: false })
    expect((await h.service.list())[0].gates?.lastReplay?.summary).toContain('invalid token')

    onToolResult(
      { agent: { id: project.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'validate', slug: 'weaver-expense' } },
      { isError: false, value: { valid: false, error: 'missing workbench pane' } },
    )
    expect((await h.service.list())[0].gates?.lastValidate).toMatchObject({ ok: false })
    onToolResult(
      { agent: { id: project.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'validate', slug: 'weaver-expense' } },
      { isError: false, value: { valid: true, warnings: ['表格列 amount_col 不存在'], probes: [] } },
    )
    expect((await h.service.list())[0].gates?.lastValidate).toMatchObject({ ok: false })
    expect((await h.service.list())[0].gates?.lastValidate?.summary).toContain('amount_col')

    // Bug #12: real Go ent_connect create returns { asset: { slug } }, and ent_hub kind=connection must NOT clobber linkedAppId
    onToolResult({ agent: { id: project.id }, name: 'mcp__ent__ent_connect', arguments: { action: 'replay', slug: 'weaver-oa' } }, { isError: false, value: { ok: true, slug: 'weaver-oa' } })
    onToolResult({ agent: { id: project.id }, name: 'mcp__ent__ent_connect', arguments: { action: 'create', slug: 'weaver-oa' } }, { isError: false, value: { asset: { id: 11, slug: 'weaver-oa' }, tools_synced: 1 } })
    onToolResult({ agent: { id: project.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'create', kind: 'connection', slug: 'extra-conn' } }, { isError: false, value: { asset: { id: 12, kind: 'connection', slug: 'extra-conn' } } })
    onToolResult({ agent: { id: project.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'validate', slug: 'weaver-expense' } }, { isError: false, value: { valid: true, warnings: [], probes: [] } })
    onToolResult({ agent: { id: project.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'create', kind: 'app', slug: 'weaver-expense' } }, { isError: false, value: { asset: { id: 88, slug: 'weaver-expense' }, status: 'draft' } })

    const deliv = await h.service.deliverables({ sessionId: project.id })
    expect(deliv.selectedApp?.status).toBe('draft')
    expect(deliv.selectedApp?.version).toBe(2)
    expect(deliv.gates?.lastReplay?.ok).toBe(true)
    expect(deliv.gates?.lastValidate?.ok).toBe(true)
    expect(deliv.linkedConnections).toEqual(['weaver-oa', 'extra-conn'])
    expect(deliv.connections.map(c => c.slug)).toEqual(['weaver-oa'])

    // Bug #14: widgetData calls bridge.sync() automatically when tool wasn't synced yet, and clears appCache on new_version
    h.toolSet.delete('weaver-oa__list_expenses')
    h.bridge.sync.mockImplementationOnce(async () => { h.toolSet.add('weaver-oa__list_expenses') })
    const widgetVal = await h.service.widgetData({ assetId: 88, pane: 'home', widget: 0 })
    expect(h.bridge.sync).toHaveBeenCalled()
    expect(widgetVal).toEqual({ value: { count: 12 } })

    const sub = await h.service.submitApp({ id: 88, version: 2 })
    expect(sub).toEqual({ ok: true })
  })

  it('enforces read-only guardrails via SubagentRuntime namesOf().self, injects per-role SOPs, and enriches list() with Host subagents/tasks', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-guard-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      withSubagentNames: {
        'sub-scout': { self: 'scout' },
        'sub-integrator': { self: 'integrator' },
        'sub-builder': { self: 'app-builder' },
        'sub-qa': { self: 'qa-reviewer' },
      },
      withSubagents: {},
      withTasks: [
        { status: 'completed' },
        { status: 'in_progress' },
      ],
    })

    const project = await h.service.create({ title: '泛微只读护栏测试', mission: 'screen-scout', workspaceId: 'ws-1' })

    const pfn = h.promptFn()!
    expect(pfn({ agent: { id: 'sub-scout' } })).toContain('## 角色：现场勘测工程师')
    expect(pfn({ agent: { id: 'sub-integrator' } })).toContain('## 角色：连接与安全工程师')
    expect(pfn({ agent: { id: 'sub-builder' } })).toContain('## 角色：微应用与插件工程师')
    expect(pfn({ agent: { id: 'sub-qa' } })).toContain('## 角色：交付与治理审核员')

    // Code-level read-only guardrail denies scout & qa-reviewer mutating calls (explicit + sync/review_app + bridge.approval)
    const nextAllowed = vi.fn(async () => 'next-called')
    const scoutDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__ent__ent_connect', arguments: { action: 'create', slug: 'bad' } }, nextAllowed)
    expect(scoutDeny).toMatchObject({ kind: 'deny' })
    const scoutSyncDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__ent__ent_connect', arguments: { action: 'sync', id: 1 } }, nextAllowed)
    expect(scoutSyncDeny).toMatchObject({ kind: 'deny' })
    const scoutReqDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__ent__ent_connections', arguments: { action: 'request_access', slug: 's' } }, nextAllowed)
    expect(scoutReqDeny).toMatchObject({ kind: 'deny' })
    const scoutCuaDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'cua_click', arguments: {} }, nextAllowed)
    expect(scoutCuaDeny).toMatchObject({ kind: 'deny' })
    const qaDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-qa' }, name: 'mcp__ent__ent_hub', arguments: { action: 'submit', id: 88, version: 1 } }, nextAllowed)
    expect(qaDeny).toMatchObject({ kind: 'deny' })
    const qaReviewDeny = await h.service.preExecuteGuard({ agent: { id: 'sub-qa' }, name: 'mcp__ent__ent_hub', arguments: { action: 'review_app', id: 88, version: 1 } }, nextAllowed)
    expect(qaReviewDeny).toMatchObject({ kind: 'deny' })
    expect(nextAllowed).not.toHaveBeenCalled()

    // Non-mutating replay passes for integrator and non-builder sessions bypass guard
    expect(await h.service.preExecuteGuard({ agent: { id: 'sub-integrator' }, name: 'mcp__ent__ent_connect', arguments: { action: 'create', slug: 'ok' } }, nextAllowed)).toBe('next-called')
    expect(nextAllowed).toHaveBeenCalledTimes(1)

    // Bug #18: MCP-mounted browser DevTools triggers capability detection AND enforces scout read-only vs mutating split
    h.toolSet.add('mcp__chrome-devtools__list_network_requests')
    const caps = await h.service.capabilities()
    expect(caps.items.find(i => i.id === 'browser')?.ready).toBe(true)

    const scoutDevtoolsClick = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__chrome-devtools__click', arguments: { uid: 'btn-1' } }, nextAllowed)
    expect(scoutDevtoolsClick).toMatchObject({ kind: 'deny' })
    const scoutDevtoolsFill = await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__chrome-devtools__fill', arguments: { uid: 'in-1', value: 'x' } }, nextAllowed)
    expect(scoutDevtoolsFill).toMatchObject({ kind: 'deny' })
    expect(await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__chrome-devtools__list_network_requests', arguments: {} }, nextAllowed)).toBe('next-called')
    expect(await h.service.preExecuteGuard({ agent: { id: 'sub-scout' }, name: 'mcp__chrome-devtools__take_snapshot', arguments: {} }, nextAllowed)).toBe('next-called')

    // Verify Host list() includes live task counts
    const list = await h.service.list()
    expect(list[0].tasks).toEqual({ total: 2, done: 1, inProgress: 1, pending: 0 })
  })

  it('supports pre-linked upgrade-app projects with 3-track prompts and published app resolution outside only:mine search', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-upgrade-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      withSubagentNames: {
        'up-scout': { self: 'scout' },
        'up-builder': { self: 'app-builder' },
        'up-qa': { self: 'qa-reviewer' },
      },
      bridgeCall: async (name, args) => {
        if (name === 'ent_hub' && args.action === 'search') {
          // Simulate upgrading a published department app not authored by current user
          return { structuredContent: { assets: [] } }
        }
        if (name === 'ent_hub' && args.action === 'detail' && args.id === 88) {
          return {
            structuredContent: {
              id: 88,
              slug: 'weaver-expense',
              title: '部门报销审单台',
              latest_version: 1,
              latest_status: 'published',
              live_version: 1,
              latest_spec: { workbench: { panes: [] } },
            },
          }
        }
        return {}
      },
    })

    const proj = await h.service.create({
      title: '升级：部门报销审单台',
      mission: 'upgrade-app',
      linkedAppId: 88,
      linkedAppSlug: 'weaver-expense',
      workspaceId: 'ws-1',
    })
    expect(proj.mission).toBe('upgrade-app')
    expect(proj.linkedAppId).toBe(88)
    expect(proj.linkedAppSlug).toBe('weaver-expense')

    const pfn = h.promptFn()!
    const leadPrompt = pfn({ agent: { id: proj.id } })
    expect(leadPrompt).toContain('升级 / 改造现有应用')
    expect(leadPrompt).toContain('weaver-expense (id=88)')
    expect(leadPrompt).toContain('new_version')
    expect(pfn({ agent: { id: 'up-builder' } })).toContain('weaver-expense (id=88)')
    expect(pfn({ agent: { id: 'up-qa' } })).toContain('纯应用/插件升级无需该项')

    const deliv = await h.service.deliverables({ sessionId: proj.id })
    expect(deliv.mission).toBe('upgrade-app')
    expect(deliv.selectedApp?.id).toBe(88)
    expect(deliv.selectedApp?.status).toBe('published')
    expect(deliv.apps.map(a => a.slug)).toEqual(['weaver-expense'])
  })

  it('defaults mission to general pure-conversation mode and auto-links inspected app on ent_hub detail', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-autolink-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      bridgeCall: async (name, args) => {
        if (name === 'ent_hub' && args.action === 'detail' && args.id === 99) {
          return {
            structuredContent: {
              id: 99,
              kind: 'app',
              slug: 'travel-desk',
              title: '差旅协同台',
              latest_version: 2,
              latest_status: 'published',
              latest_spec: { workbench: { panes: [] } },
            },
          }
        }
        return { structuredContent: { assets: [] } }
      },
    })

    const proj = await h.service.create({ title: '给差旅台加审批统计卡', workspaceId: 'ws-1' })
    expect(proj.mission).toBe('general')
    const pfn = h.promptFn()!
    expect(pfn({ agent: { id: proj.id } })).toContain('先从用户的自然语言直接判断意图并自动选用技能')

    const onToolResult = h.hooks.get('tools/result')?.[0]!
    // Ignored: non-app detail (skill) must NOT auto-link
    onToolResult(
      { agent: { id: proj.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'detail', id: 500 } },
      { isError: false, value: { id: 500, kind: 'skill', slug: 'some-skill' } },
    )
    expect((await h.service.list())[0].linkedAppId).toBeUndefined()

    // App detail auto-links project cleanly!
    onToolResult(
      { agent: { id: proj.id }, name: 'mcp__ent__ent_hub', arguments: { action: 'detail', id: 99 } },
      { isError: false, value: { id: 99, kind: 'app', slug: 'travel-desk', latest_spec: { workbench: { panes: [] } } } },
    )
    const updated = (await h.service.list())[0]
    expect(updated.linkedAppId).toBe(99)
    expect(updated.linkedAppSlug).toBe('travel-desk')

    const deliv = await h.service.deliverables({ sessionId: proj.id })
    expect(deliv.selectedApp?.slug).toBe('travel-desk')
  })

  it('auto-enables agentTeams on preset switch to cordis, auto-persists artifacts without create(), and prevents cross-session app hijack', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-native-cordis-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const nativeId = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const cleanCordisId = 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const upsertedId = 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const liveAgents = new Map<string, any>([
      [nativeId, { id: nativeId, session: { id: nativeId, header: { agentPreset: 'standard' } } }],
    ])

    let teamEnabledFlag = false
    let appendingSession = false
    const setEnabled = vi.fn(async (_agent: any, enabled: boolean) => {
      if (appendingSession) throw new Error('session append cannot reenter while another append is being published')
      teamEnabledFlag = enabled
    })
    const hooks = new Map<string, ((...args: any[]) => any)[]>()
    const userState = { user_id: 7, username: 'chen-eng', can_connect: true, can_publish_apps: true }
    const ctx = {
      on: (name: string, fn: (...args: any[]) => any) => {
        const list = hooks.get(name) ?? []
        list.push(fn)
        hooks.set(name, list)
      },
      effect: (fn: () => void) => { fn() },
      tools: { definitions: () => [{ name: 'ent_connect' }, { name: 'ent_hub' }] },
      get: (name: string): any => {
        if (name === 'agents') return { get: (id: string) => liveAgents.get(id) }
        if (name === 'agentTeams') {
          return {
            setEnabled,
            isEnabled: () => teamEnabledFlag,
            listTasks: () => [],
          }
        }
        if (name === 'agentPresets') {
          return {
            list: async () => [{ id: 'standard' }, { id: 'cordis' }],
            presetForSession: (session: any) => session?.header?.agentPreset ?? null,
          }
        }
        if (name === 'subagents') {
          return {
            rootOf: (agent: { id: string }) => agent.id === 'sub-builder-1' ? liveAgents.get(nativeId) : agent,
            namesOf: (agent: { id: string }) => agent.id === 'sub-builder-1' ? { self: 'app-builder' } : undefined,
            listDescendants: async () => [],
          }
        }
        return undefined
      },
    }

    const config = normalizeConfig({ base: 'https://neigong.test' })
    const http = {
      scope: async () => ({ key: `tok-1:${config.base}`, token: 'tok-1', base: config.base }),
      fetch: async (url: string) => {
        if (url === '/api/agent/whoami') return Response.json(userState)
        if (url === '/api/agent/connections') return Response.json({ connections: [], requestable: [], requests: [] })
        return Response.json({})
      },
    } as unknown as HttpClient

    const bridge = {
      hasTool: (name: string) => name === 'ent_connect' || name === 'ent_hub',
      isReadOnlyTool: () => false,
      waitInitialSync: async () => {},
      sync: vi.fn(async () => {}),
      callTool: vi.fn(async (_name: string, args: any) => {
        if (args?.action === 'search') {
          return { structuredContent: { assets: [{ id: 88, slug: 'weaver-expense', title: '报销台', status: 'draft' }] } }
        }
        if (args?.action === 'detail' && args?.id === 88) {
          return { structuredContent: { id: 88, kind: 'app', slug: 'weaver-expense', title: '报销台', latest_version: 1, latest_status: 'draft', latest_spec: { workbench: { panes: [] } } } }
        }
        return { content: [{ type: 'text', text: '{}' }] }
      }),
    }

    const service = registerBuilderSessions(ctx, config, http, bridge)

    // Switching blank session preset standard -> cordis enables team mode AFTER yielding synchronous append; switching back disables it cleanly
    const dispatchSelectedSync = async (sid: string, presetId: string) => {
      appendingSession = true
      let pending: Promise<void> | undefined
      try {
        pending = Promise.resolve(hooks.get('agent-preset/selected')?.[0]?.(sid, presetId))
      } finally {
        appendingSession = false
      }
      await pending
    }

    await dispatchSelectedSync(nativeId, 'cordis')
    expect(setEnabled).toHaveBeenCalledWith(liveAgents.get(nativeId), true, undefined)
    expect(teamEnabledFlag).toBe(true)

    await dispatchSelectedSync(nativeId, 'standard')
    expect(setEnabled).toHaveBeenCalledWith(liveAgents.get(nativeId), false)
    expect(teamEnabledFlag).toBe(false)

    // Switch back to cordis for real artifact generation without calling service.create()
    liveAgents.get(nativeId).session.header.agentPreset = 'cordis'
    await dispatchSelectedSync(nativeId, 'cordis')
    expect(teamEnabledFlag).toBe(true)

    // Pure cordis chat has no persisted label until enterprise tools run
    await service.flush(nativeId)
    expect(service.label(nativeId)).toBeNull()

    // Child subagent tool results on native cordis session serialize & persist automatically to root sessionId
    const onToolResult = hooks.get('tools/result')?.[0]!
    onToolResult(
      { agent: { id: nativeId, session: { id: nativeId, header: { agentPreset: 'cordis' } } }, name: 'mcp__ent__ent_connect', arguments: { action: 'replay', slug: 'weaver-oa' } },
      { isError: false, value: { ok: true, slug: 'weaver-oa' } },
    )
    onToolResult(
      { agent: { id: 'sub-builder-1' }, name: 'mcp__ent__ent_hub', arguments: { action: 'create', kind: 'app', slug: 'weaver-expense' } },
      { isError: false, value: { asset: { id: 88, slug: 'weaver-expense' }, status: 'draft' } },
    )
    await service.flush(nativeId)

    const lbl = service.label(nativeId)
    expect(lbl).toMatchObject({
      sessionId: nativeId,
      hasArtifacts: true,
      linkedAppId: 88,
      linkedAppSlug: 'weaver-expense',
    })

    const deliv = await service.deliverables({ sessionId: nativeId })
    expect(deliv.selectedApp?.slug).toBe('weaver-expense')
    expect(deliv.gates?.lastReplay?.ok).toBe(true)

    // Fresh unlinked cordis session must NOT inherit apps[0] (weaver-expense)
    const cleanDeliv = await service.deliverables({ sessionId: cleanCordisId })
    expect(cleanDeliv.selectedApp).toBeUndefined()
    expect(cleanDeliv.apps.map(a => a.slug)).toEqual(['weaver-expense'])

    // Manual link from right pane upserts cleanly for an ad-hoc cordis session; title-only update without record still fails
    await expect(service.update({ sessionId: upsertedId, title: 'missing' })).rejects.toThrow(/找不到/)
    const upserted = await service.update({ sessionId: upsertedId, linkedAppId: 88, linkedAppSlug: 'weaver-expense' })
    expect(upserted.linkedAppId).toBe(88)
    expect(service.label(upsertedId)?.hasArtifacts).toBe(true)
  })

  it('caches whoami with transient resilience, respects manual Team toggles & rapid preset switches, and covers multi-app & qa-reviewer edge cases', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-opt-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    vi.useFakeTimers({ toFake: ['Date'] })

    const hooks = new Map<string, ((...args: any[]) => any)[]>()
    const enabledTeams = new Set<string>()
    const setEnabled = vi.fn(async (agent: any, enabled = true) => {
      if (!agent?.id) return
      if (enabled) enabledTeams.add(agent.id)
      else enabledTeams.delete(agent.id)
    })
    const isEnabled = vi.fn((agent?: any) => Boolean(agent?.id && enabledTeams.has(agent.id)))
    const liveAgents = new Map<string, any>()
    let whoamiCalls = 0
    let whoamiMode: 'ok' | 'network-error' | '503' | '401' = 'ok'
    let token = 'tok-a'
    const user = { user_id: 7, username: 'chen-eng', can_connect: true, can_publish_apps: true }
    let detailCallCount = 0

    const ctx = {
      on: (name: string, fn: (...args: any[]) => any) => {
        const list = hooks.get(name) ?? []
        list.push(fn)
        hooks.set(name, list)
      },
      effect: (fn: () => void) => { fn() },
      tools: { definitions: () => [{ name: 'ent_connect' }, { name: 'ent_hub' }] },
      get: (name: string): any => {
        if (name === 'sessionController') {
          return {
            create: async (input: { sessionId: string; workspaceId: string }) => {
              liveAgents.set(input.sessionId, { id: input.sessionId, session: { id: input.sessionId, header: { agentPreset: 'cordis' } } })
              return input
            },
          }
        }
        if (name === 'agents') return { get: (id: string) => liveAgents.get(id) }
        if (name === 'agentTeams') return { setEnabled, isEnabled, listTasks: () => [] }
        if (name === 'agentPresets') {
          return {
            list: async () => [{ id: 'standard' }, { id: 'cordis' }],
            presetForSession: (session: any) => session?.header?.agentPreset ?? null,
          }
        }
        if (name === 'subagents') {
          return {
            rootOf: (agent: { id: string }) => agent.id === 'sub-qa' ? { id: 'session-cordis-live', session: { id: 'session-cordis-live', header: { agentPreset: 'cordis' } } } : agent,
            namesOf: (agent: { id: string }) => agent.id === 'sub-qa' ? { self: 'qa-reviewer' } : undefined,
            listDescendants: async () => [],
          }
        }
        return undefined
      },
    }

    const config = normalizeConfig({ base: 'https://neigong.test' })
    const http = {
      scope: async () => ({ key: `${token}:${config.base}`, token, base: config.base }),
      fetch: async (url: string) => {
        if (url === '/api/agent/whoami') {
          whoamiCalls += 1
          if (whoamiMode === 'network-error') throw new Error('ECONNRESET')
          if (whoamiMode === '503') return new Response('unavailable', { status: 503 })
          if (whoamiMode === '401') return new Response('unauthorized', { status: 401 })
          return Response.json(user)
        }
        return Response.json({ connections: [], requestable: [], requests: [] })
      },
    } as unknown as HttpClient

    const bridge = {
      hasTool: (name: string) => name === 'ent_connect' || name === 'ent_hub',
      isReadOnlyTool: () => false,
      waitInitialSync: async () => {},
      sync: vi.fn(async () => {}),
      callTool: vi.fn(async (_name: string, args: any) => {
        if (args?.action === 'search') {
          return {
            structuredContent: {
              assets: [
                { id: 99, slug: 'app-a', title: 'App A', status: 'draft' },
                { id: 100, slug: 'app-b', title: 'App B', status: 'draft' },
              ],
            },
          }
        }
        if (args?.action === 'detail') {
          detailCallCount += 1
          return {
            structuredContent: {
              id: args.id,
              kind: 'app',
              slug: args.id === 100 ? 'app-b' : 'app-a',
              title: args.id === 100 ? 'App B' : 'App A',
              latest_version: 1,
              latest_status: 'draft',
              latest_spec: { workbench: { panes: [{ id: 'home', type: 'panel', widgets: [] }] } },
            },
          }
        }
        return { structuredContent: { ok: true } }
      }),
    }

    try {
      const service = registerBuilderSessions(ctx, config, http, bridge)
      const proj = await service.create({ title: '测试会话', workspaceId: 'ws-1' })
      expect(whoamiCalls).toBe(1)

      // 1. Repeated filter-visible & pre-step within 30s TTL reuse cached whoami (1 HTTP call total)
      const hidden1 = new Set<string>()
      await hooks.get('api-session/filter-visible')?.[0]?.([proj.id], hidden1)
      expect([...hidden1]).toEqual([])
      await hooks.get('agent/pre-step')?.[0]?.({ agent: liveAgents.get(proj.id) }, async () => 'ok')
      expect(whoamiCalls).toBe(1)

      // 2. After TTL expires, transient network/503 error retains stale identity for filter-visible & pre-step
      vi.advanceTimersByTime(31_000)
      whoamiMode = 'network-error'
      const hiddenNet = new Set<string>()
      await hooks.get('api-session/filter-visible')?.[0]?.([proj.id], hiddenNet)
      expect([...hiddenNet]).toEqual([])
      expect(await hooks.get('agent/pre-step')?.[0]?.({ agent: liveAgents.get(proj.id) }, async () => 'ok')).toBe('ok')

      whoamiMode = '503'
      const hidden503 = new Set<string>()
      await hooks.get('api-session/filter-visible')?.[0]?.([proj.id], hidden503)
      expect([...hidden503]).toEqual([])

      // Explicit HTTP 401 invalidates cache immediately and hides/blocks session
      whoamiMode = '401'
      const hidden401 = new Set<string>()
      await hooks.get('api-session/filter-visible')?.[0]?.([proj.id], hidden401)
      expect([...hidden401]).toEqual([proj.id])
      await expect(hooks.get('agent/pre-step')?.[0]?.({ agent: liveAgents.get(proj.id) }, async () => 'ok')).rejects.toThrow(/401/)

      // Switching token invalidates cache cleanly
      whoamiMode = 'ok'
      token = 'tok-b'
      user.user_id = 8
      const hiddenSwitch = new Set<string>()
      await hooks.get('api-session/filter-visible')?.[0]?.([proj.id], hiddenSwitch)
      expect([...hiddenSwitch]).toEqual([proj.id])
      token = 'tok-a'
      user.user_id = 7

      // 3. Respect manual Team toggle off on subsequent pre-step turns
      setEnabled.mockClear()
      const cordisLeadId = 'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd'
      const cordisLead = { id: cordisLeadId, session: { id: cordisLeadId, header: { agentPreset: 'cordis' } } }
      liveAgents.set(cordisLeadId, cordisLead)
      await hooks.get('agent/pre-step')?.[0]?.({ agent: cordisLead }, async () => 'ok')
      expect(setEnabled).toHaveBeenCalledTimes(1)
      enabledTeams.delete(cordisLeadId) // user manually toggles Team OFF
      await hooks.get('agent/pre-step')?.[0]?.({ agent: cordisLead }, async () => 'ok')
      expect(setEnabled).toHaveBeenCalledTimes(1) // NOT forced back on

      // Rapid cordis -> standard preset selection before microtask settles leaves Team disabled
      const rapidId = 'session-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
      liveAgents.set(rapidId, { id: rapidId, session: { id: rapidId, header: { agentPreset: 'standard' } } })
      setEnabled.mockClear()
      const p1 = hooks.get('agent-preset/selected')?.[0]?.(rapidId, 'cordis')
      const p2 = hooks.get('agent-preset/selected')?.[0]?.(rapidId, 'standard')
      await Promise.all([p1, p2])
      expect(enabledTeams.has(rapidId)).toBe(false)
      expect(setEnabled).not.toHaveBeenCalledWith(expect.anything(), true, expect.anything())

      // session/disposed cleans up tracking
      hooks.get('session/disposed')?.[0]?.({ id: cordisLeadId })

      // 4. Multi-app inspection updates linkedAppId from 99 -> 100
      const onToolResult = hooks.get('tools/result')?.[0]!
      onToolResult(
        { agent: liveAgents.get(proj.id), name: 'mcp__ent__ent_hub', arguments: { action: 'detail', id: 99 } },
        { isError: false, value: { id: 99, kind: 'app', slug: 'app-a', latest_spec: { workbench: { panes: [] } } } },
      )
      await service.flush(proj.id)
      expect(service.label(proj.id)?.linkedAppId).toBe(99)

      onToolResult(
        { agent: liveAgents.get(proj.id), name: 'mcp__ent__ent_hub', arguments: { action: 'detail', id: 100 } },
        { isError: false, value: { id: 100, kind: 'app', slug: 'app-b', latest_spec: { workbench: { panes: [] } } } },
      )
      await service.flush(proj.id)
      expect(service.label(proj.id)?.linkedAppId).toBe(100)
      expect(service.label(proj.id)?.linkedAppSlug).toBe('app-b')

      // 5. qa-reviewer is denied on MUTATING_DESKTOP_TOOL
      const nextAllow = vi.fn(async () => 'allowed')
      const qaDeny = await service.preExecuteGuard(
        { agent: { id: 'sub-qa' }, name: 'cua_click', arguments: {} },
        nextAllow,
      )
      expect(qaDeny).toMatchObject({ kind: 'deny' })
      expect(nextAllow).not.toHaveBeenCalled()

      // 6. submitApp invalidates appCache
      await service.widgetData({ assetId: 100, pane: 'home', widget: 0 })
      expect(detailCallCount).toBe(1)
      await service.widgetData({ assetId: 100, pane: 'home', widget: 0 })
      expect(detailCallCount).toBe(1) // served from cache
      const subRes = await service.submitApp({ id: 100, version: 1 })
      expect(subRes.ok).toBe(true)
      await service.widgetData({ assetId: 100, pane: 'home', widget: 0 })
      expect(detailCallCount).toBe(2) // cache invalidated after submitApp
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces creative.use on project creation, cordis pre-step, and desktop probe tools, and refreshes immediately on cache invalidation', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-builder-feat-gate-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)

    const h = createHarness({
      user: {
        user_id: 42,
        username: 'gated-emp',
        can_connect: false,
        can_publish_apps: false,
        can_creative: false,
      } as any,
      tools: ['cua_screenshot', 'legacy_probe_sanitize_har', 'read_file'],
    })

    // 1. creative.use=false blocks create(), capabilities(), and agent/pre-step on native cordis session
    const capsBefore = await h.service.capabilities()
    expect(capsBefore.creativeAllowed).toBe(false)
    expect(capsBefore.items.find(i => i.id === 'team_gateway')?.ready).toBe(false)

    await expect(
      h.service.create({ title: '未授权创造项目', mission: 'build-app', workspaceId: 'ws-1' }),
    ).rejects.toThrow(/尚未开通.*创造模式/)

    const cordisAgent = { id: 'session-11111111-1111-1111-1111-111111111111', session: { header: { agentPreset: 'cordis' } } }
    await expect(
      h.hooks.get('agent/pre-step')?.[0]?.({ agent: cordisAgent }, async () => 'ok'),
    ).rejects.toThrow(/尚未开通.*创造模式/)

    // 2. creative.use=false also blocks cua_* and legacy_probe_* sub-capability tools in preExecuteGuard while allowing normal tools
    const nextMock = vi.fn(async () => 'allowed')
    const cuaBlocked = await h.service.preExecuteGuard(
      { agent: { id: 'normal-session' }, name: 'cua_screenshot', arguments: {} },
      nextMock,
    )
    expect(cuaBlocked).toMatchObject({ kind: 'deny' })
    const probeBlocked = await h.service.preExecuteGuard(
      { agent: { id: 'normal-session' }, name: 'legacy_probe_sanitize_har', arguments: {} },
      nextMock,
    )
    expect(probeBlocked).toMatchObject({ kind: 'deny' })
    expect(nextMock).not.toHaveBeenCalled()

    const normalAllowed = await h.service.preExecuteGuard(
      { agent: { id: 'normal-session' }, name: 'read_file', arguments: {} },
      nextMock,
    )
    expect(normalAllowed).toBe('allowed')
    expect(nextMock).toHaveBeenCalledTimes(1)

    // 3. Grant creative.use + invalidateWhoamiCache unlocks everything immediately
    ;(h.userState as any).can_creative = true
    h.service.invalidateWhoamiCache()

    const proj = await h.service.create({ title: '已开通创造项目', mission: 'build-app', workspaceId: 'ws-1' })
    expect(proj.title).toBe('已开通创造项目')
    await expect(
      h.hooks.get('agent/pre-step')?.[0]?.({ agent: cordisAgent }, async () => 'ok'),
    ).resolves.toBe('ok')
    const probeNowAllowed = await h.service.preExecuteGuard(
      { agent: { id: 'normal-session' }, name: 'legacy_probe_sanitize_har', arguments: {} },
      nextMock,
    )
    expect(probeNowAllowed).toBe('allowed')
  })
})
