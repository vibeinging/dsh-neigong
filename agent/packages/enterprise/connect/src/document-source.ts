import { meetingNames, type MeetingSource } from './meeting-source.js'

export const documentNames = { 'feishu-docs': '飞书文档', 'tencent-docs': '腾讯文档' } as const
export const sourceNames = { ...meetingNames, ...documentNames }
export type DocumentSource = keyof typeof documentNames
export type DocumentKind = 'doc' | 'wiki' | 'sheet' | 'bitable' | 'smartsheet' | 'slide' | 'file'
export type PersonalSource = MeetingSource | DocumentSource
export type DocumentLink = { source: DocumentSource; kind: DocumentKind; token: string; url: string; subId?: string }

const DEFAULT_PAGE_BYTES = 96 * 1024
const MIN_PAGE_BYTES = 1024
const MAX_PAGE_BYTES = 128 * 1024
const SAFE_SUB_ID = /^[A-Za-z0-9_-]{1,64}$/

export function personalSources(expert?: { meeting_sources?: MeetingSource[]; document_sources?: DocumentSource[] }): PersonalSource[] {
  return [...(expert?.meeting_sources ?? []), ...(expert?.document_sources ?? [])].filter(s => Object.hasOwn(sourceNames, s))
}

function safeSubId(value: string | null): string | undefined {
  return value && SAFE_SUB_ID.test(value) ? value : undefined
}

export function documentLink(input: string): DocumentLink | undefined {
  if (typeof input !== 'string' || input.length > 4096) return
  let url: URL
  try { url = new URL(input.trim()) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  if (url.hostname === 'docs.qq.com') {
    const docMatch = /^\/(?:doc|aio)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)
    if (docMatch) return { source: 'tencent-docs', kind: 'doc', token: docMatch[1], url: url.origin + url.pathname }
    const sheetMatch = /^\/sheet\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)
    if (sheetMatch) {
      const subId = safeSubId(url.searchParams.get('tab'))
      return { source: 'tencent-docs', kind: 'sheet', token: sheetMatch[1], url: url.origin + url.pathname, ...(subId ? { subId } : {}) }
    }
    const smartMatch = /^\/smartsheet\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)
    if (smartMatch) {
      const subId = safeSubId(url.searchParams.get('tab'))
      return { source: 'tencent-docs', kind: 'smartsheet', token: smartMatch[1], url: url.origin + url.pathname, ...(subId ? { subId } : {}) }
    }
    const slideMatch = /^\/slide\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)
    if (slideMatch) return { source: 'tencent-docs', kind: 'slide', token: slideMatch[1], url: url.origin + url.pathname }
    return
  }
  if (['feishu.cn', 'larksuite.com', 'larkoffice.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    const docMatch = /^\/(?:docx|docs)\/([A-Za-z0-9]+)\/?$/.exec(url.pathname)
    if (docMatch) return { source: 'feishu-docs', kind: 'doc', token: docMatch[1], url: url.origin + url.pathname }
    const wikiMatch = /^\/wiki\/([A-Za-z0-9]+)\/?$/.exec(url.pathname)
    if (wikiMatch) return { source: 'feishu-docs', kind: 'wiki', token: wikiMatch[1], url: url.origin + url.pathname + url.hash }
    const sheetMatch = /^\/sheets\/([A-Za-z0-9]+)\/?$/.exec(url.pathname)
    if (sheetMatch) {
      const subId = safeSubId(url.searchParams.get('sheet'))
      return { source: 'feishu-docs', kind: 'sheet', token: sheetMatch[1], url: url.origin + url.pathname, ...(subId ? { subId } : {}) }
    }
    const baseMatch = /^\/base\/([A-Za-z0-9]+)\/?$/.exec(url.pathname)
    if (baseMatch) {
      const subId = safeSubId(url.searchParams.get('table'))
      return { source: 'feishu-docs', kind: 'bitable', token: baseMatch[1], url: url.origin + url.pathname, ...(subId ? { subId } : {}) }
    }
  }
}

