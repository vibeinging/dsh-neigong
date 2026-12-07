import { useEffect, useMemo, useState } from 'react'
import {
  Button, IconAppsAddOutlineRegular, IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular, Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogApp } from '../skills.js'
import { entryAction, type StoreApp } from './app-store.js'
import css from './enterprise-apps-page.module.css'

interface Props {
  apps: readonly StoreApp[]
  loading: boolean
  failed: boolean
  refresh: () => void
  open: (entry: StoreApp) => Promise<string>
  runStarter: (entry: StoreApp, prompt: string) => Promise<string>
  setEnabled: (app: CatalogApp, enabled: boolean) => Promise<string>
  openMarket: () => void
}

const CONNECTION_LABELS: Record<string, string> = {
  'nocodb-erp': 'NocoDB 实时库',
  'gitea-rd': 'Gitea 1.22',
  'demo-travel': '差旅财务',
  'demo-itsm': 'ITSM 工单',
  'demo-crm': '企业 CRM',
}

const FEATURED_ORDER = [
  'nocodb-erp-workbench',
  'gitea-ops',
  'exec-governance-hub',
  'travel-expense',
  'it-service-desk',
  'customer-brief',
]

function appOrder(slug: string): number {
  const idx = FEATURED_ORDER.indexOf(slug)
  return idx >= 0 ? idx : 100
}

function isFlagship(app: CatalogApp): boolean {
  if (app.category === '真实开源系统' || app.category === '经营治理') return true
  if (app.workbench?.panes?.some(p => p.type === 'web')) return true
  return app.name === 'nocodb-erp-workbench' || app.name === 'gitea-ops' || app.name === 'exec-governance-hub'
}

function widgetCount(app: CatalogApp): number {
  let total = 0
  for (const pane of app.workbench?.panes ?? []) {
    total += pane.widgets?.length ?? 0
  }
  return total
}

function hasLiveWebPane(app: CatalogApp): boolean {
  return Boolean(app.workbench?.panes?.some(p => p.type === 'web'))
}

function connectionBadges(app: CatalogApp): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (slug?: string) => {
    if (!slug || slug === 'app' || seen.has(slug)) return
    seen.add(slug)
    out.push(CONNECTION_LABELS[slug] ?? slug)
  }
  for (const slug of app.connections ?? []) push(slug)
  for (const pane of app.workbench?.panes ?? []) {
    for (const w of pane.widgets ?? []) push(w.source?.connection)
  }
  return out.slice(0, 4)
}

function categoryLabel(raw?: string, flagship = false): string {
  if (!raw) return flagship ? '真实开源系统' : '高频效率'
  if (raw === '示例') return '高频效率'
  return raw
}

