import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { DshContext } from './dsh.js'
import type { AccountRequest, DocumentConnectionRequest, FieldEngineerMissionId, JsonValue } from './types.js'

import type { AccessRequest } from './capabilities.js'
import type { OpenAppRequest } from './app-sessions.js'

export interface ClientServiceActions {
  appDirectory: () => Promise<any>
  openAppSession: (request: OpenAppRequest) => Promise<string>
  appSessionOwner: (sessionId: string) => string
  appSessionMatches: (request: { name: string; sessionId: string }) => Promise<boolean>
  builderCapabilities: () => Promise<JsonValue>
  builderProjects: () => Promise<JsonValue>
  createBuilderProject: (request: { title?: string; mission?: FieldEngineerMissionId; workspaceId: string; linkedAppId?: number; linkedAppSlug?: string }) => Promise<JsonValue>
  updateBuilderProject: (request: { sessionId: string; title?: string; linkedAppId?: number; linkedAppSlug?: string }) => Promise<JsonValue>
  deleteBuilderProject: (request: { sessionId: string }) => Promise<JsonValue>
  builderLabel: (request: { sessionId: string }) => Promise<JsonValue>
  builderDeliverables: (request: { sessionId?: string; appId?: number }) => Promise<JsonValue>
  builderWidgetData: (request: { assetId: number; pane: string; widget: number }) => Promise<JsonValue>
  submitBuilderApp: (request: { id: number; version: number }) => Promise<JsonValue>
  myFeatureRequests: () => Promise<JsonValue>
  createMyFeatureRequest: (request: { feature: string; scope_type?: string; scope_id?: number; reason: string; requested_days?: number }) => Promise<JsonValue>
  cancelMyFeatureRequest: (request: { id: number }) => Promise<JsonValue>
  scopedMyScopes: () => Promise<JsonValue>
  scopedMembers: (request: { scope_type: string; scope_id: number; include_descendants?: boolean }) => Promise<JsonValue>
  scopedCreateGrant: (request: { feature: string; target_type: 'department' | 'project' | 'user' | 'global_role'; target_id: number; effect: 'allow' | 'deny'; include_descendants?: boolean; scoped_role_id?: number | null; bound_scope_type?: string; bound_scope_id?: number; expires_at?: string | null; reason?: string }) => Promise<JsonValue>
  scopedRevokeGrant: (request: { id: number }) => Promise<JsonValue>
  scopedRequests: (request?: { status?: string; scope_type?: string; scope_id?: number }) => Promise<JsonValue>
  scopedDecideRequest: (request: { id: number; action: 'approve' | 'reject'; note?: string; days?: number }) => Promise<JsonValue>
  myNotifications: () => Promise<JsonValue>
  markNotificationsRead: (request: { ids?: number[]; all?: boolean }) => Promise<JsonValue>
  pushPulse: () => Promise<JsonValue>
  readCapabilities: () => Promise<any>
  meetingConnection: (request: { name: string; owner: string; source: 'feishu' | 'tencent'; connect: boolean }) => Promise<JsonValue>
  documentConnection: (request: DocumentConnectionRequest) => Promise<JsonValue>
  readConnections: () => Promise<any>
  requestAccess: (request: AccessRequest) => Promise<boolean>
  startExpert: (request: { name: string; workspaceId?: string }) => Promise<string>
  expertLabel: (request: { sessionId: string }) => Promise<{ name: string; title: string; version: number; owner: string } | null>
  setSkillSubscription: (name: string, enabled: boolean) => Promise<any>
  readApps: () => Promise<any>
  readAvailableApps: () => Promise<any>
  setAppSubscription: (name: string, enabled: boolean) => Promise<any>
  employeeWorkbench: () => Promise<any>
  readOverview: () => Promise<any>
  connectionStatus: () => Promise<any>
  readAppBindings: () => Promise<any>
  bindApp: (name: string, sessionId: string) => Promise<any>
  unbindApp: (name: string) => Promise<any>
  workbenchData: (request: { app: string; pane: string; widget: number }) => Promise<any>
  readBoard: (request: { app: string; sessionId: string }) => Promise<any>
  readChecklists: (request: { app: string; sessionId: string }) => Promise<any>
  setChecklist: (request: { app: string; sessionId: string; key: string; id: string; done: boolean }) => Promise<any>
  /** 某个会话在 [from, to] 之间经接入插件做的写操作，对话里那一轮末尾展示 */
  turnWrites: (request: { sessionId: string; from: number; to?: number }) => Promise<any>
  authenticate: (request: AccountRequest) => Promise<any>
  authMethods: () => Promise<any>
  startBrowserLogin: () => Promise<any>
  waitBrowserLogin: (request: { id: string }) => Promise<any>
  cancelBrowserLogin: () => Promise<void>
  logout: () => Promise<any>
  doctor: () => Promise<any>
  serverSettings: () => Promise<any>
  testServer: (request: { base?: string }) => Promise<any>
  saveServer: (request: { base?: string | null }) => Promise<any>
  updatePlugin: () => Promise<any>
  desktopUpdate: (request?: { refresh?: boolean }) => Promise<any>
  downloadDesktopUpdate: () => Promise<any>
  openDesktopUpdate: () => Promise<any>
  webLink: (request: { url?: string }) => Promise<string>
  insertFormRow: (request: { app: string; pane: string; widget: number; values?: Record<string, unknown> }) => Promise<any>
  writeTableRow: (request: { app: string; pane: string; widget: number; action: number; id: number }) => Promise<any>
  vote: (request: { app: string; session: string; message: string; vote: 1 | -1; note: string }) => Promise<any>
}

