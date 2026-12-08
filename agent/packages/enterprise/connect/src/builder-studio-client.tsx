import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type {
  BuilderCapabilitiesSnapshot,
  BuilderDeliverablesSnapshot,
  BuilderLabelInfo,
} from './builder-sessions.js'
import type { OverviewSnapshot } from './overview.js'
import { currentSessionOf, sendToSession } from './host-session.js'
import { waitMounted } from './workbench-open.js'
import type { WidgetData } from './workbench-host.js'
import { BuilderCapabilityBadge } from './client/builder-capability-badge.js'
import { BuilderDeliverablePane } from './client/builder-deliverable-pane.js'
import css from './client/builder-studio.module.css'

export const builderTabId = '__ENT_CONNECT_PACKAGE__/builder-deliverable'
export const builderKind = 'ent-builder-deliverable'
export const builderScheme = 'dsh-resource://ent-builder/'

export function builderAddress(sessionId: string): string {
  return `${builderScheme}${encodeURIComponent(sessionId)}`
}

export function parseBuilderAddress(address: string): string | undefined {
  if (typeof address !== 'string' || !address.startsWith(builderScheme)) return undefined
  const raw = address.slice(builderScheme.length).split('/')[0]
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

export function isBuilderAuthorized(snapshot: OverviewSnapshot | undefined): boolean {
  const me = snapshot?.data?.me
  return Boolean(me && (me.owner || me.username))
}

export function isCordisSessionInList(snapshot: any, sessionId: string): boolean {
  if (!snapshot || !sessionId) return false
  return snapshot?.byId?.[sessionId]?.projectionValues?.agentPreset === 'cordis'
}

const RELEVANT_SESSION_EVENT_TYPES = new Set([
  'tool/result',
  'turn/end',
  'tool/code-dispatch',
  'tool/ptc-dispatch',
])

function hasRelevantEventEntry(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false
  return entries.some(
    entry => entry?.type === 'event' && RELEVANT_SESSION_EVENT_TYPES.has(String(entry?.event?.type ?? '')),
  )
}

function maxRelevantEventSeq(entries: unknown): number {
  if (!Array.isArray(entries)) return -1
  let max = -1
  for (const entry of entries) {
    if (entry?.type === 'event' && RELEVANT_SESSION_EVENT_TYPES.has(String(entry?.event?.type ?? ''))) {
      const seq = Number(entry?.event?.seq)
      if (Number.isFinite(seq) && seq > max) max = seq
    }
  }
  return max
}

function subscribeSessionUpdates(
  ctx: any,
  sessionId: string,
  onUpdate: () => void,
  opts?: { shouldSchedule?: () => boolean; debounceMs?: number },
): () => void {
  if (!sessionId) return () => {}
  const debounceMs = opts?.debounceMs ?? 250
  const shouldSchedule = opts?.shouldSchedule ?? (() => true)
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    if (!shouldSchedule()) return
    clearTimeout(timer)
    timer = setTimeout(onUpdate, debounceMs)
  }
  const offStatus = typeof ctx.remote?.$on === 'function'
    ? ctx.remote.$on('api-session/status', (sid: string, running: boolean) => {
        if (sid === sessionId && running === false && shouldSchedule()) {
          clearTimeout(timer)
          onUpdate()
        }
      })
    : undefined
  let offBinding: (() => void) | undefined
  let boundSource: any
  const attachBinding = () => {
    const binding = typeof ctx.sessions?.binding === 'function' ? ctx.sessions.binding(sessionId) : undefined
    const source = binding?.eventSource ?? binding?.session
    if (source === boundSource) return
    offBinding?.()
    offBinding = undefined
    boundSource = source
    if (typeof source?.subscribe === 'function') {
      let lastDurableSeq = typeof source.getSnapshot === 'function'
        ? maxRelevantEventSeq(source.getSnapshot()?.entries)
        : -1
      offBinding = source.subscribe(() => {
        if (typeof source.getSnapshot !== 'function') {
          schedule()
          return
        }
        const snap = source.getSnapshot()
        const change = snap?.change
        if (!change) {
          schedule()
          return
        }
        if (change.kind === 'prepend' || change.kind === 'settle-assistant') {
          return
        }
        if (change.kind === 'append') {
          if (!hasRelevantEventEntry(change.entries)) return
          const seq = maxRelevantEventSeq(change.entries)
          if (seq > lastDurableSeq) lastDurableSeq = seq
          schedule()
          return
        }
        if (change.kind === 'replace') {
          const seq = maxRelevantEventSeq(change.entries)
          if (seq > lastDurableSeq) {
            lastDurableSeq = seq
            schedule()
          }
        }
      })
    }
  }
  attachBinding()
  const offList = typeof ctx.sessions?.list?.subscribe === 'function'
    ? ctx.sessions.list.subscribe(attachBinding)
    : undefined
  return () => {
    clearTimeout(timer)
    if (typeof offStatus === 'function') offStatus()
    if (typeof offBinding === 'function') offBinding()
    if (typeof offList === 'function') offList()
  }
}

