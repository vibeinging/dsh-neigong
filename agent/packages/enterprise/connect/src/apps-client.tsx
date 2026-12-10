import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, IconAppsAddOutlineRegular, IconChecklistOutlineMedium, IconUsersOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { fillInputWhenReady, openSession, resolveWorkspaceId } from './host-session.js'
import { defaultAppPrompt } from './apps-view.js'
import type { CatalogApp } from './skills.js'
import type { AppBindingMap } from './app-bindings.js'
import { createWebOpener } from './web-link.js'
import { expertDraft, ExpertTask } from './client/expert-task.js'
import { AppStore, entryAction, type StoreApp } from './client/app-store.js'
import { CapabilityEntry, CapabilityTab, StatusPill } from './client/capability-center.js'
import { personalSources } from './document-source.js'
import { capabilityActions, useExpertLabel } from './capability-actions.js'
import { EmployeeWorkbench, type RecentSessionItem, type WorkbenchData } from './client/employee-workbench.js'
import type { UserNotificationView } from './overview.js'
import { EnterpriseAppsPage } from './client/enterprise-apps-page.js'
import { FeatureRequestDialog, type MyFeatureRequestRecord } from './client/feature-request-dialog.js'
import { TeamPermissionsPage, type ScopedGrantItem, type ScopedMemberItem, type ScopedRequestItem, type ScopedScopeSummary } from './client/team-permissions-page.js'
import { fillPrompt, type WorkbenchAction } from './workbench.js'
import type { WidgetData, WidgetRequest } from './workbench-host.js'
import centerCSS from './client/capability-center.module.css'
import { SignInLayout } from './client/sign-in-layout.js'

const WORKBENCH = 'workbench'
const WORKBENCH_PANEL = 'ent-workbench'
const APPS_PANEL = 'ent-apps'
export const TEAM_PERMS_PANEL = 'ent-team-permissions'

interface AppsSnapshot {
  owner: string
  apps: CatalogApp[]
  available: CatalogApp[]
  bindings: AppBindingMap
  busy: boolean
  failed: boolean
}

interface Overview {
  data?: {
    me?: {
      user_id?: number
      username: string
      department?: string
      token_prefix: string
      owner?: string
      can_connect?: boolean
      can_publish_apps?: boolean
      can_creative?: boolean
      can_manage_scoped_permissions?: boolean
      pending_scoped_approvals?: number
      unread_notifications?: number
      notifications?: UserNotificationView[]
      scoped_admin_grants?: unknown[]
    }
    usage?: {
      quota: {
        month_tokens: number
        monthly_token_limit: number | null
        monthly_cost_limit_fen?: number | null
        month_cost_fen?: number
      }
    }
  }
  failed: boolean
}

interface PluginNavigation {
  openList?: () => void
  selectTab?: (tabId: string) => void
  openTab?: (tabId: string) => void
}

export function hasTeamPermissionConsole(me?: NonNullable<Overview['data']>['me']): boolean {
  if (!me) return false
  return Boolean(me.can_manage_scoped_permissions || (Array.isArray(me.scoped_admin_grants) && me.scoped_admin_grants.length > 0))
}

