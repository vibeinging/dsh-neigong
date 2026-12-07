import { createHash } from 'node:crypto'
import type { DocumentCommentOptions, DocumentConnectionStatus, DocumentCreateOptions, DocumentProvider, DocumentReadOptions, DocumentSearchOptions, DocumentUpdateOptions } from './document-provider.js'
import { extractMarkdownOutline, filterMarkdownByKeyword, paginateDocumentText, type DocumentLink } from './document-source.js'
import { ExpiredDocumentGrant, refreshTencentGrant, TencentDocumentOAuth, tencentDocsEndpoint, type TencentGrant } from './tencent-document-oauth.js'

type Stored = { kind: 'api-key'; key: string } | { kind: 'grant'; payload: TencentGrant }
interface Credentials {
  readRecord(key: string): Promise<Stored | undefined>
  modifyRecord(key: string, change: (current: Stored | undefined) => Promise<Stored | undefined>): Promise<Stored | undefined>
  deleteRecord(key: string): Promise<void>
}

interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: {
    properties?: Record<string, unknown>
    required?: string[]
  }
}

const TOOL_CACHE_TTL_MS = 5 * 60_000
const WRITE_UPGRADE_MSG = '当前腾讯文档仅授权了只读权限，请在能力中心点击「重新授权」开启新建和写入能力。'
const DENIED_READ_MSG = '腾讯文档未返回正文，请打开原文向所有者申请查看权限，或检查该账号的文档服务权限。'

async function request(token: string, method: 'tools/list' | 'tools/call', params: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000)
  const response = await fetch(tencentDocsEndpoint, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (response.status === 401) throw new ExpiredDocumentGrant()
    throw new Error('腾讯文档暂时无法读取，请确认网络和文档查看权限。')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 4 * 1024 * 1024) {
      await reader.cancel()
      throw new Error('腾讯文档返回的内容过大，请提供需要处理的章节。')
    }
    chunks.push(value)
  }
  const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (reply.id !== 1 || reply.error || !reply.result) throw new Error('腾讯文档接口返回错误，请检查连接后重试。')
  return reply.result
}

function canonicalFileId(token: string): string {
  // Tencent's D-prefixed share URLs encode the MCP file_id in base64url.
  const decoded = token.startsWith('D') ? Buffer.from(token.slice(1), 'base64url').toString('utf8') : ''
  return /^[a-zA-Z0-9_-]+$/.test(decoded) && Buffer.from(decoded).toString('base64url') === token.slice(1) ? decoded : token
}

function findTool(tools: McpToolInfo[], preferredNames: string[], matcher?: (name: string) => boolean): McpToolInfo | undefined {
  for (const name of preferredNames) {
    const exact = tools.find(tool => tool.name === name)
    if (exact) return exact
  }
  return matcher ? tools.find(tool => matcher(tool.name)) : undefined
}

function pickSchemaKey(tool: McpToolInfo, candidates: string[], fallback: string): string {
  const props = tool.inputSchema?.properties
  if (props && typeof props === 'object') {
    for (const key of candidates) {
      if (Object.hasOwn(props, key)) return key
    }
  }
  return fallback
}

function hasSchemaKey(tool: McpToolInfo, candidates: string[]): string | undefined {
  const props = tool.inputSchema?.properties
  if (!props || typeof props !== 'object') return undefined
  return candidates.find(key => Object.hasOwn(props, key))
}

function extractResultPayload(result: any, fallbackError: string): { text?: string; data?: any } {
  const rawText = Array.isArray(result?.content)
    ? result.content.filter((part: any) => part?.type === 'text').map((part: any) => String(part.text ?? '')).join('\n').trim()
    : ''
  if (result?.isError) {
    throw new Error(rawText || fallbackError)
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    const doc = result.structuredContent
    if (doc.error || (doc.code && doc.code !== 0)) throw new Error(typeof doc.error === 'string' && doc.error ? doc.error : fallbackError)
    return { data: doc, text: typeof doc.content === 'string' ? doc.content : undefined }
  }
  if (!rawText) throw new Error(fallbackError)
  try {
    const parsed = JSON.parse(rawText)
    if (parsed && typeof parsed === 'object') {
      if (parsed.error || (parsed.code && parsed.code !== 0)) {
        throw new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : fallbackError)
      }
      return { data: parsed, text: typeof parsed.content === 'string' ? parsed.content : undefined }
    }
  } catch (err) {
    if (err instanceof SyntaxError) return { text: rawText }
    throw err
  }
  return { text: rawText }
}

