/**
 * 真·懒启动 REA MCP HTTP 守护进程管理器。
 *
 * 相比激活时即常驻启动的方案：
 * - 无会话启用勘测时：零后台进程、零内存占用、零工具注册。
 * - 任一会话首次启用时：以进程级安全工具族（REA_MCP_TOOL_FAMILIES）+
 *   关闭 4.6 MB outputSchema 编译（REA_MCP_OUTPUT_SCHEMA_PROFILE=off）
 *   拉起 `rea mcp --http --port 0`，预热一次目录后挂载到 DSH mcpManager。
 * - 全部会话关闭勘测后：经空闲窗口（默认 60s）自动注销并回收子进程。
 */
import { spawn } from 'node:child_process'
import { resolveProcessFamilies } from './profiles.js'
import { locateReaPackage, resolveNodeInterpreter } from './runtime.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 从 JSON 或 SSE 文本里提取指定 id 的 JSON-RPC 响应。 */
export function parseRpcBody(text, id) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }
  for (const block of trimmed.split(/\r?\n\r?\n/)) {
    const payload = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('')
    if (payload === '') continue
    try {
      const parsed = JSON.parse(payload)
      if (parsed?.id === id) return parsed
    } catch { /* ignore non-target SSE frames */ }
  }
  return undefined
}

export class LazyReaDaemon {
  #config
  #serverName
  #log
  #registerMcp
  #queryMcpStatus
  #spawnFn
  #fetchFn

  #child = undefined
  #url = ''
  #ready = false
  #primed = false
  #toolCount = 0
  #disposeMount = null
  #stage = 'off'
  #lastError = ''
  #trace = ''
  #stdoutBuffer = ''
  #stderrBuffer = ''
  #stopping = false
  #startedAt = 0
  #idleTimer = undefined
  #inflightStart = undefined
  #interpreter = undefined
  #rea = undefined

  constructor(options) {
    this.#config = options.config ?? {}
    this.#serverName = options.serverName ?? 'legacy_probe'
    this.#log = options.log ?? console
    this.#registerMcp = options.registerMcp
    this.#queryMcpStatus = options.queryMcpStatus ?? (() => undefined)
    this.#spawnFn = options.spawn ?? spawn
    this.#fetchFn = options.fetch ?? globalThis.fetch
  }

