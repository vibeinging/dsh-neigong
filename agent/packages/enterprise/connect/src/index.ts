import path from 'node:path'
import { dshHome, normalizeConfig } from './config.js'
import { registerAppSessions } from './app-sessions.js'
import { TokenManager } from './token.js'
import { modelGateway } from './model-gateway.js'
import { HttpClient, accountKey } from './http.js'
import { registerCommands } from './commands.js'
import { registerSkills } from './skills.js'
import { McpBridge } from './bridge.js'
import { registerApproval } from './approval.js'
import { registerDoctor, runLocalDoctor } from './doctor.js'
import { registerBrand } from './brand.js'
import { overviewFailure, readEmployeeWorkbench, readEnterpriseOverview } from './overview.js'
import { ServerSettingsService } from './server-settings.js'
import { updateConnect } from './connect-update.js'
import { DesktopUpdateManager } from './desktop-update.js'
import { uploadPackage } from './upload.js'
import { AppBindings } from './app-bindings.js'
import { setAppSubscription } from './app-subscription.js'
import { exchangeWebLink } from './web-link.js'
import { BoardStore, ChecklistStore, insertFormRow, writeTableRow, readWidgetData, registerWorkbenchTool } from './workbench-host.js'
import { WriteLog } from './write-log.js'
import { readCapabilityCatalog, readConnections, requestAccess } from './capabilities.js'
import { MeetingCLI } from './meeting-cli.js'
import { registerDocumentConnectors } from './document-connectors.js'
import { registerExpertSessions } from './expert-sessions.js'
import { registerBuilderSessions } from './builder-sessions.js'
import {
  cancelMyFeatureRequest,
  createMyFeatureRequest,
  createScopedGrant,
  decideScopedRequest,
  listMyFeatureRequests,
  markMyNotificationsRead,
  readMyNotifications,
  readScopedMembers,
  readScopedMyScopes,
  readScopedRequests,
  revokeScopedGrant,
} from './features-host.js'
import type { DshContext, PluginConfig } from './dsh.js'
import type { JsonValue } from './types.js'

export const name = 'dsh-enterprise-connect'
export const inject = ['skills', 'tools'] as const

