import { createElement, useEffect, useState } from 'react'
import { DesktopEntry } from './desktop-entry.js'
import { createDesktopSession } from './desktop-session.js'
import type { ReactNode } from 'react'
import type { AccountRequest, AuthMethodsInfo, BrowserLoginStart } from '../types.js'
import { AccountAuthError, AccountForm, type BrowserLoginActions } from './account-form.js'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { OverviewSnapshot } from '../overview.js'
import { EnterpriseHeaderView, EnterprisePanelView, enterpriseTabKind, registerEnterpriseStatus, type DoctorViewData } from '../status-view.js'
import { registerApps } from '../apps-client.js'
import { registerBuilderStudio } from '../builder-studio-client.js'
import { registerWorkbench } from '../workbench-client.js'
import { registerVotes } from '../votes.js'
import { registerEntSave } from '../ee-save.js'
import { registerServerSettings, settingsSectionId } from '../settings-view.js'
import { registerTurnWrites } from '../turn-writes-client.js'
import { createWebOpener } from '../web-link.js'
import { EnterpriseIdentity } from './account-identity.js'
import { EnterpriseModelsSettings } from './model-settings.js'
import { NotificationsOverlay } from './notifications-overlay.js'

export const inject = ['slots', 'remote', 'layout', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'conversation', 'workspaces']

const jsonParameter = (name: string) => {
  const codec = { mode: 'strict' as const, typeSymbol: 'unknown', create: () => z.any() }
  return { name, source: 'json' as const, codec, strictCodec: codec }
}

const clientRemote = createTypertRemoteInfo({
  package: '__ENT_CONNECT_PACKAGE__',
  methods: {
    'dshEnt/employeeWorkbench': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/appDirectory': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/openAppSession': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/appSessionOwner': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/appSessionMatches': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/capabilities': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/meetingConnection': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/documentConnection': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/connections': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/requestConnection': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/requestDependency': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/startExpert': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/expertLabel': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/setSkillSubscription': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/apps': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/availableApps': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/enableApp': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/disableApp': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/appBindings': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/bindApp': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/unbindApp': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/workbenchData': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/board': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/checklists': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/setChecklist': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/turnWrites': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/overview': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/connectionStatus': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/authenticate': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/authMethods': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/startBrowserLogin': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/waitBrowserLogin': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/cancelBrowserLogin': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/logout': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/doctor': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/serverSettings': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/testServer': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/saveServer': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/updatePlugin': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/desktopUpdate': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/downloadDesktopUpdate': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/openDesktopUpdate': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/webLink': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/insertFormRow': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/writeTableRow': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/vote': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/builderCapabilities': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/builderProjects': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/createBuilderProject': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/updateBuilderProject': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/deleteBuilderProject': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/builderLabel': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/builderDeliverables': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/builderWidgetData': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/submitBuilderApp': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/myFeatureRequests': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/createMyFeatureRequest': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/cancelMyFeatureRequest': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedMyScopes': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedMembers': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedCreateGrant': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedRevokeGrant': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedRequests': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/scopedDecideRequest': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/myNotifications': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/markNotificationsRead': { service: 'dshEnt', parameters: [jsonParameter('request')], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
    'dshEnt/pushPulse': { service: 'dshEnt', parameters: [], result: { mode: 'strict', typeSymbol: 'unknown', create: () => z.any() }, invocation: { kind: 'direct' } },
  },
}, z)

function unwrapRemote(result: any): any {
  if (result && typeof result === 'object') {
    if (result.error) throw new Error(typeof result.error === 'string' ? result.error : result.error.message || '企业远程调用失败')
    if (result.ok === false) throw new Error('企业远程调用失败')
    if ('value' in result) return result.value
  }
  return result
}

const OVERVIEW_TIMEOUT_MS = 20_000
/** 没登录时每隔几秒看一次登录状态：在客户端登录后，不用重开终端就能看到已登录。 */
export const LOGIN_POLL_MS = 5_000

