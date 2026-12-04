/** Store-wide idle eviction: idle tracking, delegate-driven teardown, and capacity bounds. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, {
  Session,
  SessionId,
} from '@deepseek-ai/dsh-session'

describe('Session store idle eviction', () => {
  const ENV_NAMES = ['ENT_SESSION_IDLE_TIMEOUT', 'ENT_SESSION_MAX_LIVE'] as const
  let savedEnv: Record<string, string | undefined>
  let contexts: Context[]

  beforeEach(() => {
    savedEnv = {}
    for (const name of ENV_NAMES) savedEnv[name] = process.env[name]
    contexts = []
  })

  afterEach(async () => {
    for (const name of ENV_NAMES) {
      const saved = savedEnv[name]
      // '' reads as unset to the policy resolver, restoring the saved state without dynamic delete.
      process.env[name] = saved === undefined ? '' : saved
    }
    vi.useRealTimers()
    for (const ctx of contexts) await ctx.fiber.dispose()
  })

  async function store(idleMinutes: number, maxLive: number): Promise<Context> {
    process.env.ENT_SESSION_IDLE_TIMEOUT = String(idleMinutes)
    process.env.ENT_SESSION_MAX_LIVE = String(maxLive)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    return ctx
  }

  /** Wall clock far enough after `enter` for the configured idle window to lapse. */
  function afterIdle(idleMinutes: number): number {
    return Date.now() + idleMinutes * 60_000 + 1
  }

  it('detaches an idle store-owned session and announces the paired disposal', async () => {
    const ctx = await store(10, 0)
    const disposed: string[] = []
    ctx.on('session/disposed', (session) => { disposed.push(session.id) })
    const session = ctx.sessions.create(SessionId('idle-owner'))
    expect(ctx.sessions.get(SessionId('idle-owner'))).toBe(session)

    await ctx.sessions.evictIdleNow(afterIdle(10))

    expect(ctx.sessions.get(SessionId('idle-owner'))).toBeUndefined()
    expect(disposed).toEqual(['idle-owner'])
    expect(() => session.append('turn/start', { turn: 1 })).toThrow('cannot append outside a SessionStore')
  })

  it('keeps a session that was touched inside the idle window', async () => {
    const ctx = await store(10, 0)
    const session = ctx.sessions.create(SessionId('busy'))
    const past = afterIdle(10)
    // A lookup refreshes the idle timer; the sweep at the earlier clock finds it live.
    expect(ctx.sessions.get(SessionId('busy'))).toBe(session)
    await ctx.sessions.evictIdleNow(past - 60_000)

    expect(ctx.sessions.get(SessionId('busy'))).toBe(session)
  })

  it('treats a fresh append as access, keeping an appending session live', async () => {
    const ctx = await store(10, 0)
    const session = ctx.sessions.create(SessionId('appending'))
    session.append('turn/start', { turn: 1 })
    await ctx.sessions.evictIdleNow(Date.now() + 9 * 60_000)

    expect(ctx.sessions.get(SessionId('appending'))).toBe(session)
    expect(session.seq).toBe(1)
  })

  it('offers candidates to the eviction delegate and honors a decline', async () => {
    const ctx = await store(10, 0)
    ctx.sessions.create(SessionId('declined'))
    const offered: SessionId[] = []
    const unregister = ctx.sessions.registerEvictionDelegate((session) => {
      offered.push(session.id)
      return false
    })

    await ctx.sessions.evictIdleNow(afterIdle(10))

    expect(offered).toEqual([SessionId('declined')])
    expect(ctx.sessions.get(SessionId('declined'))).toBeDefined()
    unregister()
  })

  it('lets the delegate perform the teardown that removes the session', async () => {
    const ctx = await store(10, 0)
    const session = ctx.sessions.prepare(SessionId('delegated'))
    const detach = ctx.effect(() => ctx.sessions.enter(session))
    ctx.sessions.announce(session)
    const unregister = ctx.sessions.registerEvictionDelegate(async (candidate) => {
      expect(candidate).toBe(session)
      void detach()
      return true
    })

    await ctx.sessions.evictIdleNow(afterIdle(10))

    expect(ctx.sessions.get(SessionId('delegated'))).toBeUndefined()
    unregister()
  })

  it('skips entries whose creation announcement has not completed', async () => {
    const ctx = await store(10, 0)
    const session = ctx.sessions.prepare(SessionId('pending'))
    ctx.effect(() => ctx.sessions.enter(session))

    await ctx.sessions.evictIdleNow(afterIdle(10))

    // Unannounced entries stay: eviction observes completed lifecycles only.
    expect(ctx.sessions.list()).toHaveLength(1)
  })

  it('evicts the least-recently-accessed surplus beyond the capacity bound through the delegate', async () => {
    const ctx = await store(0, 2)
    ctx.sessions.create(SessionId('oldest'))
    ctx.sessions.create(SessionId('middle'))
    ctx.sessions.create(SessionId('newest'))
    const offered: SessionId[] = []
    ctx.sessions.registerEvictionDelegate((candidate) => {
      offered.push(candidate.id)
      return false
    })

    await ctx.sessions.evictIdleNow()

    // Creation order is the access order here; the oldest entry is the surplus.
    expect(offered).toEqual([SessionId('oldest')])
    expect(ctx.sessions.get(SessionId('oldest'))).toBeDefined()
  })

  it('retains over-capacity sessions without a delegate instead of detaching them', async () => {
    const ctx = await store(0, 1)
    ctx.sessions.create(SessionId('one'))
    ctx.sessions.create(SessionId('two'))

    await ctx.sessions.evictIdleNow()

    // Capacity eviction needs agent-aware teardown; store-side detach is reserved for idle sessions.
    expect(ctx.sessions.list()).toHaveLength(2)
  })

  it('does nothing while both controls are disabled', async () => {
    const ctx = await store(0, 0)
    ctx.sessions.create(SessionId('kept'))
    const before = ctx.sessions.list()

    await ctx.sessions.evictIdleNow(afterIdle(10))

    expect(ctx.sessions.list()).toEqual(before)
  })

  it('runs the sweep from the periodic timer', async () => {
    vi.useFakeTimers()
    const ctx = await store(1, 0)
    const session: Session = ctx.sessions.create(SessionId('timer'))
    expect(ctx.sessions.get(SessionId('timer'))).toBe(session)

    await vi.advanceTimersByTimeAsync(2 * 60_000 + 5_000)

    expect(ctx.sessions.get(SessionId('timer'))).toBeUndefined()
  })
})
