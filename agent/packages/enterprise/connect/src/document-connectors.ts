import { fetchAppSession } from './expert-sessions.js'
import type { WriteListener } from './bridge.js'
import type { DocumentConnectionStatus } from './document-provider.js'
import { DocumentProviderRegistry, type DocumentReadOptions } from './document-provider.js'
import { documentLink, documentNames, type DocumentSource } from './document-source.js'
import type { DshContext } from './dsh.js'
import { FeishuDocumentProvider } from './feishu-documents.js'
import { accountKey, type HttpClient } from './http.js'
import type { MeetingCLI } from './meeting-cli.js'
import { TencentDocuments } from './tencent-documents.js'
import type { DocumentConnectionRequest } from './types.js'

type Expert = { base: string; user_id: number; asset_id: number; name: string; document_sources?: DocumentSource[] }
type AppBinding = { owner: string; name: string; asset_id?: number; document_sources?: DocumentSource[] }

export function registerDocumentConnectors(
  ctx: DshContext,
  http: HttpClient,
  meetings: MeetingCLI,
  expertFor: (id: string) => Expert | undefined,
  appOrIsApp: ((id: string) => AppBinding | undefined) | ((id: string) => boolean),
  publishedSources: () => Promise<string[]>,
  onWrite?: WriteListener,
) {
  const tencent = new TencentDocuments(() => ctx.get('credentials'))
  const feishu = new FeishuDocumentProvider(meetings)
  const registry = new DocumentProviderRegistry()
  registry.register(feishu)
  registry.register(tencent)
  ctx.effect(() => () => tencent.dispose())

  const appFor = (id: string): AppBinding | undefined => {
    const val = appOrIsApp(id)
    return val && typeof val === 'object' ? val : undefined
  }
  const eligible = (id: string) => /^session-[a-f0-9-]{36}$/.test(id)

  async function access(source: DocumentSource, signal?: AbortSignal) {
    const scope = await http.scope()
    const res = await http.fetch('/api/agent/connections', { signal }, 10000, scope)
    if (!res.ok) throw new Error('无法读取企业连接器，请检查企业登录后重试。')
    const list = await res.json() as { user_id: number; connections: { document_source?: string; enabled: boolean }[] }
    if (!Number.isSafeInteger(list.user_id) || list.user_id < 1 || scope.key !== (await http.scope()).key) {
      throw new Error('企业账号或服务已变化，请刷新后重试。')
    }
    if (!list.connections.some(row => row.document_source === source && row.enabled)) {
      throw new Error('当前账号无权使用' + documentNames[source] + '。请到能力中心的连接器目录查看开通状态。')
    }
    return { owner: accountKey(scope.base, list.user_id, ''), scope }
  }

  async function verifySessionAccess(agentId: string, source: DocumentSource, signal?: AbortSignal): Promise<string> {
    if (!eligible(agentId)) throw new Error('请在会话中使用云文档能力。')
    const { owner, scope } = await access(source, signal)
    const expert = expertFor(agentId)
    if (expert) {
      if (!expert.document_sources?.includes(source)) throw new Error('此应用未配置该文档连接器。')
      const res = await fetchAppSession(http, expert.name, 'document', signal, scope)
      const data = res.ok ? await res.json() as Expert : undefined
      if (!data || owner !== accountKey(expert.base, expert.user_id, '') || scope.base !== expert.base || data.user_id !== expert.user_id
        || data.asset_id !== expert.asset_id || !data.document_sources?.includes(source) || scope.key !== (await http.scope()).key) {
        throw new Error('当前账号或应用无权使用该文档连接器。')
      }
      return owner
    }
    const app = appFor(agentId)
    if (app) {
      if (app.owner !== owner) throw new Error('当前账号或应用无权使用该文档连接器。')
      const res = await fetchAppSession(http, app.name, 'document', signal, scope)
      if (res.ok) {
        const data = await res.json() as { user_id?: number; asset_id?: number; document_sources?: DocumentSource[]; restricted?: boolean }
        if (!Number.isSafeInteger(data.user_id) || accountKey(scope.base, data.user_id, '') !== owner
          || (app.asset_id && data.asset_id && data.asset_id !== app.asset_id)
          || scope.key !== (await http.scope()).key) {
          throw new Error('当前账号或应用无权使用该文档连接器。')
        }
        const restricted = data.restricted === true || (Array.isArray(data.document_sources) && data.document_sources.length > 0)
        if (restricted && (!Array.isArray(data.document_sources) || !data.document_sources.includes(source))) {
          throw new Error('此应用未配置该文档连接器。')
        }
      } else if (res.status === 404) {
        if (app.document_sources?.length && !app.document_sources.includes(source)) {
          throw new Error('此应用未配置该文档连接器。')
        }
      } else {
        throw new Error('当前账号或应用无权使用该文档连接器。')
      }
    }
    return owner
  }

  const isDocumentSource = (source: string): source is DocumentSource => Object.hasOwn(documentNames, source)

  async function allowedSourcesFor(agentId: string): Promise<DocumentSource[]> {
    if (!eligible(agentId)) return []
    const raw = await publishedSources().catch((): string[] => [])
    const published: DocumentSource[] = []
    for (const source of raw) {
      if (isDocumentSource(source)) published.push(source)
    }
    if (!published.length) return []
    const expert = expertFor(agentId)
    if (expert) {
      return published.filter(source => expert.document_sources?.includes(source))
    }
    const app = appFor(agentId)
    if (app?.document_sources?.length) {
      return published.filter(source => app.document_sources!.includes(source))
    }
    return published
  }

  const whenActive = async ({ agent }: { agent: { id: string } }) => (await allowedSourcesFor(agent.id)).length > 0

  if (ctx.tools) {
    ctx.effect(() => ctx.tools.register({
      name: 'read_shared_document',
      description: '读取飞书（云文档/知识库/电子表格/多维表格）或腾讯文档（文档/表格/智能表/幻灯片）内容。支持大纲、关键词筛选、表格范围、多维表记录和超长文档分段分页读取。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '飞书或腾讯文档链接' },
          scope: { type: 'string', enum: ['full', 'outline', 'section', 'keyword', 'range', 'meta'], description: '读取范围：full 全文/分页，outline 目录大纲，section 按块章节，keyword 关键词匹配，range 表格范围或块范围，meta 子表/字段结构' },
          table: { type: 'string', description: '子表或数据表名称/ID（电子表格或多维表格）' },
          range: { type: 'string', description: '表格 A1 范围（如 A1:F30）或文档块范围' },
          keyword: { type: 'string', description: '当 scope=keyword 时的检索词，支持 | 分隔多关键词' },
          offset: { type: 'number', description: 'UTF-8 字节分页偏移量（超长文档续读用）' },
          max_bytes: { type: 'number', description: '单次返回最大字节数（1024..131072）' },
          limit: { type: 'number', description: '多维表格单页记录上限（1..200）' },
          record_offset: { type: 'number', description: '多维表格记录分页偏移量' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      isConcurrencySafe: () => true,
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (
        args: { url: string; scope?: DocumentReadOptions['scope']; table?: string; range?: string; keyword?: string; offset?: number; max_bytes?: number; limit?: number; record_offset?: number },
        { agent, signal }: { agent: { id: string }; signal: AbortSignal },
      ) => {
        const link = documentLink(args.url)
        if (!link) throw new Error('请提供合法的飞书（docx/wiki/sheets/base）或腾讯文档（doc/aio/sheet/smartsheet/slide）链接。')
        const owner = await verifySessionAccess(agent.id, link.source, signal)
        const provider = registry.get(link.source)
        const content = await provider.read(owner, link, {
          scope: args.scope,
          table: args.table,
          range: args.range,
          keyword: args.keyword,
          offset: args.offset,
          maxBytes: args.max_bytes,
          limit: args.limit,
          recordOffset: args.record_offset,
        }, signal)
        if (await verifySessionAccess(agent.id, link.source, signal) !== owner) {
          throw new Error('企业账号已切换，请重新操作。')
        }
        return content
      },
    }, { when: whenActive }))

    ctx.effect(() => ctx.tools.register({
      name: 'search_documents',
      description: '在员工已连接的飞书文档或腾讯文档空间中按关键词搜索文档、知识库或表格，返回标题与链接。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          source: { type: 'string', enum: ['feishu-docs', 'tencent-docs'], description: '指定文档平台；不传则搜索所有已开通的平台' },
          limit: { type: 'number', description: '每个平台返回的最大条数（1..20）' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      isConcurrencySafe: () => true,
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (
        args: { query: string; source?: DocumentSource; limit?: number },
        { agent, signal }: { agent: { id: string }; signal: AbortSignal },
      ) => {
        const query = String(args.query ?? '').trim()
        if (!query) throw new Error('请提供搜索关键词。')
        const targets: DocumentSource[] = args.source ? [args.source] : await allowedSourcesFor(agent.id)
        if (!targets.length) throw new Error('当前没有可用的云文档来源。')
        const sections: string[] = []
        const errors: string[] = []
        for (const source of targets) {
          try {
            const owner = await verifySessionAccess(agent.id, source, signal)
            const out = await registry.get(source).search(owner, { query, limit: args.limit }, signal)
            if (await verifySessionAccess(agent.id, source, signal) !== owner) {
              throw new Error('企业账号已切换，请重新操作。')
            }
            sections.push(`### ${documentNames[source]}\n${out}`)
          } catch (error) {
            if (args.source) throw error
            errors.push(`${documentNames[source]}：${error instanceof Error ? error.message : '搜索失败'}`)
          }
        }
        if (!sections.length) {
          throw new Error(errors.join('；') || '未能完成文档搜索。')
        }
        if (errors.length) sections.push(`（部分平台未搜索：${errors.join('；')}）`)
        return sections.join('\n\n')
      },
    }, { when: whenActive }))

    ctx.effect(() => ctx.tools.register({
      name: 'create_shared_document',
      description: '在飞书文档或腾讯文档新建草稿文档或表格（需经用户确认后执行）。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['feishu-docs', 'tencent-docs'], description: '目标文档平台' },
          title: { type: 'string', description: '新文档标题' },
          content: { type: 'string', description: 'Markdown 正文或表格内容' },
          kind: { type: 'string', enum: ['doc', 'sheet'], description: '创建类型：doc（默认）或 sheet' },
          parent: { type: 'string', description: '可选父目录或知识库节点 token' },
        },
        required: ['source', 'title', 'content'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (
        args: { source: DocumentSource; title: string; content: string; kind?: 'doc' | 'sheet'; parent?: string },
        { agent, signal }: { agent: { id: string }; signal: AbortSignal },
      ) => {
        const title = String(args.title ?? '').trim()
        const content = String(args.content ?? '')
        if (!title) throw new Error('新建文档时必须提供标题。')
        if (!content.trim()) throw new Error('新建文档时必须提供正文内容。')
        if (Buffer.byteLength(content, 'utf8') > 128 * 1024) throw new Error('单次新建文档正文不能超过 128 KB，请分段后通过更新追加。')
        const startedAt = Date.now()
        let ok = false
        try {
          const owner = await verifySessionAccess(agent.id, args.source, signal)
          const res = await registry.get(args.source).create(owner, {
            title,
            content,
            kind: args.kind,
            parent: args.parent,
          }, signal)
          ok = true
          return res
        } finally {
          if (eligible(agent.id)) {
            onWrite?.(agent.id, { at: startedAt, tool: 'create_shared_document', label: `新建文档：${title}`, system: documentNames[args.source], ok })
          }
        }
      },
    }, { when: whenActive }))

    ctx.effect(() => ctx.tools.register({
      name: 'update_shared_document',
      description: '更新飞书或腾讯文档、电子表格单元格或多维表格记录（需经用户确认后执行）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '目标文档或表格链接' },
          mode: { type: 'string', enum: ['append', 'replace', 'overwrite', 'cells_set', 'record_upsert'], description: '更新方式' },
          content: { type: 'string', description: '追加/替换/覆盖的 Markdown 内容' },
          pattern: { type: 'string', description: 'mode=replace 时的原文匹配片段' },
          table: { type: 'string', description: '目标子表或数据表名称/ID' },
          range: { type: 'string', description: 'mode=cells_set 时的 A1 范围，如 A1:C5' },
          values: {
            type: 'array',
            items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } },
            description: 'mode=cells_set 时的二维单元格数组',
          },
          record_id: { type: 'string', description: 'mode=record_upsert 时更新的记录 ID；不传则新增' },
          fields: { type: 'object', additionalProperties: true, description: 'mode=record_upsert 时的字段键值对象' },
        },
        required: ['url', 'mode'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (
        args: {
          url: string
          mode: 'append' | 'replace' | 'overwrite' | 'cells_set' | 'record_upsert'
          content?: string
          pattern?: string
          table?: string
          range?: string
          values?: (string | number | boolean | null)[][]
          record_id?: string
          fields?: Record<string, unknown>
        },
        { agent, signal }: { agent: { id: string }; signal: AbortSignal },
      ) => {
        const link = documentLink(args.url)
        if (!link) throw new Error('请提供合法的飞书或腾讯文档链接。')
        const startedAt = Date.now()
        let ok = false
        try {
          const owner = await verifySessionAccess(agent.id, link.source, signal)
          const res = await registry.get(link.source).update(owner, {
            link,
            mode: args.mode,
            content: args.content,
            pattern: args.pattern,
            table: args.table,
            range: args.range,
            values: args.values,
            recordId: args.record_id,
            fields: args.fields,
          }, signal)
          ok = true
          return res
        } finally {
          if (eligible(agent.id)) {
            onWrite?.(agent.id, { at: startedAt, tool: 'update_shared_document', label: `更新文档（${args.mode}）`, system: documentNames[link.source], ok })
          }
        }
      },
    }, { when: whenActive }))

    ctx.effect(() => ctx.tools.register({
      name: 'comment_shared_document',
      description: '向飞书或腾讯文档添加全文或划词批注（需经用户确认后执行）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '目标文档链接' },
          content: { type: 'string', description: '批注正文' },
          quote: { type: 'string', description: '可选：锚定原文片段' },
        },
        required: ['url', 'content'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (
        args: { url: string; content: string; quote?: string },
        { agent, signal }: { agent: { id: string }; signal: AbortSignal },
      ) => {
        const link = documentLink(args.url)
        if (!link) throw new Error('请提供合法的飞书或腾讯文档链接。')
        const commentText = String(args.content ?? '').trim()
        if (!commentText) throw new Error('批注内容不能为空。')
        if ([...commentText].length > 4000) throw new Error('单条批注内容不能超过 4000 个字符。')
        const startedAt = Date.now()
        let ok = false
        try {
          const owner = await verifySessionAccess(agent.id, link.source, signal)
          const res = await registry.get(link.source).comment(owner, {
            link,
            content: commentText,
            quote: args.quote,
          }, signal)
          ok = true
          return res
        } finally {
          if (eligible(agent.id)) {
            onWrite?.(agent.id, { at: startedAt, tool: 'comment_shared_document', label: '添加文档批注', system: documentNames[link.source], ok })
          }
        }
      },
    }, { when: whenActive }))
  }

  return async ({ owner, source, connect, disconnect, cancel }: DocumentConnectionRequest): Promise<DocumentConnectionStatus> => {
    if (!Object.hasOwn(documentNames, source)) throw new Error('文档来源无效')
    const check = async () => {
      if ((await access(source)).owner !== owner) throw new Error('企业账号已切换，请刷新后重试。')
    }
    await check()
    const action = disconnect ? 'disconnect' : cancel ? 'cancel' : connect ? 'connect' : 'status'
    const result = await registry.get(source).connection(owner, action, check)
    await check()
    return result
  }
}