function createOverviewStore(remote: any) {
  let snapshot: OverviewSnapshot = { failed: false, busy: false }
  let revision = 0
  let inflight: Promise<void> | undefined
  let checking = false
  let nextStatusCheck = 0
  const listeners = new Set<() => void>()
  const overviewListeners = new Set<(snap: OverviewSnapshot) => void>()
  const loginListeners = new Set<(owner: string) => void>()
  const update = (patch: Partial<OverviewSnapshot>) => {
    const oldOwner = snapshot.data?.me.owner
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
    for (const listener of overviewListeners) listener(snapshot)
    if (oldOwner !== snapshot.data?.me.owner) for (const listener of loginListeners) listener(snapshot.data?.me.owner ?? '')
  }
  /** quiet：后台轮询用，不把界面切到「忙」，免得按钮每 5 秒闪一下。 */
  const load = async (quiet: boolean) => {
    nextStatusCheck = Date.now() + 60_000
    const epoch = revision
    if (!quiet) update({ busy: true })
    // 超时定时器要清：overview 先回来时，别让 20 秒后的 reject 空等占用定时器
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const data = unwrapRemote(await Promise.race([
        remote.overview(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('读取企业账号超时')), OVERVIEW_TIMEOUT_MS)
        }),
      ]))
      if (epoch !== revision) return
      update(data?.me ? { data, failed: false, failure: undefined } : { ...(data?.failure?.reason === 'auth' ? { data: undefined } : {}), failed: true, failure: data?.failure })
    } catch {
      if (epoch === revision) update({ failed: true, failure: undefined })
    } finally {
      clearTimeout(timer)
      if (epoch === revision && !quiet) update({ busy: false })
    }
  }
  const refresh = (quiet = false) => {
    if (!inflight) {
      const epoch = revision
      inflight = load(quiet).finally(() => { if (epoch === revision) inflight = undefined })
    }
    return inflight
  }
  /** 已登录时每分钟更新额度；未登录时只检查登录状态。 */
  const pollLogin = async () => {
    if (!listeners.size || checking || inflight) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (snapshot.data?.me && Date.now() < nextStatusCheck) return
    if (snapshot.data?.me) {
      await refresh(true)
      return
    }
    if (typeof remote.connectionStatus !== 'function') {
      await refresh(true)
      return
    }
    checking = true
    const epoch = revision
    try {
      const result = unwrapRemote(await remote.connectionStatus())
      if (epoch !== revision) return
      if (result?.me) await refresh(true)
      else if (result?.failure?.reason === 'auth') update({ data: undefined, failed: true, failure: result.failure })
    } catch {
      // 网络中断时保留已确认的状态。
    } finally { checking = false }
  }
  const use = () => {
    const [local, setLocal] = useState(snapshot)
    useEffect(() => {
      const listener = () => setLocal(snapshot)
      listeners.add(listener)
      listener()
      if (!snapshot.data) void refresh()
      return () => { listeners.delete(listener) }
    }, [])
    return { ...local, hasData: () => !!snapshot.data, setBusy: (busy: boolean) => update({ busy }), refresh: () => refresh() }
  }
  const onLogin = (listener: (owner: string) => void) => {
    loginListeners.add(listener)
    return () => { loginListeners.delete(listener) }
  }
  const onOverview = (listener: (snap: OverviewSnapshot) => void) => {
    overviewListeners.add(listener)
    return () => { overviewListeners.delete(listener) }
  }
  const reset = () => {
    revision++
    inflight = undefined
    nextStatusCheck = 0
    update({ data: undefined, failed: false, failure: undefined })
    return refresh()
  }
  return { use, refresh: () => refresh(), snapshot: () => snapshot, reset, pollLogin, onLogin, onOverview }
}

function quotaKey({ data }: OverviewSnapshot) {
  return JSON.stringify({ owner: data?.me.owner, account: data?.usage?.quota.monthly_token_limit, token: data?.usage?.current_token?.monthly_token_limit })
}

