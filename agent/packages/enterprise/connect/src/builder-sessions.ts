import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome } from './config.js'
import type { DshContext, PluginConfig } from './dsh.js'
import { accountKey, type HttpClient, type HttpScope } from './http.js'
import type { McpBridge } from './bridge.js'
import { readConnections } from './capabilities.js'
import type { CatalogApp } from './skills.js'
import { readWidgetData } from './workbench-host.js'
import type { AppWorkbench } from './workbench.js'
import type { FieldEngineerMissionId } from './types.js'

const VALID_SESSION_ID = /^session-[a-f0-9-]{36}$/
const WHOAMI_CACHE_TTL_MS = 30_000
const VALID_MISSIONS = new Set<FieldEngineerMissionId>(['general', 'upgrade-app', 'build-app', 'custom-plugin', 'screen-scout', 'connect-system'])

export type BuilderRole = 'lead' | 'scout' | 'integrator' | 'app-builder' | 'qa-reviewer' | 'specialist'

export interface BuilderGateEvidence {
  at: string
  ok: boolean
  summary: string
}

export interface BuilderProjectGates {
  lastReplay?: BuilderGateEvidence
  lastValidate?: BuilderGateEvidence
}

export interface BuilderProjectRecord {
  id: string
  owner: string
  user_id: number
  base: string
  title: string
  mission: FieldEngineerMissionId
  createdAt: string
  updatedAt: string
  linkedAppId?: number
  linkedAppSlug?: string
  linkedConnections?: string[]
  gates?: BuilderProjectGates
}

export interface BuilderSubagentSummary {
  id: string
  name: string
  label?: string
  activity: 'running' | 'inactive' | 'external'
}

export interface BuilderTaskProgress {
  total: number
  done: number
  inProgress: number
  pending: number
}

export interface BuilderProjectListItem extends BuilderProjectRecord {
  running: boolean
  subagents: BuilderSubagentSummary[]
  tasks: BuilderTaskProgress
}

export interface BuilderCapabilityItem {
  id: 'cua' | 'browser' | 'legacy_probe' | 'team_gateway'
  label: string
  ready: boolean
  optional?: boolean
  detail: string
  hint?: string
}

export interface BuilderCapabilitiesSnapshot {
  readyCount: number
  totalCount: number
  subagentsReady: boolean
  agentTeamsReady: boolean
  cordisReady?: boolean
  enterpriseConnectReady?: boolean
  enterpriseHubReady?: boolean
  creativeAllowed?: boolean
  items: BuilderCapabilityItem[]
}

export interface BuilderAuthoredAppSummary {
  id: number
  slug: string
  title: string
  description?: string
  status?: string
  live_version?: number
}

export interface BuilderDraftAppDetail {
  id: number
  slug: string
  title: string
  description?: string
  status: string
  version: number
  live_version?: number
  detail_url: string
  workbench?: AppWorkbench
}

export interface BuilderConnectionSummary {
  id?: number
  slug: string
  title: string
  description: string
  state: string
  detail_url?: string
}

export interface BuilderDeliverablesSnapshot {
  base: string
  mission?: FieldEngineerMissionId
  canConnect?: boolean
  canPublishApps?: boolean
  apps: BuilderAuthoredAppSummary[]
  selectedApp?: BuilderDraftAppDetail
  connections: BuilderConnectionSummary[]
  linkedConnections: string[]
  gates?: BuilderProjectGates
}

export interface BuilderLabelInfo {
  sessionId: string
  title: string
  mission: FieldEngineerMissionId
  owner: string
  updatedAt?: string
  hasArtifacts?: boolean
  linkedAppId?: number
  linkedAppSlug?: string
}

function hasRecordArtifacts(record: BuilderProjectRecord): boolean {
  return Boolean(
    record.linkedAppId
    || record.linkedAppSlug
    || (record.linkedConnections?.length ?? 0) > 0
    || record.gates?.lastReplay
    || record.gates?.lastValidate,
  )
}

interface WhoamiPayload {
  user_id?: number
  username?: string
  can_connect?: boolean
  can_publish_apps?: boolean
  can_creative?: boolean
  can_manage_scoped_permissions?: boolean
}

const canUseCreative = (me?: WhoamiPayload): boolean => (typeof me?.can_creative === 'boolean' ? me.can_creative : true)

const MUTATING_CONNECT_ACTIONS = new Set(['create', 'update', 'delete', 'toggle_tool', 'sync'])
const MUTATING_HUB_ACTIONS = new Set(['create', 'new_version', 'discard_draft', 'import_app', 'submit', 'review_app', 'enable', 'disable'])
const MUTATING_DESKTOP_TOOL = /^(?:(?:cua|computer_use).*(?:click|type|key|drag|hotkey|press|write|submit|scroll_and_click)|mcp__(?:cua|computer[-_]?use|chrome[-_]?devtools|playwright|browser[-_]?use)__.*(?:click|fill|type|key|drag|hotkey|press|write|submit|upload_file|dialog))/i
const DESKTOP_PROBE_TOOL = /^(?:legacy_probe_|mcp__.*legacy[-_]?probe|(?:cua|computer_use)_|mcp__(?:cua|computer[-_]?use)__)/i

function defaultTitleFor(mission: FieldEngineerMissionId): string {
  switch (mission) {
    case 'upgrade-app': return '现有应用升级与改造'
    case 'connect-system': return '接口 / 只读库接入项目'
    case 'build-app': return '轻量微应用与工具项目'
    case 'custom-plugin': return '本机插件与界面定制'
    case 'screen-scout': return '看屏勘测与系统对接'
    default: return '新创造对话'
  }
}

function normalizeMission(value: unknown): FieldEngineerMissionId {
  return VALID_MISSIONS.has(value as FieldEngineerMissionId)
    ? (value as FieldEngineerMissionId)
    : 'general'
}

function parseBridgeJson(result: any): any {
  if (result?.isError) {
    const msg = result?.content?.find((part: any) => part?.type === 'text')?.text
    throw new Error(typeof msg === 'string' && msg.trim() ? msg : '企业工具调用失败')
  }
  if (result?.structuredContent !== undefined) return result.structuredContent
  const text = result?.content?.find((part: any) => part?.type === 'text')?.text
  if (typeof text !== 'string') throw new Error('企业工具没有返回有效数据')
  return JSON.parse(text)
}

function parseToolResultPayload(result: any): any {
  if (!result) return undefined
  if (result.value !== undefined && result.value !== null) {
    if (typeof result.value === 'object' && Array.isArray((result.value as any).content)) {
      const innerText = (result.value as any).content.find((p: any) => p?.type === 'text')?.text
      if (typeof innerText === 'string') {
        try { return JSON.parse(innerText) } catch { /* fall through */ }
      }
      if ((result.value as any).structuredContent !== undefined) return (result.value as any).structuredContent
    }
    return result.value
  }
  const text = Array.isArray(result.content)
    ? result.content.find((part: any) => part?.type === 'text')?.text
    : undefined
  if (typeof text === 'string') {
    try { return JSON.parse(text) } catch { return text }
  }
  return undefined
}

function atomicWriteJson(dir: string, file: string, data: unknown): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
  }
}

function roleFromAgentName(name?: string): BuilderRole {
  const leaf = String(name ?? '').split('/').pop()?.replace(/^@/, '').trim().toLowerCase() ?? ''
  if (leaf === 'scout' || leaf.includes('scout') || leaf.includes('勘测')) return 'scout'
  if (leaf === 'integrator' || leaf.includes('integrat') || leaf.includes('连接')) return 'integrator'
  if (leaf === 'app-builder' || leaf.includes('builder') || leaf.includes('微应用')) return 'app-builder'
  if (leaf === 'qa-reviewer' || leaf.includes('qa') || leaf.includes('review') || leaf.includes('审核')) return 'qa-reviewer'
  return 'specialist'
}

function stripMcpPrefix(toolName: string, serverName: string): string {
  const prefix = `mcp__${serverName}__`
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}

