/** Per-session working-set bounds: tool-history header retention and live-log trimming. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ToolSchema } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolHistoryProjection } from '../src/tool-history.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

const search: ToolSchema = { name: 'search', description: 'Search', parameters: {} }
const fetch: ToolSchema = { name: 'fetch', description: 'Fetch', parameters: {} }
const config = { provider: 'test', model: 'test' }

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'test' } })
}

function headerEvent(seq: number, reason: 'initial' | 'change', tools: ToolSchema[]): SessionEvent<'request/header'> {
  return {
    seq: SessionSeq(seq), time: 0, type: 'request/header', data: { reason, header: { config, tools } },
  }
}

describe('ToolHistoryProjection header retention', () => {
  it('drops the oldest headers beyond the retention bound while recent references still resolve', () => {
    const projection = new ToolHistoryProjection(2)
    projection.apply(headerEvent(0, 'initial', [search]))
    projection.apply(headerEvent(1, 'change', [search]))
    projection.apply(headerEvent(2, 'change', [search, fetch]))
    projection.apply(headerEvent(3, 'change', [search, fetch]))

    // Headers 0 and 1 were dropped FIFO once headers 2 and 3 arrived.
    const evicted = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'search' }], source: { kind: 'test' } })
    expect(() => {
      projection.apply({
        seq: SessionSeq(4), time: 0, type: 'developer/message', surfaceOp: 'append',
        data: { turn: 1, step: 1, message: evicted, headerSeq: SessionSeq(0) },
      })
    }).toThrow('tool history: missing definition for search')

    const retained = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'fetch' }], source: { kind: 'test' } })
    projection.apply({
      seq: SessionSeq(5), time: 0, type: 'developer/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: retained, headerSeq: SessionSeq(3) },
    })
    expect(projection.snapshot().updates).toEqual([{ messageId: retained.id, additions: [fetch] }])
  })

  it('keeps every header when the bound is disabled', () => {
    const projection = new ToolHistoryProjection(0)
    for (let seq = 0; seq < 5; seq++) projection.apply(headerEvent(seq, 'change', [search]))
    const added = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'search' }], source: { kind: 'test' } })
    projection.apply({
      seq: SessionSeq(5), time: 0, type: 'developer/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: added, headerSeq: SessionSeq(0) },
    })
    expect(projection.snapshot().updates).toEqual([{ messageId: added.id, additions: [search] }])
  })
})

describe('Session live-log trim', () => {
  let savedBound: string | undefined

  beforeEach(() => {
    savedBound = process.env.ENT_SESSION_MAX_LIVE_EVENTS
  })

  afterEach(() => {
    // '' reads as unset to the policy resolver without a dynamic property delete.
    process.env.ENT_SESSION_MAX_LIVE_EVENTS = savedBound === undefined ? '' : savedBound
  })

  /** Session whose surface holds user nodes A(2) B(3) C(4) D(5), compacted A..C into S. */
  function compactedSession(): Session {
    const session = Session.create(brandString<SessionId>('trim'))
    session.append('turn/start', { turn: 1 })
    session.append('request/header', { reason: 'initial', header: { config, tools: [search] } })
    for (const text of ['A', 'B', 'C', 'D']) {
      session.append('user/message', user(text), { surfaceOp: 'append' })
    }
    // Compaction-style replacement shadows nodes 2..4 with one summary node.
    session.append('user/message', user('summary'), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(4) },
      sourceEventSeqs: [SessionSeq(2), SessionSeq(3), SessionSeq(4)],
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    return session
  }

  it('is disabled by default', () => {
    process.env.ENT_SESSION_MAX_LIVE_EVENTS = ''
    const session = Session.create(brandString<SessionId>('unbounded'))
    for (let i = 0; i < 12; i++) session.append('turn/start', { turn: i + 1 })
    expect(session.trimmedEventCount).toBe(SessionLogOffset(0))
    expect(session.snapshotEvents()).toHaveLength(12)
  })

  it('drops the shadowed prefix while live nodes, folds, and seq accounting survive', () => {
    process.env.ENT_SESSION_MAX_LIVE_EVENTS = '8'
    const session = compactedSession()
    // 8 events live (seqs 0..7); each filler re-trims once the window overflows.
    for (let turn = 2; turn <= 7; turn++) session.append('turn/start', { turn })

    // floor = min(seq - 8, oldest live node 5): events 0..4 (turn, header, A, B, C) left memory.
    expect(session.trimmedEventCount).toBe(SessionLogOffset(5))
    expect(session.seq).toBe(SessionLogOffset(14))

    // Trimmed positional reads fail loudly instead of returning wrong events.
    expect(() => session.snapshotEvents()).toThrow(/trimmed from memory/)
    expect(() => session.eventAt(SessionSeq(0))).toThrow(/trimmed from memory/)
    const summary = session.eventAt(SessionSeq(6))
    expect(summary?.type === 'user/message' && summary.data.content).toEqual([{ type: 'text', text: 'summary' }])

    // The retained window is contiguous up to the live end.
    const window = session.snapshotEvents(session.trimmedEventCount)
    expect(window).toHaveLength(14 - 5)
    expect(window[0]?.seq).toBe(SessionSeq(5))

    // Derived history still contains every live surface node.
    expect(session.deriveMessages().map(message => message.content)).toEqual([
      [{ type: 'text', text: 'summary' }],
      [{ type: 'text', text: 'D' }],
    ])

    // Incremental folds were consumed before the drop, so their state survives.
    expect(session.requestHeader()?.config).toEqual(config)
    expect(session.toolHistory().tools).toEqual([search])

    // Appends continue on the absolute sequence, and further compaction of live nodes validates.
    session.append('user/message', user('D2'), {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(5), endSeq: SessionSeq(5) },
      sourceEventSeqs: [SessionSeq(5)],
    })
    expect(session.seq).toBe(SessionLogOffset(15))
    expect(session.deriveMessages().map(message => message.content)).toEqual([
      [{ type: 'text', text: 'summary' }],
      [{ type: 'text', text: 'D2' }],
    ])
  })

  it('keeps events that still carry live surface nodes even past the bound', () => {
    process.env.ENT_SESSION_MAX_LIVE_EVENTS = '3'
    const session = Session.create(brandString<SessionId>('all-live'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('first'), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Node seq 1 is live, so the floor cannot pass it; only seq 0 was dropped.
    expect(session.trimmedEventCount).toBe(SessionLogOffset(1))
    expect(session.eventAt(SessionSeq(1))?.type).toBe('user/message')
    expect(session.deriveMessages()).toHaveLength(1)
  })

  it('trims non-surface history freely once no live node pins the floor', () => {
    process.env.ENT_SESSION_MAX_LIVE_EVENTS = '4'
    const session = Session.create(brandString<SessionId>('nodes-less'))
    for (let turn = 1; turn <= 10; turn++) session.append('turn/start', { turn })

    expect(session.trimmedEventCount).toBe(SessionLogOffset(6))
    expect(session.seq).toBe(SessionLogOffset(10))
    expect(session.snapshotEvents(session.trimmedEventCount)).toHaveLength(4)
    expect(session.snapshotEvents(session.trimmedEventCount).map(event => event.seq))
      .toEqual([6, 7, 8, 9].map(SessionSeq))
  })
})
