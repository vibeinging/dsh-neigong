import type { DshContext, PluginConfig } from './dsh.js'
import type { HttpClient } from './http.js'
import { resultOk, writeOf, type WriteRecord } from './write-log.js'

/** 写操作发生后通知调用方（记到本机按会话的写操作日志）；拿不到会话 id 时不记。 */
export type WriteListener = (sessionId: string, record: WriteRecord) => void

/** 服务端在 tools/list 的 _meta.ent.actions 里标注的写 / 危险操作；没标注的 action 都是只读。 */
export interface ActionMeta {
  e: 'write' | 'danger'
  zh: string
  en: string
}

export type LocalAction = (args: any) => Promise<unknown>

/** MCP 工具结果里的文字；服务端返回的 isError 原样带上「错误：」前缀。 */
export function renderResult(value: any): string {
  if (value && Array.isArray(value.content)) {
    const text = value.content.filter((part: any) => part?.type === 'text').map((part: any) => String(part.text)).join('\n')
    return value.isError ? `错误：${text}` : text
  }
  return JSON.stringify(value)
}

/** 参数规范化：键排序、去掉 confirm，用来把两步确认里的两次调用对上。 */
export function canonArgs(args: any): string {
  const sort = (value: any): any => {
    if (Array.isArray(value)) return value.map(sort)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).filter(key => key !== 'confirm').sort().map(key => [key, sort(value[key])]))
    }
    return value
  }
  return JSON.stringify(sort(args ?? {}))
}

/**
 * 增量解析 SSE，数出每块数据里完整收到的 tools/list_changed 通知。
 * 注释行（`: ping` 保活）和其他通知不算；一条事件被拆在两块里也能认出来。
 */
export function listChangedCounter(): { push(chunk?: Uint8Array): number } {
  const decoder = new TextDecoder()
  let buffer = ''
  return {
    push(chunk) {
      if (!chunk) return 0
      buffer += decoder.decode(chunk, { stream: true })
      let count = 0
      for (;;) {
        const end = buffer.search(/\r?\n\r?\n/)
        if (end < 0) break
        const event = buffer.slice(0, end)
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '')
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
        if (!data) continue
        try {
          if (JSON.parse(data)?.method === 'notifications/tools/list_changed') count++
        } catch {
          // 不是 JSON 的事件不关我们的事
        }
      }
      return count
    },
  }
}

export class McpBridge {
  private disposers = new Map<string, () => void>()
  /** 已注册工具的定义指纹（Agent 终端里的工具全名 -> 定义的 JSON），用来发现「名字没变、定义变了」 */
  private signatures = new Map<string, string>()
  private session = ''
  private controller?: AbortController
  private syncEpoch = 0
  private initialSyncSettled = false
  private initialSyncWaiters: (() => void)[] = []
  /** 结束长连接的退避等待，马上重连（刚登录时用）。 */
  private wakeUp?: () => void
  /** Agent 终端中的工具全名 -> 服务端工具名 */
  private serverNames = new Map<string, string>()
  private metas = new Map<string, Record<string, ActionMeta>>()
  private systems = new Map<string, string>()
  private previews = new Map<string, string>()
  private local = new Map<string, LocalAction>()
  /** 服务端在 tools/list 里标了 readOnlyHint 的工具（服务端工具名）；工作台取数只能用它们 */
  private readOnly = new Set<string>()
  readonly status = { lastSyncAt: 0, tools: 0, error: '' }
  /** 每次收到服务端 SSE list_changed 推送递增，供渲染层零开销感知远端变更（权限/提醒/目录）。 */
  pushSeq = 0
  /** 收到服务端 SSE 推送并完成工具同步后触发。 */
  onPush?: () => void
  /** 有写操作完成时调用；index.ts 接到 WriteLog 上 */
  onWrite?: WriteListener

  constructor(private ctx: DshContext, private config: PluginConfig, private http: HttpClient) {}

  private async rpc(method: string, params?: unknown, timeoutMs = 30_000, retried = false): Promise<any> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (this.session) headers['Mcp-Session-Id'] = this.session
    const response = await this.http.fetch('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, timeoutMs)
    if (response.status === 404) {
      // 会话过期时 dsh-neigong 返回 404；清掉会话重试一次即可。一直 404 说明地址/代理不对，
      // 再递归下去会以网络速度无限重发，必须停。
      this.session = ''
      if (retried) throw new Error(`MCP ${method} HTTP 404`)
      return this.rpc(method, params, timeoutMs, true)
    }
    if (!response.ok) throw new Error(`MCP ${method} HTTP ${response.status}`)
    this.session = response.headers.get('mcp-session-id') || this.session
    const body = await response.json() as { result?: any; error?: { message: string } }
    if (body.error) throw new Error(body.error.message)
    return body.result
  }