function buildLeadSystemPrompt(
  record: BuilderProjectRecord,
  serverName: string,
  caps: { hasConnect: boolean; hasHub: boolean },
): string {
  const prefix = `mcp__${serverName}__`
  const stateLines: string[] = []
  if (record.mission === 'upgrade-app') {
    stateLines.push('- 当前任务重点：**升级 / 改造现有应用**，请先只读了解现状再做增量更新，无需重新勘测或重建无关连接。')
  }
  if (record.linkedConnections?.length) {
    stateLines.push(`- 已关联连接器：${record.linkedConnections.join('、')}`)
  }
  if (record.linkedAppSlug) {
    stateLines.push(`- 已关联目标应用：${record.linkedAppSlug}${record.linkedAppId ? ` (id=${record.linkedAppId})` : ''}`)
  }
  if (record.gates?.lastReplay) {
    stateLines.push(`- 最近 ent_connect replay：${record.gates.lastReplay.ok ? '通过' : '未通过'}（${record.gates.lastReplay.summary}）`)
  }
  if (record.gates?.lastValidate) {
    stateLines.push(`- 最近 ent_hub validate：${record.gates.lastValidate.ok ? '通过' : '未通过'}（${record.gates.lastValidate.summary}）`)
  }
  const route3Status = caps.hasConnect || caps.hasHub
    ? `当前账号已挂载企业能力（${[caps.hasConnect ? `${prefix}ent_connect` : '', caps.hasHub ? `${prefix}ent_hub` : ''].filter(Boolean).join('、')}）；先按用户描述判断所属技能与最简角色组合，不要假定所有诉求都要重接老系统。`
    : '当前账号暂未开启企业连接或应用发布权限：先按用户描述判断能否通过本机 Cordis 插件 / 个人效率工具完成，或由 `scout` 只读看屏/分析 HAR 交付个人可用方案（无需因无管理员权限拒做）。'

  return [
    '# 创造模式 · AI 开发团队主控说明',
    '',
    record.title === '创造模式会话'
      ? `当前会话是「创造模式」AI 开发团队的**技术负责人（Tech Lead）**主控会话，已叠加 DSH 原生 \`cordis\` 创造能力与内置 4 人 AI 开发团队。`
      : `当前会话是「创造模式」项目「${record.title}」的**技术负责人（Tech Lead）**会话，已叠加 DSH 原生 \`cordis\` 创造能力与内置 4 人 AI 开发团队。`,
    ...(stateLines.length ? ['', '## 当前项目已记录进度', ...stateLines] : []),
    '',
    '## 一、先从用户的自然语言直接判断意图并自动选用技能（无需用户手动选模式）',
    '1. **判断是否是升级 / 改造现有应用或本机插件**：',
    '   - 用户提到某个已有的微应用、看板、表格或本机插件并希望新增功能、改字段或修体验时：先调用 `ent_hub`（`search` -> `detail`）或 `cordis_inspect_list` / `tool-plugin-manager` 只读摸清现状，加载 `ent-app-design` 或 `dsh-doc` 技能；**直接跳过 `integrator` 与看屏勘测**，交由 `app-builder` 基于现有连接器/模板通过 `ent_hub new_version` 或本机插件增量升级，并由 `qa-reviewer` 核对向后兼容与回归安全（纯应用升级无需 `ent_connect replay`）。',
    '2. **判断是否是无外部系统的从零新建（独立微应用 / 个人工具 / 本机插件）**：',
    '   - 用户想做全新表单、清单、工作流微应用，或定制侧栏面板、本机插件、专属预设时：加载 `ent-app-design` 或 `dsh-doc` 技能，直接交由 `app-builder` 配合 `tool-cordis` / `ent_hub` 实现，无需看屏与建连。',
    '3. **判断是否需要对接浏览器 / 桌面 / 接口 / 老系统**：',
    '   - 仅当需求明确涉及读取或打通外部/第三方系统数据时，才启用勘测与建连流程：先派 `scout`（严格只读看屏 / DevTools / `legacy_probe_sanitize_har`），需要且具备权限时再派 `integrator`（`ent_connect replay` -> `create`），之后交给 `app-builder` 装配预览与 `qa-reviewer` 审核。',
    `4. **能力状态**：${route3Status}`,
    '',
    '## 二、使用 DSH 原生团队与子智能体协作（按需分工）',
    '- **共享任务板**：已为本根会话开启 DSH 原生团队模式。只为当前真实需要的环节通过 `team_task_create` 建卡，并用 `team_task_list` / `team_task_update` 跟进状态。',
    '- **派发专职子会话（`subagent`）**：按上面识别出的路径按需派发对应短名子智能体（系统自动注入角色规范与代码级只读护栏）：',
    '  - `name: "scout"`（现场勘测工程师 · 代码级只读锁定）：只读查看现有微应用/插件现状，或对浏览器/桌面系统做只读看屏与 `.har` 脱敏。',
    '  - `name: "integrator"`（连接与安全工程师）：**仅当需要接入或修改外部系统连接时派发**，组装 `spec`、调用 `ent_connect` `replay` 与 `create`。',
    '  - `name: "app-builder"`（微应用与插件工程师）：升级已有微应用（优先 `ent_hub detail` -> `validate` -> `new_version`）、从零生成新工作台，或用 `dsh-doc` + `tool-cordis` / `tool-plugin-manager` 改造本机插件。',
    '  - `name: "qa-reviewer"`（交付与治理审核员 · 代码级只读锁定）：核对向后兼容、写开关保护、零明文凭据并输出核对单。',
    '- 需要让已有子专家补充修改时，先用 `list_agents` 确认再用 `send_message` 续聊，不要重复拉起同类子会话。',
    '- 若当前运行环境未挂载 `subagent` 工具，则按上述分工在当前会话内有序推进。',
    '',
    '## 三、安全红线',
    `- 企业 MCP 工具统一带前缀 \`${prefix}\`（如 \`${prefix}ent_connect\`、\`${prefix}ent_hub\`、\`${prefix}ent_connections\`）。`,
    '- **只读观测**：看屏、DevTools 或排查线上应用时，严禁点击「提交 / 删除 / 审批 / 付款 / 确认」等写操作按钮；拿到 `.har` 先调用 `legacy_probe_sanitize_har` 脱敏。',
    '- **零明文凭据**：严禁把密码、Cookie、Bearer Token、真实数据库 DSN 写进 `spec.url`、`spec.openapi`、插件代码或对话总结。',
    '- **先验后建**：企业建连前过 `ent_connect action:"replay"`；微应用创建/升级前过 `ent_hub action:"validate"`；遇到真实写操作、插件启用或提交上架，先给出摘要让用户确认。',
  ].join('\n')
}