function formatScopedText(raw: string, opts: DocumentReadOptions): string {
  switch (opts.scope) {
    case 'outline':
      return extractMarkdownOutline(raw)
    case 'keyword':
      return filterMarkdownByKeyword(raw, opts.keyword ?? '')
    default:
      return paginateDocumentText(raw, { offset: opts.offset, maxBytes: opts.maxBytes })
  }
}

export class TencentDocuments implements DocumentProvider {
  readonly id = 'tencent-docs' as const
  readonly label = '腾讯文档'
  private oauth = new TencentDocumentOAuth()
  private toolCache = new Map<string, { fingerprint: string; expiresAt: number; tools: McpToolInfo[] }>()

  constructor(private credentials: () => Credentials | undefined) {}

  dispose() {
    this.oauth.dispose()
    this.toolCache.clear()
  }

  private store(owner: string) {
    const store = this.credentials()
    if (!/^[0-9a-f]{64}$/.test(owner) || !store?.readRecord) throw new Error('此终端无法保存个人文档授权。')
    return { store, key: 'dsh-ent/tencent-docs-' + owner }
  }

  private async authorized<T>(
    owner: string,
    action: (header: string, writable: boolean) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ result: T; flow?: string; writable: boolean }> {
    const { key, store } = this.store(owner)
    const stored = await store.readRecord(key)
    if (!stored) throw new ExpiredDocumentGrant()
    if (stored.kind === 'api-key') {
      const result = await action(stored.key, true)
      const latest = await store.readRecord(key)
      if (latest?.kind !== 'api-key' || latest.key !== stored.key) throw new Error('腾讯文档连接已变更，请重试。')
      return { result, flow: undefined, writable: true }
    }
    let grant = stored.payload
    const isWritable = (g: TencentGrant) => Boolean(g.scopes?.includes('docs:write'))
    const renew = async () => {
      const updated = await store.modifyRecord(key, async (current) => {
        if (current?.kind !== 'grant' || current.payload.id !== grant.id) throw new ExpiredDocumentGrant()
        if (current.payload.accessToken !== grant.accessToken) return undefined
        return { kind: 'grant', payload: await refreshTencentGrant(current.payload, signal) }
      })
      if (updated?.kind !== 'grant' || updated.payload.id !== grant.id) throw new ExpiredDocumentGrant()
      grant = updated.payload
    }
    if (grant.expiresAt && grant.expiresAt <= Date.now() + 15000 && (grant.refreshToken || grant.expiresAt <= Date.now())) await renew()
    let result: T
    try { result = await action('Bearer ' + grant.accessToken, isWritable(grant)) }
    catch (error) {
      if (!(error instanceof ExpiredDocumentGrant)) throw error
      await renew()
      result = await action('Bearer ' + grant.accessToken, isWritable(grant))
    }
    const latest = await store.readRecord(key)
    if (latest?.kind !== 'grant' || latest.payload.id !== grant.id) throw new Error('腾讯文档连接已变更，请重试。')
    return { result, flow: grant.id, writable: isWritable(grant) }
  }