export interface BuilderStudioDeps {
  remote: any
  unwrapRemote: (result: any) => any
  useOverview: () => OverviewSnapshot
  snapshotOverview: () => OverviewSnapshot
  onOverview: (listener: (snapshot: OverviewSnapshot) => void) => () => void
  openWeb: (url: string) => Promise<void>
  openCapabilities: () => void
}

async function openBuilderDeliverable(ctx: any, sessionId: string): Promise<boolean> {
  const sidebarRight = ctx.sidebarRight
  if (!sessionId || typeof sidebarRight?.openResource !== 'function') return false
  await waitMounted(sidebarRight, sessionId, 4000).catch(() => false)
  const address = builderAddress(sessionId)
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      sidebarRight.openResource(address, {})
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/no session surface is mounted/i.test(msg) || attempt === 9) return false
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
  return false
}

interface CreativeSessionSnapshot {
  sessionId: string
  isCordis: boolean
  authorized: boolean
  owner: string
  label: BuilderLabelInfo | null
}

function labelsEqual(a: BuilderLabelInfo | null, b: BuilderLabelInfo | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.sessionId === b.sessionId
    && a.owner === b.owner
    && a.updatedAt === b.updatedAt
    && a.hasArtifacts === b.hasArtifacts
    && a.linkedAppId === b.linkedAppId
    && a.linkedAppSlug === b.linkedAppSlug
    && a.title === b.title
    && a.mission === b.mission
}

function creativeStatesEqual(a: CreativeSessionSnapshot, b: CreativeSessionSnapshot): boolean {
  return a.sessionId === b.sessionId
    && a.isCordis === b.isCordis
    && a.authorized === b.authorized
    && a.owner === b.owner
    && labelsEqual(a.label, b.label)
}