  /** 注册由本机完成的 action（例如要读本机文件的上传）。键是 `<工具>.<action>`。 */
  registerLocal(key: string, fn: LocalAction): void {
    this.local.set(key, fn)
  }

  /** 直接调服务端工具（本机诊断用）。 */
  async callTool(name: string, args: unknown): Promise<any> {
    return this.rpc('tools/call', { name, arguments: args })
  }

  /** 当前员工能用、并且服务端标为只读的工具；没权限的工具不在 tools/list 里，也就不在这里。 */
  isReadOnlyTool(serverName: string): boolean {
    return this.readOnly.has(serverName)
  }

  /** 当前员工能不能用这个工具（服务端按权限列出的工具）。 */
  hasTool(serverName: string): boolean {
    return [...this.serverNames.values()].includes(serverName)
  }

  /** 这次调用该不该先让用户批准；只读的返回 undefined。 */
  approval(fullName: string, args: any): { effect: 'write' | 'danger'; zh: string; en: string; preview?: string } | undefined {
    const metas = this.metas.get(fullName)
    if (metas) {
      const meta = metas[String(args?.action)]
      if (!meta) return undefined
      if (meta.e === 'danger') {
        // 危险操作的第一步只是拿预览，没有副作用，不必打扰用户；带 confirm 的第二步才真正执行
        if (!args?.confirm) return undefined
        return { effect: 'danger', zh: meta.zh, en: meta.en, preview: this.previews.get(`${fullName}\n${canonArgs(args)}`) }
      }
      return { effect: 'write', zh: meta.zh, en: meta.en }
    }
    const serverName = this.serverNames.get(fullName)
    const system = this.systems.get(fullName)
    if (serverName && system && !this.readOnly.has(serverName)) {
      return { effect: 'write', zh: `写入外部系统「${system}」`, en: `Write to ${system}` }
    }
    return undefined
  }

  private remember(fullName: string, args: any, result: any): void {
    try {
      const text = result?.content?.[0]?.text
      if (typeof text !== 'string' || !text.includes('confirm_required')) return
      const body = JSON.parse(text)
      if (body?.confirm_required && typeof body.preview === 'string') {
        if (this.previews.size > 50) this.previews.clear()
        this.previews.set(`${fullName}\n${canonArgs(args)}`, body.preview)
      }
    } catch {
      // 不是预览就不用记
    }
  }

  /** 写操作记一笔；记录失败不能影响工具结果。exec.agent.session.id 是调用它的会话。 */
  private noteWrite(tool: any, args: any, exec: any, at: number, ok: boolean): void {
    const sessionId = exec?.agent?.session?.id
    if (!this.onWrite || typeof sessionId !== 'string' || !sessionId) return
    const write = writeOf(tool, args)
    if (!write) return
    try {
      this.onWrite(sessionId, { at, tool: String(tool.name), ok, ...write })
    } catch {
      // 本机日志写不进去（磁盘满、权限）只是少一条提示
    }
  }

  private register(tool: any): void {
    const name = `mcp__${this.config.serverName}__${tool.name}`
    const actions = tool._meta?.ent?.actions
    if (actions && typeof actions === 'object') this.metas.set(name, actions)
    const system = typeof tool._meta?.ent?.system === 'string' ? tool._meta.ent.system.trim() : ''
    if (system) this.systems.set(name, system)
    this.serverNames.set(name, tool.name)
    if (tool.annotations?.readOnlyHint === true) this.readOnly.add(tool.name)
    const dispose = this.ctx.tools.register({
      name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || { type: 'object', properties: {} },
      output: { schema: {}, render: (_args: unknown, value: unknown) => [{ type: 'text', text: renderResult(value) }] },
      execute: async (args: any, exec?: any) => {
        const local = this.local.get(`${tool.name}.${args?.action}`)
        if (local) return local(args)
        const at = Date.now()
        let result: any
        try {
          result = await this.rpc('tools/call', { name: tool.name, arguments: args }, 0)
        } catch (error) {
          this.noteWrite(tool, args, exec, at, false)
          throw error
        }
        this.remember(name, args, result)
        this.noteWrite(tool, args, exec, at, resultOk(result))
        return result
      },
    })
    this.signatures.set(name, JSON.stringify(tool))
    this.disposers.set(name, () => {
      dispose()
      this.signatures.delete(name)
      this.metas.delete(name)
      this.systems.delete(name)
      this.serverNames.delete(name)
      this.readOnly.delete(tool.name)
    })
  }