export function EnterpriseAppsPage({
  apps,
  loading,
  failed,
  refresh,
  open,
  runStarter,
  setEnabled,
  openMarket,
}: Props) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => { setNotice('') }, 4000)
    return () => { clearTimeout(timer) }
  }, [notice])

  const sorted = useMemo(() => {
    return [...apps].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      const diff = appOrder(a.app.name) - appOrder(b.app.name)
      if (diff !== 0) return diff
      return a.app.title.localeCompare(b.app.title, 'zh-CN')
    })
  }, [apps])

  const enabledCount = useMemo(() => sorted.filter(e => e.enabled).length, [sorted])
  const optionalDisabledCount = useMemo(() => sorted.filter(e => !e.enabled).length, [sorted])

  const categories = useMemo(() => {
    const map = new Map<string, number>()
    for (const entry of sorted) {
      if (!entry.enabled) continue
      const cat = categoryLabel(entry.app.category, isFlagship(entry.app))
      map.set(cat, (map.get(cat) ?? 0) + 1)
    }
    return [...map.entries()]
  }, [sorted])

  const activeCategory = category === 'all'
    || (category === 'optional' && optionalDisabledCount > 0)
    || categories.some(([cat]) => cat === category)
    ? category
    : 'all'

  useEffect(() => {
    if (category !== activeCategory) setCategory('all')
  }, [activeCategory, category])

  const filtered = useMemo(() => {
    const kw = query.trim().toLocaleLowerCase()
    return sorted.filter((entry) => {
      const cat = categoryLabel(entry.app.category, isFlagship(entry.app))
      if (activeCategory === 'optional') {
        if (entry.enabled) return false
      } else if (activeCategory !== 'all') {
        if (!entry.enabled || cat !== activeCategory) return false
      } else {
        if (!entry.enabled && !kw) return false
      }
      if (!kw) return true
      const hay = [
        entry.app.title,
        entry.app.name,
        entry.app.description,
        entry.app.category ?? '',
        ...(entry.app.highlights ?? []),
        ...(entry.app.starters ?? []),
        ...connectionBadges(entry.app),
      ].join(' ').toLocaleLowerCase()
      return hay.includes(kw)
    })
  }, [activeCategory, query, sorted])

  const flagshipList = useMemo(
    () => (activeCategory === 'all' && !query.trim() ? filtered.filter(e => isFlagship(e.app)) : []),
    [activeCategory, filtered, query],
  )
  const standardList = useMemo(
    () => (activeCategory === 'all' && !query.trim() ? filtered.filter(e => !isFlagship(e.app)) : filtered),
    [activeCategory, filtered, query],
  )

  const addBusy = (key: string) => setBusyKeys(prev => new Set(prev).add(key))
  const delBusy = (key: string) => setBusyKeys((prev) => {
    const next = new Set(prev)
    next.delete(key)
    return next
  })

  const handleOpen = async (entry: StoreApp) => {
    const key = `open:${entry.app.name}`
    addBusy(key)
    setNotice('')
    try {
      const msg = entry.enabled ? await open(entry) : await setEnabled(entry.app, true)
      if (msg) setNotice(msg)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '操作失败，请重试。')
    } finally {
      delBusy(key)
    }
  }

  const handleStarter = async (entry: StoreApp, prompt: string) => {
    const key = `starter:${entry.app.name}:${prompt}`
    addBusy(key)
    setNotice('')
    try {
      const msg = await runStarter(entry, prompt)
      if (msg) setNotice(msg)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '无法发起任务，请重试。')
    } finally {
      delBusy(key)
    }
  }

  const renderCard = (entry: StoreApp, featured: boolean) => {
    const { app, enabled } = entry
    const conns = connectionBadges(app)
    const widgets = widgetCount(app)
    const liveWeb = hasLiveWebPane(app)
    const opening = busyKeys.has(`open:${app.name}`)
    const starters = (app.starters ?? []).filter(s => s.trim()).slice(0, featured ? 2 : 1)
    const highlights = (app.highlights ?? []).filter(h => h.trim()).slice(0, featured ? 2 : 0)

    return <li key={app.name} className={`${css.card}${featured ? ` ${css.cardFlagship}` : ''}`}>
      <div className={css.cardTop}>
        <span className={css.iconBox} aria-hidden="true">
          {app.icon || <IconAppsAddOutlineRegular size={20} />}
        </span>
        <div className={css.cardHeadCopy}>
          <div className={css.cardTitleLine}>
            <h3 title={app.title}>{app.title}</h3>
          </div>
          <div className={css.chips}>
            {conns.map((label, idx) => (
              <span key={label} className={`${css.chip}${idx === 0 && featured ? ` ${css.chipLive}` : ''}`}>
                {label}
              </span>
            ))}
            {liveWeb && <span className={`${css.chip} ${css.chipWeb}`}>内嵌实时原库</span>}
          </div>
        </div>
      </div>

      {app.description && <p className={css.desc}>{app.description}</p>}

      {highlights.length > 0 && (
        <ul className={css.highlights}>
          {highlights.map((item) => (
            <li key={item}>
              <span className={css.highlightDot} aria-hidden="true" />
              <span>{item}</span>
            </li>
          ))}
        </ul>
      )}

      {enabled && starters.length > 0 && (
        <div className={css.starters}>
          {starters.map((prompt) => {
            const key = `starter:${app.name}:${prompt}`
            return <button
              key={prompt}
              type="button"
              className={css.starterBtn}
              disabled={busyKeys.has(key)}
              onClick={() => { void handleStarter(entry, prompt) }}
              title={prompt}
            >
              <IconSparkleRegular size={12} className={css.starterIcon} aria-hidden="true" />
              <span>{prompt}</span>
              <IconChevronRightOutlineRegular size={12} aria-hidden="true" />
            </button>
          })}
        </div>
      )}

      <div className={css.cardFoot}>
        <span className={css.footMeta}>
          {widgets > 0 ? `${widgets} 个实时组件` : app.delivery === 'auto' ? '企业已提供' : enabled ? '已启用' : '可自选启用'}
        </span>
        <div className={css.footActions}>
          <Button
            size="sm"
            variant={featured || !enabled ? 'primary' : 'outline'}
            disabled={opening}
            onClick={() => { void handleOpen(entry) }}
          >
            {opening ? '正在打开…' : enabled ? entryAction(entry) : '启用应用'}
          </Button>
        </div>
      </div>
    </li>
  }

  return <section className={css.page} data-ent-apps-hub aria-label="企业应用">
    <div className={css.content}>
      <header className={css.header}>
        <div className={css.headerCopy}>
          <div className={css.titleRow}>
            <h1>企业应用</h1>
            <span className={css.countBadge}>{enabledCount} 个已就绪</span>
          </div>
          <p className={css.subtitle}>
            已真实对接企业内部系统与 AI 实时工作台，选择任意场景即可一键开聊并同步唤起数据面板。
          </p>
        </div>
        <div className={css.headerActions}>
          <Button
            variant="outline"
            size="sm"
            onClick={openMarket}
          >
            应用商店与连接器
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={loading}
            aria-label="刷新应用目录"
            title="刷新应用目录"
            icon={<IconRefreshOutlineRegular size={15} aria-hidden="true" />}
            onClick={refresh}
          />
        </div>
      </header>

      <div className={css.toolbar}>
        <div className={css.tabs} role="group" aria-label="按分类筛选企业应用">
          <button type="button" className={css.tab} aria-pressed={activeCategory === 'all'} onClick={() => setCategory('all')}>
            全部已启用<span className={css.tabCount}>{enabledCount}</span>
          </button>
          {categories.map(([cat, count]) => (
            <button key={cat} type="button" className={css.tab} aria-pressed={activeCategory === cat} onClick={() => setCategory(cat)}>
              {cat}<span className={css.tabCount}>{count}</span>
            </button>
          ))}
          {optionalDisabledCount > 0 && (
            <button type="button" className={css.tab} aria-pressed={activeCategory === 'optional'} onClick={() => setCategory('optional')}>
              自选应用<span className={css.tabCount}>{optionalDisabledCount}</span>
            </button>
          )}
        </div>
        <Input
          type="search"
          className={css.search}
          placeholder="搜索应用、系统或场景…"
          aria-label="搜索企业应用"
          icon={<IconSearchOutlineRegular size={14} aria-hidden="true" />}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
      </div>

      {notice && <p role="status" className={css.notice}>{notice}</p>}
      {failed && (
        <div className={css.notice} role="alert">
          暂时无法刷新企业应用目录，请点击右上角刷新重试。
        </div>
      )}

      {flagshipList.length > 0 && (
        <div className={css.sectionBlock}>
          <div className={css.sectionHeader}>
            <h2 className={css.sectionTitle}>
              <span className={css.liveDot} aria-hidden="true" />
              核心业务样板间（直连真实企业系统）
            </h2>
          </div>
          <ul className={`${css.grid}${flagshipList.length >= 3 ? ` ${css.gridThree}` : ''}`}>
            {flagshipList.map(entry => renderCard(entry, true))}
          </ul>
        </div>
      )}

      {standardList.length > 0 && (
        <div className={css.sectionBlock}>
          {flagshipList.length > 0 && (
            <div className={css.sectionHeader}>
              <h2 className={css.sectionTitle}>日常办公与高频效率场景</h2>
            </div>
          )}
          <ul className={`${css.grid}${standardList.length >= 3 && flagshipList.length > 0 ? ` ${css.gridThree}` : ''}`}>
            {standardList.map(entry => renderCard(entry, false))}
          </ul>
        </div>
      )}

      {!loading && flagshipList.length === 0 && standardList.length === 0 && (
        <div className={css.emptyBox}>
          <IconAppsAddOutlineRegular size={24} aria-hidden="true" />
          <h3>{query ? '没有找到匹配的企业应用' : '暂无可用应用'}</h3>
          <p>{query ? '试试换个关键词，或切换回「全部已启用」查看。' : '管理员在企业控制台发布应用后会自动同步到这里。'}</p>
          {(query || activeCategory !== 'all') && (
            <Button variant="outline" size="sm" onClick={() => { setQuery(''); setCategory('all') }}>查看全部应用</Button>
          )}
        </div>
      )}
    </div>
  </section>
}
