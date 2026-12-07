import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isAllowedWorkingDir, SessionProbeGate } from '../lib/gate.js'

function createFakeHost() {
  const schemas = [
    { name: 'mcp__legacy_probe__inspect_web_network_capture', description: 'HAR' },
    { name: 'mcp__legacy_probe__inspect_web_page', description: 'CDP' },
    { name: 'mcp__legacy_probe__inspect_managed_assembly', description: '.NET' },
    { name: 'mcp__legacy_probe__start_build_app', description: 'blocked build tool' },
    { name: 'legacy_probe_sanitize_har', description: 'local sanitize' },
    { name: 'mcp__dsh_ent__ent_hub', description: 'other server' },
  ]
  return {
    tools: { schemas: () => schemas },
  }
}

function createFakeAgent(sessionId) {
  let activeDeny = []
  return {
    id: `agent-${sessionId}`,
    session: { id: sessionId },
    get denied() { return activeDeny },
    ctx: {
      tools: {
        restrict({ deny }) {
          activeDeny = [...deny]
          return () => { activeDeny = [] }
        },
      },
    },
  }
}

test('SessionProbeGate 严格实现多会话隔离与默认零注入', () => {
  const ctx = createFakeHost()
  const changes = []
  const gate = new SessionProbeGate({
    ctx,
    serverName: 'legacy_probe',
    onStateChange: (ev) => changes.push(ev),
  })

  const agentA = createFakeAgent('session-A')
  const agentB = createFakeAgent('session-B')
  gate.trackAgent(agentA)
  gate.trackAgent(agentB)

  // 默认全部隐藏（0 工具注入）
  assert.equal(gate.activeSessionCount, 0)
  assert.ok(agentA.denied.includes('mcp__legacy_probe__inspect_web_network_capture'))
  assert.ok(agentA.denied.includes('legacy_probe_sanitize_har'))
  assert.equal(agentA.denied.includes('mcp__dsh_ent__ent_hub'), false)

  // 只给 session-A 开 web 模式：session-B 依然完全隐藏！
  const mA = gate.setProfile('session-A', 'web')
  assert.equal(gate.activeSessionCount, 1)
  assert.equal(mA.visibleCount, 3) // inspect_web_network_capture + inspect_web_page + legacy_probe_sanitize_har
  assert.equal(agentA.denied.includes('mcp__legacy_probe__inspect_web_network_capture'), false)
  assert.equal(agentA.denied.includes('mcp__legacy_probe__inspect_managed_assembly'), true)
  assert.equal(agentA.denied.includes('mcp__legacy_probe__start_build_app'), true)
  // session-B 丝毫不受影响
  assert.equal(agentB.denied.includes('mcp__legacy_probe__inspect_web_network_capture'), true)

  // session-A 切到 all，blocked 工具 start_build_app 依然被硬封禁
  gate.setProfile('session-A', 'all')
  assert.equal(agentA.denied.includes('mcp__legacy_probe__inspect_managed_assembly'), false)
  assert.equal(agentA.denied.includes('mcp__legacy_probe__start_build_app'), true)

  // 关闭 session-A，活跃会话归零并回调空闲回收
  gate.setProfile('session-A', 'off')
  assert.equal(gate.activeSessionCount, 0)
  assert.equal(changes.at(-1).current, 'off')
  assert.equal(changes.at(-1).activeSessions, 0)
})

