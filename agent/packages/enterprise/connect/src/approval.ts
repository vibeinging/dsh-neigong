import type { McpBridge } from './bridge.js'
import { documentLink, documentNames } from './document-source.js'
import type { DshContext } from './dsh.js'

/** 把调用参数里最能说明「对谁做什么」的几项拼成一小段，放进审批框。 */
export function describeArgs(args: any, zh = true): string {
  if (!args || typeof args !== 'object') return ''
  const parts: string[] = []
  for (const key of ['id', 'slug', 'kind', 'name', 'path', 'username', 'user_id', 'department', 'decision', 'enabled', 'pr_no', 'sku', 'item_name', 'qty', 'supplier', 'total_cny', 'repo', 'title', 'city', 'days', 'amount', 'customer', 'category', 'priority', 'reason']) {
    const value = args[key]
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value)
      parts.push(`${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`)
    }
  }
  const title = args.spec?.title
  if (typeof title === 'string') parts.push(`title=${title.length > 60 ? `${title.slice(0, 60)}…` : title}`)
  if (!parts.length) return ''
  return zh ? `（${parts.join('，')}）` : ` (${parts.join(', ')})`
}

function truncatePreview(value: unknown, max = 160): string {
  const raw = typeof value === 'string' ? value : value !== undefined ? JSON.stringify(value) : ''
  const clean = raw.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

export function documentApproval(name: string, args: any): { effect: 'write'; zh: string; en: string; preview: string } | undefined {
  if (!['create_shared_document', 'update_shared_document', 'comment_shared_document'].includes(name)) return undefined
  const link = typeof args?.url === 'string' ? documentLink(args.url) : undefined
  const source = (args?.source && Object.hasOwn(documentNames, args.source) ? args.source : link?.source) as keyof typeof documentNames | undefined
  const vendorZh = source ? documentNames[source] : '云文档'
  const vendorEn = source === 'feishu-docs' ? 'Feishu Docs' : source === 'tencent-docs' ? 'Tencent Docs' : 'Cloud Docs'
  const details: string[] = []
  if (typeof args?.title === 'string' && args.title) details.push(`标题: ${args.title}`)
  if (typeof args?.url === 'string' && args.url) details.push(`链接: ${args.url}`)
  if (typeof args?.mode === 'string' && args.mode) details.push(`方式: ${args.mode}`)
  if (typeof args?.table === 'string' && args.table) details.push(`子表: ${args.table}`)
  if (typeof args?.range === 'string' && args.range) details.push(`范围: ${args.range}`)
  if (args?.content !== undefined) details.push(`内容预览: ${truncatePreview(args.content)}`)
  else if (args?.fields !== undefined) details.push(`字段预览: ${truncatePreview(args.fields)}`)
  else if (args?.values !== undefined) details.push(`数据预览: ${truncatePreview(args.values)}`)
  const actionZh = name === 'create_shared_document' ? `新建${vendorZh}` : name === 'update_shared_document' ? `更新${vendorZh}` : `在${vendorZh}添加批注`
  const actionEn = name === 'create_shared_document' ? `create ${vendorEn}` : name === 'update_shared_document' ? `update ${vendorEn}` : `comment on ${vendorEn}`
  return {
    effect: 'write',
    zh: actionZh,
    en: actionEn,
    preview: details.join('\n'),
  }
}

/**
 * 写操作和危险操作先让用户批准。只是第一道：危险操作的第二道在服务端（确认码），
 * 换一个不认这个钩子的客户端也不会误执行。
 */
export function registerApproval(ctx: DshContext, bridge: McpBridge): void {
  ctx.on('tools/pre-execute', async (exec: any, next: () => Promise<unknown>) => {
    const toolName = String(exec.name)
    const need = bridge.approval(toolName, exec.arguments) ?? documentApproval(toolName, exec.arguments)
    if (!need) return next()
    const preview = need.preview ? `\n${need.preview}` : ''
    return {
      kind: 'ask',
      reason: `dsh-neigong ${need.effect}: ${exec.name}`,
      displayReason: {
        en: `dsh-neigong: ${need.en}${describeArgs(exec.arguments, false)}${preview}`,
        zh: `dsh-neigong：${need.zh}${describeArgs(exec.arguments)}${preview}`,
      },
    }
  })
}