export async function apply(ctx: any): Promise<void> {
  await ctx.remote.$mount(clientRemote)
  ctx.inject(['remote.dshEnt'], async (remoteCtx: any) => {
    const remote = remoteCtx.remote.dshEnt
    const overview = createOverviewStore(remote)
    const useOverview = (_remote?: any) => overview.use()
    const readBase = async (): Promise<string> => {
      const base = unwrapRemote(await remote.serverSettings())?.base
      return typeof base === 'string' ? base.trim() : ''
    }
    const readDemoAutoLogin = async (): Promise<boolean> => {
      return unwrapRemote(await remote.serverSettings())?.demoAutoLogin === true
    }
    const isManualLogout = (): boolean => {
      try { return typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ent-demo-manual-logout') === '1' } catch { return false }
    }
    const setManualLogout = (value: boolean) => {
      try {
        if (typeof sessionStorage === 'undefined') return
        if (value) sessionStorage.setItem('ent-demo-manual-logout', '1')
        else sessionStorage.removeItem('ent-demo-manual-logout')
      } catch { /* ignore storage errors */ }
    }
    const session = createDesktopSession(async () => unwrapRemote(await remote.connectionStatus()))
    const refreshAccount = () => {
      void session.reset()
      void overview.reset()
    }
    const authenticate = async (request: AccountRequest) => {
      const result = unwrapRemote(await remote.authenticate(request))
      if (result?.kind !== 'success') {
        throw new AccountAuthError(result?.text || '登录失败，请重试。', result?.registered === true)
      }
      setManualLogout(false)
      refreshAccount()
    }
    const browserLogin: BrowserLoginActions = {
      readAuthMethods: async () => {
        if (typeof remote.authMethods !== 'function') return { ldap: false, oidc: null, demo: null }
        const data = unwrapRemote(await remote.authMethods()) as Partial<AuthMethodsInfo> | null
        const rawDemo = data?.demo
        const demo = rawDemo && (rawDemo.trial_code_required || (rawDemo.username && rawDemo.password))
          ? {
              username: rawDemo.username ?? '',
              password: rawDemo.password ?? '',
              ...(rawDemo.reset ? { reset: rawDemo.reset } : {}),
              ...(rawDemo.trial_code_required ? { trial_code_required: true } : {}),
              ...(typeof rawDemo.trial_budget_yuan === 'number' ? { trial_budget_yuan: rawDemo.trial_budget_yuan } : {}),
              ...(rawDemo.group_passcode_enabled ? { group_passcode_enabled: true } : {}),
              ...(rawDemo.feishu_qr_url ? { feishu_qr_url: rawDemo.feishu_qr_url } : {}),
              ...(rawDemo.wechat_qr_url ? { wechat_qr_url: rawDemo.wechat_qr_url } : {}),
              ...(rawDemo.wechat_tip ? { wechat_tip: rawDemo.wechat_tip } : {}),
            }
          : null
        return { ldap: data?.ldap === true, oidc: data?.oidc?.name ? { name: data.oidc.name } : null, demo }
      },
      startBrowserLogin: async () => unwrapRemote(await remote.startBrowserLogin()) as BrowserLoginStart,
      waitBrowserLogin: async (id: string) => {
        const result = unwrapRemote(await remote.waitBrowserLogin({ id }))
        if (result?.kind !== 'success') throw new Error(result?.text || '统一登录失败，请重试。')
        setManualLogout(false)
        refreshAccount()
      },
      cancelBrowserLogin: async () => {
        if (typeof remote.cancelBrowserLogin === 'function') await remote.cancelBrowserLogin()
      },
    }
    const logoutAccount = async () => {
      setManualLogout(true)
      const result = unwrapRemote(await remote.logout())
      refreshAccount()
      if (result?.kind === 'error') throw new Error(result?.text || '退出登录失败，请重试。')
      return typeof result?.text === 'string' ? result.text : '已退出企业账号'
    }
    const saveBase = async (base: string) => {
      unwrapRemote(await remote.saveServer({ base }))
      setManualLogout(false)
      refreshAccount()
    }
    ctx.slots.inject('desktop.entry', () => ctx.slots.register({ name: 'desktop.entry' },
      ({ workspace }: { workspace: ReactNode }) => createElement(DesktopEntry, {
        workspace,
        session,
        readBase,
        saveBase,
        authenticate,
        browserLogin,
        demoAutoLogin: readDemoAutoLogin,
        isManualLogout,
      })))
    let openSettingsSection: ((sectionId: string) => void) | undefined
    function ConnectionControls() {
      return createElement(AccountForm, {
        readBase,
        openServerEditor: () => {
          if (!openSettingsSection) throw new Error('设置入口尚未就绪')
          openSettingsSection(settingsSectionId)
          focusServerAddress()
        },
        authenticate,
        browserLogin,
      })
    }
    const focusServerAddress = registerServerSettings(ctx, {
      remote,
      unwrapRemote,
      onSaved: refreshAccount,
      useOverview,
      onLogout: logoutAccount,
    })
    function ModelsLayout() {
      const state = useOverview()
      useEffect(() => { void overview.refresh() }, [])
      return createElement(EnterpriseModelsSettings, {
        state, refresh: () => { void overview.refresh() }, connection: createElement(ConnectionControls),
      })
    }
    ctx.slots.inject('settings.models.layout', () => ctx.slots.register({
      name: 'settings.models.layout', id: 'ent-models',
    }, ModelsLayout))
    const formatSidebarUser = (name?: string) => (name && /^trial_/i.test(name) ? '星河体验官' : name)
    const SidebarIdentity = ({ wide, openSettings }: { wide: boolean; openSettings: (sectionId: string) => void }) => {
      const state = useOverview()
      useEffect(() => {
        openSettingsSection = openSettings
        return () => { if (openSettingsSection === openSettings) openSettingsSection = undefined }
      }, [openSettings])
      return createElement(EnterpriseIdentity, {
        username: formatSidebarUser(state.data?.me?.username), wide, open: () => { openSettings(settingsSectionId) },
      })
    }
    ctx.slots.inject('settings.launcher.identity', () => ctx.slots.register({ name: 'settings.launcher.identity' }, SidebarIdentity))
    const apps = registerApps(
      ctx,
      remote,
      useOverview,
      unwrapRemote,
      ConnectionControls,
      async () => { await logoutAccount() },
      {
        onOverview: overview.onOverview,
        snapshotOverview: overview.snapshot,
        refreshOverview: () => overview.refresh(),
      },
    )
    // 全局站内提醒浮层（审批待办与审批结果，跨任意页面可见）
    function NotificationsOverlayHost() {
      const state = useOverview()
      const notifications = Array.isArray(state.data?.me?.notifications) ? state.data.me.notifications : []
      if (!state.data?.me || notifications.length === 0) return null
      const markRead = async (ids: number[]) => {
        if (!ids.length || typeof remote.markNotificationsRead !== 'function') return
        await Promise.resolve(remote.markNotificationsRead({ ids })).catch(() => undefined)
        void overview.refresh()
      }
      return createElement(NotificationsOverlay, {
        notifications,
        onDismiss: markRead,
        onOpenAction: async (item) => {
          await markRead([item.id])
          if (item.action_target === 'team_permissions:requests') {
            apps.openTeamPermissions('requests')
            return
          }
          if (item.action_target === 'creative') {
            try { ctx.layout?.selectPanel?.('sessions') } catch { /* ignore */ }
            return
          }
          try { ctx.layout?.selectPanel?.('ent-workbench') } catch { /* ignore */ }
        },
      })
    }
    try {
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'ent-notifications-overlay',
      }, NotificationsOverlayHost))
    } catch {
      // 宿主不支持 shell.overlay 时静默降级，仍保留侧栏角标与工作台横幅
    }

    // 登录状态轮询、本机 SSE 脉冲实时刷新（零远端空轮询）、Demo 模式首屏直达工作台以及对话轮次结束后立即刷新余额
    ctx.effect(() => {
      const timer = setInterval(() => { void overview.pollLogin() }, LOGIN_POLL_MS)
      let lastPushSeq = 0
      const checkPushPulse = () => {
        if (!overview.snapshot().data?.me || typeof remote.pushPulse !== 'function') return
        void Promise.resolve(remote.pushPulse()).then((raw) => {
          const seq = Number(unwrapRemote(raw)?.seq ?? -1)
          if (seq < 0) return
          if (seq !== lastPushSeq) {
            lastPushSeq = seq
            void overview.refresh()
          }
        }).catch(() => undefined)
      }
      const pulseTimer = setInterval(checkPushPulse, 2_000)
      const onVisibility = () => {
        if (typeof document !== 'undefined' && !document.hidden) checkPushPulse()
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
      let turnRefreshTimer: ReturnType<typeof setTimeout> | undefined
      const scheduleBalanceRefresh = () => {
        if (!overview.snapshot().data?.me) return
        clearTimeout(turnRefreshTimer)
        turnRefreshTimer = setTimeout(() => { void overview.refresh() }, 450)
      }
      const offSessionStatus = typeof ctx.remote?.$on === 'function'
        ? ctx.remote.$on('api-session/status', (_sessionId: string, running: boolean) => {
            if (running === false) scheduleBalanceRefresh()
          })
        : undefined
      // Demo 包首次进入若尚未登录，直接选中「工作台」展示专属体验码 + 微信领码门禁，避免落在空聊天页
      void readDemoAutoLogin().then((enabled) => {
        if (!enabled || overview.snapshot().data?.me) return
        let alreadyPrompted = false
        try { alreadyPrompted = typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ent-demo-gate-opened') === '1' } catch { /* ignore */ }
        if (alreadyPrompted) return
        try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('ent-demo-gate-opened', '1') } catch { /* ignore */ }
        setTimeout(() => {
          try { if (!overview.snapshot().data?.me) ctx.layout?.selectPanel?.('ent-workbench') } catch { /* panel not mounted yet */ }
        }, 120)
      }).catch(() => undefined)
      const off = overview.onLogin(owner => {
        apps.setOwner(owner)
        if (!owner && session.snapshot().state === 'authenticated') void session.check()
        if (owner) {
          void readDemoAutoLogin().then((enabled) => {
            if (!enabled) return
            let alreadyLanded = false
            try { alreadyLanded = typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ent-demo-landed') === owner } catch { /* ignore */ }
            if (alreadyLanded) return
            try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('ent-demo-landed', owner) } catch { /* ignore */ }
            setTimeout(() => {
              try { ctx.layout?.selectPanel?.('ent-workbench') } catch { /* panel not mounted yet */ }
            }, 0)
          }).catch(() => undefined)
        }
      })
      return () => {
        clearInterval(timer)
        clearInterval(pulseTimer)
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        clearTimeout(turnRefreshTimer)
        if (typeof offSessionStatus === 'function') offSessionStatus()
        off()
      }
    })
    const workbench = registerWorkbench(ctx, { remote, unwrapRemote, ownerNow: apps.ownerNow, appsNow: apps.appsNow, appsLoaded: apps.appsLoaded, loadApps: apps.loadApps, subscribeApps: apps.subscribeApps })
    apps.setWorkbenchOpener(workbench.openWorkbench)
    registerBuilderStudio(ctx, {
      remote,
      unwrapRemote,
      useOverview,
      snapshotOverview: overview.snapshot,
      onOverview: (listener) => {
        if (!overview.snapshot().data) void overview.refresh()
        return overview.onOverview(listener)
      },
      openWeb: createWebOpener(remote, unwrapRemote),
      refreshOverview: () => overview.refresh(),
      openCapabilities: () => {
        const nav = typeof ctx.get === 'function' ? ctx.get('pluginNavigation') as { openTab?: (id: string) => void } | undefined : undefined
        if (nav?.openTab) nav.openTab('installed')
        else try { ctx.layout?.selectPanel?.('plugins') } catch { /* ignore */ }
      },
    })
    registerVotes(ctx, remote, unwrapRemote)
    registerEntSave(ctx)
    // 一轮末尾的「已留痕」提示不能拖死后面的功能：宿主没有这个槽位时 inject 会一直等着，不会抛错
    try {
      registerTurnWrites(ctx, remote, unwrapRemote)
    } catch {
      // 宿主不认这个槽位
    }
    // 服务端不再下发 Agent 终端的品牌外观，面板标题用通用称呼
    const org = '企业'

    const EnterprisePanel = () => {
      const state = useOverview(remote)
      const [notice, setNotice] = useState('')
      const [diagnosis, setDiagnosis] = useState<{ key: string; result: DoctorViewData }>()
      const [diagnosing, setDiagnosing] = useState(false)
      const downloadingDesktop = state.data?.desktop_update?.download.state === 'downloading'
      useEffect(() => {
        if (!downloadingDesktop) return
        const timer = setInterval(() => { void state.refresh() }, 1200)
        return () => clearInterval(timer)
      }, [downloadingDesktop])
      const diagnose = async () => {
        setDiagnosing(true)
        setNotice('')
        try {
          await state.refresh()
          const key = quotaKey(overview.snapshot())
          const result = unwrapRemote(await remote.doctor())
          setDiagnosis({ key, result })
        } catch {
          setNotice('诊断失败，请检查网络后重试。')
        } finally {
          setDiagnosing(false)
        }
      }
      const refresh = () => {
        setNotice('')
        setDiagnosis(undefined)
        void state.refresh()
      }
      const signOut = async () => {
        setDiagnosing(true)
        setNotice('')
        setDiagnosis(undefined)
        try {
          await logoutAccount()
        } catch (error) {
          setNotice(error instanceof Error ? error.message : '退出登录失败，请重试。')
        } finally {
          setDiagnosing(false)
        }
      }
      const downloadDesktopUpdate = async () => {
        setDiagnosing(true)
        setNotice('')
        try {
          const res = unwrapRemote(await remote.downloadDesktopUpdate())
          if (res?.download?.state === 'error') {
            setNotice(res.download.error || '下载桌面端安装包失败，请重试。')
          } else if (res?.download?.state === 'ready') {
            setNotice('桌面端安装包已下载并校验完成。')
          }
          await state.refresh()
        } catch (error) {
          setNotice(error instanceof Error ? error.message : '下载桌面端安装包失败，请重试。')
        } finally {
          setDiagnosing(false)
        }
      }
      const openDesktopUpdate = async () => {
        setDiagnosing(true)
        setNotice('')
        try {
          const res = unwrapRemote(await remote.openDesktopUpdate())
          if (!res?.ok) setNotice(res?.error || '打开安装包失败，请手动打开下载目录。')
        } catch (error) {
          setNotice(error instanceof Error ? error.message : '打开安装包失败，请手动打开下载目录。')
        } finally {
          setDiagnosing(false)
        }
      }
      return createElement(EnterprisePanelView, {
        title: org,
        state: { ...state, busy: state.busy || diagnosing, notice, doctor: diagnosis?.key === quotaKey(state) ? diagnosis.result : undefined },
        actions: {
          refresh,
          doctor: () => void diagnose(),
          logout: () => void signOut(),
          downloadDesktopUpdate: () => void downloadDesktopUpdate(),
          openDesktopUpdate: () => void openDesktopUpdate(),
        },
        connectionControls: createElement(ConnectionControls),
      })
    }
    const EnterpriseHeader = () => {
      const state = useOverview(remote)
      const onClick = () => { ctx.sidebarRight.openTab(enterpriseTabKind); void state.refresh() }
      return createElement(EnterpriseHeaderView, { data: state.data, failed: state.failed, onClick })
    }
    registerEnterpriseStatus(ctx, org, EnterprisePanel, EnterpriseHeader)
  })
}
