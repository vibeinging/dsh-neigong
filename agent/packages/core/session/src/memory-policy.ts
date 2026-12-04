/**
 * Process-wide memory policy for the session service: environment-tunable
 * bounds that keep long-running hosts from accumulating unbounded session
 * state. The store-wide eviction controls default ON with conservative values;
 * the per-session live-log trim is opt-in because it changes what synchronous
 * full-log readers observe. Setting any control to `0` disables it and
 * preserves the old behavior.
 *
 * Values are resolved at each store/session construction from the
 * environment, which hosts treat as immutable after startup.
 *
 * @module @deepseek-ai/dsh-session
 */

/** Read one non-negative integer environment control; invalid values fall back. */
function resolveEnvInteger(name: string, fallback: number): number {
  const raw = typeof process === 'undefined' ? undefined : process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * Maximum number of historical request headers retained by one
 * {@link ToolHistoryProjection} before the oldest are dropped
 * (FIFO over the insertion-ordered headers map).
 * `ENT_SESSION_MAX_HEADERS`, default `100`; `0` disables the bound.
 */
export function resolveMaxToolHeaders(): number {
  return resolveEnvInteger('ENT_SESSION_MAX_HEADERS', 100)
}

/**
 * Maximum number of events one live {@link Session} keeps in memory. Once the
 * live log grows beyond this bound, the oldest events that no longer carry a
 * live surface node (already shadowed by a compaction replacement, or already
 * persisted) are dropped from memory; durable storage keeps the full log.
 *
 * DISABLED by default (`0`): unlike the store-wide eviction controls, the trim
 * changes what synchronous full-log readers (`snapshotEvents()` from seq 0 —
 * live-session history queries, projections, subagent forking) can observe.
 * Hosts whose readers go through durable storage opt in explicitly, e.g.
 * `ENT_SESSION_MAX_LIVE_EVENTS=1000`.
 */
export function resolveMaxLiveEvents(): number {
  return resolveEnvInteger('ENT_SESSION_MAX_LIVE_EVENTS', 0)
}

/**
 * Idle window before a live store session becomes eligible for eviction, in
 * minutes. Any `get`, `announce`, `flush`, or append refreshes the session's
 * last-access time, so a session with ongoing work is never idle.
 * `ENT_SESSION_IDLE_TIMEOUT`, default `10`; `0` disables idle eviction.
 */
export function resolveIdleTimeoutMs(): number {
  return resolveEnvInteger('ENT_SESSION_IDLE_TIMEOUT', 10) * 60_000
}

/**
 * Maximum number of simultaneously live sessions one {@link SessionStore}
 * retains before the least-recently-accessed entries become eviction
 * candidates regardless of the idle window.
 * `ENT_SESSION_MAX_LIVE`, default `20`; `0` disables the capacity bound.
 */
export function resolveMaxLiveSessions(): number {
  return resolveEnvInteger('ENT_SESSION_MAX_LIVE', 20)
}

/** Fixed cadence of the store's idle-eviction sweep. */
export const SESSION_EVICTION_SWEEP_INTERVAL_MS = 60_000
