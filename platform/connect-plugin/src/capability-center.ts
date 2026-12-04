import { createElement as h, useEffect, useState } from 'react'
import type { capabilityActions } from './capability-actions.js'
import type { CatalogExpert, CatalogLibrarySkill, readConnections } from './capabilities.js'

type Connection = Awaited<ReturnType<typeof readConnections>>[number]
type Category = 'apps' | 'experts' | 'skills' | 'connections'
const tabs: { id: Category; label: string }[] = [
  { id: 'apps', label: '应用' }, { id: 'experts', label: '专家' },
  { id: 'skills', label: '技能' }, { id: 'connections', label: '连接器' },
]
const status: Record<Connection['state'], string> = {
  ready: '企业已提供', authorized: '已授权', authorize: '待授权', disabled: '未启用',
  request: '待申请', pending: '审批中', 'no-tools': '暂无可用工具',
}
const buttonStyle = {
  padding: '6px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-2)', color: 'inherit', cursor: 'pointer', font: 'inherit',
}
const column = { width: 'min(calc(100% - 40px), 960px)', margin: '0 auto' }

export function CapabilityCenter({ actions, account, children, openWeb }: {
  actions: ReturnType<typeof capabilityActions>; account: string; children?: any; openWeb: (path: string) => Promise<unknown>
}) {
  const [tab, setTab] = useState<Category>('apps')
  const [query, setQuery] = useState('')
  const [catalog, setCatalog] = useState<{ experts: CatalogExpert[]; skills: CatalogLibrarySkill[] } | null>(null)
  const [connections, setConnections] = useState<Connection[]>([])
  const [expert, setExpert] = useState<CatalogExpert | null>(null)
  const [request, setRequest] = useState<Connection | null>(null)
  const [reason, setReason] = useState('')
  const [revision, refresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const reload = () => refresh(value => value + 1)
  useEffect(() => {
    if (!account || tab === 'apps') return
    let live = true
    setLoading(true)
    const work = tab === 'connections'
      ? actions.connections().then(value => { if (live) setConnections(value) })
      : actions.catalog().then(value => { if (live) setCatalog(value) })
    void work.catch(() => { if (live) setMessage('暂时无法读取，请刷新后重试') })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [tab, account, revision])
  useEffect(() => {
    if (!account || tab !== 'connections') return
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [tab, account])

  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    setBusy(true)
    setMessage('')
    try { await action(); after?.() }
    catch (error) { setMessage(error instanceof Error ? error.message : '操作失败，请重试') }
    finally { setBusy(false) }
  }
  const button = (text: string, action: () => void, disabled = busy) =>
    h('button', { type: 'button', style: buttonStyle, onClick: action, disabled }, text)
  const row = (title: string, description: string, controls: any[], state?: string) => h('li', {
    key: title, style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, padding: '12px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)' },
  }, h('div', { style: { flex: '1 1 220px' } }, h('strong', null, title),
    h('p', { style: { margin: '4px 0 0', color: 'var(--dsw-alias-label-secondary)' } }, description),
    state && h('small', null, state)), ...controls)
  const includes = (item: { title: string; description: string }) =>
    `${item.title} ${item.description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  const rows = tab === 'experts'
    ? (catalog?.experts ?? []).filter(includes).map(item => row(item.title, item.description, [button('查看详情', () => setExpert(item))], item.enabled ? undefined : '未启用'))
    : tab === 'skills'
      ? (catalog?.skills ?? []).filter(includes).map(item => row(item.title, item.description, [
        item.enabled && button('在会话中使用', () => void run(() => actions.useSkill(item.name))),
        item.delivery === 'optional' && button(item.enabled ? '停用' : '启用', () => void run(() => actions.setSkill(item.name, !item.enabled), reload)),
      ], item.delivery === 'auto' ? '企业已提供' : item.enabled ? '已启用' : '可启用'))
      : connections.filter(includes).map(item => row(item.title, item.description, [
        item.state === 'request' && button('申请权限', () => { setReason(''); setRequest(item) }),
        item.detail_url && button(item.state === 'authorize' ? '连接' : item.state === 'disabled' ? '前往启用' : '查看详情', () => void run(() => openWeb(item.detail_url!))),
      ], status[item.state]))

  return h('section', { 'data-ent-capability-center': '', style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    h('header', { style: { ...column, padding: '24px 0 12px' } }, h('h1', { style: { margin: '0 0 14px', fontSize: 22 } }, '能力中心'),
      h('nav', { 'aria-label': '能力分类', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        ...tabs.map(item => h('button', { key: item.id, type: 'button', 'aria-pressed': tab === item.id,
          style: { ...buttonStyle, fontWeight: tab === item.id ? 600 : 400 },
          onClick: () => { setTab(item.id); setMessage(''); setQuery(''); setExpert(null); setRequest(null) } }, item.label)))),
    h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto' } },
      tab === 'apps' ? children : !account ? h('p', { style: column }, '登录企业账号后可浏览能力。')
        : h('div', { style: { ...column, padding: '14px 0' } },
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', { type: 'search', 'aria-label': '搜索当前分类', placeholder: '搜索当前分类', value: query, style: buttonStyle,
              onChange: (event: { target: { value: string } }) => setQuery(event.target.value) }),
            button('刷新', reload, busy || loading)),
          message && h('p', { role: 'status' }, message),
          loading && h('p', { role: 'status' }, '正在读取…'),
          expert && h('section', { style: { padding: '14px 0' } }, h('h2', null, expert.title), h('p', null, expert.description),
            expert.enabled ? button('使用专家', () => void run(() => actions.openExpert(expert)))
              : button('启用专家', () => void run(() => actions.enableExpert(expert.name), () => { setExpert(null); reload() })),
            ...expert.starters.map(text => button(text, () => void run(() => actions.openExpert(expert, text)), !expert.enabled || busy)),
            button('收起', () => setExpert(null))),
          request && h('section', null, h('h2', null, `申请使用 ${request.title}`),
            h('textarea', { 'aria-label': '申请用途', placeholder: '申请用途', value: reason, maxLength: 500, style: buttonStyle,
              onChange: (event: { target: { value: string } }) => setReason(event.target.value) }),
            button('提交申请', () => void run(() => actions.request(request.slug, reason), () => { setRequest(null); reload(); setMessage('申请已提交') }), busy || !reason.trim()),
            button('取消', () => setRequest(null))),
          !loading && !rows.length && h('p', null, query ? '没有匹配的能力。' : '暂时没有可用的能力。'),
          h('ul', { style: { listStyle: 'none', padding: 0 } }, ...rows))))
}