export function registerApps(
  ctx: any,
  remote: any,
  useOverview: () => Overview,
  unwrapRemote: (result: any) => any,
  ConnectionControls: () => ReactNode,
  onLogout?: () => Promise<void>,
  opts?: {
    onOverview?: (listener: (snapshot: Overview) => void) => () => void
    snapshotOverview?: () => Overview
    refreshOverview?: () => Promise<void>
  },
) {
  const empty: AppsSnapshot = { owner: '', apps: [], available: [], bindings: {}, busy: false, failed: false }
  let snapshot = empty
  let generation = 0
  let started = false
  let loaded = false
  const listeners = new Set<() => void>()
  const update = (patch: Partial<AppsSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }

  let inflight: Promise<void> | null = null
  const doRefresh = async (force = false) => {
    if (inflight) {
      if (!force) return inflight
      await inflight.catch(() => undefined)
    }
    const run = (async () => {
      const epoch = generation
      if (!snapshot.owner) return
      update({ busy: true })
      try {
        const result = unwrapRemote(await remote.appDirectory())
        if (epoch !== generation) return
        if (result.owner !== snapshot.owner) throw new Error('企业账号已切换')
        update({ apps: result.apps, available: result.available, bindings: result.bindings, failed: false })
      } catch {
        if (epoch === generation) update({ apps: [], available: [], bindings: {}, failed: true })
      } finally {
        if (epoch === generation) { loaded = true; update({ busy: false }) }
      }
    })()
    inflight = run
    try { await run } finally { if (inflight === run) inflight = null }
  }
  const setOwner = (owner: string) => {
    if (owner === snapshot.owner) return
    generation++
    inflight = null
    loaded = false
    update({ ...empty, owner })
    if (owner) void loadApps()
  }
  const loadApps = (force = false) => {
    started = true
    return doRefresh(force)
  }
  const refresh = (force = false) => doRefresh(force)
  const subscribeApps = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  ctx.effect(() => {
    const timer = setInterval(() => { if (started) void refresh() }, 60_000)
    return () => clearInterval(timer)
  })
  const useApps = () => {
    const [local, setLocal] = useState(snapshot)
    useEffect(() => {
      const dispose = subscribeApps(() => setLocal(snapshot))
      setLocal(snapshot)
      void loadApps()
      return dispose
    }, [])
    return local
  }

  let workbenchOpener: ((app: CatalogApp, sessionId: string, force?: boolean) => Promise<boolean>) | undefined
  const boundBlankSession = (app: CatalogApp) => {
    const id = snapshot.bindings[app.name]?.sessionId
    if (!id) return undefined
    const sessions = ctx.sessions.list.getSnapshot()
    const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds
    const row = sessions.byId?.[id]
    return row && !archived?.includes(id) && row.blank === true ? id : undefined
  }
  const prepare = async (app: CatalogApp, reuseBlank = true) => {
    const owner = snapshot.owner
    const epoch = generation
    if (!owner || !snapshot.apps.some(item => item.name === app.name)) throw new Error('应用目录已刷新，请重新打开')
    const previous = reuseBlank ? boundBlankSession(app) : undefined
    const id = unwrapRemote(await remote.openAppSession({ owner, name: app.name, workspaceId: await resolveWorkspaceId(ctx), resumeId: previous }))
    if (epoch !== generation || typeof id !== 'string') throw new Error('企业账号已切换，请重新打开')
    update({ bindings: { ...snapshot.bindings, [app.name]: { sessionId: id, updatedAt: new Date().toISOString() } } })
    return { id, resumed: id === previous }
  }
  /** 点击应用：切到空白对话首页、展开右侧工作台，并在输入框预填友好中文基础文案供用户修改后发送（不自动发送）。 */
  const open = async (app: CatalogApp, starter?: string, replaceDraft = false) => {
    const { id, resumed } = await prepare(app, true)
    await openSession(ctx, id)
    const draft = defaultAppPrompt(app, starter)
    await Promise.all([
      workbenchOpener?.(app, id),
      draft ? fillInputWhenReady(ctx, draft, id, replaceDraft ? { replace: true } : { onlyIfEmpty: resumed }) : Promise.resolve(true),
    ])
    return ''
  }
  const setEnabled = async (app: CatalogApp, enabled: boolean) => {
    const result = await (enabled ? remote.enableApp({ name: app.name }) : remote.disableApp({ name: app.name }))
    const value = unwrapRemote(result)
    if (!value?.ok) return value?.error || (enabled ? '启用失败，请重试。' : '停用失败，请重试。')
    await refresh(true)
    return `已${enabled ? '启用' : '停用'}「${app.title}」。`
  }
  const openWeb = createWebOpener(remote, unwrapRemote)
  const actions = capabilityActions(ctx, remote, unwrapRemote, async (app, id) => {
    if (app.workbench) await workbenchOpener?.(app, id)
  })
  const pluginNavigation = (): PluginNavigation | undefined =>
    typeof ctx.get === 'function' ? ctx.get('pluginNavigation') as PluginNavigation | undefined : undefined

  let landedForOwner: string | undefined

  /** Zero-nesting host wrapper: keeps PluginManagerPage's flat 4-tab bar and applies smart default landing. */
  function CapabilityHost({ children }: { children: ReactNode }) {
    const overview = useOverview()
    const owner = overview.data?.me?.owner ?? ''

    useEffect(() => {
      if (landedForOwner === owner) return
      landedForOwner = owner
      // Connected enterprise users land on 应用商店; unauthenticated users land on 已安装 for immediate local utility.
      pluginNavigation()?.selectTab?.(owner ? 'discover' : 'installed')
    }, [owner])

    return <>{children}</>
  }

  function SkillsTab() {
    const overview = useOverview()
    const owner = overview.data?.me?.owner ?? ''
    return <CapabilityTab key={`skills:${owner}`} category="skills" actions={actions}
      account={owner} connectionControls={<ConnectionControls />} openWeb={openWeb} />
  }

  function ConnectionsTab() {
    const overview = useOverview()
    const owner = overview.data?.me?.owner ?? ''
    return <CapabilityTab key={`connections:${owner}`} category="connections" actions={actions}
      account={owner} connectionControls={<ConnectionControls />} openWeb={openWeb} />
  }

  function ExpertLabel() {
    const expert = useExpertLabel(ctx, remote, unwrapRemote)
    const { data } = useOverview()
    const [details, setDetails] = useState(false)
    if (!expert || !data?.me?.owner || data.me.owner !== expert.owner) return null
    if (expert.dedicated === false) {
      return <span className={centerCSS.badge} title={`应用版本 ${expert.version}`}>{expert.title}</span>
    }
    return <><button type="button" className={centerCSS.badge} title={`应用版本 ${expert.version}`} onClick={() => setDetails(true)}>{expert.title}</button>
      {details && <ExpertTask key={expert.sessionId} name={expert.name} owner={expert.owner} inSession sessionId={expert.sessionId} sessionSources={personalSources(expert)} actions={actions} openWeb={openWeb} onClose={() => setDetails(false)} />}</>
  }

  function useAppEntries() {
    const { data, failed } = useOverview()
    const state = useApps()
    const owner = data?.me?.owner
    const [selected, select] = useState<{ owner: string; name: string }>()
    const entries = new Map<string, StoreApp>()
    if (owner && owner === state.owner) {
      for (const app of state.available) entries.set(app.name, { app, enabled: false })
      for (const app of state.apps) entries.set(app.name, { app, enabled: true })
      entries.delete(WORKBENCH)
    }
    const details = ({ app }: StoreApp) => {
      if (app.launch === 'dedicated' && owner) select({ owner, name: app.name })
      else if (app.detail_url) void openWeb(app.detail_url)
    }
    const launch = async (entry: StoreApp) => {
      if (entry.app.launch !== 'dedicated') return open(entry.app)
      if (!owner || owner !== snapshot.owner) throw new Error('企业账号已切换，请重新打开')
      const expert = entry.app
      if (expert.missing?.length || personalSources(expert).length || expertDraft(owner, expert.name)) details(entry)
      else await actions.openExpert(expert)
      return ''
    }
    const runAppPrompt = async (entry: StoreApp, prompt: string): Promise<string> => {
      if (entry.app.launch === 'dedicated') {
        if (!owner || owner !== snapshot.owner) throw new Error('企业账号已切换，请重新打开')
        const expert = entry.app
        if (expert.missing?.length || personalSources(expert).length || expertDraft(owner, expert.name)) {
          details(entry)
          return ''
        }
        await actions.openExpert(expert, prompt)
        return ''
      }
      return open(entry.app, prompt, true)
    }
    const runAppAction = (entry: StoreApp, action: WorkbenchAction) =>
      runAppPrompt(entry, fillPrompt(action.prompt, {}))
    const dialog = selected && owner === selected.owner && entries.get(selected.name)?.app.launch === 'dedicated' &&
      <ExpertTask key={owner + selected.name} name={selected.name} owner={owner} actions={actions} openWeb={openWeb}
        onClose={() => { select(undefined); void refresh(true) }} />
    return { entries: [...entries.values()], dialog, launch, details, state, data, failed, runAppPrompt, runAppAction }
  }

  function InstalledApps() {
    const { entries, dialog, launch, details } = useAppEntries()
    const [notice, setNotice] = useState('')
    const [openingNames, setOpeningNames] = useState<ReadonlySet<string>>(() => new Set())
    const installed = entries.filter(entry => entry.enabled)
    if (!installed.length) return null
    return <section className={centerCSS.installed} aria-label="企业提供的应用">
      <div className={centerCSS.sectionHead}>
        <h2>企业提供的应用</h2>
        <span className={centerCSS.sectionCount}>{installed.length}</span>
      </div>
      <ul className={centerCSS.list}>
        {installed.map((entry) => {
          const busy = openingNames.has(entry.app.name)
          const canOpenDetails = entry.app.launch === 'dedicated' || Boolean(entry.app.detail_url)
          return <CapabilityEntry
            key={entry.app.name}
            category="apps"
            name={entry.app.name}
            icon={entry.app.icon}
            fallbackText={Array.from(entry.app.title)[0]}
            title={entry.app.title}
            description={entry.app.description}
            details={canOpenDetails ? () => details(entry) : undefined}
            status={<StatusPill tone="ready">{entry.app.delivery === 'auto' ? '企业已提供' : '已启用'}</StatusPill>}
          >
            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              const appName = entry.app.name
              setOpeningNames(prev => new Set(prev).add(appName))
              setNotice('')
              void launch(entry).then(setNotice).catch(() => setNotice('暂时无法打开这个应用')).finally(() => {
                setOpeningNames((prev) => {
                  const next = new Set(prev)
                  next.delete(appName)
                  return next
                })
              })
            }}>{busy ? '正在打开…' : entryAction(entry)}</Button>
          </CapabilityEntry>
        })}
      </ul>
      {notice && <p role="status" className={centerCSS.noticeBanner}>{notice}</p>}
      {dialog}
    </section>
  }

  function StoreFront({ children }: { children: ReactNode }) {
    const { entries, dialog, launch, details, state, data, failed } = useAppEntries()
    const loggedIn = Boolean(data?.me)
    const storeLoading = loggedIn ? (state.busy || !loaded) : (!data && !failed)
    return <><AppStore key={data?.me?.owner ?? ''}
      loggedIn={loggedIn}
      loading={storeLoading}
      failed={state.failed}
      apps={entries}
      connectionControls={<ConnectionControls />}
      packageIndex={children}
      refresh={() => { void refresh() }}
      open={launch}
      setEnabled={setEnabled}
      details={details}
    />{dialog}</>
  }

  const readWorkbench = async (): Promise<WorkbenchData> => unwrapRemote(await remote.employeeWorkbench())
  const readWidgetData = async (request: WidgetRequest): Promise<WidgetData> => unwrapRemote(await remote.workbenchData(request))

  function useRecentSessions(): RecentSessionItem[] {
    const readList = (): RecentSessionItem[] => {
      const snap = ctx.sessions?.list?.getSnapshot?.()
      const wsSnap = ctx.workspaces?.list?.getSnapshot?.()
      const archived = new Set<string>(Array.isArray(wsSnap?.archivedSessionIds) ? wsSnap.archivedSessionIds : [])
      const wsNameBySession = new Map<string, string>()
      for (const ws of wsSnap?.items ?? []) {
        const label = typeof ws?.name === 'string' && ws.name ? ws.name : typeof ws?.path === 'string' ? ws.path.split(/[\\/]/).pop() ?? '' : ''
        if (!label || !Array.isArray(ws?.sessionIds)) continue
        for (const sid of ws.sessionIds) wsNameBySession.set(sid, label)
      }
      const rows = Object.values(snap?.byId ?? {}) as any[]
      return rows
        .filter((row) => row && typeof row.id === 'string' && !archived.has(row.id) && row.blank !== true)
        .map((row) => ({
          id: row.id as string,
          title: (typeof row.title === 'string' && row.title.trim()) || (typeof row.name === 'string' && row.name.trim()) || '未命名会话',
          workspace: wsNameBySession.get(row.id as string),
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : typeof row.lastActiveAt === 'number' ? row.lastActiveAt : typeof row.createdAt === 'number' ? row.createdAt : undefined,
        }))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, 6)
    }
    const [items, setItems] = useState<RecentSessionItem[]>(readList)
    useEffect(() => {
      const unsub = ctx.sessions?.list?.subscribe?.(() => { setItems(readList()) })
      setItems(readList())
      return () => { if (typeof unsub === 'function') unsub() }
    }, [])
    return items
  }

  let teamTabIntent: { tab: 'members' | 'requests'; seq: number } | undefined
  const teamTabListeners = new Set<() => void>()
  const openTeamPermissions = (tab: 'members' | 'requests' = 'members') => {
    teamTabIntent = { tab, seq: (teamTabIntent?.seq ?? 0) + 1 }
    teamTabListeners.forEach(fn => fn())
    try { ctx.layout.selectPanel(TEAM_PERMS_PANEL) } catch { /* ignore */ }
  }

  const dismissNotifications = async (ids: number[]) => {
    if (!ids.length || typeof remote.markNotificationsRead !== 'function') return
    await Promise.resolve(remote.markNotificationsRead({ ids })).catch(() => undefined)
    void opts?.refreshOverview?.()
  }

  function WorkbenchPage() {
    const { entries, launch, dialog, state, data, failed, runAppPrompt, runAppAction } = useAppEntries()
    const recentSessions = useRecentSessions()
    const owner = data?.me?.owner
    const canManageTeam = hasTeamPermissionConsole(data?.me)
    const pendingApprovals = Number(data?.me?.pending_scoped_approvals ?? 0)
    const notifications = Array.isArray(data?.me?.notifications) ? data.me.notifications : []
    const hasLockedFeature = data?.me?.can_creative === false || data?.me?.can_publish_apps === false
    const [requestOpen, setRequestOpen] = useState(false)
    const enabledApps = useMemo(() => entries.filter(entry => entry.enabled), [entries])
    const listMyReqs = useCallback(
      async () => unwrapRemote(await remote.myFeatureRequests()) as { requests: MyFeatureRequestRecord[] },
      [],
    )
    const submitMyReq = useCallback(
      async (req: { feature: string; reason: string; requested_days: number }) =>
        unwrapRemote(await remote.createMyFeatureRequest(req)),
      [],
    )
    const cancelMyReq = useCallback(
      async (id: number) => unwrapRemote(await remote.cancelMyFeatureRequest({ id })),
      [],
    )
    if (!owner) {
      if (!data && !failed) {
        return <SignInLayout>
          <p className={centerCSS.feedback} role="status"><StateDot state="ongoing" />正在检查企业连接…</p>
        </SignInLayout>
      }
      return <SignInLayout><ConnectionControls /></SignInLayout>
    }
    return <EmployeeWorkbench
      key={owner}
      owner={owner}
      username={data?.me?.username}
      department={data?.me?.department}
      monthlyLimit={data?.usage?.quota?.monthly_token_limit}
      monthTokens={data?.usage?.quota?.month_tokens}
      monthlyCostLimitFen={data?.usage?.quota?.monthly_cost_limit_fen}
      monthCostFen={data?.usage?.quota?.month_cost_fen}
      apps={enabledApps}
      appsLoading={owner !== state.owner || (!loaded && !state.failed)}
      appsFailed={state.failed}
      recentSessions={recentSessions}
      launch={launch}
      read={readWorkbench}
      refreshApps={loadApps}
      readWidgetData={readWidgetData}
      openSessionById={(sessionId) => openSession(ctx, sessionId)}
      runAppAction={runAppAction}
      runStarter={runAppPrompt}
      onOpenTeamPermissions={canManageTeam ? openTeamPermissions : undefined}
      pendingApprovals={pendingApprovals}
      notifications={notifications}
      onDismissNotification={dismissNotifications}
      onOpenFeatureRequest={hasLockedFeature && typeof remote.createMyFeatureRequest === 'function' ? () => setRequestOpen(true) : undefined}
      onLogout={onLogout}
      browse={() => {
        try {
          ctx.layout.selectPanel(APPS_PANEL)
        } catch {
          const nav = pluginNavigation()
          if (nav?.openTab) nav.openTab('discover')
          else ctx.layout.selectPanel('plugins')
        }
      }}
    >
      {dialog}
      <FeatureRequestDialog
        open={requestOpen}
        initialFeature={data?.me?.can_creative === false ? 'creative.use' : 'registry.publish'}
        onClose={() => setRequestOpen(false)}
        listRequests={listMyReqs}
        submitRequest={submitMyReq}
        cancelRequest={cancelMyReq}
        onChanged={() => { void opts?.refreshOverview?.() }}
      />
    </EmployeeWorkbench>
  }

  function TeamPermissionsHost() {
    const { data, failed } = useOverview()
    const owner = data?.me?.owner
    const [tabIntent, setTabIntent] = useState(teamTabIntent)
    useEffect(() => {
      const sync = () => setTabIntent(teamTabIntent)
      teamTabListeners.add(sync)
      sync()
      return () => { teamTabListeners.delete(sync) }
    }, [])
    const loadScopes = useCallback(
      async () => unwrapRemote(await remote.scopedMyScopes()) as { is_hq: boolean; scopes: ScopedScopeSummary[]; pending_total: number },
      [],
    )
    const loadMembers = useCallback(
      async (params: { scope_type: string; scope_id: number; include_descendants?: boolean }) =>
        unwrapRemote(await remote.scopedMembers(params)) as { features: string[]; members: ScopedMemberItem[]; grants: ScopedGrantItem[] },
      [],
    )
    const createGrant = useCallback(
      async (req: any) => unwrapRemote(await remote.scopedCreateGrant(req)),
      [],
    )
    const revokeGrant = useCallback(
      async (id: number) => unwrapRemote(await remote.scopedRevokeGrant({ id })),
      [],
    )
    const loadRequests = useCallback(
      async (params?: { status?: string; scope_type?: string; scope_id?: number }) =>
        unwrapRemote(await remote.scopedRequests(params ?? {})) as { requests: ScopedRequestItem[] },
      [],
    )
    const decideRequest = useCallback(
      async (req: { id: number; action: 'approve' | 'reject'; note?: string; days?: number }) =>
        unwrapRemote(await remote.scopedDecideRequest(req)),
      [],
    )

    if (!owner) {
      if (!data && !failed) {
        return <SignInLayout>
          <p className={centerCSS.feedback} role="status"><StateDot state="ongoing" />正在检查企业连接…</p>
        </SignInLayout>
      }
      return <SignInLayout><ConnectionControls /></SignInLayout>
    }
    if (!hasTeamPermissionConsole(data?.me)) {
      return <div style={{ padding: 24, fontSize: 13, opacity: 0.75 }}>当前账号没有被下放的团队功能权限管理资格。</div>
    }
    return (
      <TeamPermissionsPage
        key={owner}
        currentUserId={data?.me?.user_id}
        {...(tabIntent ? { requestedTab: tabIntent } : {})}
        loadScopes={loadScopes}
        loadMembers={loadMembers}
        createGrant={createGrant}
        revokeGrant={revokeGrant}
        loadRequests={loadRequests}
        decideRequest={decideRequest}
        onPermissionsChanged={() => { void opts?.refreshOverview?.() }}
      />
    )
  }

  function AppsHubPage() {
    const { entries, launch, dialog, state, data, failed, runAppPrompt } = useAppEntries()
    const owner = data?.me?.owner
    if (!owner) {
      if (!data && !failed) {
        return <SignInLayout>
          <p className={centerCSS.feedback} role="status"><StateDot state="ongoing" />正在检查企业连接…</p>
        </SignInLayout>
      }
      return <SignInLayout><ConnectionControls /></SignInLayout>
    }
    return <>
      <EnterpriseAppsPage
        apps={entries}
        loading={owner !== state.owner || (!loaded && !state.failed)}
        failed={state.failed}
        refresh={() => { void refresh() }}
        open={launch}
        runStarter={runAppPrompt}
        setEnabled={setEnabled}
        openMarket={() => {
          const nav = pluginNavigation()
          if (nav?.openTab) nav.openTab('discover')
          else ctx.layout.selectPanel('plugins')
        }}
      />
      {dialog}
    </>
  }

  function SessionContent({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
    const { data, failed: overviewFailed } = useOverview()
    const [record, setRecord] = useState<{ id: string; owner: string }>()
    const [failed, setFailed] = useState('')
    useEffect(() => {
      if (!sessionId) return
      let current = true
      void Promise.resolve(remote.appSessionOwner({ sessionId })).then((raw) => {
        const owner = unwrapRemote(raw)
        if (typeof owner !== 'string') throw new Error('无法确认会话归属')
        if (current) { setRecord({ id: sessionId, owner }); setFailed('') }
      }).catch(() => { if (current) setFailed(sessionId) })
      return () => { current = false }
    }, [sessionId])
    if (!sessionId) return children
    if (record?.id !== sessionId) return failed === sessionId ? <p role="status">无法确认会话归属，请重新打开。</p> : null
    if (record.owner && !data && !overviewFailed) return null
    if (record.owner && record.owner !== data?.me?.owner) return <p role="status">切换到创建此会话的企业账号后可查看记录。</p>
    return children
  }
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
    name: 'conversation.hero.frame', id: 'ent-app-session-owner',
  }, SessionContent))

  let hasCapabilityPage = false
  ctx.slots.inject('plugins.page.content', () => {
    hasCapabilityPage = true
    return ctx.slots.register({ name: 'plugins.page.content', id: 'ent-capability-center' }, CapabilityHost)
  })
  ctx.slots.inject('plugins.tab', () => ctx.slots.register({
    name: 'plugins.tab', id: 'skills', order: 10, label: '技能',
  }, SkillsTab))
  ctx.slots.inject('plugins.tab', () => ctx.slots.register({
    name: 'plugins.tab', id: 'connections', order: 20, label: '连接器',
  }, ConnectionsTab))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'ent-capabilities-compat', label: '能力中心',
  }, () => hasCapabilityPage ? null : <p>请升级 Ent Agent 以使用完整的能力中心。</p>))
  ctx.slots.inject('plugins.installed.extra', () => ctx.slots.register({
    name: 'plugins.installed.extra', id: 'ent-installed-apps',
  }, InstalledApps))
  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading', id: 'ent-expert-label',
  }, ExpertLabel))
  ctx.slots.inject('plugins.market.content', () => ctx.slots.register({
    name: 'plugins.market.content', id: 'ent-app-store',
  }, StoreFront))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: WORKBENCH_PANEL }, WorkbenchPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: WORKBENCH_PANEL, order: -10, label: '工作台',
  }, ({ size }: { size: number }) => <IconChecklistOutlineMedium size={size} aria-hidden="true" />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: APPS_PANEL }, AppsHubPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: APPS_PANEL, order: 20, label: '企业应用',
  }, ({ size }: { size: number }) => <IconAppsAddOutlineRegular size={size} aria-hidden="true" />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: TEAM_PERMS_PANEL }, TeamPermissionsHost))

  // 仅当用户拥有一级团队权限下放或总部 roles.manage 时动态挂载侧栏「团队权限」入口，并随待审数更新角标与红点
  if (typeof opts?.onOverview === 'function') {
    ctx.effect(() => {
      let disposeSidebar: (() => void) | undefined
      let renderedAllowed = false
      let renderedPending = -1
      const syncSidebar = (snap: Overview) => {
        const allowed = hasTeamPermissionConsole(snap?.data?.me)
        const pending = allowed ? Math.max(0, Number(snap?.data?.me?.pending_scoped_approvals ?? 0)) : 0
        if (allowed === renderedAllowed && (!allowed || pending === renderedPending)) return
        disposeSidebar?.()
        disposeSidebar = undefined
        renderedAllowed = allowed
        renderedPending = pending
        if (allowed) {
          const label = pending > 0 ? `团队权限 (${pending})` : '团队权限'
          disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: TEAM_PERMS_PANEL, order: 25, label,
          }, ({ size }: { size: number }) => (
            <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
              <IconUsersOutlineRegular size={size} aria-hidden="true" />
              {pending > 0 && (
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    top: -2,
                    right: -2,
                    width: 7,
                    height: 7,
                    borderRadius: '999px',
                    background: '#ef4444',
                    boxShadow: '0 0 0 1.5px var(--dsw-specific-sidebar-fill, #f5f5f5)',
                  }}
                />
              )}
            </span>
          )))
        }
      }
      if (typeof opts.snapshotOverview === 'function') {
        syncSidebar(opts.snapshotOverview())
      }
      const off = opts.onOverview!(syncSidebar)
      return () => {
        off()
        disposeSidebar?.()
      }
    })
  }

  return {
    setOwner,
    ownerNow: () => snapshot.owner,
    appsNow: () => snapshot.apps,
    appsLoaded: () => loaded,
    loadApps,
    subscribeApps,
    openTeamPermissions,
    setWorkbenchOpener: (opener: typeof workbenchOpener) => { workbenchOpener = opener },
  }
}
