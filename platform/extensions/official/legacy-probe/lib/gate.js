/**
 * 真·按会话（per-session / per-agent）工具门禁与目录白名单校验。
 *
 * - 每个会话独立持有档位（off | web | desktop | all），默认 off。
 * - 当会话处于 off 时，所有本插件工具（含 mcp__<server>__* 与本地辅助工具）
 *   均通过 agent.ctx.tools.restrict({ deny }) 完全隐藏，对日常对话零上下文占用。
 * - 当会话切换到 web/desktop/all 时，只暴露该档位允许的安全工具；
 *   其他未开启勘测的会话不受影响。
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, normalize, sep } from 'node:path'
import { isToolAllowedInProfile, LOCAL_TOOL_NAMES, normalizeProfile, PROBE_PROFILES } from './profiles.js'

function agentSessionId(agent) {
  return String(agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? 'default')
}

export function normalizeDirPath(p) {
  const n = normalize(String(p ?? ''))
  return n.endsWith(sep) && n.length > 1 ? n.slice(0, -1) : n
}

function resolveRealDirPath(p) {
  const norm = normalizeDirPath(p)
  if (!norm) return ''
  try {
    return normalizeDirPath(realpathSync(norm))
  } catch {
    return norm
  }
}

/** 按真实物理路径段判断会话工作目录是否落入白名单（防前缀匹配与符号链接逃逸）。 */
export function isAllowedWorkingDir(cwd, allowList) {
  if (!Array.isArray(allowList) || allowList.length === 0) return true
  if (typeof cwd !== 'string' || cwd.trim() === '' || !isAbsolute(cwd)) return false
  const target = resolveRealDirPath(cwd)
  return allowList.some((raw) => {
    const allowed = resolveRealDirPath(raw)
    if (!allowed) return false
    return target === allowed || target.startsWith(allowed + sep)
  })
}

export class SessionProbeGate {
  #ctx
  #tools = null
  #serverName
  #log
  #onStateChange
  #cwdAllow

  /** sessionId -> 'off' | 'web' | 'desktop' | 'all' */
  #sessionProfiles = new Map()
  /** sessionId -> cwd string */
  #sessionCwds = new Map()
  /** agent -> sessionId */
  #agents = new Map()
  /** agent -> dispose function returned by agent.ctx.tools.restrict */
  #masks = new Map()
  /** 防重入标记：tools.restrict 会触发 tools/change 事件 */
  #masking = 0

  constructor(options) {
    this.#ctx = options.ctx ?? null
    this.#tools = options.tools ?? null
    this.#serverName = options.serverName ?? 'legacy_probe'
    this.#log = options.log ?? console
    this.#onStateChange = options.onStateChange
    this.#cwdAllow = Array.isArray(options.cwdAllow) ? options.cwdAllow : []
  }

  /** 由 Cordis `ctx.inject(['tools'], ...)` 注入或清空工具注册表引用。 */
  setTools(tools) {
    this.#tools = tools ?? null
  }

  get serverName() { return this.#serverName }
  get prefix() { return `mcp__${this.#serverName}__` }

  /** 当前已开启勘测（profile !== 'off'）的会话数。 */
  get activeSessionCount() {
    let count = 0
    for (const profile of this.#sessionProfiles.values()) {
      if (profile && profile !== 'off') count += 1
    }
    return count
  }

  getProfile(sessionId) {
    return this.#sessionProfiles.get(String(sessionId)) ?? 'off'
  }

  getSessionCwd(sessionId) {
    return this.#sessionCwds.get(String(sessionId))
  }

  /** 注册一个存活的 Agent 实例并按其所属 sessionId 安装初始掩码。 */
  trackAgent(agent) {
    if (!agent) return
    const sid = agentSessionId(agent)
    this.#agents.set(agent, sid)
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd.trim() !== '') {
      this.#sessionCwds.set(sid, cwd.trim())
    }
    if (!this.#sessionProfiles.has(sid)) {
      this.#sessionProfiles.set(sid, 'off')
    }
    this.applyMask(agent)
  }