function buildSpecialistSystemPrompt(role: Exclude<BuilderRole, 'lead'>, project: BuilderProjectRecord, serverName: string): string {
  const prefix = `mcp__${serverName}__`
  const header = `你当前作为「创造模式」项目「${project.title}」的专职子智能体，受系统只读/写入边界保护。`
  switch (role) {
    case 'scout':
      return [
        header,
        '## 角色：现场勘测工程师（System & App Scout · 严格只读）',
        '- 你处于**代码级只读限制**：禁止创建/修改连接器、禁止创建微应用草稿、禁止点击客户端提交/删除/审批按钮。',
        '- 工作内容：若任务是升级现有应用或插件，只读排查其 `ent_hub detail` / `cordis_inspect_*` 现状与可用工具签名；若任务涉及对接外部系统，再用 DevTools / Computer Use 只读看屏或 `legacy_probe_sanitize_har` 脱敏 `.har`。',
        '- 完成后输出精炼交接清单（现状结构 / 推荐增量方案或接入方案 / 关键字段与接口签名），汇报给技术负责人（`lead`）。',
      ].join('\n')
    case 'integrator':
      return [
        header,
        '## 角色：连接与安全工程师（Integration & Security）',
        `- 工作流程：仅当需求涉及新增或调整外部系统连接时，组装连接 \`spec\` 并先调用 \`${prefix}ent_connect\`（\`action: "replay"\`）实测连通性与样例字段；严禁把明文密码/Token/DSN 放进 \`spec.url\` 或 \`spec.openapi\`。`,
        '- `replay` 通过后尝试调用 `ent_connect`（`action: "create"`），核对读工具启用、写工具默认关闭，以及部门/个人隔离（`body_lock` / `row_scope_column`）；若因审批策略（`approvalPolicy: \'never\'`）无法直接弹窗落盘，或当前账号无建连权限，切勿重试，把脱敏后的完整方案与 `spec` 交给 `lead` 处理或确认。',
        '- 完成后向技术负责人汇报连接 `slug`、实测样例返回与可用只读工具签名。',
      ].join('\n')
    case 'app-builder':
      return [
        header,
        '## 角色：微应用与插件工程师（App & Plugin Builder）',
        ...(project.linkedConnections?.length ? [`- 本项目已建连接器：${project.linkedConnections.join('、')}。`] : []),
        ...(project.linkedAppSlug ? [`- 本项目已关联目标应用：${project.linkedAppSlug}${project.linkedAppId ? ` (id=${project.linkedAppId})` : ''}（升级改造请先 \`ent_hub detail\` 读取现状，再优先 \`new_version\` 增量升级）。`] : []),
        `- 升级与新建微应用路径：先读取 \`ent-app-design\` 规范（升级时先调用 \`${prefix}ent_hub\` \`action: "detail"\` 保留现有有效卡片/连接/引导词），组装或增量更新 \`workbench\` 后先跑 \`${prefix}ent_hub\`（\`action: "validate"\`）校验，再执行 \`new_version\` 或 \`create\`；若写操作被审批边界自动拒绝，请把通过 \`validate\` 的 \`spec\` 交给 \`lead\` 代为弹窗确认。`,
        '- 本机定制与插件升级路径：先用 `cordis_inspect_list` 等工具只读检查已有插件并查阅 `dsh-doc`，再用 `tool-cordis` / `tool-plugin-manager` 安全创建或升级并验证效果。',
      ].join('\n')
    case 'qa-reviewer':
      return [
        header,
        '## 角色：交付与治理审核员（QA & Governance · 严格只读）',
        '- 你处于**代码级只读限制**：只做核查与汇报，不直接替用户修改连接、插件或点击提交上架。',
        '- 逐项核对：① 升级改造是否保持向后兼容（未误删原有核心指标/列/安全隔离）；② 涉及外部连接时是否通过 `ent_connect replay`（纯应用/插件升级无需该项）；③ 是否无明文凭据且写接口受确认卡保护；④ 微应用是否通过 `ent_hub validate`（或本机插件已通过校验）。输出清晰核对单给 `lead`。',
      ].join('\n')
    default:
      return `${header}\n请专注完成技术负责人（lead）指派的当前子任务，完成后简明汇报结果与产物标识。`
  }
}