  get serverName() { return this.#serverName }
  get stage() { return this.#stage }
  get ready() { return this.#ready }
  get url() { return this.#url }
  get lastError() { return this.#lastError }
  get toolCount() { return this.#toolCount }
  get running() { return this.#child !== undefined }

  snapshot(activeSessions = 0) {
    const mcpEntry = this.#queryMcpStatus()
    const connected = mcpEntry?.status?.state === 'connected'
    const reportedStage = connected && this.#disposeMount !== null ? 'connected' : this.#stage
    return {
      running: this.#child !== undefined,
      ready: this.#ready,
      mounted: this.#disposeMount !== null && connected,
      stage: reportedStage,
      url: this.#url || undefined,
      toolCount: connected ? (mcpEntry?.status?.toolCount ?? this.#toolCount) : this.#toolCount,
      activeSessions,
      elapsedMs: this.#startedAt > 0 && reportedStage !== 'off' && reportedStage !== 'connected' && reportedStage !== 'failed'
        ? Date.now() - this.#startedAt
        : 0,
      node: this.#interpreter ? { path: this.#interpreter.path, version: this.#interpreter.version } : undefined,
      reaVersion: this.#rea?.version,
      families: resolveProcessFamilies(this.#config),
      error: this.#lastError || undefined,
    }
  }

  /** 构建带进程级安全裁剪的环境变量。 */
  buildEnv(interpreter) {
    const families = resolveProcessFamilies(this.#config)
    const env = {
      ...process.env,
      ...(this.#config.env && typeof this.#config.env === 'object' ? this.#config.env : {}),
      REA_MCP_TOOL_FAMILIES: families.join(','),
      REA_MCP_OUTPUT_SCHEMA_PROFILE: this.#config.outputSchemas === 'compact' ? 'compact' : 'off',
    }
    if (interpreter?.electronRunAsNode) {
      env.ELECTRON_RUN_AS_NODE = '1'
    }
    return env
  }

  cancelIdleShutdown() {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  /** 当没有任何会话启用勘测时，安排空闲回收，避免后台常驻吃内存。 */
  scheduleIdleShutdown(hasActiveSessions) {
    this.cancelIdleShutdown()
    const idleExitMs = Number.isFinite(this.#config.idleExitMs) && this.#config.idleExitMs > 0
      ? this.#config.idleExitMs
      : 60000
    if (this.#child === undefined && this.#disposeMount === null) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (typeof hasActiveSessions === 'function' && hasActiveSessions()) return
      void this.stop()
    }, idleExitMs)
    this.#idleTimer.unref?.()
  }

  /** 确保 REA 守护进程启动并已注册到 mcpManager（幂等、防并发重入）。 */
  async ensureStarted() {
    this.cancelIdleShutdown()
    if (this.#disposeMount !== null && this.#ready) {
      return { ok: true, stage: 'connected', toolCount: this.#toolCount }
    }
    if (this.#inflightStart !== undefined) return this.#inflightStart

    this.#inflightStart = (async () => {
      this.#startedAt = Date.now()
      this.#lastError = ''
      try {
        const rea = locateReaPackage(this.#config)
        if (!rea) {
          throw new Error('未找到 rea-agents 依赖包，请确认已通过企业应用市场完整安装 @dsh-neigong/legacy-probe。')
        }
        this.#rea = rea
        const node = resolveNodeInterpreter({ config: this.#config, requiredRange: rea.nodeRange })
        if (!node.ok) {
          throw new Error(node.error)
        }
        this.#interpreter = node

        if (this.#child === undefined) {
          this.#stage = 'warming'
          this.#spawnChild(rea, node)
          await this.#waitForListen(Number(this.#config.warmTimeoutMs) || 60000)
        }

        if (!this.#primed) {
          this.#stage = 'initializing'
          try {
            const primed = await this.#primeSession(this.#url)
            this.#toolCount = primed.tools
            this.#primed = true
          } catch (err) {
            this.#log.warn?.(`legacy-probe: prime session warning: ${String(err?.message ?? err)}`)
          }
        }

        if (this.#disposeMount === null && typeof this.#registerMcp === 'function') {
          this.#stage = 'registering'
          this.#disposeMount = this.#registerMcp({
            transport: 'streamable-http',
            url: this.#url,
            startupTimeoutMs: Number(this.#config.startupTimeoutMs) || 30000,
            toolCallTimeoutMs: Number(this.#config.toolCallTimeoutMs) || 180000,
            closeTimeoutMs: Number(this.#config.closeTimeoutMs) || 5000,
            reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 15000, maxAttempts: 5 },
          })
          this.#stage = 'connecting'
          const connected = await this.#waitForConnected(Number(this.#config.connectWaitMs) || 15000)
          if (!connected) {
            throw new Error(`DSH MCP 桥接连接超时（${this.#serverName}）`)
          }
        }

        this.#ready = true
        this.#stage = 'connected'
        return { ok: true, stage: 'connected', toolCount: this.#toolCount }
      } catch (err) {
        this.#lastError = String(err?.message ?? err)
        await this.stop().catch(() => {})
        this.#stage = 'failed'
        return { ok: false, stage: 'failed', error: this.#lastError }
      } finally {
        this.#inflightStart = undefined
      }
    })()

    return this.#inflightStart
  }

  async stop() {
    this.cancelIdleShutdown()
    this.#unmount()
    const child = this.#child
    this.#child = undefined
    this.#url = ''
    this.#ready = false
    this.#primed = false
    this.#stage = 'off'
    if (!child) return
    this.#stopping = true
    try {
      child.kill('SIGTERM')
    } catch { /* already gone */ }
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null && child.exitCode !== undefined) return resolve(true)
      child.once('exit', () => resolve(true))
    })
    const ok = await Promise.race([exited, sleep(4000).then(() => false)])
    if (!ok) {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    this.#stopping = false
  }

  #unmount() {
    if (this.#disposeMount === null) return
    try {
      this.#disposeMount()
    } catch { /* ignore */ } finally {
      this.#disposeMount = null
    }
  }

  #spawnChild(rea, node) {
    this.#url = ''
    this.#ready = false
    this.#primed = false
    this.#trace = ''
    this.#stdoutBuffer = ''
    this.#stderrBuffer = ''
    this.#stopping = false
    const child = this.#spawnFn(node.path, [rea.script, 'mcp', '--http', '--port', '0'], {
      cwd: rea.root,
      env: this.buildEnv(node),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.#child = child

    const processLine = (raw) => {
      const line = raw.trim()
      if (!line) return
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed?.url === 'string' && this.#url === '') {
          this.#url = parsed.url
          return
        }
        if (typeof parsed?.level === 'number' && parsed.level >= 50) {
          this.#trace = String(parsed.msg ?? parsed.error ?? line)
        }
      } catch {
        this.#trace = line.slice(0, 400)
      }
    }

    child.stdout?.on('data', (chunk) => {
      this.#stdoutBuffer += String(chunk)
      const lines = this.#stdoutBuffer.split('\n')
      this.#stdoutBuffer = lines.pop() ?? ''
      for (const raw of lines) processLine(raw)
    })
    child.stderr?.on('data', (chunk) => {
      this.#stderrBuffer += String(chunk)
      const lines = this.#stderrBuffer.split('\n')
      this.#stderrBuffer = lines.pop() ?? ''
      for (const raw of lines) processLine(raw)
    })
    child.on('error', (err) => {
      this.#lastError = `REA 进程启动失败：${err.message}`
    })
    child.on('exit', (code, signal) => {
      if (this.#child !== child) return
      this.#child = undefined
      this.#url = ''
      this.#ready = false
      this.#primed = false
      if (this.#stopping) return
      this.#lastError = `REA 进程意外退出（code=${code ?? signal}）${this.#trace ? `：${this.#trace}` : ''}`
      this.#stage = 'failed'
      this.#unmount()
    })
  }

  #waitForListen(budgetMs) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + budgetMs
      const tick = () => {
        if (this.#url !== '') return resolve(this.#url)
        if (this.#child === undefined) {
          return reject(new Error(this.#lastError || 'REA 进程提前退出'))
        }
        if (Date.now() > deadline) {
          return reject(new Error(`REA 进程在 ${Math.round(budgetMs / 1000)} 秒内未开始监听${this.#trace ? `：${this.#trace}` : ''}`))
        }
        setTimeout(tick, 100)
      }
      tick()
    })
  }

  async #waitForConnected(budgetMs) {
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline) {
      const entry = this.#queryMcpStatus()
      if (entry?.status?.state === 'connected') return true
      if (entry?.status?.state === 'failed') {
        throw new Error(entry.status.lastError || 'DSH MCP 桥接连接失败')
      }
      await sleep(120)
    }
    return false
  }

  async #primeSession(url) {
    const fetchFn = this.#fetchFn
    const versions = ['2025-11-25', '2025-06-18']
    let sessionId
    let initialized = false
    for (const protocolVersion of versions) {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion, capabilities: {}, clientInfo: { name: 'ent-legacy-probe', version: '0.1.0' } },
        }),
        signal: AbortSignal.timeout(20000),
      })
      const body = parseRpcBody(await res.text(), 1)
      if (res.ok && body?.result) {
        sessionId = res.headers.get('mcp-session-id') ?? undefined
        initialized = true
        break
      }
    }
    if (!initialized) throw new Error('预热会话握手失败')
    const sessionHeaders = sessionId ? { 'mcp-session-id': sessionId } : {}
    try {
      await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...sessionHeaders },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: AbortSignal.timeout(10000),
      })
      let tools = 0
      let cursor
      for (let page = 0; page < 16; page += 1) {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...sessionHeaders },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: cursor ? { cursor } : {} }),
          signal: AbortSignal.timeout(15000),
        })
        const body = parseRpcBody(await res.text(), 2)
        tools += body?.result?.tools?.length ?? 0
        cursor = body?.result?.nextCursor ?? undefined
        if (!cursor) break
      }
      return { tools }
    } finally {
      if (sessionId) {
        try {
          await fetchFn(url, { method: 'DELETE', headers: { 'mcp-session-id': sessionId }, signal: AbortSignal.timeout(3000) })
        } catch { /* ignore */ }
      }
    }
  }
}