export function apply(ctx: DshContext, input: Partial<PluginConfig>): void {
  const config = normalizeConfig(input)
  const tokens = new TokenManager(ctx, config)
  const http = new HttpClient(tokens)
  const desktopUpdate = new DesktopUpdateManager(config, http)
  const bridge = new McpBridge(ctx, config, http)
  const writes = new WriteLog()
  bridge.onWrite = (sessionId, record) => writes.record(sessionId, record)
  let refreshSkills: (() => Promise<void>) | undefined
  // 员工在终端设置里改过地址的话，从这里开始就用改过的地址
  const server = new ServerSettingsService(config, tokens, async () => {
    desktopUpdate.clear()
    const current = await tokens.resolve()
    if (current?.value) await tokens.syncNpmrc(current.value).catch(() => false)
    await bridge.restart()
    await refreshSkills?.().catch(() => undefined)
  })
  ctx.provide('enterpriseModelGateway', modelGateway(http, config.version))
  bridge.registerLocal('ent_plugins.upload', args => uploadPackage(http, args))
  let builderGuard: ((exec: any, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  ctx.on('tools/pre-execute', (exec: any, next: () => Promise<unknown>) => (builderGuard ? builderGuard(exec, next) : next()))
  registerApproval(ctx, bridge)

  ctx.effect(async () => {
    await tokens.importPending().catch(() => undefined)
    // 模型路由不走本插件的 HTTP 客户端，它每次请求直接向凭据库要令牌：让它（以及所有别的读者）在读之前先续期
    await tokens.keepReadsFresh()
    // 每次启动都把令牌同步进 profile 的 .npmrc：覆盖从 tarball 地址安装、令牌轮换等情况。
    // 自动续期的令牌不记得上次什么时候到期，启动后第一次读会先续一次期
    const current = await tokens.resolve()
    if (current?.value) await tokens.syncNpmrc(current.value).catch(() => false)
    // 每次读令牌之前本来就会续期，到期前也会自动续一次（见 token.ts）。这里每分钟再看一眼是兜底：
    // 上一次续期没成（比如断网）要重试；凭据服务重新加载后，「读之前先续期」要重新挂上
    const keepFresh = setInterval(() => {
      void tokens.keepReadsFresh()
      void tokens.ensureFresh().catch(() => undefined)
    }, 60_000)
    keepFresh.unref?.()
    let skills: Awaited<ReturnType<typeof registerSkills>> | undefined
    let invalidateBuilderCache: (() => void) | undefined
    const commands = registerCommands(
      ctx,
      config,
      tokens,
      async () => {
        invalidateBuilderCache?.()
        bridge.wake()
        await Promise.all([bridge.sync().catch(() => undefined), skills?.refreshNow()])
      },
      {
        http,
        onLogout: async () => {
          desktopUpdate.clear()
          invalidateBuilderCache?.()
          await bridge.restart().catch(() => undefined)
          await skills?.refreshNow().catch(() => undefined)
        },
      },
    )
    const appBindings = new AppBindings()
    const stores = (owner: string) => {
      const dir = path.join(dshHome(), 'dsh-ent', 'accounts', owner)
      return { boards: new BoardStore(path.join(dir, 'boards')), checklists: new ChecklistStore(path.join(dir, 'checklists')) }
    }
    registerDoctor(ctx, config, tokens, http, bridge, appBindings, () => skills?.pluginWarnings() ?? [], desktopUpdate)
    const skillsReady = registerSkills(ctx, config, http, desktopUpdate).then((loaded) => {
      refreshSkills = loaded.refreshNow
      return (skills = loaded)
    })
    const directory = async () => (await skillsReady).directory()
    const sessions = registerAppSessions(ctx, directory, http)
    const meetings = new MeetingCLI(path.join(dshHome(), 'dsh-ent', 'personal-meetings'))
    ctx.effect(() => () => meetings.dispose())
    const experts = registerExpertSessions(ctx, config, http, meetings)
    const builder = registerBuilderSessions(ctx, config, http, bridge)
    builderGuard = builder.preExecuteGuard
    invalidateBuilderCache = builder.invalidateWhoamiCache
    bridge.onPush = () => {
      invalidateBuilderCache?.()
      void skills?.refreshNow(true).catch(() => undefined)
    }
    const documentConnection = registerDocumentConnectors(ctx, http, meetings, experts.binding, sessions.binding,
      async () => (await skillsReady).documentSources(),
      (sessionId, record) => writes.record(sessionId, record))
    const bindings = async () => sessions.bindings((await directory()).owner)
    const checkedIdentity = async <T extends { me: { user_id?: number; username: string } }>(read: () => Promise<T>) => {
      const scope = await http.scope()
      if (!scope.token) throw new Error('HTTP 401')
      const result = await read()
      if ((await http.scope()).key !== scope.key) throw new Error('企业账号已切换')
      return { ...result, me: { ...result.me, owner: accountKey(scope.base, result.me.user_id, scope.key) } }
    }
    const sessionMatches = (owner: string, name: string, id: string) => {
      const pinned = experts.label(id)
      return pinned ? pinned.owner === owner && pinned.name === name : sessions.matches(owner, name, id)
    }
    registerBrand(ctx, {
      employeeWorkbench: () => checkedIdentity(() => readEmployeeWorkbench(http, bridge)),
      appDirectory: async () => {
        const current = await directory()
        return { ...current, bindings: sessions.bindings(current.owner).list() }
      },
      appSessionOwner: id => experts.label(id)?.owner ?? (builder.ownerOf(id) || sessions.ownerOf(id)),
      openAppSession: request => sessions.open(request),
      appSessionMatches: async ({ name, sessionId }) => sessionMatches((await directory()).owner, name, sessionId),
      builderCapabilities: () => builder.capabilities() as unknown as Promise<JsonValue>,
      builderProjects: () => builder.list() as unknown as Promise<JsonValue>,
      createBuilderProject: request => builder.create(request) as unknown as Promise<JsonValue>,
      updateBuilderProject: request => builder.update(request) as unknown as Promise<JsonValue>,
      deleteBuilderProject: request => builder.remove(request) as unknown as Promise<JsonValue>,
      builderLabel: async ({ sessionId }) => {
        await builder.flush(sessionId)
        return builder.label(sessionId) as unknown as JsonValue
      },
      builderDeliverables: request => builder.deliverables(request) as unknown as Promise<JsonValue>,
      builderWidgetData: request => builder.widgetData(request) as unknown as Promise<JsonValue>,
      submitBuilderApp: request => builder.submitApp(request) as unknown as Promise<JsonValue>,
      myFeatureRequests: () => listMyFeatureRequests(http),
      createMyFeatureRequest: request => createMyFeatureRequest(http, request),
      cancelMyFeatureRequest: request => cancelMyFeatureRequest(http, request.id),
      scopedMyScopes: () => readScopedMyScopes(http),
      scopedMembers: request => readScopedMembers(http, request),
      scopedCreateGrant: async (request) => {
        const res = await createScopedGrant(http, request)
        builder.invalidateWhoamiCache()
        return res
      },
      scopedRevokeGrant: async (request) => {
        const res = await revokeScopedGrant(http, request.id)
        builder.invalidateWhoamiCache()
        return res
      },
      scopedRequests: request => readScopedRequests(http, request),
      scopedDecideRequest: async (request) => {
        const res = await decideScopedRequest(http, request.id, {
          action: request.action,
          ...(request.note !== undefined ? { note: request.note } : {}),
          ...(request.days !== undefined ? { days: request.days } : {}),
        })
        builder.invalidateWhoamiCache()
        return res
      },
      myNotifications: () => readMyNotifications(http),
      markNotificationsRead: request => markMyNotificationsRead(http, request),
      pushPulse: async () => ({ seq: bridge.pushSeq }),
      readCapabilities: () => readCapabilityCatalog(http, config),
      meetingConnection: request => experts.meetingConnection(request),
      documentConnection: request => documentConnection(request) as unknown as Promise<JsonValue>,
      readConnections: () => readConnections(http, config),
      requestAccess: async (request) => { await requestAccess(http, request); return true },
      startExpert: async ({ name, workspaceId }) => {
        const id = await experts.start(name, workspaceId)
        const owner = (await directory()).owner
        if (!sessionMatches(owner, name, id)) throw new Error('企业账号已切换，请重新打开应用')
        sessions.bindings(owner).bind(name, id)
        return id
      },
      expertLabel: async ({ sessionId }) => experts.label(sessionId) ?? sessions.label(sessionId),
      setSkillSubscription: async (name, enabled) => {
        const result = await setAppSubscription(http, name, enabled, 'skills')
        if (result.ok) await skills?.refreshNow(true)
        return result
      },
      readApps: async () => (await skillsReady).readApps(),
      readAvailableApps: async () => (await skillsReady).readAvailableApps(),
      setAppSubscription: async (name, enabled) => {
        const result = await setAppSubscription(http, name, enabled)
        if (result.ok) await skills?.refreshNow(true)
        return result
      },
      readAppBindings: async () => (await bindings()).list(),
      bindApp: async (name, sessionId) => {
        const { owner } = await directory()
        if (!sessionMatches(owner, name, sessionId)) throw new Error('应用会话不属于当前账号')
        return sessions.bindings(owner).bind(name, sessionId)
      },
      unbindApp: async name => (await bindings()).unbind(name),
      workbenchData: async request => readWidgetData(await (await skillsReady).readApps(), {
        hasTool: name => bridge.hasTool(name),
        isReadOnlyTool: name => bridge.isReadOnlyTool(name),
        callTool: (name, args) => bridge.callTool(name, args),
        waitReady: () => bridge.waitInitialSync(5000),
      }, request),
      insertFormRow: async request => insertFormRow(await (await skillsReady).readApps(), bridge, request),
      writeTableRow: async request => writeTableRow(await (await skillsReady).readApps(), bridge, request),
      vote: async (request) => {
        const scope = await http.scope()
        if (!scope.token) throw new Error('没有登录企业账号')
        const r = await http.fetch('/api/agent/feedback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        }, 15_000, scope)
        if (!r.ok) throw new Error(`反馈失败：HTTP ${r.status}`)
      },
      readBoard: async request => stores((await directory()).owner).boards.read(String(request?.app ?? ''), String(request?.sessionId ?? '')) ?? null,
      readChecklists: async request => stores((await directory()).owner).checklists.read(String(request?.app ?? ''), String(request?.sessionId ?? ''))?.lists ?? {},
      setChecklist: async (request) => {
        const app = String(request?.app ?? '')
        const id = String(request?.id ?? '').trim()
        if (!id || id.length > 80) throw new Error('条目编号不合法')
        const current = await directory()
        if (!current.apps.some(item => item.name === app)) throw new Error('目录里没有这个微应用')
        return stores(current.owner).checklists.update(app, String(request?.sessionId ?? ''), String(request?.key ?? ''), request?.done ? [id] : [], request?.done ? [] : [id])
      },
      turnWrites: async request => ({
        base: config.base,
        writes: writes.between(String(request?.sessionId ?? ''), Number(request?.from), request?.to == null ? undefined : Number(request.to)),
      }),
      readOverview: () => checkedIdentity(async () => {
        if (desktopUpdate.status().mode === 'off' && !desktopUpdate.status().available) {
          await skillsReady.then(loaded => loaded.refreshNow()).catch(() => undefined)
        }
        return readEnterpriseOverview(config, http, bridge, desktopUpdate)
      }).catch(error => ({ failure: overviewFailure(config, error) })),
      connectionStatus: () => checkedIdentity(async () => ({ me: await http.json<{ user_id?: number; username: string }>('/api/agent/whoami', undefined, 8_000) })).catch(error => ({ failure: overviewFailure(config, error) })),
      authenticate: commands.authenticate,
      authMethods: commands.authMethods,
      startBrowserLogin: commands.startBrowserLogin,
      waitBrowserLogin: commands.waitBrowserLogin,
      cancelBrowserLogin: commands.cancelBrowserLogin,
      logout: commands.logout,
      doctor: () => runLocalDoctor(ctx, config, tokens, http, bridge, appBindings, desktopUpdate),
      serverSettings: async () => server.read(),
      testServer: request => server.test(request?.base),
      saveServer: request => server.save(request?.base),
      updatePlugin: () => updateConnect(ctx, config, http),
      desktopUpdate: async (request?: { refresh?: boolean }) => {
        const forceRefresh = Boolean(request?.refresh)
        if (forceRefresh || (desktopUpdate.status().mode === 'off' && !desktopUpdate.status().available)) {
          await skillsReady.then(loaded => loaded.refreshNow(forceRefresh)).catch(() => undefined)
        }
        return desktopUpdate.status()
      },
      downloadDesktopUpdate: () => desktopUpdate.download(),
      openDesktopUpdate: () => desktopUpdate.openInstaller(),
      webLink: request => exchangeWebLink(config.base, http, String(request?.url ?? '')),
    })
    const disposeWorkbenchTool = registerWorkbenchTool(ctx, async () => {
      const current = await directory()
      return { ...stores(current.owner), readApps: async () => current.apps, boundSession: app => sessions.bindings(current.owner).list()[app]?.sessionId }
    })
    await skillsReady
    await bridge.start()
    return () => {
      clearInterval(keepFresh)
      tokens.dispose()
      disposeWorkbenchTool()
      bridge.stop()
    }
  })
}
