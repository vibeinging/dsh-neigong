interface Identity {
  me?: { username?: string; owner?: string }
  failure?: { reason?: string }
}

type Session =
  | { state: 'checking' | 'signed-out' | 'unavailable' }
  | { state: 'authenticated'; owner: string; offline?: boolean }

/**
 * Only a fresh server response can admit a desktop window to its workspace.
 * Once authenticated, transient network/5xx hiccups keep the workspace mounted with an offline
 * reconnect notice instead of discarding local work; explicit auth failures still lock immediately.
 */
export function createDesktopSession(readIdentity: () => Promise<Identity | undefined>) {
  let snapshot: Session = { state: 'checking' }
  let pending: Promise<void> | undefined
  let revision = 0
  const listeners = new Set<() => void>()
  function publish(next: Session) {
    if (
      snapshot.state === next.state &&
      (snapshot.state !== 'authenticated' ||
        (next.state === 'authenticated' && snapshot.owner === next.owner && Boolean(snapshot.offline) === Boolean(next.offline)))
    ) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  function handleTransientFailure() {
    if (snapshot.state === 'authenticated') {
      publish({ state: 'authenticated', owner: snapshot.owner, offline: true })
    } else {
      publish({ state: 'unavailable' })
    }
  }
  function check() {
    if (pending) return pending
    const current = revision
    pending = Promise.resolve().then(readIdentity).then(result => {
      if (current !== revision) return
      if (result?.me?.username && result.me.owner) {
        publish({ state: 'authenticated', owner: result.me.owner })
      } else if (result?.failure?.reason === 'auth') {
        publish({ state: 'signed-out' })
      } else {
        handleTransientFailure()
      }
    }).catch(() => {
      if (current === revision) handleTransientFailure()
    }).finally(() => { if (current === revision) pending = undefined })
    return pending
  }
  function reset() {
    revision++
    pending = undefined
    publish({ state: 'checking' })
    return check()
  }
  return {
    check, reset, snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type DesktopSession = ReturnType<typeof createDesktopSession>
