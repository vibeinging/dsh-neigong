/** Stateful reconstruction of historical tool definitions for request projection. */

import type { ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SessionEvent, SessionSeq } from './types.ts'
import { resolveMaxToolHeaders } from './memory-policy.ts'

/** Folds committed headers and developer messages independently of model capability. */
export class ToolHistoryProjection {
  /** Historical declarations indexed by the header sequence referenced by additions. */
  private readonly headers = new Map<SessionSeq, readonly ToolSchema[]>()
  /**
   * Retention bound for {@link headers}: each header carries its complete tool
   * schema array, so an unbounded map grows with every request. Oldest headers
   * (by insertion order) are dropped first; `0` keeps the map unbounded.
   */
  private readonly maxHeaders: number
  /** Definitions retained in the current declaration series, including removed tools. */
  private declared = new Map<string, ToolSchema>()
  /** Active definitions from the latest request header. */
  private active: readonly ToolSchema[] = []
  /** Active names reconstructed from the baseline and recorded updates. */
  private available = new Set<string>()
  /** Header that starts the current declaration series; absent before the first header. */
  private baselineSeq: SessionSeq | undefined
  /** Immutable request snapshot of the current baseline and resolved updates. */
  private history: ToolHistory = deepFreeze({ tools: [], updates: [] })

  /**
   * @param maxHeaders - retention bound for historical headers; defaults to the
   * `ENT_SESSION_MAX_HEADERS` environment control. Direct construction may
   * pass an explicit bound for tests.
   */
  constructor(maxHeaders: number = resolveMaxToolHeaders()) {
    this.maxHeaders = maxHeaders
  }

  /**
   * Consume the next committed event in log order.
   * @param event - a session event, including inherited events during restoration.
   */
  apply(event: SessionEvent): void {
    if (event.type === 'request/header') {
      const tools = event.data.header.tools ?? []
      this.headers.set(event.seq, tools)
      // Bound the retained headers: additions reference the header of their
      // own request or a recent one, so the insertion-ordered oldest entries
      // are the safest to drop when the map outgrows the retention bound.
      if (this.maxHeaders > 0) {
        for (const oldest of this.headers.keys()) {
          if (this.headers.size <= this.maxHeaders) break
          if (oldest === event.seq) break
          this.headers.delete(oldest)
        }
      }
      // A retained name cannot acquire a different definition without losing
      // prefix reuse; an unchanged restored name is re-offered by its recorded addition.
      const redeclared = tools.some((tool) => {
        const before = this.declared.get(tool.name)
        return before !== undefined && JSON.stringify(before) !== JSON.stringify(tool)
      })
      if (this.baselineSeq === undefined || event.data.reason === 'series' || event.data.startsSeries || redeclared) {
        this.baselineSeq = event.seq
        this.declared = new Map(tools.map(tool => [tool.name, tool]))
        this.history = deepFreeze({ tools, updates: [] })
        this.available = new Set(tools.map(tool => tool.name))
      }
      this.active = tools
    } else if (event.type === 'developer/message') {
      const { message, headerSeq } = event.data
      const definitions = headerSeq === undefined ? [] : this.headers.get(headerSeq)
      const additions = message.content.flatMap((block) => {
        if (block.type !== 'tool-addition') return []
        const tool = definitions?.find(tool => tool.name === block.toolName)
        if (tool === undefined) throw new Error(`tool history: missing definition for ${block.toolName}`)
        return [tool]
      })
      for (const tool of additions) this.declared.set(tool.name, tool)
      for (const block of message.content) {
        if (block.type === 'tool-addition') this.available.add(block.toolName)
        else if (block.type === 'tool-removal') this.available.delete(block.toolName)
      }
      this.history = deepFreeze({
        tools: this.history.tools,
        updates: [...this.history.updates, { messageId: message.id, additions }],
      })
    }
  }

  /**
   * Read an immutable snapshot; subsequent events do not mutate it.
   * @returns initial declarations and historically resolved additions for the current series.
   */
  snapshot(): ToolHistory {
    // Sessions written before tool-update emission have headers without matching updates.
    if (this.active.length !== this.available.size || this.active.some(tool => !this.available.has(tool.name))) {
      return deepFreeze({ tools: this.active, updates: [] })
    }
    return this.history
  }
}
