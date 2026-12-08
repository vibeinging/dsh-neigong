// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuilderStudio } from '../src/builder-studio-client.js'
import type { OverviewSnapshot } from '../src/overview.js'
import { BuilderDeliverablePane } from '../src/client/builder-deliverable-pane.js'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function createOverviewMock(initial: OverviewSnapshot) {
  let snap = initial
  const listeners = new Set<(s: OverviewSnapshot) => void>()
  const subscribe = (fn: () => void) => {
    listeners.add(fn as (s: OverviewSnapshot) => void)
    return () => { listeners.delete(fn as (s: OverviewSnapshot) => void) }
  }
  const getSnapshot = () => snap
  return {
    useOverview: () => useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
    snapshotOverview: () => snap,
    onOverview: (fn: (s: OverviewSnapshot) => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    emit: (next: OverviewSnapshot) => {
      snap = next
      for (const fn of listeners) fn(snap)
    },
  }
}

describe('Option A: Native Creative Mode conversation integration', () => {
  it('registers NO standalone sidebar panel/main route, renders header utilities ONLY on cordis/creative sessions, and auto-opens right Deliverable canvas only when artifacts exist', async () => {
    const slotEntries: { slot: string; id?: string; key?: string; label?: string; component?: any }[] = []
    const sessionListeners = new Set<() => void>()
    const remoteListeners = new Map<string, Set<(...args: any[]) => void>>()
    const eventSourceListeners = new Map<string, Set<() => void>>()
    const eventSources = new Map<string, { subscribe: (fn: () => void) => () => void }>()
    for (const sid of ['session-std-1', 'session-cordis-empty', 'session-cordis-app', 'session-cordis-stream']) {
      const set = new Set<() => void>()
      eventSourceListeners.set(sid, set)
      eventSources.set(sid, {
        subscribe: (fn: () => void) => {
          set.add(fn)
          return () => { set.delete(fn) }
        },
      })
    }
    const openResource = vi.fn()

    let sessionsSnap: any = {
      current: 'session-std-1',
      byId: {
        'session-std-1': { id: 'session-std-1', projectionValues: { agentPreset: 'standard' } },
        'session-cordis-empty': { id: 'session-cordis-empty', projectionValues: { agentPreset: 'cordis' } },
        'session-cordis-app': { id: 'session-cordis-app', projectionValues: { agentPreset: 'cordis' } },
        'session-cordis-stream': { id: 'session-cordis-stream', projectionValues: { agentPreset: 'cordis' } },
      },
    }

    const labels: Record<string, any> = {
      'session-std-1': null,
      'session-cordis-empty': null,
      'session-cordis-stream': null,
      'session-cordis-app': {
        sessionId: 'session-cordis-app',
        title: '创造模式会话',
        mission: 'general',
        owner: 'o-emp',
        hasArtifacts: true,
        linkedAppId: 88,
        linkedAppSlug: 'weaver-expense',
      },
    }

    const ctx = {
      effect: (fn: () => void | (() => void)) => fn(),
      slots: {
        inject: (slot: string, factory: () => () => void) => factory(),
        register: (opts: { name: string; id?: string; key?: string; label?: string }, component?: any) => {
          slotEntries.push({ slot: opts.name, id: opts.id, key: opts.key, label: opts.label, component })
          return () => {}
        },
      },
      sidebarRightTabs: { register: vi.fn(() => () => {}) },
      sidebarRight: { openResource },
      sessions: {
        binding: (sid: string) => {
          const eventSource = eventSources.get(sid)
          return eventSource ? { sessionId: sid, eventSource } : undefined
        },
        list: {
          getSnapshot: () => sessionsSnap,
          subscribe: (fn: () => void) => {
            sessionListeners.add(fn)
            return () => { sessionListeners.delete(fn) }
          },
        },
      },
      remote: {
        $on: (event: string, fn: (...args: any[]) => void) => {
          const set = remoteListeners.get(event) ?? new Set()
          set.add(fn)
          remoteListeners.set(event, set)
          return () => { set.delete(fn) }
        },
      },
    }

    const overview = createOverviewMock({
      busy: false,
      failed: false,
      data: {
        me: { user_id: 1, owner: 'o-emp', username: '普通员工', department: '市场', token_prefix: 'ent_', can_connect: false, can_develop_extensions: false },
        models: ['deepseek-chat'],
        version: '1.0.14',
      },
    })

    const builderCapabilities = vi.fn(async () => ({
      readyCount: 4,
      totalCount: 4,
      subagentsReady: true,
      agentTeamsReady: true,
      items: [
        { id: 'cua', label: '本机看屏 · Computer Use', ready: true, detail: '已就绪' },
        { id: 'browser', label: '浏览器探测 · DevTools', ready: true, detail: '已就绪' },
        { id: 'legacy_probe', label: '系统勘测 · legacy-probe', ready: true, detail: '已安装' },
        { id: 'team_gateway', label: 'AI 开发团队 · 协作与创造', ready: true, detail: '团队就绪' },
      ],
    }))

    const builderLabel = vi.fn(async ({ sessionId }: { sessionId: string }) => labels[sessionId] ?? null)

    registerBuilderStudio(ctx, {
      remote: { builderCapabilities, builderLabel },
      unwrapRemote: x => x,
      useOverview: overview.useOverview,
      snapshotOverview: overview.snapshotOverview,
      onOverview: overview.onOverview,
      openWeb: vi.fn(async () => {}),
      openCapabilities: vi.fn(),
    })

    // 1. Standalone sidebar panel & main route MUST NOT be registered
    expect(slotEntries.some(e => e.slot === 'sidebar.panellist')).toBe(false)
    expect(slotEntries.some(e => e.slot === 'main')).toBe(false)

    // Header utilities & right pane tab ARE registered
    const delivBtnEntry = slotEntries.find(e => e.slot === 'conversation.session.header.utilities' && e.id === 'ent-builder-deliverables')
    const capPillEntry = slotEntries.find(e => e.slot === 'conversation.session.header.utilities' && e.id === 'ent-builder-capabilities')
    expect(delivBtnEntry).toBeTruthy()
    expect(capPillEntry).toBeTruthy()
    expect(slotEntries.some(e => e.slot === 'sidebar.right.pane.tab')).toBe(true)

    const HeaderDeliv = delivBtnEntry!.component
    const HeaderCap = capPillEntry!.component

    // 2. On standard session: ZERO Creative Mode utilities rendered & zero auto-open
    const rendered = render(
      <>
        <HeaderDeliv />
        <HeaderCap />
      </>,
    )
    expect(rendered.queryByRole('button', { name: '成果与交付' })).toBeNull()
    expect(rendered.queryByRole('button', { name: /本地能力/ })).toBeNull()
    expect(openResource).not.toHaveBeenCalled()

    // 3. Switch to empty cordis session -> header utilities appear, Hover/Pin works, NO auto-open right pane yet!
    sessionsSnap = { ...sessionsSnap, current: 'session-cordis-empty' }
    for (const fn of sessionListeners) fn()

    const delivBtn = await rendered.findByRole('button', { name: '成果与交付' })
    const capPill = await rendered.findByRole('button', { name: /本地能力 4\/4/ })
    expect(openResource).not.toHaveBeenCalled()

    fireEvent.mouseEnter(capPill)
    expect(await rendered.findByRole('dialog', { name: '本机 Host 武器库体检' })).toBeTruthy()
    fireEvent.click(capPill)
    fireEvent.click(delivBtn)
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('dsh-resource://ent-builder/session-cordis-empty', {}))

    openResource.mockClear()

    // 4. When artifact appears on session-cordis-empty and turn finishes -> auto-opens once!
    labels['session-cordis-empty'] = {
      sessionId: 'session-cordis-empty',
      title: '创造模式会话',
      mission: 'general',
      owner: 'o-emp',
      hasArtifacts: true,
      linkedAppId: 90,
      linkedAppSlug: 'personal-tool',
    }
    for (const fn of remoteListeners.get('api-session/status') ?? []) {
      fn('session-cordis-empty', false)
    }
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('dsh-resource://ent-builder/session-cordis-empty', {}))
    expect(openResource).toHaveBeenCalledTimes(1)

    // Subsequent status=false on same session does NOT hijack focus again
    for (const fn of remoteListeners.get('api-session/status') ?? []) {
      fn('session-cordis-empty', false)
    }
    await new Promise(r => setTimeout(r, 30))
    expect(openResource).toHaveBeenCalledTimes(1)

    // 5. Switching to another cordis session that already holds artifacts auto-opens its deliverable tab cleanly
    openResource.mockClear()
    sessionsSnap = { ...sessionsSnap, current: 'session-cordis-app' }
    for (const fn of sessionListeners) fn()
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('dsh-resource://ent-builder/session-cordis-app', {}))

    // 6. Standard session eventSource updates never query builderLabel or trigger auto-open
    openResource.mockClear()
    builderLabel.mockClear()
    for (const fn of eventSourceListeners.get('session-std-1') ?? []) fn()
    await new Promise(r => setTimeout(r, 320))
    expect(openResource).not.toHaveBeenCalled()
    expect(builderLabel).not.toHaveBeenCalled()

    // 7. Active cordis session eventSource update (e.g. tool/result + turn/end without api-session/status) triggers auto-open
    sessionsSnap = { ...sessionsSnap, current: 'session-cordis-stream' }
    for (const fn of sessionListeners) fn()
    await waitFor(() => expect(builderLabel).toHaveBeenCalledWith({ sessionId: 'session-cordis-stream' }))
    expect(openResource).not.toHaveBeenCalled()
    labels['session-cordis-stream'] = {
      sessionId: 'session-cordis-stream',
      title: '创造模式会话',
      mission: 'general',
      owner: 'o-emp',
      hasArtifacts: true,
      linkedAppId: 91,
      linkedAppSlug: 'streamed-tool',
    }
    for (const fn of eventSourceListeners.get('session-cordis-stream') ?? []) fn()
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('dsh-resource://ent-builder/session-cordis-stream', {}))
  })

  it('renders live draft micro-app preview, collapsible connections, and two-step submit review in BuilderDeliverablePane', async () => {
    const submitApp = vi.fn(async () => ({ ok: true }))
    const loadDeliverables = vi.fn(async () => ({
      base: 'https://neigong.test',
      linkedConnections: ['weaver-oa'],
      gates: {
        lastReplay: { at: new Date().toISOString(), ok: true, summary: 'replay ok' },
        lastValidate: { at: new Date().toISOString(), ok: true, summary: 'validate ok' },
      },
      apps: [{ id: 88, slug: 'weaver-expense', title: '部门报销审单台', status: 'draft' }],
      selectedApp: {
        id: 88,
        slug: 'weaver-expense',
        title: '部门报销审单台',
        status: 'draft',
        version: 2,
        detail_url: 'https://neigong.test/assets/88',
        workbench: {
          panes: [{
            id: 'home',
            type: 'panel' as const,
            title: '概览',
            widgets: [{
              type: 'metric' as const,
              title: '待审批报销单',
              source: { connection: 'weaver-oa', tool: 'list_expenses' },
              field: 'count',
              format: 'number',
            }],
          }],
        },
      },
      connections: [
        { id: 11, slug: 'weaver-oa', title: '泛微 E9 报销接口', description: '部门隔离', state: 'ready', detail_url: 'https://neigong.test/assets/11' },
      ],
    }))

    const pane = render(
      <BuilderDeliverablePane
        sessionId="session-11111111-1111-4111-8111-111111111111"
        visible
        loadDeliverables={loadDeliverables}
        readWidgetData={async () => ({ value: { count: 12 } })}
        linkApp={vi.fn(async () => {})}
        submitApp={submitApp}
        sendPromptToSession={vi.fn(async () => {})}
        openWeb={vi.fn(async () => {})}
      />,
    )

    expect(await pane.findByText('待审批报销单')).toBeTruthy()
    expect(await pane.findByText('12')).toBeTruthy()
    expect(pane.getByText('Replay 实测')).toBeTruthy()
    expect(pane.getByText('1 个已建连')).toBeTruthy()
    expect(pane.getByText('Validate 校验')).toBeTruthy()
    expect(pane.getByText('底层连接器（1）')).toBeTruthy()

    fireEvent.click(pane.getByRole('button', { name: '提交审核上架' }))
    fireEvent.click(pane.getByRole('button', { name: '确认提交 v2' }))
    await waitFor(() => expect(submitApp).toHaveBeenCalledWith(88, 2))
  })

  it('renders unified calm Creative Mode state when no artifacts exist and hides connection gates on app-only upgrade', async () => {
    const emptyPane = render(
      <BuilderDeliverablePane
        sessionId="session-22222222-2222-4222-8222-222222222222"
        visible
        loadDeliverables={async () => ({
          base: 'https://neigong.test',
          canConnect: false,
          canPublishApps: false,
          linkedConnections: [],
          apps: [],
          connections: [],
        })}
        readWidgetData={async () => ({ error: 'unused' })}
        linkApp={vi.fn(async () => {})}
        submitApp={vi.fn(async () => ({ ok: false }))}
        sendPromptToSession={vi.fn(async () => {})}
        openWeb={vi.fn(async () => {})}
      />,
    )

    expect(await emptyPane.findByText('创造模式已就绪')).toBeTruthy()
    expect(emptyPane.queryByLabelText('交付门禁检查')).toBeNull()
    expect(emptyPane.queryByRole('button', { name: '提交审核上架' })).toBeNull()

    cleanup()

    const upgradePane = render(
      <BuilderDeliverablePane
        sessionId="session-33333333-3333-4333-8333-333333333333"
        visible
        loadDeliverables={async () => ({
          base: 'https://neigong.test',
          canConnect: true,
          canPublishApps: true,
          linkedConnections: [],
          apps: [{ id: 88, slug: 'weaver-expense', title: '部门报销审单台', status: 'published' }],
          selectedApp: {
            id: 88,
            slug: 'weaver-expense',
            title: '部门报销审单台',
            status: 'published',
            version: 1,
            detail_url: 'https://neigong.test/assets/88',
            workbench: {
              panes: [{
                id: 'home',
                type: 'panel',
                title: '概览',
                widgets: [{ type: 'metric', title: '待审批', field: 'count' }],
              }],
            },
          },
          connections: [],
        })}
        readWidgetData={async () => ({ value: { count: 9 } })}
        linkApp={vi.fn(async () => {})}
        submitApp={vi.fn(async () => ({ ok: true }))}
        sendPromptToSession={vi.fn(async () => {})}
        openWeb={vi.fn(async () => {})}
      />,
    )

    expect(await upgradePane.findByText('当前线上版本 v1（预览对照）')).toBeTruthy()
    expect(upgradePane.getByText('Validate 校验')).toBeTruthy()
    expect(upgradePane.queryByText('Replay 实测')).toBeNull()
    expect(upgradePane.queryByText('会话连接')).toBeNull()
    expect(upgradePane.queryByText(/底层连接器/)).toBeNull()
  })

  it('deduplicates builderLabel RPCs, filters transient streaming chunks, clears stale label dot immediately, stabilizes DeliverableTab, isolates cross-account pane, and refreshes widgets without flashing', async () => {
    const slotEntries: { slot: string; id?: string; key?: string; component?: any }[] = []
    const sessionListeners = new Set<() => void>()
    const sourceListeners = new Map<string, Set<() => void>>()
    const sourceSnapshots = new Map<string, any>()
    const eventSources = new Map<string, { subscribe: (fn: () => void) => () => void; getSnapshot: () => any }>()
    for (const sid of ['sid-a', 'sid-b', 'sid-stream']) {
      const set = new Set<() => void>()
      sourceListeners.set(sid, set)
      sourceSnapshots.set(sid, { entries: [], hasMore: false, revision: 0, change: { kind: 'replace', entries: [] } })
      eventSources.set(sid, {
        subscribe: (fn: () => void) => {
          set.add(fn)
          return () => { set.delete(fn) }
        },
        getSnapshot: () => sourceSnapshots.get(sid),
      })
    }
    const emitSource = (sid: string, change: any, seqEntries?: any[]) => {
      const prev = sourceSnapshots.get(sid)
      sourceSnapshots.set(sid, {
        entries: seqEntries ?? prev.entries,
        hasMore: false,
        revision: prev.revision + 1,
        change,
      })
      for (const fn of sourceListeners.get(sid) ?? []) fn()
    }

    const openResource = vi.fn()
    let sessionsSnap: any = {
      current: 'sid-a',
      byId: {
        'sid-a': { id: 'sid-a', projectionValues: { agentPreset: 'cordis' } },
        'sid-b': { id: 'sid-b', projectionValues: { agentPreset: 'cordis' } },
        'sid-stream': { id: 'sid-stream', projectionValues: { agentPreset: 'cordis' } },
      },
    }

    const ctx = {
      effect: (fn: () => void | (() => void)) => fn(),
      slots: {
        inject: (slot: string, factory: () => () => void) => factory(),
        register: (opts: { name: string; id?: string; key?: string }, component?: any) => {
          slotEntries.push({ slot: opts.name, id: opts.id, key: opts.key, component })
          return () => {}
        },
      },
      sidebarRightTabs: { register: vi.fn(() => () => {}) },
      sidebarRight: { openResource },
      sessions: {
        binding: (sid: string) => eventSources.has(sid) ? { sessionId: sid, eventSource: eventSources.get(sid) } : undefined,
        list: {
          getSnapshot: () => sessionsSnap,
          subscribe: (fn: () => void) => {
            sessionListeners.add(fn)
            return () => { sessionListeners.delete(fn) }
          },
        },
      },
      remote: { $on: () => () => {} },
    }

    const overview = createOverviewMock({
      busy: false,
      failed: false,
      data: {
        me: { user_id: 1, owner: 'owner-A', username: '用户A', department: '市场', token_prefix: 'ent_', can_connect: true, can_develop_extensions: false },
        models: ['deepseek-chat'],
        version: '1.0.14',
      },
    })

    let pendingResolveB: ((v: any) => void) | undefined
    const labelMap: Record<string, any> = {
      'sid-a': { sessionId: 'sid-a', title: 'A', mission: 'general', owner: 'owner-A', hasArtifacts: true, updatedAt: '1' },
      'sid-stream': null,
    }
    const builderLabel = vi.fn(({ sessionId }: { sessionId: string }) => {
      if (sessionId === 'sid-b') {
        return new Promise(resolve => { pendingResolveB = resolve })
      }
      return Promise.resolve(labelMap[sessionId] ?? null)
    })

    let appMetrics: Record<string, { value?: { count: number } }> = {
      'owner-A': { value: { count: 12 } },
      'owner-B': { value: { count: 99 } },
    }
    const loadDeliverables = vi.fn(async () => ({
      base: 'https://neigong.test',
      linkedConnections: [],
      apps: [{ id: 88, slug: 'app-x', title: `应用(${overview.snapshotOverview().data?.me?.owner})`, status: 'draft' }],
      selectedApp: {
        id: 88,
        slug: 'app-x',
        title: `应用(${overview.snapshotOverview().data?.me?.owner})`,
        status: 'draft',
        version: 2,
        detail_url: 'https://neigong.test/assets/88',
        workbench: {
          panes: [{
            id: 'home',
            type: 'panel' as const,
            title: '概览',
            widgets: [{ type: 'metric' as const, title: '待审批', source: { connection: 'oa', tool: 'list' }, field: 'count', format: 'number' }],
          }],
        },
      },
      connections: [],
    }))

    let resolveNextWidget: ((val: any) => void) | undefined
    let deferNextWidget = false
    const readWidgetData = vi.fn(() => {
      const owner = overview.snapshotOverview().data?.me?.owner ?? 'owner-A'
      if (deferNextWidget) {
        deferNextWidget = false
        return new Promise(resolve => { resolveNextWidget = resolve })
      }
      return Promise.resolve(appMetrics[owner])
    })

    registerBuilderStudio(ctx, {
      remote: {
        builderCapabilities: vi.fn(async () => ({ readyCount: 1, totalCount: 1, subagentsReady: true, agentTeamsReady: true, items: [] })),
        builderLabel,
        builderDeliverables: loadDeliverables,
        builderWidgetData: readWidgetData,
        submitBuilderApp: vi.fn(async () => ({ ok: true })),
        updateBuilderProject: vi.fn(async () => ({})),
      },
      unwrapRemote: x => x,
      useOverview: overview.useOverview,
      snapshotOverview: overview.snapshotOverview,
      onOverview: overview.onOverview,
      openWeb: vi.fn(async () => {}),
      openCapabilities: vi.fn(),
    })

    const HeaderDeliv = slotEntries.find(e => e.id === 'ent-builder-deliverables')!.component
    const HeaderCap = slotEntries.find(e => e.id === 'ent-builder-capabilities')!.component
    const DeliverableTab = slotEntries.find(e => e.slot === 'sidebar.right.pane.tab')!.component

    // Wait for initial effect check on sid-a: builderLabel called ONCE across all consumers
    await waitFor(() => expect(builderLabel).toHaveBeenCalledTimes(1))
    expect(builderLabel).toHaveBeenCalledWith({ sessionId: 'sid-a' })

    const view = render(
      <>
        <HeaderDeliv />
        <HeaderCap />
        <DeliverableTab
          useTabInfo={() => ({ tab: { navigation: { address: 'dsh-resource://ent-builder/sid-a' }, visible: true } })}
        />
      </>,
    )

    // Green dot present for sid-a, and NO extra builderLabel calls from mounting HeaderDeliv + HeaderCap
    await waitFor(() => expect(view.container.querySelector('[aria-hidden="true"]')).toBeTruthy())
    expect(builderLabel).toHaveBeenCalledTimes(1)
    expect(await view.findByText('12')).toBeTruthy()

    // Switch to sid-b (pending): green dot clears IMMEDIATELY before builderLabel resolves
    builderLabel.mockClear()
    sessionsSnap = { ...sessionsSnap, current: 'sid-b' }
    for (const fn of sessionListeners) fn()
    await waitFor(() => expect(builderLabel).toHaveBeenCalledTimes(1))
    expect(view.container.querySelector('button[title*="产出的微应用"] span[aria-hidden="true"]')).toBeNull()
    pendingResolveB?.(null)

    // Switch to sid-stream: transient streaming chunks, prepend, settle-assistant cause ZERO builderLabel calls
    builderLabel.mockClear()
    openResource.mockClear()
    sessionsSnap = { ...sessionsSnap, current: 'sid-stream' }
    for (const fn of sessionListeners) fn()
    await waitFor(() => expect(builderLabel).toHaveBeenCalledTimes(1))
    builderLabel.mockClear()

    emitSource('sid-stream', {
      kind: 'append',
      entries: [{ type: 'transient', event: { type: 'assistant/live-chunk', seq: 1, time: 1, data: {} } }],
    })
    emitSource('sid-stream', { kind: 'prepend', entries: [{ type: 'event', event: { type: 'tool/result', seq: 0 } }] })
    emitSource('sid-stream', { kind: 'settle-assistant', attemptId: 'a1' })
    await new Promise(r => setTimeout(r, 320))
    expect(builderLabel).not.toHaveBeenCalled()

    // Durable tool/result triggers builderLabel & autoOpen cleanly
    labelMap['sid-stream'] = { sessionId: 'sid-stream', title: 'S', mission: 'general', owner: 'owner-A', hasArtifacts: true, updatedAt: '2' }
    emitSource('sid-stream', { kind: 'append', entries: [{ type: 'event', event: { type: 'tool/result', seq: 2 } }] })
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('dsh-resource://ent-builder/sid-stream', {}))
    expect(builderLabel).toHaveBeenCalledTimes(1)

    // DeliverableTab prop stability: overview tick does NOT reload or disarm submit confirmation
    loadDeliverables.mockClear()
    fireEvent.click(view.getByRole('button', { name: '提交审核上架' }))
    expect(view.getByRole('button', { name: '确认提交 v2' })).toBeTruthy()
    overview.emit({
      busy: false,
      failed: false,
      data: {
        me: { user_id: 1, owner: 'owner-A', username: '用户A', department: '市场', token_prefix: 'ent_', can_connect: true, can_develop_extensions: false },
        models: ['deepseek-chat'],
        version: '1.0.15',
      },
    })
    await new Promise(r => setTimeout(r, 30))
    expect(loadDeliverables).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: '确认提交 v2' })).toBeTruthy()

    // Background refresh keeps '12' visible (non-flashing) while updating in place to '18'
    deferNextWidget = true
    appMetrics['owner-A'] = { value: { count: 18 } }
    emitSource('sid-a', { kind: 'append', entries: [{ type: 'event', event: { type: 'turn/end', seq: 3 } }] })
    await waitFor(() => expect(readWidgetData).toHaveBeenCalledTimes(2))
    expect(view.getByText('12')).toBeTruthy() // NOT blanked during background fetch!
    resolveNextWidget?.({ value: { count: 18 } })
    expect(await view.findByText('18')).toBeTruthy()

    // Cross-account owner change remounts DeliverableTab cleanly with Account B's title & data
    overview.emit({
      busy: false,
      failed: false,
      data: {
        me: { user_id: 2, owner: 'owner-B', username: '用户B', department: '研发', token_prefix: 'ent_', can_connect: true, can_develop_extensions: false },
        models: ['deepseek-chat'],
        version: '1.0.15',
      },
    })
    expect(await view.findByText('应用(owner-B)')).toBeTruthy()
    expect(await view.findByText('99')).toBeTruthy()
  })
})