  private async listTools(owner: string, signal?: AbortSignal): Promise<McpToolInfo[]> {
    const { result } = await this.authorized(owner, async (header) => {
      const fingerprint = createHash('sha256').update(header).digest('hex').slice(0, 16)
      const cached = this.toolCache.get(owner)
      if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
        return cached.tools
      }
      const res = await request(header, 'tools/list', {}, signal)
      const tools: McpToolInfo[] = Array.isArray(res?.tools) ? res.tools : []
      this.toolCache.set(owner, { fingerprint, expiresAt: Date.now() + TOOL_CACHE_TTL_MS, tools })
      return tools
    }, signal).catch((error) => {
      if (error instanceof ExpiredDocumentGrant) throw new Error('请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。')
      throw error
    })
    return result
  }

  private async requireWritable(owner: string, signal?: AbortSignal): Promise<void> {
    await this.authorized(owner, async (_header, writable) => {
      if (!writable) throw new Error(WRITE_UPGRADE_MSG)
    }, signal).catch((error) => {
      if (error instanceof ExpiredDocumentGrant) throw new Error('请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。')
      throw error
    })
  }

  async connection(
    owner: string,
    action: 'status' | 'connect' | 'cancel' | 'disconnect',
    check: () => Promise<void>,
  ): Promise<DocumentConnectionStatus> {
    const { key, store } = this.store(owner)
    if (action === 'cancel' || action === 'disconnect') {
      this.oauth.cancel(owner)
      this.toolCache.delete(owner)
    }
    if (action === 'disconnect') {
      await store.deleteRecord(key)
      return { state: 'authorize' }
    }
    const verify = async (header: string, signal?: AbortSignal) => {
      const result = await request(header, 'tools/list', {}, signal)
      if (!Array.isArray(result.tools) || !result.tools.some((tool: { name: string }) => tool.name === 'get_content')) {
        throw new Error('该腾讯文档账号尚未开通读取正文的能力。')
      }
      const fingerprint = createHash('sha256').update(header).digest('hex').slice(0, 16)
      this.toolCache.set(owner, { fingerprint, expiresAt: Date.now() + TOOL_CACHE_TTL_MS, tools: result.tools })
    }
    if (action === 'connect') return this.oauth.start(owner, check, async (grant, signal) => {
      await verify('Bearer ' + grant.accessToken, signal)
      await store.modifyRecord(key, async () => {
        await check()
        signal.throwIfAborted()
        return { kind: 'grant', payload: grant }
      })
    })
    const pending = this.oauth.current(owner)
    if (pending) return pending
    const message = this.oauth.notice(owner)
    try {
      const { flow, writable } = await this.authorized(owner, header => verify(header))
      return { state: 'ready', writable, ...(flow ? { flow } : {}), ...(message ? { message } : {}) }
    } catch (error) {
      if (error instanceof ExpiredDocumentGrant) return { state: 'authorize', ...(message ? { message } : {}) }
      throw error
    }
  }

  async search(owner: string, opts: DocumentSearchOptions, signal: AbortSignal): Promise<string> {
    const tools = await this.listTools(owner, signal)
    const searchTool = findTool(tools, ['search_space_file', 'search_file', 'search_docs'], name => /search/i.test(name) && /file|doc|space/i.test(name))
    if (!searchTool) {
      throw new Error('当前腾讯文档服务暂未开放文件搜索工具，请直接提供文档链接。')
    }
    const queryKey = pickSchemaKey(searchTool, ['keyword', 'query', 'search_key', 'q'], 'keyword')
    const args: Record<string, unknown> = { [queryKey]: opts.query }
    const limitKey = hasSchemaKey(searchTool, ['page_size', 'limit', 'count', 'size'])
    if (limitKey && typeof opts.limit === 'number') {
      args[limitKey] = Math.min(20, Math.max(1, Math.floor(opts.limit)))
    }
    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: searchTool.name, arguments: args }, signal), signal).catch((error) => {
      if (error instanceof ExpiredDocumentGrant) throw new Error('请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。')
      throw error
    })
    const payload = extractResultPayload(result, '腾讯文档搜索失败，请稍后重试。')
    const items = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.data?.files) ? payload.data.files
        : Array.isArray(payload.data?.items) ? payload.data.items
          : Array.isArray(payload.data?.list) ? payload.data.list
            : undefined
    if (items) {
      if (!items.length) return `未在腾讯文档中找到与「${opts.query}」相关的文档。`
      const lines = items.slice(0, opts.limit ?? 15).map((item: any, idx: number) => {
        const title = item.title || item.name || item.file_name || '未命名文档'
        const type = item.doc_type || item.type || item.file_type || ''
        const url = item.url || item.share_url || (item.file_id ? `https://docs.qq.com/doc/${item.file_id}` : '')
        const parts = [`${idx + 1}. **${title}**`]
        if (type) parts.push(`[${type}]`)
        if (url) parts.push(`- ${url}`)
        return parts.join(' ')
      })
      return lines.join('\n')
    }
    return paginateDocumentText(payload.text ?? JSON.stringify(payload.data, null, 2), {
      emptyMessage: `未在腾讯文档中找到与「${opts.query}」相关的文档。`,
    })
  }

  async read(owner: string, link: DocumentLink, opts: DocumentReadOptions, signal: AbortSignal): Promise<string> {
    const fileId = canonicalFileId(link.token)
    if (link.kind === 'smartsheet' || (link.kind === 'sheet' && (opts.scope === 'meta' || opts.range || opts.table || link.subId))) {
      const tools = await this.listTools(owner, signal)
      if (link.kind === 'smartsheet') {
        const smartTool = opts.scope === 'meta'
          ? findTool(tools, ['smartsheet.list_tables', 'smartsheet_list_tables', 'smartsheet.list_fields'], name => /smartsheet/i.test(name) && /(table|sheet|field)/i.test(name) && /(list|get)/i.test(name))
          : findTool(tools, ['smartsheet.list_records', 'smartsheet.get_records', 'smartsheet.query_records'], name => /smartsheet/i.test(name) && /record/i.test(name) && /(list|get|query)/i.test(name))
        if (smartTool) {
          const args: Record<string, unknown> = {
            [pickSchemaKey(smartTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
          }
          const tableKey = hasSchemaKey(smartTool, ['sheet_id', 'table_id', 'tab_id'])
          if (tableKey && (opts.table || link.subId)) args[tableKey] = opts.table ?? link.subId
          const limitKey = hasSchemaKey(smartTool, ['limit', 'page_size'])
          if (limitKey && typeof opts.limit === 'number') args[limitKey] = Math.min(200, Math.max(1, Math.floor(opts.limit)))
          const { result } = await this.authorized(owner, header =>
            request(header, 'tools/call', { name: smartTool.name, arguments: args }, signal), signal)
          const payload = extractResultPayload(result, DENIED_READ_MSG)
          const raw = payload.text ?? JSON.stringify(payload.data, null, 2)
          return formatScopedText(raw, opts)
        }
      }
      if (link.kind === 'sheet') {
        const sheetTool = opts.scope === 'meta'
          ? findTool(tools, ['get_sheet_info', 'sheet_info', 'list_sheets'], name => /sheet/i.test(name) && /(info|list|meta)/i.test(name) && !/smartsheet/i.test(name))
          : findTool(tools, ['get_sheet_range', 'read_sheet_range', 'get_sheet_content'], name => /sheet/i.test(name) && /(range|read|get)/i.test(name) && !/smartsheet|update|create/i.test(name))
        if (sheetTool) {
          const args: Record<string, unknown> = {
            [pickSchemaKey(sheetTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
          }
          const sheetKey = hasSchemaKey(sheetTool, ['sheet_id', 'tab_id', 'sheet'])
          if (sheetKey && (opts.table || link.subId)) args[sheetKey] = opts.table ?? link.subId
          const rangeKey = hasSchemaKey(sheetTool, ['range', 'cell_range'])
          if (rangeKey && opts.range) args[rangeKey] = opts.range
          const { result } = await this.authorized(owner, header =>
            request(header, 'tools/call', { name: sheetTool.name, arguments: args }, signal), signal)
          const payload = extractResultPayload(result, DENIED_READ_MSG)
          const raw = payload.text ?? JSON.stringify(payload.data, null, 2)
          return formatScopedText(raw, opts)
        }
      }
    }

    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: 'get_content', arguments: { file_id: fileId } }, signal), signal).catch((error) => {
      if (error instanceof ExpiredDocumentGrant) throw new Error('请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。')
      throw error
    })
    const payload = extractResultPayload(result, DENIED_READ_MSG)
    const raw = payload.text ?? payload.data?.content
    if (typeof raw !== 'string' || !raw.trim()) throw new Error(DENIED_READ_MSG)
    return formatScopedText(raw, opts)
  }

  async create(owner: string, opts: DocumentCreateOptions, signal: AbortSignal): Promise<string> {
    await this.requireWritable(owner, signal)
    const tools = await this.listTools(owner, signal)
    const createTool = opts.kind === 'sheet'
      ? findTool(tools, ['create_excel_by_markdown', 'create_smartsheet_by_markdown', 'create_sheet'], name => /^create_.*(excel|sheet)/i.test(name))
      : findTool(tools, ['create_smartcanvas_by_markdown', 'create_word_by_markdown', 'create_doc_by_markdown'], name => /^create_.*(smartcanvas|word|doc)/i.test(name))
    if (!createTool) {
      throw new Error('当前腾讯文档开放能力暂未暴露对应的创建工具。')
    }
    const titleKey = pickSchemaKey(createTool, ['title', 'name', 'doc_title'], 'title')
    const contentKey = pickSchemaKey(createTool, ['markdown', 'content', 'md_content', 'body'], 'markdown')
    const args: Record<string, unknown> = {
      [titleKey]: opts.title,
      [contentKey]: opts.content,
    }
    const parentKey = opts.parent ? hasSchemaKey(createTool, ['parent_id', 'folder_id', 'parent_token', 'space_id']) : undefined
    if (parentKey && opts.parent) args[parentKey] = opts.parent
    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: createTool.name, arguments: args }, signal), signal)
    const payload = extractResultPayload(result, '创建腾讯文档失败，请检查账号权限后重试。')
    const url = payload.data?.url || payload.data?.share_url || (payload.data?.file_id ? `https://docs.qq.com/doc/${payload.data.file_id}` : '')
    return url ? `已创建腾讯文档「${opts.title}」：${url}` : (payload.text ?? JSON.stringify(payload.data, null, 2))
  }

  async update(owner: string, opts: DocumentUpdateOptions, signal: AbortSignal): Promise<string> {
    await this.requireWritable(owner, signal)
    const tools = await this.listTools(owner, signal)
    const fileId = canonicalFileId(opts.link.token)
    if (opts.mode === 'cells_set') {
      const sheetTool = findTool(tools, ['batch_update_sheet_range', 'update_sheet_range'], name => /sheet/i.test(name) && /(update|set|append)/i.test(name))
      if (!sheetTool) {
        throw new Error('当前腾讯文档开放能力暂不支持在线表格单元格写回。')
      }
      const args: Record<string, unknown> = {
        [pickSchemaKey(sheetTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
      }
      const rangeKey = hasSchemaKey(sheetTool, ['range', 'cell_range']) ?? 'range'
      if (opts.range) args[rangeKey] = opts.range
      const sheetKey = hasSchemaKey(sheetTool, ['sheet_id', 'tab_id', 'sheet'])
      if (sheetKey && (opts.table || opts.link.subId)) args[sheetKey] = opts.table ?? opts.link.subId
      const valuesKey = pickSchemaKey(sheetTool, ['values', 'data', 'cells'], 'values')
      args[valuesKey] = opts.values ?? []
      const { result } = await this.authorized(owner, header =>
        request(header, 'tools/call', { name: sheetTool.name, arguments: args }, signal), signal)
      const payload = extractResultPayload(result, '更新腾讯表格失败，请检查编辑权限。')
      return payload.text ?? `已更新腾讯表格数据（${opts.link.url}）。`
    }
    if (opts.mode === 'record_upsert') {
      const recordTool = opts.recordId
        ? findTool(tools, ['smartsheet.update_record', 'smartsheet_update_record', 'smartsheet.upsert_record'], name => /smartsheet/i.test(name) && /record/i.test(name) && /update|upsert/i.test(name))
        : findTool(tools, ['smartsheet.add_record', 'smartsheet.create_record', 'smartsheet_add_record', 'smartsheet.upsert_record'], name => /smartsheet/i.test(name) && /record/i.test(name) && /add|create|insert|upsert/i.test(name))
      if (!recordTool) {
        throw new Error('当前腾讯文档开放能力暂不支持智能表记录写入。')
      }
      const args: Record<string, unknown> = {
        [pickSchemaKey(recordTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
        [pickSchemaKey(recordTool, ['fields', 'values', 'record', 'data'], 'fields')]: opts.fields ?? {},
      }
      const tableKey = hasSchemaKey(recordTool, ['sheet_id', 'table_id', 'tab_id'])
      if (tableKey && (opts.table || opts.link.subId)) args[tableKey] = opts.table ?? opts.link.subId
      if (opts.recordId) {
        args[pickSchemaKey(recordTool, ['record_id', 'id'], 'record_id')] = opts.recordId
      }
      const { result } = await this.authorized(owner, header =>
        request(header, 'tools/call', { name: recordTool.name, arguments: args }, signal), signal)
      const payload = extractResultPayload(result, '写入腾讯智能表记录失败，请检查编辑权限。')
      return payload.text ?? `已更新腾讯智能表记录（${opts.link.url}）。`
    }
    const editTool = findTool(
      tools,
      ['smartcanvas.append_content', 'smartcanvas.update_content', 'update_smartcanvas_by_markdown', 'update_doc_by_markdown', 'append_doc_content'],
      name => /(smartcanvas|doc)/i.test(name) && /(update|append|edit|replace|insert)/i.test(name),
    )
    if (!editTool) {
      throw new Error('当前腾讯文档开放能力暂不支持原位修改正文，建议改用 create_shared_document 新建修订草稿。')
    }
    const args: Record<string, unknown> = {
      [pickSchemaKey(editTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
      [pickSchemaKey(editTool, ['content', 'markdown', 'text', 'body'], 'content')]: opts.content ?? '',
    }
    if (opts.pattern) {
      const patternKey = hasSchemaKey(editTool, ['pattern', 'target', 'old_text'])
      if (patternKey) args[patternKey] = opts.pattern
    }
    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: editTool.name, arguments: args }, signal), signal)
    const payload = extractResultPayload(result, '更新腾讯文档失败，请检查编辑权限。')
    return payload.text ?? `已更新腾讯文档（${opts.link.url}）。`
  }

  async comment(owner: string, opts: DocumentCommentOptions, signal: AbortSignal): Promise<string> {
    await this.requireWritable(owner, signal)
    const tools = await this.listTools(owner, signal)
    const commentTool = findTool(tools, ['add_comment', 'create_comment', 'comment.create'], name => /comment/i.test(name) && /(add|create|post)/i.test(name))
    if (!commentTool) {
      throw new Error('当前腾讯文档开放能力暂不支持添加批注，建议改用 create_shared_document 新建评审草稿。')
    }
    const fileId = canonicalFileId(opts.link.token)
    const args: Record<string, unknown> = {
      [pickSchemaKey(commentTool, ['file_id', 'doc_id', 'token'], 'file_id')]: fileId,
      [pickSchemaKey(commentTool, ['content', 'text', 'comment'], 'content')]: opts.content,
    }
    const quoteKey = opts.quote ? hasSchemaKey(commentTool, ['quote', 'selection', 'anchor']) : undefined
    if (quoteKey && opts.quote) args[quoteKey] = opts.quote
    const { result } = await this.authorized(owner, header =>
      request(header, 'tools/call', { name: commentTool.name, arguments: args }, signal), signal)
    const payload = extractResultPayload(result, '添加腾讯文档批注失败，请检查权限。')
    return payload.text ?? `已在腾讯文档添加批注（${opts.link.url}）。`
  }
}