export function registerBuilderSessions(
  ctx: DshContext,
  config: PluginConfig,
  http: HttpClient,
  bridge: Pick<McpBridge, 'hasTool' | 'isReadOnlyTool' | 'callTool' | 'waitInitialSync'> & Partial<Pick<McpBridge, 'approval' | 'sync'>>,
) {
  const dir = () => path.join(dshHome(), 'dsh-ent', 'builder-sessions')
  const fileFor = (id: string) => path.join(dir(), `${id}.json`)
  const appCache = new Map<number, { owner: string; base: string; app: CatalogApp }>()

  const read = (id: string): BuilderProjectRecord | undefined => {
    if (typeof id !== 'string' || !VALID_SESSION_ID.test(id)) return undefined
    try {
      const value = JSON.parse(fs.readFileSync(fileFor(id), 'utf8')) as BuilderProjectRecord
      if (!value || !VALID_SESSION_ID.test(value.id) || typeof value.owner !== 'string'
        || typeof value.base !== 'string' || typeof value.title !== 'string' || !Number.isInteger(value.user_id)) {
        return undefined
      }
      return { ...value, mission: normalizeMission(value.mission) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return undefined
    }
  }

  const persistUpdate = (id: string, mutate: (current: BuilderProjectRecord) => BuilderProjectRecord): BuilderProjectRecord | undefined => {
    const current = read(id)
    if (!current) return undefined
    const next = mutate(current)
    atomicWriteJson(dir(), fileFor(id), next)
    return next
  }

  const hasCordisPreset = async (): Promise<boolean> => {
    const presets = ctx.get('agentPresets')
    if (!presets || typeof presets.list !== 'function') return false
    try {
      const roster = await presets.list()
      return Array.isArray(roster) && roster.some((p: any) => p?.id === 'cordis' && !p?.broken)
    } catch {
      return false
    }
  }

  const isCordisSession = (agent?: any): boolean => {
    if (!agent) return false
    try {
      const presets = ctx.get('agentPresets')
      if (agent?.session && typeof presets?.presetForSession === 'function') {
        if (presets.presetForSession(agent.session) === 'cordis') return true
      }
      return agent?.session?.header?.agentPreset === 'cordis'
    } catch {
      return false
    }
  }

  const virtualCordisProject = (sessionId: string): BuilderProjectRecord => ({
    id: sessionId,
    owner: '',
    user_id: 0,
    base: config.base,
    title: '创造模式会话',
    mission: 'general',
    createdAt: '',
    updatedAt: '',
  })

  /**
   * Resolve whether a live Agent belongs to a Creative Mode project tree or an active `cordis` session tree.
   * Always guards `subagents.rootOf` / `namesOf` with try/catch so non-tree or disposed agents safely return null.
   */
  const resolveContext = (agent?: any): { project: BuilderProjectRecord; role: BuilderRole; recorded: boolean } | null => {
    if (!agent?.id) return null
    const direct = read(agent.id)
    if (direct) return { project: direct, role: 'lead', recorded: true }
    const subagents = ctx.get('subagents')
    if (!subagents || typeof subagents.rootOf !== 'function') {
      return isCordisSession(agent)
        ? { project: virtualCordisProject(agent.id), role: 'lead', recorded: false }
        : null
    }
    try {
      const root = subagents.rootOf(agent)
      if (root?.id) {
        const project = read(root.id)
        if (project) {
          const names = typeof subagents.namesOf === 'function'
            ? (subagents.namesOf(agent) as { self?: string; name?: string } | undefined)
            : undefined
          const memberName = names?.self ?? names?.name
          return { project, role: roleFromAgentName(memberName), recorded: true }
        }
      }
      const isChild = Boolean(root && root.id && root.id !== agent.id)
      const rootAgent = isChild ? root : agent
      if (isCordisSession(rootAgent)) {
        const names = isChild && typeof subagents.namesOf === 'function'
          ? (subagents.namesOf(agent) as { self?: string; name?: string } | undefined)
          : undefined
        const memberName = names?.self ?? names?.name
        return {
          project: virtualCordisProject(String(rootAgent?.id ?? agent.id)),
          role: isChild ? roleFromAgentName(memberName) : 'lead',
          recorded: false,
        }
      }
      return null
    } catch {
      return isCordisSession(agent)
        ? { project: virtualCordisProject(agent.id), role: 'lead', recorded: false }
        : null
    }
  }

  type ResolvedUser = { scope: HttpScope; owner: string; me: WhoamiPayload }
  let whoamiCache: { scopeKey: string; base: string; owner: string; me: WhoamiPayload; fetchedAt: number } | undefined
  let whoamiInFlight: { scopeKey: string; promise: Promise<ResolvedUser> } | undefined

  const resolveCurrentUser = async (
    opts?: { useCache?: boolean; allowStaleOnNetworkError?: boolean },
  ): Promise<ResolvedUser> => {
    const scope = await http.scope()
    if (!scope.token) {
      whoamiCache = undefined
      throw new Error('请先登录企业账号')
    }
    if (whoamiCache && (whoamiCache.scopeKey !== scope.key || whoamiCache.base !== scope.base)) {
      whoamiCache = undefined
    }
    if (opts?.useCache && whoamiCache && Date.now() - whoamiCache.fetchedAt < WHOAMI_CACHE_TTL_MS) {
      return { scope, owner: whoamiCache.owner, me: whoamiCache.me }
    }
    if (opts?.useCache && whoamiInFlight && whoamiInFlight.scopeKey === scope.key) {
      return whoamiInFlight.promise
    }
    const flight = (async (): Promise<ResolvedUser> => {
      try {
        const res = await http.fetch('/api/agent/whoami', undefined, 8_000, scope)
        if (res.status === 401 || res.status === 403) {
          whoamiCache = undefined
          throw new Error(`HTTP ${res.status}`)
        }
        if (!res.ok) {
          if (res.status >= 500 && opts?.allowStaleOnNetworkError && whoamiCache
            && whoamiCache.scopeKey === scope.key && whoamiCache.base === scope.base) {
            return { scope, owner: whoamiCache.owner, me: whoamiCache.me }
          }
          throw new Error(`HTTP ${res.status}`)
        }
        const me = await res.json() as WhoamiPayload
        if (!Number.isInteger(me?.user_id) || (me.user_id ?? 0) < 1) {
          throw new Error('无法确认企业账号身份')
        }
        if ((await http.scope()).key !== scope.key) {
          throw new Error('企业账号已切换，请重试')
        }
        const owner = accountKey(scope.base, me.user_id, scope.key)
        whoamiCache = { scopeKey: scope.key, base: scope.base, owner, me, fetchedAt: Date.now() }
        return { scope, owner, me }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const authOrSwitchError = msg === 'HTTP 401'
          || msg === 'HTTP 403'
          || msg === '无法确认企业账号身份'
          || msg === '企业账号已切换，请重试'
          || /已切换/.test(msg)
        if (!authOrSwitchError && opts?.allowStaleOnNetworkError && whoamiCache
          && whoamiCache.scopeKey === scope.key && whoamiCache.base === scope.base) {
          return { scope, owner: whoamiCache.owner, me: whoamiCache.me }
        }
        throw err
      }
    })()
    if (opts?.useCache) {
      whoamiInFlight = { scopeKey: scope.key, promise: flight }
      void flight.finally(() => {
        if (whoamiInFlight?.promise === flight) whoamiInFlight = undefined
      }).catch(() => undefined)
    }
    return flight
  }

  const pendingWrites = new Map<string, Promise<void>>()

  const flush = async (sessionId?: string): Promise<void> => {
    if (sessionId) {
      await pendingWrites.get(sessionId)
      return
    }
    if (pendingWrites.size > 0) {
      await Promise.all([...pendingWrites.values()])
    }
  }

  const mutateRecord = (
    sessionId: string,
    mutate: (current: BuilderProjectRecord) => BuilderProjectRecord,
  ): void => {
    if (!VALID_SESSION_ID.test(sessionId)) return
    const existingSync = read(sessionId)
    if (
      existingSync
      && !pendingWrites.has(sessionId)
      && existingSync.base === config.base
      && (!whoamiCache || whoamiCache.base !== config.base || existingSync.owner === whoamiCache.owner)
    ) {
      persistUpdate(sessionId, mutate)
      return
    }
    const previous = pendingWrites.get(sessionId) ?? Promise.resolve()
    const nextWrite = previous.then(async () => {
      const existing = read(sessionId)
      const currentUser = await resolveCurrentUser().catch(() => undefined)
      if (!currentUser) return
      const { owner, me } = currentUser
      if (existing) {
        if (existing.owner !== owner || existing.base !== config.base) return
        atomicWriteJson(dir(), fileFor(sessionId), mutate(existing))
        return
      }
      const now = new Date().toISOString()
      const seed: BuilderProjectRecord = {
        id: sessionId,
        owner,
        user_id: me.user_id!,
        base: config.base,
        title: '创造模式会话',
        mission: 'general',
        createdAt: now,
        updatedAt: now,
      }
      atomicWriteJson(dir(), fileFor(sessionId), mutate(seed))
    }).catch(() => undefined)
    const tracked = nextWrite.finally(() => {
      if (pendingWrites.get(sessionId) === tracked) pendingWrites.delete(sessionId)
    })
    pendingWrites.set(sessionId, tracked)
  }

  // 1. Reserve persisted Creative Mode sessions from blank-reuse pool; keep same-account sessions visible in the
  //    workspace sidebar and hide only cross-account / logged-out sessions (matching app-sessions & expert-sessions).
  ctx.on('api-session/reserved', (id: string) => {
    if (read(id)) return true
  })

  ctx.on('api-session/filter-visible', async (ids: string[], hidden: Set<string>) => {
    const owned = ids
      .map(id => ({ id, saved: read(id) }))
      .filter((row): row is { id: string; saved: BuilderProjectRecord } => Boolean(row.saved))
    if (!owned.length) return
    const current = await resolveCurrentUser({ useCache: true, allowStaleOnNetworkError: true }).catch(() => undefined)
    for (const row of owned) {
      if (!current || row.saved.owner !== current.owner || row.saved.base !== config.base) {
        hidden.add(row.id)
      }
    }
  })

  const autoEnabledTeamSessions = new Set<string>()
  const autoEnableAttempted = new Set<string>()
  const presetSelectionSeq = new Map<string, number>()

  const cleanupSessionTracking = (id?: string) => {
    if (!id) return
    autoEnabledTeamSessions.delete(id)
    autoEnableAttempted.delete(id)
    presetSelectionSeq.delete(id)
  }
  ctx.on('session/disposed', (session: any) => cleanupSessionTracking(typeof session === 'string' ? session : session?.id))
  ctx.on('agent/disposed', (payload: any) => cleanupSessionTracking(payload?.agent?.id ?? payload?.id))

  const enableTeamIfNeeded = async (
    agent?: any,
    signal?: AbortSignal,
    opts?: { force?: boolean; once?: boolean },
  ) => {
    if (!agent?.id || agent?.session?.header?.origin === 'subagent') return
    if (!opts?.force && !read(agent.id) && !isCordisSession(agent)) return
    if (opts?.once && autoEnableAttempted.has(agent.id)) return
    autoEnableAttempted.add(agent.id)
    const agentTeams = ctx.get('agentTeams')
    if (!agentTeams || typeof agentTeams.setEnabled !== 'function') return
    try {
      if (typeof agentTeams.isEnabled === 'function' && agentTeams.isEnabled(agent)) return
      await agentTeams.setEnabled(agent, true, signal)
      autoEnabledTeamSessions.add(agent.id)
    } catch {
      // Degrade gracefully when Team mode cannot be enabled
    }
  }

  // 2. Enforce account ownership & creative.use permission on Creative Mode / cordis sessions and ensure lead team mode once per session
  ctx.on('agent/pre-step', async ({ agent }: { agent: { id: string } }, next: () => Promise<unknown>) => {
    const resolved = resolveContext(agent)
    if (resolved) {
      if (resolved.recorded && resolved.project.base !== config.base) {
        throw new Error('请切回创建此创造模式会话的企业服务后再继续')
      }
      const current = await resolveCurrentUser({ useCache: true, allowStaleOnNetworkError: true }).catch((err) => {
        if (resolved.recorded) throw err
        return undefined
      })
      if (resolved.recorded && current && resolved.project.owner !== current.owner) {
        throw new Error('此创造模式会话属于另一个企业账号')
      }
      if (current && !canUseCreative(current.me)) {
        throw new Error('当前账号尚未开通「使用创造模式」权限（或授权已到期/随转岗收回），请先提交功能权限申请后再使用 AI 开发团队。')
      }
    }
    if (resolved?.role === 'lead') {
      await enableTeamIfNeeded(agent, undefined, { once: true })
    }
    return next()
  })

  // 3. Auto-enable DSH native Team mode on creation AND when switching a blank session preset to/from cordis
  ctx.on('agent/created', async ({ agent, signal }: { agent?: any; signal?: AbortSignal }) => {
    await enableTeamIfNeeded(agent, signal)
  })

  ctx.on('agent-preset/selected', async (sessionId: string, presetId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) return
    const seq = (presetSelectionSeq.get(sessionId) ?? 0) + 1
    presetSelectionSeq.set(sessionId, seq)
    // Yield microtask so Session.commit() exits `appending = true` before `setEnabled` appends `team/mode`
    await Promise.resolve()
    if (presetSelectionSeq.get(sessionId) !== seq) return
    autoEnableAttempted.delete(sessionId)
    const live = ctx.get('agents')?.get?.(sessionId)
    if (!live || live?.session?.header?.origin === 'subagent') return
    if (presetId === 'cordis') {
      await enableTeamIfNeeded(live, undefined, { force: true })
      return
    }
    const agentTeams = ctx.get('agentTeams')
    if (autoEnabledTeamSessions.has(sessionId) && !read(sessionId) && typeof agentTeams?.setEnabled === 'function') {
      try {
        await agentTeams.setEnabled(live, false)
        autoEnabledTeamSessions.delete(sessionId)
      } catch {
        // Ignore disable failure
      }
    }
  })

  // 4. Role-specific system prompt injection for Lead and every Specialist subagent in the tree
  const registerPromptSection = (promptSvc: any) => promptSvc.section({
    name: 'dsh-ent:builder-studio',
    order: 10000,
    interpolate: false,
    text: ({ agent }: { agent?: { id: string } }) => {
      const resolved = resolveContext(agent)
      if (!resolved) return ''
      return resolved.role === 'lead'
        ? buildLeadSystemPrompt(resolved.project, config.serverName, {
          hasConnect: bridge.hasTool('ent_connect'),
          hasHub: bridge.hasTool('ent_hub'),
        })
        : buildSpecialistSystemPrompt(resolved.role, resolved.project, config.serverName)
    },
  })
  const prompt = ctx.get('systemPrompt')
  if (prompt && typeof prompt.section === 'function') {
    ctx.effect(() => registerPromptSection(prompt))
  } else if (typeof (ctx as any).inject === 'function') {
    ;(ctx as any).inject(['systemPrompt'], (scoped: any) => {
      const deferred = scoped?.systemPrompt ?? scoped?.get?.('systemPrompt')
      if (deferred && typeof deferred.section === 'function') {
        scoped.effect(() => registerPromptSection(deferred))
      }
    })
  }

  // 5. Track per-session verification gates (replay/validate) and created connections/apps across Creative Mode & cordis trees
  ctx.on('tools/result', (exec: any, result: any) => {
    const resolved = resolveContext(exec?.agent)
    if (!resolved) return
    const rawName = String(exec?.name ?? '')
    const tool = stripMcpPrefix(rawName, config.serverName)
    const args = (exec?.arguments && typeof exec.arguments === 'object') ? exec.arguments : {}
    const action = String(args.action ?? '')
    const payload = parseToolResultPayload(result)
    const failed = Boolean(result?.isError || payload?.isError)
    const now = new Date().toISOString()

    if (tool === 'ent_connect' && action === 'replay') {
      const target = String(args?.spec?.title ?? args?.spec?.slug ?? args?.slug ?? payload?.slug ?? args?.sample?.path ?? '连接测试')
      const replayOk = !failed && payload?.ok !== false
      const reason = typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : typeof payload?.status === 'number' && !replayOk
          ? `HTTP ${payload.status}`
          : typeof payload?.hint === 'string' && payload.hint.trim()
            ? payload.hint.trim()
            : ''
      const summary = replayOk
        ? `${target} replay 实测通过`
        : `${target} replay 实测未通过${reason ? `：${reason}` : ''}`
      mutateRecord(resolved.project.id, cur => ({
        ...cur,
        updatedAt: now,
        gates: { ...cur.gates, lastReplay: { at: now, ok: replayOk, summary } },
      }))
    } else if (tool === 'ent_connect' && (action === 'create' || action === 'sync') && !failed) {
      const slug = String(payload?.asset?.slug ?? payload?.slug ?? payload?.connection?.slug ?? args?.slug ?? '').trim()
      if (slug) {
        mutateRecord(resolved.project.id, cur => ({
          ...cur,
          updatedAt: now,
          linkedConnections: [...new Set([...(cur.linkedConnections ?? []), slug])],
        }))
      }
      void bridge.sync?.().catch(() => undefined)
    } else if (tool === 'ent_hub' && action === 'validate') {
      const target = String(args?.spec?.title ?? args?.slug ?? payload?.slug ?? '微应用')
      const warnings = Array.isArray(payload?.warnings) ? payload.warnings.map(String).filter(Boolean) : []
      const probes = Array.isArray(payload?.probes) ? payload.probes : []
      const probeError = probes.find((p: any) => p && typeof p.error === 'string' && p.error.trim())?.error
      const validateOk = !failed
        && payload?.valid !== false
        && payload?.ok !== false
        && warnings.length === 0
        && !probeError
      const detailMsg = (typeof payload?.error === 'string' && payload.error.trim())
        || warnings[0]
        || (typeof probeError === 'string' ? probeError : '')
      const summary = validateOk
        ? `${target} 字段校验通过`
        : `${target} validate 未通过${detailMsg ? `：${detailMsg}` : ''}`
      mutateRecord(resolved.project.id, cur => ({
        ...cur,
        updatedAt: now,
        gates: { ...cur.gates, lastValidate: { at: now, ok: validateOk, summary } },
      }))
    } else if (tool === 'ent_hub' && (action === 'create' || action === 'new_version' || action === 'import_app' || action === 'discard_draft') && !failed && args?.kind !== 'skill' && args?.kind !== 'prompt') {
      const id = Number(payload?.id ?? payload?.asset?.id ?? args?.id)
      const slug = String(payload?.slug ?? payload?.asset?.slug ?? args?.slug ?? '').trim()
      const kind = String(payload?.asset?.kind ?? args?.kind ?? '')
      if (Number.isInteger(id) && id > 0) {
        appCache.delete(id)
      }
      if (kind === 'connection') {
        if (slug) {
          mutateRecord(resolved.project.id, cur => ({
            ...cur,
            updatedAt: now,
            linkedConnections: [...new Set([...(cur.linkedConnections ?? []), slug])],
          }))
        }
        void bridge.sync?.().catch(() => undefined)
      } else if (action !== 'discard_draft' && (Number.isInteger(id) || slug)) {
        mutateRecord(resolved.project.id, cur => ({
          ...cur,
          updatedAt: now,
          ...(Number.isInteger(id) && id > 0 ? { linkedAppId: id } : {}),
          ...(slug ? { linkedAppSlug: slug } : {}),
        }))
      }
    } else if (tool === 'ent_hub' && action === 'detail' && !failed) {
      const id = Number(payload?.id ?? payload?.asset?.id ?? args?.id)
      const slug = String(payload?.slug ?? payload?.asset?.slug ?? args?.slug ?? '').trim()
      const kind = String(payload?.kind ?? payload?.asset?.kind ?? '')
      const hasWorkbench = Boolean(payload?.latest_spec?.workbench ?? payload?.spec?.workbench)
      if ((kind === 'app' || (!kind && hasWorkbench)) && Number.isInteger(id) && id > 0) {
        mutateRecord(resolved.project.id, cur => (
          cur.linkedAppId === id && (!slug || cur.linkedAppSlug === slug)
            ? cur
            : {
                ...cur,
                updatedAt: now,
                linkedAppId: id,
                ...(slug ? { linkedAppSlug: slug } : {}),
              }
        ))
      }
    }
  })

  const fetchAuthoredAppDetail = async (id: number, owner: string): Promise<BuilderDraftAppDetail> => {
    const detail = parseBridgeJson(await bridge.callTool('ent_hub', { action: 'detail', id }))
    const spec = (detail?.latest_spec ?? detail?.spec ?? {}) as { workbench?: AppWorkbench; [key: string]: unknown }
    const slug = String(detail?.slug ?? `app-${id}`)
    const title = String(detail?.title ?? slug)
    const version = Number(detail?.latest_version ?? detail?.live_version ?? 1)
    const status = String(detail?.latest_status ?? detail?.status ?? 'draft')
    const catalogApp: CatalogApp = {
      name: slug,
      title,
      description: String(detail?.description ?? ''),
      starters: Array.isArray(spec?.starters) ? spec.starters.map(String) : [],
      launch: 'resume',
      version,
      asset_id: id,
      ...(spec?.workbench ? { workbench: spec.workbench } : {}),
    }
    appCache.set(id, { owner, base: config.base, app: catalogApp })
    return {
      id,
      slug,
      title,
      ...(detail?.description ? { description: String(detail.description) } : {}),
      status,
      version,
      ...(typeof detail?.live_version === 'number' ? { live_version: detail.live_version } : {}),
      detail_url: `${config.base}/assets/${id}`,
      ...(spec?.workbench ? { workbench: spec.workbench } : {}),
    }
  }

  /**
   * Code-level read-only guardrail hook meant to run BEFORE `registerApproval`
   * so `scout` / `qa-reviewer` get immediate `{ kind: 'deny' }` without popping approval dialogs.
   */
  const preExecuteGuard = async (exec: any, next: () => Promise<unknown>) => {
    const rawName = String(exec?.name ?? '')
    if (DESKTOP_PROBE_TOOL.test(rawName)) {
      const current = await resolveCurrentUser({ useCache: true, allowStaleOnNetworkError: true }).catch(() => undefined)
      if (current && !canUseCreative(current.me)) {
        return {
          kind: 'deny',
          reason: `当前账号尚未开通「使用创造模式（creative.use）」权限，已拦截勘测探针工具（${rawName}）。请先在工作台或会话顶栏提交功能权限申请。`,
        }
      }
    }
    const resolved = resolveContext(exec?.agent)
    if (!resolved || (resolved.role !== 'scout' && resolved.role !== 'qa-reviewer')) {
      return next()
    }
    const isEnterpriseTool = rawName.startsWith(`mcp__${config.serverName}__`)
    const serverTool = stripMcpPrefix(rawName, config.serverName)
    const args = (exec?.arguments && typeof exec.arguments === 'object') ? exec.arguments : {}
    const action = String(args.action ?? '')
    const roleLabel = resolved.role === 'scout' ? '现场勘测工程师（scout）' : '交付与治理审核员（qa-reviewer）'

    if (serverTool === 'ent_connect' && MUTATING_CONNECT_ACTIONS.has(action)) {
      return {
        kind: 'deny',
        reason: `${roleLabel}处于只读护栏保护，禁止调用 ent_connect ${action}。请把方案交给技术负责人（lead）并由连接工程师（integrator）执行建连。`,
      }
    }
    if (serverTool === 'ent_hub' && MUTATING_HUB_ACTIONS.has(action)) {
      return {
        kind: 'deny',
        reason: `${roleLabel}处于只读护栏保护，禁止调用 ent_hub ${action}。请汇报审核结论给技术负责人（lead）或转交微应用工程师（app-builder）。`,
      }
    }
    if (bridge.approval?.(rawName, args)) {
      return {
        kind: 'deny',
        reason: `${roleLabel}处于只读护栏保护，禁止调用写操作（${serverTool}${action ? ` ${action}` : ''}）。请先输出方案或核对结论并交给技术负责人（lead）发起确认。`,
      }
    }
    if (serverTool === 'app__write' || (isEnterpriseTool && bridge.hasTool(serverTool) && !bridge.isReadOnlyTool(serverTool))) {
      return {
        kind: 'deny',
        reason: `${roleLabel}禁止调用非只读企业工具（${serverTool}）。`,
      }
    }
    if ((resolved.role === 'scout' || resolved.role === 'qa-reviewer') && MUTATING_DESKTOP_TOOL.test(rawName)) {
      return {
        kind: 'deny',
        reason: `${roleLabel}仅允许只读看屏与探测，禁止执行可能修改外部系统的桌面交互（${rawName}）。`,
      }
    }
    return next()
  }

  return {
    preExecuteGuard,
    flush,
    invalidateWhoamiCache() {
      whoamiCache = undefined
      whoamiInFlight = undefined
    },

    ownerOf(id: string): string {
      return read(id)?.owner ?? ''
    },

    label(id: string): BuilderLabelInfo | null {
      const record = read(id)
      if (!record) return null
      return {
        sessionId: record.id,
        title: record.title,
        mission: record.mission,
        owner: record.owner,
        updatedAt: record.updatedAt,
        hasArtifacts: hasRecordArtifacts(record),
        ...(record.linkedAppId ? { linkedAppId: record.linkedAppId } : {}),
        ...(record.linkedAppSlug ? { linkedAppSlug: record.linkedAppSlug } : {}),
      }
    },

    async capabilities(): Promise<BuilderCapabilitiesSnapshot> {
      const tools = ctx.get('tools') ?? ctx.tools
      const defs: { name?: string }[] = typeof tools?.definitions === 'function' ? tools.definitions() : []
      const names = defs.map(d => String(d?.name ?? '')).filter(Boolean)

      let bundles: { name?: string; installed?: boolean; enabled?: boolean }[] = []
      const manager = ctx.get('pluginManager')
      if (typeof manager?.listBundles === 'function') {
        try {
          bundles = await manager.listBundles() as { name?: string; installed?: boolean; enabled?: boolean }[]
        } catch {
          bundles = []
        }
      }
      const hasBundle = (pattern: RegExp) => bundles.some(b => (b.installed || b.enabled) && pattern.test(String(b.name ?? '')))

      const computerUseProvider = ctx.get('computerUse')?.providerName as string | undefined
      const cuaBundle = hasBundle(/cua-bundle|computer-use/i)
      const cuaReady = Boolean(computerUseProvider) || cuaBundle || names.some(n => /^(cua|computer_use|screenshot|desktop_)/i.test(n) || /^mcp__(cua|computer[-_]?use)__/i.test(n))

      const browserUseProvider = ctx.get('browserUse')?.providerName as string | undefined
      const browserBundle = hasBundle(/browser-use|chrome-devtools|playwright/i)
      const browserReady = Boolean(browserUseProvider) || browserBundle || names.some(n => /^(browser|chrome|devtools|playwright|list_browser_targets|inspect_web_page)/i.test(n) || /^mcp__(chrome[-_]?devtools|playwright|browser[-_]?use)__/i.test(n))

      const probeInstalled = names.some(n => /legacy_probe/i.test(n)) || hasBundle(/legacy-probe/i)

      const subagentsReady = Boolean(ctx.get('subagents'))
      const agentTeamsReady = Boolean(ctx.get('agentTeams'))
      const cordisReady = (await hasCordisPreset()) || names.some(n => /^cordis_/i.test(n))
      const connectReady = bridge.hasTool('ent_connect')
      const hubReady = bridge.hasTool('ent_hub')
      const scope = await http.scope().catch(() => ({ token: '', base: config.base, key: '' }))
      const current = scope.token
        ? await resolveCurrentUser({ useCache: true, allowStaleOnNetworkError: true }).catch(() => undefined)
        : undefined
      const creativeAllowed = canUseCreative(current?.me)
      const teamReady = Boolean((subagentsReady || agentTeamsReady || cordisReady || (connectReady && hubReady)) && creativeAllowed)

      const teamDetail = !creativeAllowed
        ? '当前账号未开通「使用创造模式」权限，申请开通后即可召唤 AI 开发团队'
        : connectReady && hubReady
          ? `团队就绪（${subagentsReady ? 'Subagent' : '单会话'}${agentTeamsReady ? ' · 任务板' : ''} · 本机创造 + 企业连接/微应用）`
          : hubReady
            ? `团队就绪（${subagentsReady ? 'Subagent' : '单会话'}${agentTeamsReady ? ' · 任务板' : ''} · 本机创造与能力中心；企业建连需额外权限）`
            : `团队就绪（${subagentsReady ? 'Subagent' : '单会话'}${agentTeamsReady ? ' · 任务板' : ''} · 本机插件与个人工具创造）`

      const items: BuilderCapabilityItem[] = [
        {
          id: 'cua',
          label: '本机看屏 · Computer Use',
          ready: cuaReady,
          optional: true,
          detail: cuaReady
            ? (computerUseProvider ? `已就绪（${computerUseProvider}）` : '已启用桌面看屏能力')
            : '当前终端未开启，仍可通过 DevTools / HAR / 本机定制推进',
          hint: cuaReady ? undefined : '如需 AI 直接看当前软件屏幕，请在桌面端「能力中心」启用 Computer Use',
        },
        {
          id: 'browser',
          label: '浏览器探测 · DevTools',
          ready: browserReady,
          optional: true,
          detail: browserReady
            ? (browserUseProvider ? `已就绪（${browserUseProvider}）` : '已挂载浏览器调试驱动')
            : '当前终端未挂载浏览器驱动，可直接拖入 .har 抓包文件',
          hint: browserReady ? undefined : '也可让浏览器 F12 导出脱敏 .har 给勘测专家分析',
        },
        {
          id: 'legacy_probe',
          label: '系统勘测 · legacy-probe',
          ready: probeInstalled,
          optional: true,
          detail: probeInstalled ? '已安装（HAR 脱敏与反推就绪）' : '未安装或待按需自动拉起',
          hint: probeInstalled ? undefined : '可在「能力中心 / 插件」安装 @dsh-neigong/legacy-probe 启用一键脱敏与脚手架',
        },
        {
          id: 'team_gateway',
          label: 'AI 开发团队 · 协作与创造',
          ready: teamReady,
          detail: teamReady ? teamDetail : '当前运行环境尚未挂载多智能体或创造能力',
          hint: teamReady ? undefined : '请检查 Host 终端多智能体与插件运行环境',
        },
      ]

      return {
        readyCount: items.filter(x => x.ready).length,
        totalCount: items.length,
        subagentsReady,
        agentTeamsReady,
        cordisReady,
        enterpriseConnectReady: connectReady,
        enterpriseHubReady: hubReady,
        creativeAllowed,
        items,
      }
    },

    async list(): Promise<BuilderProjectListItem[]> {
      const { owner } = await resolveCurrentUser()
      const root = dir()
      if (!fs.existsSync(root)) return []
      const records: BuilderProjectRecord[] = []
      for (const entry of fs.readdirSync(root)) {
        if (!entry.endsWith('.json')) continue
        const id = entry.slice(0, -5)
        const record = read(id)
        if (record && record.owner === owner && record.base === config.base) records.push(record)
      }
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

      const agents = ctx.get('agents')
      const subagentsSvc = ctx.get('subagents')
      const agentTeamsSvc = ctx.get('agentTeams')
      const sessionQuery = ctx.get('sessionQuery')

      return Promise.all(records.map(async (record): Promise<BuilderProjectListItem> => {
        const liveRoot = typeof agents?.get === 'function' ? agents.get(record.id) : undefined
        const rootRunning = liveRoot?.status === 'running'

        let subagents: BuilderSubagentSummary[] = []
        if (typeof subagentsSvc?.listDescendants === 'function') {
          try {
            const entries = await subagentsSvc.listDescendants(record.id) as any[]
            subagents = entries
              .filter(e => e && e.kind !== 'diagnostic' && typeof e.id === 'string')
              .map(e => ({
                id: e.id,
                name: String(e.path ?? e.name ?? e.id),
                ...(typeof e.label === 'string' && e.label ? { label: e.label } : {}),
                activity: e.activity === 'running' || e.activity === 'external' ? e.activity : 'inactive',
              }))
          } catch {
            subagents = []
          }
        }

        let rawTasks: { status?: string }[] = []
        if (liveRoot && typeof agentTeamsSvc?.listTasks === 'function') {
          try {
            rawTasks = agentTeamsSvc.listTasks(liveRoot) as { status?: string }[]
          } catch {
            rawTasks = []
          }
        } else if (typeof sessionQuery?.observeSession === 'function') {
          let obs: any
          try {
            obs = await sessionQuery.observeSession(record.id)
            const tasks = obs?.projections?.values?.agentTeam?.tasks
            if (Array.isArray(tasks)) rawTasks = tasks
          } catch {
            rawTasks = []
          } finally {
            try {
              if (typeof obs?.[Symbol.dispose] === 'function') obs[Symbol.dispose]()
              else if (typeof obs?.dispose === 'function') obs.dispose()
            } catch {
              // ignore disposal failure
            }
          }
        }

        const nonDeleted = rawTasks.filter(t => t?.status !== 'deleted')
        const tasks: BuilderTaskProgress = {
          total: nonDeleted.length,
          done: nonDeleted.filter(t => t?.status === 'completed').length,
          inProgress: nonDeleted.filter(t => t?.status === 'in_progress').length,
          pending: nonDeleted.filter(t => t?.status === 'pending').length,
        }

        const running = rootRunning || subagents.some(s => s.activity === 'running')
        return { ...record, running, subagents, tasks }
      }))
    },

    async create(request: { title?: string; mission?: FieldEngineerMissionId; workspaceId: string; linkedAppId?: number; linkedAppSlug?: string }): Promise<BuilderProjectRecord> {
      const { owner, me } = await resolveCurrentUser()
      if (!canUseCreative(me)) {
        throw new Error('当前账号尚未开通「使用创造模式（creative.use）」权限，请先在工作台或会话提示卡片中提交功能权限申请。')
      }
      const sessions = ctx.get('sessionController')
      if (!sessions || typeof sessions.create !== 'function') {
        throw new Error('当前 Agent 终端版本不支持创建独立项目会话')
      }
      if (!request?.workspaceId) throw new Error('缺少工作区标识，无法创建项目会话')
      const mission = normalizeMission(request.mission)
      const rawTitle = typeof request.title === 'string' ? request.title.trim() : ''
      const linkedAppId = typeof request.linkedAppId === 'number' && Number.isInteger(request.linkedAppId) && request.linkedAppId > 0
        ? request.linkedAppId
        : undefined
      const linkedAppSlug = typeof request.linkedAppSlug === 'string' && request.linkedAppSlug.trim()
        ? request.linkedAppSlug.trim()
        : undefined
      const title = (rawTitle || defaultTitleFor(mission)).slice(0, 60)
      const now = new Date().toISOString()
      const id = `session-${randomUUID()}`
      const record: BuilderProjectRecord = {
        id,
        owner,
        user_id: me.user_id!,
        base: config.base,
        title,
        mission,
        createdAt: now,
        updatedAt: now,
        ...(linkedAppId ? { linkedAppId } : {}),
        ...(linkedAppSlug ? { linkedAppSlug } : {}),
      }
      const root = dir()
      const file = fileFor(id)
      const useCordis = await hasCordisPreset()
      atomicWriteJson(root, file, record)
      try {
        const created = await sessions.create({
          sessionId: id,
          workspaceId: request.workspaceId,
          ...(useCordis ? { agentPreset: 'cordis' } : {}),
        })
        if (created?.sessionId !== id) throw new Error('宿主未能创建独立项目会话')
        return record
      } catch (error) {
        fs.rmSync(file, { force: true })
        throw error
      }
    },

    async update(request: { sessionId: string; title?: string; linkedAppId?: number; linkedAppSlug?: string }): Promise<BuilderProjectRecord> {
      const { owner, me } = await resolveCurrentUser()
      await flush(request?.sessionId)
      const existing = read(request?.sessionId)
      if (!existing) {
        const hasValidAppLink = (typeof request?.linkedAppId === 'number' && Number.isInteger(request.linkedAppId) && request.linkedAppId > 0)
          || (typeof request?.linkedAppSlug === 'string' && request.linkedAppSlug.trim().length > 0)
        if (!VALID_SESSION_ID.test(String(request?.sessionId ?? '')) || !hasValidAppLink) {
          throw new Error('找不到对应的创造模式会话')
        }
        const now = new Date().toISOString()
        const created: BuilderProjectRecord = {
          id: request.sessionId,
          owner,
          user_id: me.user_id!,
          base: config.base,
          title: typeof request.title === 'string' && request.title.trim() ? request.title.trim().slice(0, 60) : '创造模式会话',
          mission: 'general',
          createdAt: now,
          updatedAt: now,
          ...(typeof request.linkedAppId === 'number' && Number.isInteger(request.linkedAppId) ? { linkedAppId: request.linkedAppId } : {}),
          ...(typeof request.linkedAppSlug === 'string' && request.linkedAppSlug.trim() ? { linkedAppSlug: request.linkedAppSlug.trim() } : {}),
        }
        atomicWriteJson(dir(), fileFor(created.id), created)
        return created
      }
      if (existing.owner !== owner || existing.base !== config.base) {
        throw new Error('找不到对应的创造模式会话')
      }
      const next: BuilderProjectRecord = {
        ...existing,
        ...(typeof request.title === 'string' && request.title.trim() ? { title: request.title.trim().slice(0, 60) } : {}),
        ...(typeof request.linkedAppId === 'number' && Number.isInteger(request.linkedAppId) ? { linkedAppId: request.linkedAppId } : {}),
        ...(typeof request.linkedAppSlug === 'string' && request.linkedAppSlug.trim() ? { linkedAppSlug: request.linkedAppSlug.trim() } : {}),
        updatedAt: new Date().toISOString(),
      }
      atomicWriteJson(dir(), fileFor(existing.id), next)
      return next
    },

    async remove(request: { sessionId: string }): Promise<{ ok: true }> {
      const { owner } = await resolveCurrentUser()
      const existing = read(request?.sessionId)
      if (!existing || existing.owner !== owner || existing.base !== config.base) {
        throw new Error('找不到对应的创造模式会话')
      }
      fs.rmSync(fileFor(existing.id), { force: true })
      return { ok: true }
    },

    async deliverables(request: { sessionId?: string; appId?: number }): Promise<BuilderDeliverablesSnapshot> {
      const { owner, me } = await resolveCurrentUser()
      await flush(request?.sessionId)
      const project = request?.sessionId ? read(request.sessionId) : undefined
      if (project && (project.owner !== owner || project.base !== config.base)) {
        throw new Error('此创造模式会话属于另一个企业账号')
      }

      const canConnect = Boolean(me.can_connect && bridge.hasTool('ent_connect'))
      const canPublishApps = Boolean(me.can_publish_apps && bridge.hasTool('ent_hub'))

      const [hubRaw, connections] = await Promise.all([
        bridge.hasTool('ent_hub')
          ? bridge.callTool('ent_hub', { action: 'search', kind: 'app', only: 'mine', limit: 20 })
            .then(parseBridgeJson)
            .catch(() => ({ assets: [] }))
          : Promise.resolve({ assets: [] }),
        readConnections(http, config).catch(() => []),
      ])

      const apps: BuilderAuthoredAppSummary[] = Array.isArray(hubRaw?.assets)
        ? hubRaw.assets
          .filter((a: any) => Number.isInteger(a?.id))
          .map((a: any) => ({
            id: Number(a.id),
            slug: String(a.slug ?? ''),
            title: String(a.title ?? a.slug ?? ''),
            ...(a.description ? { description: String(a.description) } : {}),
            ...(a.status ? { status: String(a.status) } : {}),
            ...(typeof a.live_version === 'number' ? { live_version: a.live_version } : {}),
          }))
        : []

      let targetId = typeof request?.appId === 'number' && Number.isInteger(request.appId)
        ? request.appId
        : undefined
      if (targetId === undefined && project?.linkedAppId) {
        targetId = apps.find(a => a.id === project.linkedAppId)?.id ?? project.linkedAppId
      }
      if (targetId === undefined && project?.linkedAppSlug) {
        targetId = apps.find(a => a.slug === project.linkedAppSlug)?.id
      }
      // Only fall back to apps[0] when no sessionId is scoped, preventing cross-session hijack on fresh cordis sessions
      if (targetId === undefined && !request?.sessionId && !project && apps.length > 0) {
        targetId = apps[0].id
      }

      let selectedApp: BuilderDraftAppDetail | undefined
      if (targetId !== undefined && bridge.hasTool('ent_hub')) {
        selectedApp = await fetchAuthoredAppDetail(targetId, owner).catch(() => undefined)
        if (selectedApp && !apps.some(a => a.id === selectedApp!.id)) {
          apps.unshift({
            id: selectedApp.id,
            slug: selectedApp.slug,
            title: selectedApp.title,
            ...(selectedApp.description ? { description: selectedApp.description } : {}),
            ...(selectedApp.status ? { status: selectedApp.status } : {}),
            ...(typeof selectedApp.live_version === 'number' ? { live_version: selectedApp.live_version } : {}),
          })
        }
      }

      const linkedSet = new Set(project?.linkedConnections ?? [])
      const sortedConnections = [...connections].sort((a, b) => Number(linkedSet.has(b.slug)) - Number(linkedSet.has(a.slug)))

      return {
        base: config.base,
        ...(project ? { mission: project.mission } : {}),
        canConnect,
        canPublishApps,
        apps,
        ...(selectedApp ? { selectedApp } : {}),
        connections: sortedConnections.map(c => ({
          ...(c.id ? { id: c.id } : {}),
          slug: c.slug,
          title: c.title,
          description: c.description,
          state: c.state,
          ...(c.detail_url ? { detail_url: c.detail_url } : {}),
        })),
        linkedConnections: project?.linkedConnections ?? [],
        ...(project?.gates ? { gates: project.gates } : {}),
      }
    },

    async widgetData(request: { assetId: number; pane: string; widget: number }) {
      const { owner } = await resolveCurrentUser()
      if (!Number.isInteger(request?.assetId) || request.assetId < 1) {
        return { error: '无效的应用编号' }
      }
      let cached = appCache.get(request.assetId)
      if (!cached || cached.owner !== owner || cached.base !== config.base) {
        try {
          await fetchAuthoredAppDetail(request.assetId, owner)
          cached = appCache.get(request.assetId)
        } catch (error) {
          return { error: error instanceof Error ? error.message : '无法读取应用工作台配置' }
        }
      }
      if (!cached) return { error: '目录里没有这个应用草稿' }
      const targetPane = cached.app.workbench?.panes?.find(p => p.id === String(request.pane ?? ''))
      const targetWidget = targetPane?.type === 'panel' ? targetPane.widgets?.[request.widget] : undefined
      if (targetWidget?.source?.connection && targetWidget?.source?.tool) {
        const expectedTool = `${targetWidget.source.connection}__${targetWidget.source.tool}`
        if (!bridge.hasTool(expectedTool) && typeof bridge.sync === 'function') {
          await bridge.sync().catch(() => undefined)
        }
      }
      return readWidgetData(
        [cached.app],
        {
          hasTool: name => bridge.hasTool(name),
          isReadOnlyTool: name => bridge.isReadOnlyTool(name),
          callTool: (name, args) => bridge.callTool(name, args),
          waitReady: () => bridge.waitInitialSync(5000),
        },
        { app: cached.app.name, pane: String(request.pane ?? ''), widget: request.widget },
      )
    },

    async submitApp(request: { id: number; version: number }): Promise<{ ok: boolean; error?: string }> {
      const { me } = await resolveCurrentUser()
      if (!bridge.hasTool('ent_hub') || !me.can_publish_apps) {
        return { ok: false, error: '当前账号暂无企业应用上架发布权限；个人工具与本机插件可直接使用，如需共享给部门请联系管理员开通权限。' }
      }
      if (!Number.isInteger(request?.id) || !Number.isInteger(request?.version)) {
        return { ok: false, error: '缺少应用版本信息' }
      }
      try {
        parseBridgeJson(await bridge.callTool('ent_hub', {
          action: 'submit',
          id: request.id,
          version: request.version,
        }))
        appCache.delete(request.id)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '提交审核失败' }
      }
    },
  }
}
