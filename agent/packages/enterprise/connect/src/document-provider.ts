import type { DocumentLink, DocumentSource } from './document-source.js'
import type { MeetingState } from './meeting-source.js'

export interface DocumentReadOptions {
  scope?: 'full' | 'outline' | 'section' | 'keyword' | 'range' | 'meta'
  table?: string
  range?: string
  keyword?: string
  offset?: number
  maxBytes?: number
  limit?: number
  recordOffset?: number
}

export interface DocumentSearchOptions {
  query: string
  limit?: number
}

export interface DocumentCreateOptions {
  title: string
  content: string
  kind?: 'doc' | 'sheet'
  parent?: string
}

export interface DocumentUpdateOptions {
  link: DocumentLink
  mode: 'append' | 'replace' | 'overwrite' | 'cells_set' | 'record_upsert'
  content?: string
  pattern?: string
  table?: string
  range?: string
  values?: (string | number | boolean | null)[][]
  recordId?: string
  fields?: Record<string, unknown>
}

export interface DocumentCommentOptions {
  link: DocumentLink
  content: string
  quote?: string
}

export interface DocumentConnectionStatus {
  state: MeetingState
  url?: string
  flow?: string
  message?: string
  writable?: boolean
}

export interface DocumentProvider {
  readonly id: DocumentSource
  readonly label: string
  connection(
    owner: string,
    action: 'status' | 'connect' | 'cancel' | 'disconnect',
    check: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<DocumentConnectionStatus>
  search(owner: string, opts: DocumentSearchOptions, signal: AbortSignal): Promise<string>
  read(owner: string, link: DocumentLink, opts: DocumentReadOptions, signal: AbortSignal): Promise<string>
  create(owner: string, opts: DocumentCreateOptions, signal: AbortSignal): Promise<string>
  update(owner: string, opts: DocumentUpdateOptions, signal: AbortSignal): Promise<string>
  comment(owner: string, opts: DocumentCommentOptions, signal: AbortSignal): Promise<string>
}

export class DocumentProviderRegistry {
  private providers = new Map<DocumentSource, DocumentProvider>()

  register(provider: DocumentProvider): void {
    this.providers.set(provider.id, provider)
  }

  get(source: DocumentSource): DocumentProvider {
    const provider = this.providers.get(source)
    if (!provider) throw new Error(`暂不支持该文档平台：${source}`)
    return provider
  }

  has(source: DocumentSource): boolean {
    return this.providers.has(source)
  }

  list(): DocumentProvider[] {
    return [...this.providers.values()]
  }
}