/**
 * 接入应用注册给 Agent 浏览器端的远程服务（dshEnt/*）。
 * 服务端已不再接管 Agent 终端的品牌外观（logo / 名称 / 首屏标题 / 配色），这里只剩业务动作。
 */
export class DshEntClientService extends TypertRemoteService {
  constructor(ctx: DshContext, private readonly actions: ClientServiceActions) {
    super(ctx as any, 'dshEnt')
  }

  @Remote
  async capabilities(): Promise<JsonValue> {
    return this.actions.readCapabilities()
  }

  @Remote
  async meetingConnection(request: { name: string; owner: string; source: 'feishu' | 'tencent'; connect: boolean }): Promise<JsonValue> {
    return this.actions.meetingConnection(request)
  }

  @Remote
  async documentConnection(request: DocumentConnectionRequest): Promise<JsonValue> {
    return this.actions.documentConnection(request)
  }

  @Remote
  async connections(): Promise<JsonValue> {
    return this.actions.readConnections()
  }

  @Remote
  async requestConnection(request: { slug: string; reason: string }): Promise<boolean> {
    return this.actions.requestAccess({ slug: request.slug, reason: request.reason })
  }

  @Remote
  async requestDependency(request: { kind: 'skill' | 'connection'; slug: string; app: string; reason: string }): Promise<boolean> {
    return this.actions.requestAccess(request)
  }

  @Remote
  async startExpert(request: { name: string; workspaceId?: string }): Promise<string> {
    return this.actions.startExpert(request)
  }

  @Remote
  async expertLabel(request: { sessionId: string }): Promise<JsonValue> {
    return this.actions.expertLabel(request)
  }

  @Remote
  async setSkillSubscription(request: { name: string; enabled: boolean }): Promise<JsonValue> {
    return this.actions.setSkillSubscription(request.name, request.enabled === true)
  }

  @Remote
  async apps(): Promise<JsonValue> {
    return this.actions.readApps()
  }

  @Remote
  async availableApps(): Promise<JsonValue> {
    return this.actions.readAvailableApps()
  }

  @Remote
  async enableApp(request: { name: string }): Promise<JsonValue> {
    return this.actions.setAppSubscription(request?.name, true)
  }

  @Remote
  async disableApp(request: { name: string }): Promise<JsonValue> {
    return this.actions.setAppSubscription(request?.name, false)
  }

  @Remote
  async employeeWorkbench(): Promise<JsonValue> { return this.actions.employeeWorkbench() }

  @Remote
  async appDirectory(): Promise<JsonValue> { return this.actions.appDirectory() }