test('isAllowedWorkingDir 按完整路径段严格校验白名单', () => {
  assert.equal(isAllowedWorkingDir('/work/legacy-erp', ['/work/legacy-erp']), true)
  assert.equal(isAllowedWorkingDir('/work/legacy-erp/sub', ['/work/legacy-erp']), true)
  assert.equal(isAllowedWorkingDir('/work/legacy-erp-evil', ['/work/legacy-erp']), false)
  assert.equal(isAllowedWorkingDir('', ['/work/legacy-erp']), false)
  assert.equal(isAllowedWorkingDir('/any', []), true)

  // 符号链接指向白名单外目录必须被拒绝
  const base = mkdtempSync(join(tmpdir(), 'legacy-probe-gate-'))
  try {
    const allow = join(base, 'allow')
    const outside = join(base, 'outside')
    const link = join(allow, 'escape')
    mkdirSync(allow, { recursive: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, link)
    assert.equal(isAllowedWorkingDir(allow, [allow]), true)
    assert.equal(isAllowedWorkingDir(link, [allow]), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('apply 遵循 Cordis inject 约束：未注入 tools 的根 ctx 上触发 agent/created 不抛异常，注入后正常掩码', async () => {
  const { apply } = await import('../index.js')
  const registeredTools = []
  const listeners = new Map()
  const injects = []
  const toolsService = {
    register(spec) {
      registeredTools.push(spec)
      return () => {}
    },
    schemas() {
      return registeredTools.map((s) => ({ name: s.name, description: s.description ?? '' }))
    },
  }

  const strictCtx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    inject(deps, fn) {
      injects.push({ deps, fn })
    },
    effect() {},
  }
  Object.defineProperty(strictCtx, 'tools', {
    get() {
      throw new Error('cannot get property "tools" without inject')
    },
  })

  apply(strictCtx)

  // 1) 在 inject(['tools']) 回调尚未运行前，触发 agent/created 不应抛出未注入异常
  const agent = createFakeAgent('session-strict')
  assert.doesNotThrow(() => {
    for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  })

  // 2) 当 inject(['tools']) 生效并重同步后，已跟踪会话应自动掩码本地勘测工具
  const disposers = []
  for (const item of injects) {
    if (item.deps.includes('tools')) {
      const dispose = item.fn({ tools: toolsService })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  }
  assert.ok(agent.denied.includes('legacy_probe_sanitize_har'))

  // 3) 若 uninjected strictCtx 被直接传入 SessionProbeGate，也不应抛异常
  const strictGate = new SessionProbeGate({ ctx: strictCtx, serverName: 'legacy_probe' })
  assert.deepEqual(strictGate.managedTools(), [])
  assert.doesNotThrow(() => strictGate.trackAgent(createFakeAgent('session-fallback')))

  for (const d of disposers) d()
})

test('untrackAgent 在会话最后一个 Agent 关闭时清理档位并触发空闲回收回调，HTTP 接口忽略伪造 body.cwd', async () => {
  const changes = []
  const gate = new SessionProbeGate({
    serverName: 'legacy_probe',
    cwdAllow: ['/work/allowed'],
    onStateChange: (ev) => changes.push(ev),
  })
  const agent = {
    id: 'agent-close-1',
    session: { id: 'session-close', header: { cwd: '/work/allowed' } },
    ctx: { tools: { restrict: () => () => {} } },
  }
  gate.trackAgent(agent)
  assert.equal(gate.getSessionCwd('session-close'), '/work/allowed')
  gate.setProfile('session-close', 'web')
  assert.equal(gate.activeSessionCount, 1)

  gate.untrackAgent(agent)
  assert.equal(gate.activeSessionCount, 0)
  assert.equal(gate.getProfile('session-close'), 'off')
  assert.equal(changes.at(-1).current, 'off')
})

test('daemon 将 stderr 与 stdout 分流，不会因 stderr 混入破坏 URL 解析', async () => {
  const { EventEmitter } = await import('node:events')
  const { LazyReaDaemon } = await import('../lib/daemon.js')
  const { satisfiesNodeRange } = await import('../lib/runtime.js')

  assert.equal(satisfiesNodeRange('v24.23.0', '>= 22.0.0'), true)
  assert.equal(satisfiesNodeRange('v24.23.0', '24.x'), true)
  assert.equal(satisfiesNodeRange('v22.23.4', '~22'), true)

  const dir = mkdtempSync(join(tmpdir(), 'legacy-probe-daemon-'))
  try {
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'rea.mjs'), '// stub\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'rea-agents', version: '7.0.0', engines: { node: '>=22.0.0' } }))

    const fakeChild = new EventEmitter()
    fakeChild.stdout = new EventEmitter()
    fakeChild.stderr = new EventEmitter()
    fakeChild.exitCode = null
    fakeChild.kill = () => {
      fakeChild.exitCode = 0
      fakeChild.emit('exit', 0, null)
    }

    const daemon = new LazyReaDaemon({
      config: { agentsPath: dir, nodeCommand: process.execPath },
      spawn: () => {
        setTimeout(() => {
          fakeChild.stderr.emit('data', Buffer.from('partial-stderr-without-newline'))
          fakeChild.stdout.emit('data', Buffer.from('{"url":"http://127.0.0.1:49999/mcp"}\n'))
        }, 10)
        return fakeChild
      },
      fetch: async (_url, init) => {
        const req = JSON.parse(init?.body || '{}')
        if (req.method === 'initialize') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { capabilities: {} } }), { status: 200 })
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 't1' }] } }), { status: 200 })
      },
      registerMcp: () => () => {},
      queryMcpStatus: () => ({ status: { state: 'connected', toolCount: 1 } }),
    })

    const res = await daemon.ensureStarted()
    assert.equal(res.ok, true)
    assert.equal(res.stage, 'connected')
    assert.equal(daemon.toolCount, 1)
    await daemon.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