  /** Agent 销毁时释放引用与掩码；该会话已无存活 Agent 时清理档位并触发状态回调。 */
  untrackAgent(agent) {
    if (!agent) return
    const sid = this.#agents.get(agent)
    this.#disposeMask(agent)
    this.#agents.delete(agent)
    if (!sid) return
    const stillTracked = [...this.#agents.values()].some((s) => s === sid)
    if (stillTracked) return
    const prev = this.getProfile(sid)
    this.#sessionProfiles.delete(sid)
    this.#sessionCwds.delete(sid)
    if (prev !== 'off' && typeof this.#onStateChange === 'function') {
      this.#onStateChange({ sessionId: sid, previous: prev, current: 'off', activeSessions: this.activeSessionCount })
    }
  }

  /** 枚举全局所有归属本插件管理的工具名（含 MCP 工具与本地辅助工具）。 */
  managedTools() {
    let schemas = []
    if (typeof this.#tools?.schemas === 'function') {
      schemas = [...this.#tools.schemas()]
    } else if (this.#tools == null && this.#ctx != null) {
      try {
        if (typeof this.#ctx.tools?.schemas === 'function') {
          schemas = [...this.#ctx.tools.schemas()]
        }
      } catch {
        return []
      }
    }
    return schemas.filter((s) => s.name.startsWith(this.prefix) || LOCAL_TOOL_NAMES.includes(s.name))
  }

  /** 统计指定会话当前可见工具数和估算 Schema 字节数。 */
  measureSession(sessionId) {
    const profile = this.getProfile(sessionId)
    const all = this.managedTools()
    let visibleCount = 0
    let visibleBytes = 0
    let hiddenCount = 0
    for (const schema of all) {
      if (isToolAllowedInProfile(schema.name, this.#serverName, profile)) {
        visibleCount += 1
        visibleBytes += Buffer.byteLength(JSON.stringify(schema), 'utf8')
      } else {
        hiddenCount += 1
      }
    }
    return {
      sessionId: String(sessionId),
      profile,
      profileInfo: PROBE_PROFILES[profile] ?? null,
      visibleCount,
      hiddenCount,
      totalManaged: all.length,
      visibleBytes,
    }
  }

  /** 校验工作目录是否允许开启勘测。 */
  checkWorkingDir(cwd) {
    if (this.#cwdAllow.length === 0) return { allowed: true }
    if (isAllowedWorkingDir(cwd, this.#cwdAllow)) return { allowed: true }
    return {
      allowed: false,
      reason: `当前工作目录（${cwd || '未知'}）不在管理员配置的勘测目录白名单内：${this.#cwdAllow.join('、')}`,
    }
  }

  /**
   * 切换指定会话的勘测档位（'off' | 'web' | 'desktop' | 'all'）。
   * 会即时刷新该会话下所有存活 Agent 的工具可见性。
   */
  setProfile(sessionId, targetProfile) {
    const sid = String(sessionId)
    const next = targetProfile === 'off' ? 'off' : normalizeProfile(targetProfile)
    if (!next) {
      throw new Error(`不支持的勘测模式：${String(targetProfile)}（可选：off、web、desktop、all）`)
    }
    const prev = this.getProfile(sid)
    this.#sessionProfiles.set(sid, next)
    for (const [agent, agentSid] of this.#agents.entries()) {
      if (agentSid === sid) this.applyMask(agent)
    }
    if (prev !== next && typeof this.#onStateChange === 'function') {
      this.#onStateChange({ sessionId: sid, previous: prev, current: next, activeSessions: this.activeSessionCount })
    }
    return this.measureSession(sid)
  }

  /** 当工具目录变化（如 REA MCP 首次连接或重同步）时，重算全部存活 Agent 掩码。 */
  resyncAll() {
    if (this.#masking > 0) return
    for (const agent of this.#agents.keys()) {
      this.applyMask(agent)
    }
  }

  applyMask(agent) {
    const sid = this.#agents.get(agent) ?? agentSessionId(agent)
    const profile = this.getProfile(sid)
    const managed = this.managedTools()
    if (managed.length === 0) return false
    const deny = managed
      .map((s) => s.name)
      .filter((name) => !isToolAllowedInProfile(name, this.#serverName, profile))
      .sort()

    this.#disposeMask(agent)
    if (deny.length === 0) return false

    this.#masking += 1
    try {
      if (typeof agent?.ctx?.tools?.restrict !== 'function') return false
      const dispose = agent.ctx.tools.restrict({ deny })
      this.#masks.set(agent, dispose)
      return true
    } catch (err) {
      this.#log.warn?.(`legacy-probe: failed to install tool mask for session ${sid}: ${String(err?.message ?? err)}`)
      return false
    } finally {
      this.#masking -= 1
    }
  }

  disposeAll() {
    for (const agent of [...this.#masks.keys()]) {
      this.#disposeMask(agent)
    }
    this.#agents.clear()
  }

  #disposeMask(agent) {
    const dispose = this.#masks.get(agent)
    if (!dispose) return
    this.#masks.delete(agent)
    this.#masking += 1
    try {
      dispose()
    } catch { /* ignore */ } finally {
      this.#masking -= 1
    }
  }
}
