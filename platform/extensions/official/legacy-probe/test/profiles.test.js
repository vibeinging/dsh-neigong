import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BLOCKED_PROCESS_FAMILIES,
  classifyToolName,
  isToolAllowedInProfile,
  normalizeProfile,
  resolveProcessFamilies,
  SAFE_PROCESS_FAMILIES,
} from '../lib/profiles.js'

test('SAFE_PROCESS_FAMILIES 与 BLOCKED_PROCESS_FAMILIES 严格互斥且隔离高敏族', () => {
  const safe = new Set(SAFE_PROCESS_FAMILIES)
  for (const blocked of BLOCKED_PROCESS_FAMILIES) {
    assert.equal(safe.has(blocked), false, `${blocked} 不应出现在默认安全工具族中`)
  }
  for (const highRisk of ['frida', 'native', 'adb', 'firmware', 'pcap']) {
    assert.ok(BLOCKED_PROCESS_FAMILIES.includes(highRisk))
  }
})

test('resolveProcessFamilies 默认拒绝 extraFamilies，仅在 allowUnsafeFamilies=true 时放行', () => {
  assert.deepEqual(resolveProcessFamilies({ extraFamilies: ['native', 'frida'] }), SAFE_PROCESS_FAMILIES)
  const widened = resolveProcessFamilies({ allowUnsafeFamilies: true, extraFamilies: ['native'] })
  assert.ok(widened.includes('native'))
  assert.ok(widened.includes('browser'))
})

test('classifyToolName 正确归类并硬封禁 desktopBuild 与高敏工具', () => {
  assert.equal(classifyToolName('inspect_web_network_capture'), 'web')
  assert.equal(classifyToolName('inspect_web_page'), 'web')
  assert.equal(classifyToolName('environment_build'), 'web')
  assert.equal(classifyToolName('analyze_javascript_application'), 'desktop')
  assert.equal(classifyToolName('inspect_electron_fuses'), 'desktop')
  assert.equal(classifyToolName('inspect_managed_assembly'), 'managed')
  assert.equal(classifyToolName('session_status'), 'session')
  // 必须硬封禁（含大小写变体与 ghidra）
  assert.equal(classifyToolName('start_build_app'), 'blocked')
  assert.equal(classifyToolName('START_BUILD_electron'), 'blocked')
  assert.equal(classifyToolName('export_build_artifact'), 'blocked')
  assert.equal(classifyToolName('attach_frida_session'), 'blocked')
  assert.equal(classifyToolName('FRIDA_attach'), 'blocked')
  assert.equal(classifyToolName('adb_pull_apk'), 'blocked')
  assert.equal(classifyToolName('ADB_SHELL'), 'blocked')
  assert.equal(classifyToolName('ghidra_decompile'), 'blocked')
  assert.equal(classifyToolName('GHIDRA_scan'), 'blocked')
  assert.equal(classifyToolName('MitmProxy_start'), 'blocked')
  assert.equal(classifyToolName('r2_disasm'), 'blocked')
  assert.equal(classifyToolName('objdump_bin'), 'blocked')
  assert.equal(classifyToolName('IDA_pro'), 'blocked')
})

test('isToolAllowedInProfile 按会话档位精确过滤', () => {
  const srv = 'legacy_probe'
  assert.equal(isToolAllowedInProfile('mcp__legacy_probe__inspect_web_network_capture', srv, 'off'), false)
  assert.equal(isToolAllowedInProfile('legacy_probe_sanitize_har', srv, 'off'), false)
  assert.equal(isToolAllowedInProfile('mcp__legacy_probe__inspect_web_network_capture', srv, 'web'), true)
  assert.equal(isToolAllowedInProfile('legacy_probe_sanitize_har', srv, 'web'), true)
  assert.equal(isToolAllowedInProfile('mcp__legacy_probe__inspect_managed_assembly', srv, 'web'), false)
  assert.equal(isToolAllowedInProfile('mcp__legacy_probe__inspect_managed_assembly', srv, 'desktop'), true)
  assert.equal(isToolAllowedInProfile('mcp__legacy_probe__start_build_app', srv, 'all'), false)
  // 非本插件工具不受影响
  assert.equal(isToolAllowedInProfile('mcp__dsh_ent__ent_hub', srv, 'off'), true)
})

test('normalizeProfile 支持常见别名', () => {
  assert.equal(normalizeProfile('WEB'), 'web')
  assert.equal(normalizeProfile('har'), 'web')
  assert.equal(normalizeProfile('c/s'), 'desktop')
  assert.equal(normalizeProfile('electron'), 'desktop')
  assert.equal(normalizeProfile('all-safe'), 'all')
  assert.equal(normalizeProfile('unknown'), undefined)
})
