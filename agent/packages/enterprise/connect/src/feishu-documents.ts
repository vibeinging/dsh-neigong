import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  DocumentCommentOptions,
  DocumentConnectionStatus,
  DocumentCreateOptions,
  DocumentProvider,
  DocumentReadOptions,
  DocumentSearchOptions,
  DocumentUpdateOptions,
} from './document-provider.js'
import { paginateDocumentText, type DocumentKind, type DocumentLink } from './document-source.js'
import type { MeetingCLI } from './meeting-cli.js'

const SAFE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_RANGE = /^[A-Za-z0-9:!_-]{1,64}$/

function parseJsonResult(stdout: string, fallbackError: string): any {
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(fallbackError)
  }
  if (parsed && parsed.ok === false) {
    throw new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : fallbackError)
  }
  if (parsed && typeof parsed.identity === 'string' && parsed.identity !== 'user') {
    throw new Error(fallbackError)
  }
  return parsed?.data ?? parsed
}

function stripHighlightTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

function extractCellText(cell: unknown): unknown {
  if (cell === null || cell === undefined) return ''
  if (typeof cell !== 'object' || Array.isArray(cell)) return cell
  const obj = cell as { value?: unknown; formula?: unknown; rich_text?: Array<{ text?: string; link?: string }> }
  if (obj.value !== undefined && obj.value !== null) return obj.value
  if (Array.isArray(obj.rich_text) && obj.rich_text.length > 0) {
    return obj.rich_text
      .map(part => (part?.link ? `${part.text ?? ''}(${part.link})` : (part?.text ?? '')))
      .join('')
  }
  if (typeof obj.formula === 'string' && obj.formula) return obj.formula
  return ''
}

