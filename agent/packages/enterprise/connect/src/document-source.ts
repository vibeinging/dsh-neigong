import { meetingNames, type MeetingSource } from './meeting-source.js'

export const documentNames = { 'feishu-docs': '飞书文档', 'tencent-docs': '腾讯文档' } as const
export const sourceNames = { ...meetingNames, ...documentNames }
export type DocumentSource = keyof typeof documentNames
export type PersonalSource = MeetingSource | DocumentSource
export type DocumentLink = { source: DocumentSource; url: string; token: string }

export function personalSources(expert?: { meeting_sources?: MeetingSource[]; document_sources?: DocumentSource[] }): PersonalSource[] {
  return [...(expert?.meeting_sources ?? []), ...(expert?.document_sources ?? [])].filter(s => Object.hasOwn(sourceNames, s))
}

export function documentLink(input: string): DocumentLink | undefined {
  if (typeof input !== 'string' || input.length > 4096) return
  let url: URL
  try { url = new URL(input) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  if (url.hostname === 'docs.qq.com') {
    const match = /^\/(?:doc|aio)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)
    if (match) return { source: 'tencent-docs', token: match[1], url: url.origin + url.pathname }
  }
  if (['feishu.cn', 'larksuite.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    const match = /^\/(?:docx|wiki)\/([A-Za-z0-9]+)\/?$/.exec(url.pathname)
    if (match) return { source: 'feishu-docs', token: match[1], url: url.origin + url.pathname + url.hash }
  }
}

export function taskLinks(text: string): string[] {
  return (text.match(/https:\/\/[^\s<>"'，。；、）)\]】]+/gu) ?? []).map(url => url.replace(/[.,;!?]+$/, ''))
}

export function documentText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('文档未返回正文，请确认链接指向有内容的文字文档。')
  if (new TextEncoder().encode(value).length > 128 * 1024) throw new Error('文档超过单次读取上限，请提供需要处理的章节。')
  return value.trim()
}