export function taskLinks(text: string): string[] {
  return (text.match(/https:\/\/[^\s<>"'，。；、）)\]】]+/gu) ?? []).map(url => url.replace(/[.,;!?]+$/, ''))
}

export function documentText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('文档未返回正文，请确认链接指向有内容的文字文档。')
  if (new TextEncoder().encode(value).length > MAX_PAGE_BYTES) throw new Error('文档超过单次读取上限，请提供需要处理的章节。')
  return value.trim()
}

export function paginateDocumentText(value: unknown, opts?: { offset?: number; maxBytes?: number; emptyMessage?: string }): string {
  const empty = opts?.emptyMessage ?? '文档未返回正文，请确认链接指向有内容的文字文档。'
  if (typeof value !== 'string' || !value.trim()) throw new Error(empty)
  const trimmed = value.trim()
  const rawMax = typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) ? Math.floor(opts.maxBytes) : DEFAULT_PAGE_BYTES
  const maxBytes = Math.min(MAX_PAGE_BYTES, Math.max(MIN_PAGE_BYTES, rawMax))
  const rawOffset = typeof opts?.offset === 'number' && Number.isFinite(opts.offset) && opts.offset > 0 ? Math.floor(opts.offset) : 0
  const buf = Buffer.from(trimmed, 'utf8')
  const total = buf.length
  if (total <= maxBytes && rawOffset === 0) return trimmed
  if (rawOffset >= total) {
    throw new Error(`文档读取偏移量超出范围（请求 offset=${rawOffset}，文档总长度 ${total} 字节）。`)
  }
  let start = rawOffset
  while (start < total && (buf[start]! & 0xc0) === 0x80) start++
  if (start >= total) {
    throw new Error(`文档读取偏移量超出范围（请求 offset=${rawOffset}，文档总长度 ${total} 字节）。`)
  }
  let end = Math.min(start + maxBytes, total)
  if (end < total) {
    while (end > start && (buf[end]! & 0xc0) === 0x80) end--
    if (end === start) {
      // Fallback when maxBytes is too tiny for one codepoint: advance to end of current codepoint.
      end = Math.min(start + 1, total)
      while (end < total && (buf[end]! & 0xc0) === 0x80) end++
    } else {
      const lookbackFloor = Math.max(start + 1, end - 1024)
      for (let idx = end - 1; idx >= lookbackFloor; idx--) {
        if (buf[idx] === 0x0a) {
          end = idx + 1
          break
        }
      }
    }
  }
  const chunk = buf.subarray(start, end).toString('utf8')
  const hasMore = end < total
  return `${chunk}\n\n[文档分段：字节 ${start}..${end} / 共 ${total} 字节${hasMore ? `；继续读取请传 offset=${end}` : '；已到文档末尾'}]`
}

export function extractMarkdownOutline(text: string): string {
  const lines = text.split(/\r?\n/)
  const items: string[] = []
  let byteOffset = 0
  let inFence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(`{3,}|~{3,})/.test(trimmed)) inFence = !inFence
    if (!inFence) {
      const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed)
      if (match) items.push(`- [H${match[1]!.length} @ offset=${byteOffset}] ${match[2]}`)
    }
    byteOffset += Buffer.byteLength(line, 'utf8') + 1
  }
  if (!items.length) {
    return '文档未包含 Markdown 标题大纲，请使用 full/offset 分段读取或 keyword 检索。'
  }
  return items.join('\n')
}

export function filterMarkdownByKeyword(text: string, keyword: string): string {
  const terms = keyword.split('|').map(item => item.trim().toLowerCase()).filter(Boolean)
  if (!terms.length) throw new Error('请提供需要检索的关键词。')
  const lines = text.split(/\r?\n/)
  const matched = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase()
    if (terms.some(term => lower.includes(term))) {
      for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) matched.add(j)
    }
  }
  if (!matched.size) return `未在文档中找到包含「${keyword}」的内容。`
  const sorted = [...matched].sort((a, b) => a - b)
  const out: string[] = []
  let prev = -2
  for (const idx of sorted) {
    if (idx > prev + 1 && out.length > 0) out.push('---')
    out.push(`${idx + 1}: ${lines[idx]}`)
    prev = idx
  }
  return paginateDocumentText(out.join('\n'), { emptyMessage: `未在文档中找到包含「${keyword}」的内容。` })
}