  private clearRegisteredTools(): void {
    for (const dispose of this.disposers.values()) dispose()
    this.disposers.clear()
    this.status.tools = 0
  }

  private settleInitialSync(): void {
    if (this.initialSyncSettled) return
    this.initialSyncSettled = true
    const waiters = this.initialSyncWaiters.splice(0)
    for (const fn of waiters) fn()
  }

  async waitInitialSync(timeoutMs = 5000): Promise<void> {
    if (this.initialSyncSettled) return
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      this.initialSyncWaiters.push(done)
    })
  }

  async sync(): Promise<void> {
    const epoch = ++this.syncEpoch
    let result: any
    try {
      if (!this.session) await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-enterprise-connect', version: this.config.version } })
      result = await this.rpc('tools/list')
    } catch (error) {
      if (epoch === this.syncEpoch) {
        this.status.error = error instanceof Error ? error.message : String(error)
        if (/HTTP 401\b|unauthorized|未登录|没有企业令牌/i.test(this.status.error)) {
          this.session = ''
          this.clearRegisteredTools()
        }
        this.settleInitialSync()
      }
      throw error
    }
    if (epoch !== this.syncEpoch) return
    this.status.error = ''
    this.status.lastSyncAt = Date.now()
    this.status.tools = (result.tools ?? []).length
    // 定义没变的工具原样留着：重新注册会让模型看到的工具清单变一次，白白打掉提示词缓存。
    // 定义变了的（说明里列的数据集 / 应用表多了一项、参数或只读标记改了）要换成新的，否则在线的 Agent 终端一直用旧定义。
    const next = new Map<string, any>((result.tools ?? []).map((tool: any) => [`mcp__${this.config.serverName}__${tool.name}`, tool]))
    for (const [name, dispose] of this.disposers) {
      const tool = next.get(name)
      if (!tool || JSON.stringify(tool) !== this.signatures.get(name)) {
        dispose()
        this.disposers.delete(name)
      }
    }
    for (const [name, tool] of next) {
      if (!this.disposers.has(name)) this.register(tool)
    }
    this.settleInitialSync()
  }

  async start(): Promise<void> {
    this.controller = new AbortController()
    const signal = this.controller.signal
    await this.sync().catch(() => undefined)
    // 长连接收 tools/list_changed；断开（dsh-neigong 重启、网络抖动）后退避重连，
    // 重连成功先补一次同步，避免错过断开期间的变化。插件停用时 abort 退出。
    // 只有真的收到 list_changed 才同步：流上还有开场注释和每 25 秒一行的保活，
    // 见到数据就同步的话，每个在线的 Agent 终端都会一直每 25 秒全量拉一次工具清单。
    void (async () => {
      let delay = 1000
      let connectedOnce = false
      while (!signal.aborted) {
        try {
          const response = await this.http.fetch('/mcp', { headers: { accept: 'text/event-stream' }, signal }, 0)
          // 非 2xx 时不会去读流，显式 cancel 释放底层 undici 连接，避免泄漏
          if (!response.ok) void response.body?.cancel()
          const reader = response.ok ? response.body?.getReader() : undefined
          if (reader) {
            delay = 1000
            const reconnected = connectedOnce
            connectedOnce = true
            await this.sync().catch(() => undefined)
            if (reconnected) {
              this.pushSeq++
              this.onPush?.()
            }
            const events = listChangedCounter()
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (events.push(value) > 0) {
                this.pushSeq++
                await this.sync().catch(() => undefined)
                this.onPush?.()
              }
            }
          }
        } catch {
          // 下面统一退避
        }
        if (signal.aborted) break
        let onAbort: (() => void) | undefined
        try {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay)
            onAbort = () => { clearTimeout(timer); resolve(undefined) }
            this.wakeUp = () => { clearTimeout(timer); delay = 1000; resolve(undefined) }
            signal.addEventListener('abort', onAbort, { once: true })
          })
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort)
          this.wakeUp = undefined
        }
        delay = Math.min(delay * 2, 60_000)
      }
    })()
  }

  wake(): void {
    this.wakeUp?.()
  }

  /** 换了 dsh-neigong 地址或退出登录：断开旧的长连接、会话与已注册工具，连到新地址重新同步。 */
  async restart(): Promise<void> {
    this.controller?.abort()
    this.session = ''
    this.syncEpoch++
    this.clearRegisteredTools()
    this.initialSyncSettled = false
    await this.start()
  }

  stop(): void {
    this.controller?.abort()
    this.syncEpoch++
    this.clearRegisteredTools()
    this.settleInitialSync()
  }
}