  @Remote
  async openAppSession(request: { owner: string; name: string; workspaceId: string; resumeId?: string }): Promise<string> { return this.actions.openAppSession(request) }

  @Remote
  async appSessionOwner(request: { sessionId: string }): Promise<string> { return this.actions.appSessionOwner(request.sessionId) }

  @Remote
  async appSessionMatches(request: { name: string; sessionId: string }): Promise<boolean> { return this.actions.appSessionMatches(request) }

  @Remote
  async appBindings(): Promise<JsonValue> {
    return this.actions.readAppBindings()
  }

  @Remote
  async bindApp(request: { name: string; sessionId: string }): Promise<JsonValue> {
    return this.actions.bindApp(request.name, request.sessionId)
  }

  @Remote
  async unbindApp(request: { name: string }): Promise<JsonValue> {
    return this.actions.unbindApp(request.name)
  }

  @Remote
  async workbenchData(request: { app: string; pane: string; widget: number }): Promise<JsonValue> {
    return this.actions.workbenchData(request)
  }

  @Remote
  async board(request: { app: string; sessionId: string }): Promise<JsonValue> {
    return this.actions.readBoard(request)
  }

  @Remote
  async checklists(request: { app: string; sessionId: string }): Promise<JsonValue> {
    return this.actions.readChecklists(request)
  }

  @Remote
  async setChecklist(request: { app: string; sessionId: string; key: string; id: string; done: boolean }): Promise<JsonValue> {
    return this.actions.setChecklist(request)
  }

  @Remote
  async turnWrites(request: { sessionId: string; from: number; to?: number }): Promise<JsonValue> {
    return this.actions.turnWrites(request)
  }

  @Remote
  async overview(): Promise<JsonValue> {
    return this.actions.readOverview()
  }

  @Remote
  async connectionStatus(): Promise<JsonValue> {
    return this.actions.connectionStatus()
  }



  @Remote
  async authenticate(request: AccountRequest): Promise<JsonValue> {
    return this.actions.authenticate(request)
  }

  @Remote
  async authMethods(): Promise<JsonValue> {
    return this.actions.authMethods()
  }

  @Remote
  async startBrowserLogin(): Promise<JsonValue> {
    return this.actions.startBrowserLogin()
  }

  @Remote
  async waitBrowserLogin(request: { id: string }): Promise<JsonValue> {
    return this.actions.waitBrowserLogin(request)
  }

  @Remote
  async cancelBrowserLogin(): Promise<void> {
    await this.actions.cancelBrowserLogin()
  }

  @Remote
  async logout(): Promise<JsonValue> {
    return this.actions.logout()
  }


  @Remote
  async doctor(): Promise<JsonValue> {
    return this.actions.doctor()
  }

  @Remote
  async serverSettings(): Promise<JsonValue> {
    return this.actions.serverSettings()
  }

  @Remote
  async testServer(request: { base?: string }): Promise<JsonValue> {
    return this.actions.testServer(request ?? {})
  }

  @Remote
  async saveServer(request: { base?: string | null }): Promise<JsonValue> {
    return this.actions.saveServer(request ?? {})
  }

  @Remote
  async updatePlugin(): Promise<JsonValue> {
    return this.actions.updatePlugin()
  }

  @Remote
  async webLink(request: { url?: string }): Promise<string> {
    return this.actions.webLink(request ?? {})
  }

  @Remote
  async insertFormRow(request: { app: string; pane: string; widget: number; values?: Record<string, JsonValue> }): Promise<JsonValue> {
    return this.actions.insertFormRow(request)
  }

  @Remote
  async writeTableRow(request: { app: string; pane: string; widget: number; action: number; id: number }): Promise<JsonValue> {
    return this.actions.writeTableRow(request)
  }

  @Remote
  async vote(request: { app: string; session: string; message: string; vote: 1 | -1; note: string }): Promise<JsonValue> {
    return this.actions.vote(request)
  }

  @Remote
  async builderCapabilities(): Promise<JsonValue> {
    return this.actions.builderCapabilities()
  }

  @Remote
  async builderProjects(): Promise<JsonValue> {
    return this.actions.builderProjects()
  }

