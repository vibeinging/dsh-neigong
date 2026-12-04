/**
 * `/probe` 命令行解析与执行器（面向键盘党与无头/CLI 会话，与 UI 胶囊共享同一门禁状态）。
 */
import { randomUUID } from 'node:crypto'
import { normalizeProfile, PROBE_PROFILES } from './profiles.js'

export const COMMAND_NAME = 'probe'

export function createUserFollowupMessage(text, mint = randomUUID) {
  return Object.freeze({
    id: mint(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

/**
 * 解析 `/probe` 后面的用户输入。
 * 支持：
 * - `/probe` -> 开启默认档位（web）
 * - `/probe on [web|desktop|all]` -> 开启指定档位
 * - `/probe web|desktop|all` -> 开启指定档位
 * - `/probe off` -> 关闭当前会话勘测
 * - `/probe status` -> 查看本会话状态与工具字节开销
 * - `/probe doctor` -> 运行本机环境体检
 * - `/probe <直接提问>` -> 开启默认档位并同步把问题投递给模型
 */
export function parseProbeInput(rawInput) {
  const raw = String(rawInput ?? '').trim()
  if (raw === '') return { action: 'on', profile: undefined, request: '' }

  const parts = raw.split(/\s+/)
  const first = parts[0].toLowerCase()
  const rest = raw.slice(parts[0].length).trim()

  if (first === 'off' || first === 'close' || first === 'disable') {
    return { action: 'off', profile: 'off', request: '' }
  }
  if (first === 'status' || first === 'info') {
    return { action: 'status', profile: undefined, request: '' }
  }
  if (first === 'doctor' || first === 'check') {
    return { action: 'doctor', profile: undefined, request: '' }
  }
  if (first === 'on' || first === 'enable' || first === 'mode') {
    if (parts.length === 1) return { action: 'on', profile: undefined, request: '' }
    const maybeProfile = normalizeProfile(parts[1])
    if (maybeProfile) {
      const trailing = parts.slice(2).join(' ').trim()
      return { action: 'on', profile: maybeProfile, request: trailing }
    }
    // `/probe on 帮我分析这个 har` -> 视为带请求开启默认档位
    return { action: 'on', profile: undefined, request: rest }
  }

  const directProfile = normalizeProfile(first)
  if (directProfile) {
    return { action: 'on', profile: directProfile, request: rest }
  }

  return { action: 'on', profile: undefined, request: raw }
}

function formatKb(bytes) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export function formatStatusText(metrics, daemonSnap) {
  const lines = []
  if (metrics.profile === 'off') {
    lines.push('老系统勘测：当前会话已关闭（0 工具注入、0 上下文占用）。')
    lines.push('用法：/probe on [web|desktop|all] 开启，或直接输入 `/probe 帮我分析 ./oa.har`；也可使用 `/probe:` 唤起向导。')
  } else {
    const label = PROBE_PROFILES[metrics.profile]?.label ?? metrics.profile
    lines.push(`老系统勘测：已开启【${label}】— 当前会话可见 ${metrics.visibleCount} 个工具（约 ${formatKb(metrics.visibleBytes)}），已屏蔽 ${metrics.hiddenCount} 个非当前模式工具。`)
    lines.push(`后端进程：${daemonSnap.stage}${daemonSnap.reaVersion ? `（REA ${daemonSnap.reaVersion}）` : ''}，进程级安全族：${daemonSnap.families.join(', ')}`)
    lines.push('切换模式：/probe web | /probe desktop | /probe all；用完输入 /probe off 立即释放上下文。')
  }
  return lines.join('\n')
}

export function formatDoctorText(report) {
  const lines = [
    `老系统勘测环境体检：${report.ok ? '✅ 就绪' : '❌ 存在阻塞项'}`,
    `- REA 依赖包：${report.rea.installed ? `已安装 v${report.rea.version}（要求 Node ${report.rea.nodeRange}）` : `缺失（${report.rea.error}）`}`,
    `- Node 运行时：${report.node.ok ? `${report.node.version}（${report.node.path}${report.node.electronRunAsNode ? '，Electron Node 模式' : ''}）` : report.node.error}`,
    `- 进程级安全工具族（已允许）：${report.security.processFamilies.join(', ')}`,
    `- 进程级高危工具族（已隔离）：${report.security.blockedFamilies.join(', ')}`,
    `- 目录白名单：${report.security.cwdAllow.length > 0 ? report.security.cwdAllow.join('、') : '未限制'}`,
    `- 守护进程状态：${report.daemon.running ? `运行中（活跃会话 ${report.daemon.activeSessions}，工具数 ${report.daemon.toolCount}）` : '未启动（空闲零内存）'}`,
  ]
  return lines.join('\n')
}