export function registerBuilderStudio(ctx: any, deps: BuilderStudioDeps) {
  const { remote, unwrapRemote, useOverview, snapshotOverview, onOverview, openWeb, openCapabilities } = deps

  const initialOverview = snapshotOverview()
  const initialList = ctx.sessions?.list?.getSnapshot?.()
  const initialSid = currentSessionOf(initialList)
  let storeState: CreativeSessionSnapshot = {
    sessionId: initialSid,
    isCordis: isCordisSessionInList(initialList, initialSid),
    authorized: isBuilderAuthorized(initialOverview),
    owner: initialOverview?.data?.me?.owner ?? '',
    label: null,
  }
  const storeListeners = new Set<() => void>()
  const subscribeStore = (listener: () => void) => {
    storeListeners.add(listener)
    return () => { storeListeners.delete(listener) }
  }
  const getStoreSnapshot = () => storeState
  const setStoreState = (next: CreativeSessionSnapshot) => {
    if (creativeStatesEqual(storeState, next)) return
    storeState = next
    for (const listener of storeListeners) listener()
  }

  // Single shared Creative Mode coordinator: deduplicates `builderLabel` RPCs across Header pills and drives auto-open
  ctx.effect(() => {
    const autoOpened = new Set<string>()
    let fetchSeq = 0
    let offActiveWatch: (() => void) | undefined

    const fetchLabel = async (sid: string) => {
      const current = storeState
      if (!current.authorized || !sid || typeof remote.builderLabel !== 'function') return
      const seq = ++fetchSeq
      const expectedOwner = current.owner
      try {
        const info = unwrapRemote(await remote.builderLabel({ sessionId: sid })) as BuilderLabelInfo | null
        if (seq !== fetchSeq || storeState.sessionId !== sid || storeState.owner !== expectedOwner) return
        setStoreState({ ...storeState, label: info })
        if (info && info.owner === expectedOwner && info.hasArtifacts && !autoOpened.has(sid)) {
          autoOpened.add(sid)
          await openBuilderDeliverable(ctx, sid)
        }
      } catch {
        // ignore transient RPC error
      }
    }

    const watchSession = (sid: string, authorized: boolean) => {
      offActiveWatch?.()
      offActiveWatch = authorized && sid
        ? subscribeSessionUpdates(ctx, sid, () => { void fetchLabel(sid) }, {
            shouldSchedule: () => storeState.isCordis || Boolean(storeState.label && storeState.label.owner === storeState.owner),
          })
        : undefined
    }

    const syncFromSources = () => {
      const prev = storeState
      const listSnap = ctx.sessions?.list?.getSnapshot?.()
      const nextSid = currentSessionOf(listSnap)
      const nextIsCordis = isCordisSessionInList(listSnap, nextSid)
      const ov = snapshotOverview()
      const nextAuth = isBuilderAuthorized(ov)
      const nextOwner = ov?.data?.me?.owner ?? ''

      const sidChanged = nextSid !== prev.sessionId
      const ownerChanged = nextOwner !== prev.owner
      const authChanged = nextAuth !== prev.authorized
      if (ownerChanged) autoOpened.clear()
      const shouldClearLabel = sidChanged || ownerChanged || !nextAuth
      if (shouldClearLabel) fetchSeq += 1

      const nextLabel = shouldClearLabel ? null : prev.label
      setStoreState({
        sessionId: nextSid,
        isCordis: nextIsCordis,
        authorized: nextAuth,
        owner: nextOwner,
        label: nextLabel,
      })

      if (sidChanged || ownerChanged || authChanged) {
        watchSession(nextSid, nextAuth)
        if (nextAuth && nextSid) void fetchLabel(nextSid)
      }
    }

    const offOverview = onOverview(syncFromSources)
    const offSessions = ctx.sessions?.list?.subscribe?.(syncFromSources)

    watchSession(storeState.sessionId, storeState.authorized)
    if (storeState.authorized && storeState.sessionId) {
      void fetchLabel(storeState.sessionId)
    }

    return () => {
      offActiveWatch?.()
      offOverview()
      if (typeof offSessions === 'function') offSessions()
    }
  })

  function useCreativeSessionState() {
    const snap = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot)
    const hasOwnedRecord = Boolean(snap.authorized && snap.label && snap.label.owner === snap.owner)
    const isCreative = Boolean(snap.authorized && (snap.isCordis || hasOwnedRecord))
    return { ...snap, isCreative }
  }

  function HeaderDeliverableButton() {
    const { sessionId, authorized, label, isCreative } = useCreativeSessionState()
    if (!authorized || !isCreative || !sessionId) return null
    const hasArtifacts = Boolean(label?.hasArtifacts)
    return (
      <button
        type="button"
        className={css.capTrigger}
        title={hasArtifacts ? '查看或预览本会话产出的微应用与连接' : '打开成果与交付预览面板'}
        onClick={() => { void openBuilderDeliverable(ctx, sessionId) }}
      >
        {hasArtifacts && <span className={css.capDot} aria-hidden="true" />}
        <span>成果与交付</span>
      </button>
    )
  }

  function HeaderCapabilityPill() {
    const { authorized, isCreative } = useCreativeSessionState()
    const [capabilities, setCapabilities] = useState<BuilderCapabilitiesSnapshot>()
    const [loading, setLoading] = useState(false)

    const refresh = useCallback(async () => {
      if (!authorized || typeof remote.builderCapabilities !== 'function') return
      setLoading(true)
      try {
        setCapabilities(unwrapRemote(await remote.builderCapabilities()) as BuilderCapabilitiesSnapshot)
      } catch {
        // ignore transient error
      } finally {
        setLoading(false)
      }
    }, [authorized])

    useEffect(() => {
      if (authorized && isCreative) void refresh()
    }, [authorized, isCreative, refresh])

    if (!authorized || !isCreative) return null
    return (
      <BuilderCapabilityBadge
        snapshot={capabilities}
        loading={loading}
        onRefresh={() => { void refresh() }}
        onOpenCapabilities={openCapabilities}
      />
    )
  }

  function DeliverableTab(props: any) {
    const info = props.useTabInfo?.()
    const address = info?.tab?.navigation?.address || info?.tab?.contentId || ''
    const visible = info?.tab?.visible !== false
    const sessionId = props.sessionId || parseBuilderAddress(address) || currentSessionOf(ctx.sessions?.list?.getSnapshot?.())
    const overview = useOverview()
    const owner = overview.data?.me?.owner ?? ''

    const loadDeliverables = useCallback(
      async (appId?: number) => unwrapRemote(await remote.builderDeliverables({ sessionId, ...(appId ? { appId } : {}) })) as BuilderDeliverablesSnapshot,
      [sessionId],
    )
    const readWidgetData = useCallback(
      async (assetId: number, pane: string, widget: number) => unwrapRemote(await remote.builderWidgetData({ assetId, pane, widget })) as WidgetData,
      [],
    )
    const linkApp = useCallback(
      async (appId: number, slug: string) => { await unwrapRemote(await remote.updateBuilderProject({ sessionId, linkedAppId: appId, linkedAppSlug: slug })) },
      [sessionId],
    )
    const submitApp = useCallback(
      async (id: number, version: number) => unwrapRemote(await remote.submitBuilderApp({ id, version })) as { ok: boolean; error?: string },
      [],
    )
    const sendPromptToSession = useCallback(
      async (text: string) => { await sendToSession(ctx, sessionId, text) },
      [sessionId],
    )
    const subscribeSessionIdle = useCallback(
      (listener: () => void) => subscribeSessionUpdates(ctx, sessionId, listener),
      [sessionId],
    )

    if (!isBuilderAuthorized(overview)) {
      return <p style={{ padding: 16, fontSize: 13, opacity: 0.7 }}>请先登录企业账号查看会话成果与预览。</p>
    }
    if (!sessionId) {
      return <p style={{ padding: 16, fontSize: 13, opacity: 0.7 }}>请选择一个创造模式会话。</p>
    }

    return (
      <BuilderDeliverablePane
        key={`${owner}:${sessionId}`}
        sessionId={sessionId}
        visible={visible}
        loadDeliverables={loadDeliverables}
        readWidgetData={readWidgetData}
        linkApp={linkApp}
        submitApp={submitApp}
        sendPromptToSession={sendPromptToSession}
        openWeb={openWeb}
        subscribeSessionIdle={subscribeSessionIdle}
      />
    )
  }

  // Compact header utility actions ONLY on Creative Mode / cordis sessions
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'ent-builder-deliverables',
    order: 88,
    label: '成果与交付',
  }, HeaderDeliverableButton))

  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'ent-builder-capabilities',
    order: 90,
    label: '本地能力',
  }, HeaderCapabilityPill))

  // Unified right-sidebar deliverable canvas tab for Creative Mode sessions
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: builderTabId,
    kind: builderKind,
    patterns: [`${builderScheme}**`],
    keepMounted: true,
    title: () => '成果与交付',
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: builderTabId,
  }, DeliverableTab))
}