  @Remote
  async createBuilderProject(request: { title?: string; mission?: FieldEngineerMissionId; workspaceId: string; linkedAppId?: number; linkedAppSlug?: string }): Promise<JsonValue> {
    return this.actions.createBuilderProject(request)
  }

  @Remote
  async updateBuilderProject(request: { sessionId: string; title?: string; linkedAppId?: number; linkedAppSlug?: string }): Promise<JsonValue> {
    return this.actions.updateBuilderProject(request)
  }

  @Remote
  async deleteBuilderProject(request: { sessionId: string }): Promise<JsonValue> {
    return this.actions.deleteBuilderProject(request)
  }

  @Remote
  async builderLabel(request: { sessionId: string }): Promise<JsonValue> {
    return this.actions.builderLabel(request)
  }

  @Remote
  async builderDeliverables(request: { sessionId?: string; appId?: number }): Promise<JsonValue> {
    return this.actions.builderDeliverables(request ?? {})
  }

  @Remote
  async builderWidgetData(request: { assetId: number; pane: string; widget: number }): Promise<JsonValue> {
    return this.actions.builderWidgetData(request)
  }

  @Remote
  async submitBuilderApp(request: { id: number; version: number }): Promise<JsonValue> {
    return this.actions.submitBuilderApp(request)
  }

  @Remote
  async myFeatureRequests(): Promise<JsonValue> {
    return this.actions.myFeatureRequests()
  }

  @Remote
  async createMyFeatureRequest(request: { feature: string; scope_type?: string; scope_id?: number; reason: string; requested_days?: number }): Promise<JsonValue> {
    return this.actions.createMyFeatureRequest(request)
  }

  @Remote
  async cancelMyFeatureRequest(request: { id: number }): Promise<JsonValue> {
    return this.actions.cancelMyFeatureRequest(request)
  }

  @Remote
  async scopedMyScopes(): Promise<JsonValue> {
    return this.actions.scopedMyScopes()
  }

  @Remote
  async scopedMembers(request: { scope_type: string; scope_id: number; include_descendants?: boolean }): Promise<JsonValue> {
    return this.actions.scopedMembers(request)
  }

  @Remote
  async scopedCreateGrant(request: { feature: string; target_type: 'department' | 'project' | 'user' | 'global_role'; target_id: number; effect: 'allow' | 'deny'; include_descendants?: boolean; scoped_role_id?: number | null; bound_scope_type?: string; bound_scope_id?: number; expires_at?: string | null; reason?: string }): Promise<JsonValue> {
    return this.actions.scopedCreateGrant(request)
  }

  @Remote
  async scopedRevokeGrant(request: { id: number }): Promise<JsonValue> {
    return this.actions.scopedRevokeGrant(request)
  }

  @Remote
  async scopedRequests(request?: { status?: string; scope_type?: string; scope_id?: number }): Promise<JsonValue> {
    return this.actions.scopedRequests(request ?? {})
  }

  @Remote
  async scopedDecideRequest(request: { id: number; action: 'approve' | 'reject'; note?: string; days?: number }): Promise<JsonValue> {
    return this.actions.scopedDecideRequest(request)
  }

  @Remote
  async myNotifications(): Promise<JsonValue> {
    return this.actions.myNotifications()
  }

  @Remote
  async markNotificationsRead(request: { ids?: number[]; all?: boolean }): Promise<JsonValue> {
    return this.actions.markNotificationsRead(request ?? {})
  }

  @Remote
  async pushPulse(): Promise<JsonValue> {
    return this.actions.pushPulse()
  }

  @Remote
  async desktopUpdate(request?: { refresh?: boolean }): Promise<JsonValue> {
    return this.actions.desktopUpdate(request)
  }

  @Remote
  async downloadDesktopUpdate(): Promise<JsonValue> {
    return this.actions.downloadDesktopUpdate()
  }

  @Remote
  async openDesktopUpdate(): Promise<JsonValue> {
    return this.actions.openDesktopUpdate()
  }
}

export function registerBrand(ctx: DshContext, actions: ClientServiceActions) {
  return new DshEntClientService(ctx, actions)
}
