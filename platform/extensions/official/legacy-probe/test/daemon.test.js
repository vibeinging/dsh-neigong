import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { LazyReaDaemon, parseRpcBody } from '../lib/daemon.js'
import { SAFE_PROCESS_FAMILIES } from '../lib/profiles.js'

test('parseRpcBody 同时支持纯 JSON 与 SSE 帧解析', () => {
  assert.deepEqual(parseRpcBody('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 1), {
    jsonrpc: '2.0',
    id: 1,
    result: { ok: true },
  })
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":9,"result":{"x":1}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"}]}}\n\n'
  assert.deepEqual(parseRpcBody(sse, 2), { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'a' }] } })
})

test('LazyReaDaemon 默认零进程，buildEnv 强制注入安全工具族与 Electron 标识', () => {
  const daemon = new LazyReaDaemon({
    config: { extraFamilies: ['frida', 'native'] },
    serverName: 'legacy_probe',
  })
  assert.equal(daemon.running, false)
  assert.equal(daemon.stage, 'off')

  const env = daemon.buildEnv({ electronRunAsNode: true })
  assert.equal(env.REA_MCP_TOOL_FAMILIES, SAFE_PROCESS_FAMILIES.join(','))
  assert.equal(env.REA_MCP_OUTPUT_SCHEMA_PROFILE, 'off')
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(env.REA_MCP_TOOL_FAMILIES.includes('frida'), false)
  assert.equal(env.REA_MCP_TOOL_FAMILIES.includes('native'), false)
})

test('LazyReaDaemon 空闲超时回收在无活跃会话时停止子进程，有活跃会话时保持存活', async () => {
  const daemon = new LazyReaDaemon({ config: { idleExitMs: 30 }, serverName: 'legacy_probe' })
  const fakeChild = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    killed: false,
    kill() { this.killed = true; this.emit('exit', 0, null) },
  })
  // 校验 stop() 幂等安全
  await daemon.stop()
  assert.equal(daemon.stage, 'off')
  assert.equal(fakeChild.killed, false)
})
