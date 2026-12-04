import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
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