function formatTableValues(values: unknown[][]): string {
  if (!values.length) return '（该范围暂无单元格数据）'
  const rows = values.map(row => row.map(cell => {
    const val = extractCellText(cell)
    if (val === null || val === undefined || val === '') return ''
    if (typeof val === 'object') return JSON.stringify(val)
    return String(val).replace(/[\r\n|]+/g, ' ')
  }))
  const header = rows[0] ?? []
  const width = Math.max(1, ...rows.map(r => r.length))
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? '')
  const lines = [
    `| ${pad(header).join(' | ')} |`,
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`),
  ]
  return lines.join('\n')
}

function parseMarkdownTableRows(content: string): (string | number | boolean | null)[][] {
  const lines = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const tableLines = lines.filter(l => l.startsWith('|') && l.endsWith('|'))
  if (tableLines.length >= 2) {
    const out: (string | number | boolean | null)[][] = []
    for (let i = 0; i < tableLines.length; i++) {
      const cells = tableLines[i]!.slice(1, -1).split('|').map(c => c.trim())
      if (i === 1 && cells.every(c => /^:?-{3,}:?$/.test(c))) continue
      out.push(cells)
    }
    if (out.length) return out
  }
  return lines.map(line => line.split(/\t|,/).map(c => c.trim()))
}

function tableIdOf(table: any): string {
  return String(table?.table_id ?? table?.id ?? '')
}

function fieldIdOf(field: any): string {
  return String(field?.field_id ?? field?.id ?? '')
}

function fieldNameOf(field: any): string {
  return String(field?.field_name ?? field?.name ?? '')
}

function sheetTitleOf(sheet: any): string {
  return String(sheet?.sheet_name ?? sheet?.title ?? sheet?.sheet_id ?? '')
}

async function withTempFile<T>(filename: string, contents: string, fn: (relativeName: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ent-feishu-doc-'))
  const filePath = path.join(dir, filename)
  try {
    await writeFile(filePath, contents, { encoding: 'utf8', mode: 0o600 })
    return await fn(filename, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export class FeishuDocumentProvider implements DocumentProvider {
  readonly id = 'feishu-docs' as const
  readonly label = '飞书文档'

  constructor(private meetings: MeetingCLI) {}

  async connection(
    owner: string,
    action: 'status' | 'connect' | 'cancel' | 'disconnect',
    _check: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<DocumentConnectionStatus> {
    if (action === 'cancel' || action === 'disconnect') {
      this.meetings.cancel(owner, 'feishu-docs')
      return this.meetings.connection(owner, 'feishu-docs', false, signal)
    }
    return this.meetings.connection(owner, 'feishu-docs', action === 'connect', signal)
  }

  private async ensureReady(owner: string, signal: AbortSignal): Promise<void> {
    if ((await this.meetings.connection(owner, 'feishu-docs', false, signal)).state !== 'ready') {
      throw new Error('请在能力中心的「连接器」里连接飞书文档，再回到本会话继续。')
    }
  }

  private async inspectLink(owner: string, url: string, signal: AbortSignal): Promise<{ kind: DocumentKind; token: string; url: string } | undefined> {
    try {
      const stdout = await this.meetings.runFeishu(owner, ['drive', '+inspect', '--url', url, '--as', 'user', '--json'], signal, { checkConnection: false })
      const data = parseJsonResult(stdout, '')
      const type = String(data?.type ?? data?.obj_type ?? '').toLowerCase()
      const token = String(data?.token ?? data?.obj_token ?? '')
      if (!SAFE_TOKEN.test(token)) return undefined
      if (type === 'sheet') return { kind: 'sheet', token, url }
      if (type === 'bitable' || type === 'base') return { kind: 'bitable', token, url }
      if (type === 'docx' || type === 'doc') return { kind: 'doc', token, url }
      if (type === 'slides') return { kind: 'slide', token, url }
      if (type === 'file') return { kind: 'file', token, url }
    } catch {
      return undefined
    }
    return undefined
  }

  private async resolveSheetTarget(owner: string, urlOrToken: string, isToken: boolean, requestedSheet: string | undefined, signal: AbortSignal) {
    const locArgs = isToken ? ['--spreadsheet-token', urlOrToken] : ['--url', urlOrToken]
    const stdout = await this.meetings.runFeishu(owner, ['sheets', '+workbook-info', ...locArgs, '--as', 'user', '--json'], signal, { checkConnection: false })
    const data = parseJsonResult(stdout, '无法读取飞书电子表格元数据，请检查表格权限。')
    const sheets: any[] = Array.isArray(data?.sheets) ? data.sheets
      : Array.isArray(data?.workbook?.sheets) ? data.workbook.sheets : []
    if (!sheets.length) throw new Error('该飞书电子表格中未找到可用工作表。')
    let chosen = sheets.find(s => s.resource_type !== 'bitable') ?? sheets[0]
    if (requestedSheet) {
      const match = sheets.find(s => s.sheet_id === requestedSheet || s.sheet_name === requestedSheet || s.title === requestedSheet)
      if (!match) throw new Error(`未在电子表格中找到工作表「${requestedSheet}」。`)
      chosen = match
    }
    return { sheets, chosen, locArgs }
  }

  private async resolveBitableTarget(owner: string, baseToken: string, requestedTable: string | undefined, signal: AbortSignal) {
    if (!SAFE_TOKEN.test(baseToken)) throw new Error('飞书多维表格 token 无效。')
    const stdout = await this.meetings.runFeishu(owner, ['base', '+table-list', '--base-token', baseToken, '--as', 'user', '--json'], signal, { checkConnection: false })
    const data = parseJsonResult(stdout, '无法读取飞书多维表格结构，请检查权限。')
    const tables: any[] = Array.isArray(data?.tables) ? data.tables
      : Array.isArray(data?.items) ? data.items : []
    if (!tables.length) throw new Error('该飞书多维表格中暂无数据表。')
    let chosen = tables[0]
    if (requestedTable) {
      const match = tables.find(t => tableIdOf(t) === requestedTable || t.name === requestedTable)
      if (!match) throw new Error(`未在多维表格中找到数据表「${requestedTable}」。`)
      chosen = match
    }
    return { tables, chosen }
  }

  async search(owner: string, opts: DocumentSearchOptions, signal: AbortSignal): Promise<string> {
    await this.ensureReady(owner, signal)
    const pageSize = String(Math.min(20, Math.max(1, Math.floor(opts.limit ?? 15))))
    const stdout = await this.meetings.runFeishu(
      owner,
      ['docs', '+search', '--query', opts.query, '--page-size', pageSize, '--as', 'user', '--json'],
      signal,
      { checkConnection: false },
    )
    const data = parseJsonResult(stdout, '飞书文档搜索失败，请检查搜索授权或网络。')
    const items: any[] = Array.isArray(data?.results) ? data.results
      : Array.isArray(data?.docs_entities) ? data.docs_entities
        : Array.isArray(data?.items) ? data.items : []
    if (!items.length) return `未在飞书中找到与「${opts.query}」相关的文档。`
    const lines = items.slice(0, Number(pageSize)).map((item, idx) => {
      const meta = item.result_meta ?? item
      const rawTitle = item.title_highlighted || item.title || item.name || meta.title || '未命名文档'
      const title = stripHighlightTags(String(rawTitle)) || '未命名文档'
      const type = String(meta.doc_types || meta.docs_type || meta.type || item.entity_type || '')
      const token = String(meta.token || meta.docs_token || '')
      const lowerType = type.toLowerCase()
      const url = meta.url || (token ? `https://www.feishu.cn/${lowerType === 'bitable' ? 'base' : lowerType === 'sheet' ? 'sheets' : 'docx'}/${token}` : '')
      const updated = typeof meta.update_time_iso === 'string' ? meta.update_time_iso.slice(0, 10) : ''
      const parts = [`${idx + 1}. **${title}**`]
      if (type) parts.push(`[${type}]`)
      if (updated) parts.push(`(${updated})`)
      if (url) parts.push(`- ${url}`)
      return parts.join(' ')
    })
    return lines.join('\n')
  }

  async read(owner: string, link: DocumentLink, opts: DocumentReadOptions, signal: AbortSignal): Promise<string> {
    await this.ensureReady(owner, signal)
    let targetKind: DocumentKind = link.kind
    let targetToken = link.token
    let useToken = false

    if (link.kind === 'wiki' && (opts.table || opts.scope === 'meta')) {
      const inspected = await this.inspectLink(owner, link.url, signal)
      if (inspected) {
        targetKind = inspected.kind
        targetToken = inspected.token
        useToken = true
      }
    }

    if (targetKind === 'sheet') {
      return this.readSheet(owner, useToken ? targetToken : link.url, useToken, opts.table ?? link.subId, opts, signal)
    }
    if (targetKind === 'bitable') {
      return this.readBitable(owner, targetToken, opts.table ?? link.subId, opts, signal)
    }

    try {
      const args = ['docs', '+fetch', '--doc', link.url, '--as', 'user', '--doc-format', 'markdown', '--json']
      if (opts.scope === 'outline') {
        args.push('--scope', 'outline')
      } else if (opts.scope === 'keyword' && opts.keyword) {
        args.push('--scope', 'keyword', '--keyword', opts.keyword)
      } else if (opts.scope === 'section' && opts.range) {
        args.push('--scope', 'section', '--start-block-id', opts.range)
      } else if (opts.scope === 'range' && opts.range) {
        const [startId, endId] = opts.range.split('..')
        if (startId) args.push('--scope', 'range', '--start-block-id', startId)
        if (endId) args.push('--end-block-id', endId)
      }
      const stdout = await this.meetings.runFeishu(owner, args, signal, { checkConnection: false })
      const data = parseJsonResult(stdout, '飞书文档读取失败，请检查查看权限。')
      const content = data?.document?.content ?? data?.content ?? data?.markdown
      return paginateDocumentText(content, { offset: opts.offset, maxBytes: opts.maxBytes })
    } catch (error) {
      if (link.kind === 'wiki') {
        const inspected = await this.inspectLink(owner, link.url, signal)
        if (inspected?.kind === 'sheet') {
          return this.readSheet(owner, inspected.token, true, opts.table ?? link.subId, opts, signal)
        }
        if (inspected?.kind === 'bitable') {
          return this.readBitable(owner, inspected.token, opts.table ?? link.subId, opts, signal)
        }
      }
      if (error instanceof Error && (error.message.includes('重新授权') || error.message.includes('连接飞书文档') || error.message.includes('偏移量'))) {
        throw error
      }
      throw new Error('飞书文档读取失败。请用已连接的飞书账号打开原文，确认有查看权限，并检查知识库页面是否为文字文档。')
    }
  }

  private async readSheet(
    owner: string,
    urlOrToken: string,
    isToken: boolean,
    requestedSheet: string | undefined,
    opts: DocumentReadOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const { sheets, chosen, locArgs } = await this.resolveSheetTarget(owner, urlOrToken, isToken, requestedSheet, signal)
    if (opts.scope === 'meta') {
      const summary = sheets.map((s, idx) => {
        const rtype = s.resource_type ?? 'sheet'
        const rows = s.grid_properties?.row_count ?? s.row_count ?? '?'
        const cols = s.grid_properties?.column_count ?? s.column_count ?? '?'
        const extra = s.bitable_app_token ? `, bitable_token=${s.bitable_app_token}` : ''
        return `${idx + 1}. ${sheetTitleOf(s)} (sheet_id=${s.sheet_id}, type=${rtype}, rows=${rows}, cols=${cols}${extra})`
      }).join('\n')
      return `飞书电子表格工作表清单：\n${summary}`
    }
    if (chosen.resource_type === 'bitable' && chosen.bitable_app_token) {
      return this.readBitable(owner, String(chosen.bitable_app_token), chosen.bitable_table_id ? String(chosen.bitable_table_id) : undefined, opts, signal)
    }
    const range = opts.range && SAFE_RANGE.test(opts.range) ? opts.range : 'A1:Z100'
    const stdout = await this.meetings.runFeishu(
      owner,
      ['sheets', '+cells-get', ...locArgs, '--sheet-id', String(chosen.sheet_id), '--range', range, '--include', 'value,formula', '--max-chars', '120000', '--as', 'user', '--json'],
      signal,
      { checkConnection: false },
    )
    const data = parseJsonResult(stdout, '读取飞书电子表格单元格失败，请检查查看权限。')
    const rawValues: unknown[][] | undefined = Array.isArray(data?.ranges?.[0]?.cells) ? data.ranges[0].cells
      : Array.isArray(data?.values) ? data.values
        : Array.isArray(data?.valueRange?.values) ? data.valueRange.values
          : Array.isArray(data?.cells) ? data.cells : undefined
    const actualRange = data?.ranges?.[0]?.actual_range || range
    const formatted = rawValues
      ? `工作表：${sheetTitleOf(chosen)}（范围 ${actualRange}）\n\n${formatTableValues(rawValues)}`
      : (typeof data?.markdown === 'string' ? data.markdown : JSON.stringify(data, null, 2))
    return paginateDocumentText(formatted, { offset: opts.offset, maxBytes: opts.maxBytes })
  }

  private async readBitable(
    owner: string,
    baseToken: string,
    requestedTable: string | undefined,
    opts: DocumentReadOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const { tables, chosen } = await this.resolveBitableTarget(owner, baseToken, requestedTable, signal)
    const tableId = tableIdOf(chosen)
    if (opts.scope === 'meta') {
      const fieldsOut = await this.meetings.runFeishu(
        owner,
        ['base', '+field-list', '--base-token', baseToken, '--table-id', tableId, '--as', 'user', '--json'],
        signal,
        { checkConnection: false },
      )
      const fieldsData = parseJsonResult(fieldsOut, '读取多维表格字段失败。')
      const fields: any[] = Array.isArray(fieldsData?.fields) ? fieldsData.fields : Array.isArray(fieldsData?.items) ? fieldsData.items : []
      const tableSummary = tables.map((t, idx) => `${idx + 1}. ${t.name || tableIdOf(t)} (table_id=${tableIdOf(t)})`).join('\n')
      const fieldSummary = fields.map(f => `- ${fieldNameOf(f)} (${f.type ?? f.ui_type ?? 'unknown'}, id=${fieldIdOf(f)})`).join('\n')
      return `数据表清单：\n${tableSummary}\n\n当前表「${chosen.name || tableId}」字段：\n${fieldSummary || '（无字段）'}`
    }
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 100)))
    const recordOffset = Math.max(0, Math.floor(opts.recordOffset ?? 0))
    const stdout = await this.meetings.runFeishu(
      owner,
      [
        'base', '+record-list',
        '--base-token', baseToken,
        '--table-id', tableId,
        '--limit', String(limit),
        '--offset', String(recordOffset),
        '--format', 'markdown',
        '--as', 'user',
      ],
      signal,
      { checkConnection: false },
    )
    const trimmed = stdout.trim()
    const body = trimmed.startsWith('{')
      ? (() => {
        const data = parseJsonResult(trimmed, '读取飞书多维表格记录失败。')
        return typeof data?.markdown === 'string' ? data.markdown : JSON.stringify(data, null, 2)
      })()
      : trimmed
    return paginateDocumentText(`数据表：${chosen.name || tableId}\n\n${body}`, {
      offset: opts.offset,
      maxBytes: opts.maxBytes,
      emptyMessage: '飞书多维表格未返回记录。',
    })
  }

  async create(owner: string, opts: DocumentCreateOptions, signal: AbortSignal): Promise<string> {
    await this.ensureReady(owner, signal)
    if (opts.kind === 'sheet') {
      const rows = parseMarkdownTableRows(opts.content)
      return withTempFile('values.json', JSON.stringify(rows), async (relName, dir) => {
        const args = ['sheets', '+workbook-create', '--title', opts.title, '--values', '@' + relName, '--as', 'user', '--json']
        if (opts.parent && SAFE_TOKEN.test(opts.parent)) args.push('--folder-token', opts.parent)
        const stdout = await this.meetings.runFeishu(owner, args, signal, { cwd: dir, checkConnection: false })
        const data = parseJsonResult(stdout, '创建飞书电子表格失败。')
        const token = data?.spreadsheet?.spreadsheet_token || data?.spreadsheet_token || data?.token
        const url = data?.spreadsheet?.url || data?.url || (token ? `https://www.feishu.cn/sheets/${token}` : '')
        return url ? `已创建飞书电子表格「${opts.title}」：${url}` : JSON.stringify(data)
      })
    }
    return withTempFile('doc.md', opts.content, async (relName, dir) => {
      const args = ['docs', '+create', '--title', opts.title, '--doc-format', 'markdown', '--content', '@' + relName, '--as', 'user', '--json']
      if (opts.parent && SAFE_TOKEN.test(opts.parent)) args.push('--parent-token', opts.parent)
      const stdout = await this.meetings.runFeishu(owner, args, signal, { cwd: dir, checkConnection: false })
      const data = parseJsonResult(stdout, '创建飞书文档失败。')
      const token = data?.document?.document_id || data?.document_id || data?.doc_token || data?.token
      const url = data?.url || data?.doc_url || data?.document?.url || (token ? `https://www.feishu.cn/docx/${token}` : '')
      return url ? `已创建飞书文档「${opts.title}」：${url}` : JSON.stringify(data)
    })
  }

  async update(owner: string, opts: DocumentUpdateOptions, signal: AbortSignal): Promise<string> {
    await this.ensureReady(owner, signal)
    if (opts.mode === 'cells_set') {
      if (!opts.range || !SAFE_RANGE.test(opts.range)) throw new Error('更新电子表格必须提供合法的 A1 range（例如 A1:C5）。')
      if (!Array.isArray(opts.values) || !opts.values.length) throw new Error('更新电子表格必须提供二维数组 values。')
      const { chosen } = await this.resolveSheetTarget(owner, opts.link.url, false, opts.table ?? opts.link.subId, signal)
      const cells = opts.values.map(row => row.map(value => ({ value })))
      return withTempFile('cells.json', JSON.stringify(cells), async (relName, dir) => {
        const stdout = await this.meetings.runFeishu(
          owner,
          ['sheets', '+cells-set', '--url', opts.link.url, '--sheet-id', String(chosen.sheet_id), '--range', opts.range!, '--cells', '@' + relName, '--as', 'user', '--json'],
          signal,
          { cwd: dir, checkConnection: false },
        )
        parseJsonResult(stdout, '更新飞书电子表格失败。')
        return `已更新飞书电子表格「${sheetTitleOf(chosen)}」范围 ${opts.range}。`
      })
    }
    if (opts.mode === 'record_upsert') {
      let baseToken = opts.link.token
      if (opts.link.kind === 'wiki') {
        const inspected = await this.inspectLink(owner, opts.link.url, signal)
        if (inspected?.kind === 'bitable') baseToken = inspected.token
      }
      const { chosen } = await this.resolveBitableTarget(owner, baseToken, opts.table ?? opts.link.subId, signal)
      const args = [
        'base', '+record-upsert',
        '--base-token', baseToken,
        '--table-id', tableIdOf(chosen),
        '--json', JSON.stringify(opts.fields ?? {}),
        '--format', 'json',
        '--as', 'user',
      ]
      if (opts.recordId && SAFE_TOKEN.test(opts.recordId)) {
        args.push('--record-id', opts.recordId)
      }
      const stdout = await this.meetings.runFeishu(owner, args, signal, { checkConnection: false })
      const data = parseJsonResult(stdout, '写入飞书多维表格记录失败。')
      const recordId = data?.record?.record_id ?? data?.record_id ?? opts.recordId ?? ''
      return `已${opts.recordId ? '更新' : '新增'}飞书多维表格记录${recordId ? `（${recordId}）` : ''}。`
    }
    const command = opts.mode === 'replace' ? 'str_replace' : opts.mode === 'overwrite' ? 'overwrite' : 'append'
    if (command === 'str_replace' && !opts.pattern) throw new Error('替换文档内容时必须提供 pattern 原文片段。')
    return withTempFile('update.md', opts.content ?? '', async (relName, dir) => {
      const args = [
        'docs', '+update',
        '--doc', opts.link.url,
        '--command', command,
        '--doc-format', 'markdown',
        '--content', '@' + relName,
        '--as', 'user',
        '--json',
      ]
      if (command === 'str_replace' && opts.pattern) args.push('--pattern', opts.pattern)
      const stdout = await this.meetings.runFeishu(owner, args, signal, { cwd: dir, checkConnection: false })
      parseJsonResult(stdout, '更新飞书文档失败，请检查编辑权限。')
      return `已更新飞书文档（${opts.link.url}）。`
    })
  }

  async comment(owner: string, opts: DocumentCommentOptions, signal: AbortSignal): Promise<string> {
    await this.ensureReady(owner, signal)
    const payload = JSON.stringify([{ type: 'text', text: opts.content }])
    return withTempFile('comment.json', payload, async (relName, dir) => {
      const args = ['drive', '+add-comment', '--doc', opts.link.url, '--content', '@' + relName, '--as', 'user', '--json']
      if (opts.quote) args.push('--selection-with-ellipsis', opts.quote)
      else args.push('--full-comment')
      const stdout = await this.meetings.runFeishu(owner, args, signal, { cwd: dir, checkConnection: false })
      parseJsonResult(stdout, '添加飞书文档评论失败，请检查评论权限。')
      return `已在飞书文档添加评论（${opts.link.url}）。`
    })
  }
}
