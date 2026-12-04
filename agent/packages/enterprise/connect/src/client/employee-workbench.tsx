import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button, IconAppsAddOutlineRegular, IconArchiveOutlineRegular, IconCheckOutlineRegular,
  IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconDataOutlineRegular, IconEditOutlineRegular, IconFolderOpenOutlineRegular,
  IconPluginPinwheelOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSlidersTwoOutlineRegular, IconSparkleRegular, IconUserOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkbenchAction } from '../workbench.js'
import type { WidgetData, WidgetRequest } from '../workbench-host.js'
import { entryAction, type StoreApp } from './app-store.js'
import {
  appIconFallback, AppLiveWidgetBody, clearDashboardLayout, discoverAppWidgets,
  loadDashboardLayout, saveDashboardLayout, WidgetGalleryModal,
  type AppWidgetDescriptor, type DashboardSlot, type GalleryWidgetItem, type WidgetSize,
} from './dashboard-widgets.js'
import css from './employee-workbench.module.css'

type Item = { name: string; title: string }

interface Activity {
  installed: (Item & { version: string; has_update: boolean })[]
  picks: (Item & { description?: string; users: number })[]
  picks_scope: 'department' | 'company'
  contributions: (Item & { users: number })[]
}

export interface WorkbenchData {
  me: { owner: string }
  activity: Activity | null
  authored: { total: number; assets: { id: number; slug: string; title: string; users: number }[] } | null
}

export interface RecentSessionItem {
  id: string
  title: string
  workspace?: string
  updatedAt?: number
}

interface Props {
  owner?: string
  username?: string
  department?: string
  monthlyLimit?: number | null
  monthTokens?: number
  apps: StoreApp[]
  appsLoading: boolean
  appsFailed: boolean
  recentSessions?: readonly RecentSessionItem[]
  read: () => Promise<WorkbenchData>
  refreshApps: () => Promise<void>
  launch: (entry: StoreApp) => Promise<string>
  browse: () => void
  readWidgetData?: (request: WidgetRequest) => Promise<WidgetData>
  openSessionById?: (sessionId: string) => Promise<void>
  runAppAction?: (entry: StoreApp, action: WorkbenchAction) => Promise<string>
  runStarter?: (entry: StoreApp, prompt: string) => Promise<string>
  onLogout?: () => Promise<void>
  children?: ReactNode
}

const SIZES: readonly WidgetSize[] = ['sm', 'md', 'lg']
const SIZE_LABELS: Record<WidgetSize, string> = { sm: 'S', md: 'M', lg: 'L' }

function greetingByHour(): string {
  const hour = new Date().getHours()
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

function relativeTime(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  const diff = Math.max(0, Date.now() - timestamp)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  return new Date(timestamp).toLocaleDateString('zh-CN')
}

function formatCompactTokens(value?: number): string {
  if (value === undefined) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return value.toLocaleString()
}

function Rows({ items, empty }: {
  items: { key: string; title: string; detail?: string; icon?: ReactNode; action?: ReactNode; onClick?: () => void }[]
  empty: string
}) {
  if (!items.length) return <p className={css.empty}>{empty}</p>
  return <ul className={css.rows}>
    {items.map((row) => (
      <li key={row.key} className={row.onClick ? css.rowClickable : undefined} onClick={row.onClick}>
        {row.icon && <span aria-hidden="true" className={css.rowIcon}>{row.icon}</span>}
        <div className={css.rowCopy}>
          <strong>{row.title}</strong>
          {row.detail && <small>{row.detail}</small>}
        </div>
        {row.action}
      </li>
    ))}
  </ul>
}

function WidgetShell({
  id,
  size,
  title,
  sourceLabel,
  icon,
  headerAction,
  editing,
  canMoveLeft,
  canMoveRight,
  onResize,
  onMove,
  onRemove,
  children,
}: {
  id: string
  size: WidgetSize
  title: string
  sourceLabel?: string
  icon: ReactNode
  headerAction?: ReactNode
  editing: boolean
  canMoveLeft: boolean
  canMoveRight: boolean
  onResize: (next: WidgetSize) => void
  onMove: (delta: -1 | 1) => void
  onRemove: () => void
  children: ReactNode
}) {
  return <section
    className={`${css.widget}${editing ? ` ${css.widgetEditing}` : ''}`}
    data-widget-id={id}
    data-size={size}
    aria-label={title}
  >
    <header className={css.widgetHead}>
      <div className={css.widgetTitleWrap}>
        <span className={css.widgetIcon} aria-hidden="true">{icon}</span>
        <div className={css.widgetTitles}>
          <h2>{title}</h2>
          {sourceLabel && <span className={css.widgetSource}>{sourceLabel}</span>}
        </div>
      </div>
      {editing
        ? <div className={css.editBar}>
            <div className={css.sizePicker} role="group" aria-label={`调整 ${title} 尺寸`}>
              {SIZES.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={css.sizeBtn}
                  aria-pressed={size === s}
                  onClick={() => { onResize(s) }}
                >
                  {SIZE_LABELS[s]}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={css.iconCtrl}
              disabled={!canMoveLeft}
              aria-label={`前移 ${title}`}
              title="前移"
              onClick={() => { onMove(-1) }}
            >
              <IconChevronLeftOutlineRegular size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={css.iconCtrl}
              disabled={!canMoveRight}
              aria-label={`后移 ${title}`}
              title="后移"
              onClick={() => { onMove(1) }}
            >
              <IconChevronRightOutlineRegular size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`${css.iconCtrl} ${css.iconCtrlDanger}`}
              aria-label={`移除 ${title}`}
              title="移除小组件"
              onClick={onRemove}
            >
              <IconCloseOutlineRegular size={13} aria-hidden="true" />
            </button>
          </div>
        : headerAction && <div className={css.widgetAction}>{headerAction}</div>}
    </header>
    <div className={css.widgetBody}>{children}</div>
  </section>
}

export function EmployeeWorkbench({
  owner,
  username,
  department,
  monthTokens,
  monthlyLimit,
  apps,
  appsLoading,
  appsFailed,
  recentSessions = [],
  read,
  refreshApps,
  launch,
  browse,
  readWidgetData,
  openSessionById,
  runAppAction,
  runStarter,
  onLogout,
  children,
}: Props) {
  const [data, setData] = useState<WorkbenchData>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [openingKey, setOpeningKey] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const [notice, setNotice] = useState('')
  const [editing, setEditing] = useState(false)
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [customSlots, setCustomSlots] = useState<DashboardSlot[] | undefined>(() => loadDashboardLayout(owner ?? ''))

  useEffect(() => {
    setCustomSlots(loadDashboardLayout(owner ?? ''))
    setEditing(false)
    setGalleryOpen(false)
  }, [owner])

  useEffect(() => {
    let active = true
    if (owner) {
      setError(false)
      void read().then((result) => {
        if (result.me.owner !== owner) throw new Error('企业账号已切换')
        if (active) setData(result)
      }).catch(() => {
        if (active) {
          setError(true)
          setData(undefined)
        }
      })
    }
    return () => { active = false }
  }, [owner, read, attempt])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => { setNotice('') }, 4000)
    return () => { clearTimeout(timer) }
  }, [notice])

  async function openApp(entry: StoreApp) {
    setOpeningKey(entry.app.name)
    setNotice('')
    try {
      setNotice(await launch(entry))
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '无法打开应用，请重试。')
    } finally {
      setOpeningKey('')
    }
  }

  async function triggerStarter(entry: StoreApp, prompt: string) {
    setOpeningKey(`starter:${entry.app.name}:${prompt}`)
    setNotice('')
    try {
      setNotice(runStarter ? await runStarter(entry, prompt) : await launch(entry))
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '无法发起任务，请重试。')
    } finally {
      setOpeningKey('')
    }
  }

  async function triggerAction(entry: StoreApp, action: WorkbenchAction) {
    setOpeningKey(`action:${entry.app.name}:${action.label}`)
    setNotice('')
    try {
      setNotice(runAppAction ? await runAppAction(entry, action) : await launch(entry))
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '无法执行操作，请重试。')
    } finally {
      setOpeningKey('')
    }
  }

  const activity = data?.activity
  const authored = data?.authored
  const missing = !data && !error ? '正在读取…' : '暂时无法读取，请刷新重试。'
  const picks = activity?.picks.map(p => ({
    key: p.name,
    title: p.title || p.name,
    detail: [p.description, `${p.users} 位同事在用`].filter(Boolean).join(' · '),
  })) ?? []

  const appWidgets = useMemo(() => discoverAppWidgets(apps), [apps])
  const appWidgetMap = useMemo(() => new Map<string, AppWidgetDescriptor>(appWidgets.map(w => [w.id, w])), [appWidgets])

  const starters = useMemo(() => {
    const out: { key: string; entry: StoreApp; text: string }[] = []
    for (const entry of apps) {
      for (const text of entry.app.starters ?? []) {
        if (text.trim()) out.push({ key: `${entry.app.name}:${text}`, entry, text })
        if (out.length >= 6) return out
      }
    }
    return out
  }, [apps])

  const defaultSlots = useMemo<DashboardSlot[]>(() => {
    const slots: DashboardSlot[] = []
    // 1. Server home-pinned live app widgets come first like iPhone top widgets!
    for (const w of appWidgets) {
      if (w.pinnedByDefault) slots.push({ id: w.id, size: w.defaultSize })
    }
    // 2. Core launcher & quota overview
    slots.push({ id: 'sys:apps', size: 'md' })
    slots.push({ id: 'sys:quota', size: 'md' })
    // 3. Recent sessions & quick starters when populated
    if (recentSessions.length > 0) slots.push({ id: 'sys:sessions', size: 'md' })
    if (starters.length > 0) slots.push({ id: 'sys:starters', size: 'md' })
    // 4. Department / company discovery & optional personal contributions (zero dead empty cards except department fallback)
    slots.push({ id: 'sys:team', size: 'md' })
    if (activity?.picks_scope === 'company' && picks.length > 0) slots.push({ id: 'sys:company', size: 'md' })
    if ((authored?.assets.length ?? 0) > 0) slots.push({ id: 'sys:built', size: 'md' })
    if ((activity?.installed.length ?? 0) > 0) slots.push({ id: 'sys:plugins', size: 'md' })
    if ((activity?.contributions.length ?? 0) > 0) slots.push({ id: 'sys:shares', size: 'md' })
    return slots
  }, [activity?.contributions.length, activity?.installed.length, activity?.picks_scope, appWidgets, authored?.assets.length, picks.length, recentSessions.length, starters.length])

  const activeSlots = useMemo(() => {
    const source = customSlots ?? defaultSlots
    return source.filter((slot) => slot.id.startsWith('sys:') || appWidgetMap.has(slot.id))
  }, [appWidgetMap, customSlots, defaultSlots])

  const pinnedIds = useMemo(() => new Set(activeSlots.map(slot => slot.id)), [activeSlots])
  const unpinnedAppWidgetCount = useMemo(
    () => appWidgets.filter(w => !pinnedIds.has(w.id)).length,
    [appWidgets, pinnedIds],
  )

  const commitSlots = (next: DashboardSlot[]) => {
    setCustomSlots(next)
    if (owner) saveDashboardLayout(owner, next)
  }

  const resizeSlot = (id: string, size: WidgetSize) => {
    commitSlots(activeSlots.map(slot => (slot.id === id ? { ...slot, size } : slot)))
  }

  const moveSlot = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= activeSlots.length) return
    const next = [...activeSlots]
    const current = next[index]!
    next[index] = next[target]!
    next[target] = current
    commitSlots(next)
  }

  const removeSlot = (id: string) => {
    commitSlots(activeSlots.filter(slot => slot.id !== id))
  }

  const toggleGalleryItem = (item: GalleryWidgetItem) => {
    if (pinnedIds.has(item.id)) {
      removeSlot(item.id)
    } else {
      commitSlots([...activeSlots, { id: item.id, size: item.defaultSize }])
    }
  }

  const resetLayout = () => {
    if (owner) clearDashboardLayout(owner)
    setCustomSlots(undefined)
  }

  const galleryItems = useMemo<GalleryWidgetItem[]>(() => {
    const sys: GalleryWidgetItem[] = [
      {
        id: 'sys:apps',
        title: '我的应用',
        description: '快速启动已启用的企业微应用与专家助手。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '启动器',
        defaultSize: 'md',
        icon: <IconAppsAddOutlineRegular size={16} />,
      },
      {
        id: 'sys:quota',
        title: '用量与能力概况',
        description: '查看本月 Token 消耗进度、已启用应用与插件数量。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '指标',
        defaultSize: 'md',
        icon: <IconDataOutlineRegular size={16} />,
      },
      {
        id: 'sys:sessions',
        title: '最近会话',
        description: '一键回到最近处理中的本地对话任务。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '工作流',
        defaultSize: 'md',
        icon: <IconFolderOpenOutlineRegular size={16} />,
      },
      {
        id: 'sys:starters',
        title: '快捷任务',
        description: '汇总已启用应用的常用示例问题，点一下直接开聊。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '快捷启动',
        defaultSize: 'md',
        icon: <IconSparkleRegular size={16} />,
      },
      {
        id: 'sys:team',
        title: '我部门的应用',
        description: '看看同部门同事最常使用的企业应用。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '发现',
        defaultSize: 'md',
        icon: <IconUsersOutlineRegular size={16} />,
      },
      {
        id: 'sys:company',
        title: '全公司在用',
        description: '展示全公司范围内的热门企业应用推荐。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '发现',
        defaultSize: 'md',
        icon: <IconUsersOutlineRegular size={16} />,
      },
      {
        id: 'sys:built',
        title: '我创建的应用',
        description: '查看我发布到能力中心的微应用与使用人数。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '创作',
        defaultSize: 'md',
        icon: <IconEditOutlineRegular size={16} />,
      },
      {
        id: 'sys:plugins',
        title: '我安装的插件',
        description: '跟踪已安装插件的版本及可用更新提醒。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '列表',
        defaultSize: 'md',
        icon: <IconPluginPinwheelOutlineRegular size={16} />,
      },
      {
        id: 'sys:shares',
        title: '我分享的插件',
        description: '查看我贡献给团队的插件采纳情况。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '列表',
        defaultSize: 'md',
        icon: <IconArchiveOutlineRegular size={16} />,
      },
    ]

    const fromApps: GalleryWidgetItem[] = appWidgets.map((w) => ({
      id: w.id,
      title: w.title,
      description: `${w.appTitle} · ${w.paneTitle} 提供的实时${w.kindLabel}小组件。`,
      groupKey: `app:${w.appEntry.app.name}`,
      groupLabel: w.appTitle,
      kindLabel: w.kindLabel,
      defaultSize: w.defaultSize,
      icon: appIconFallback(w.appEntry.app),
    }))

    return [...fromApps, ...sys]
  }, [appWidgets])

  const quotaPct = monthlyLimit && monthlyLimit > 0 && monthTokens !== undefined
    ? Math.min(100, Math.round((monthTokens / monthlyLimit) * 100))
    : undefined

  const renderSlot = (slot: DashboardSlot, index: number) => {
    const commonShell = {
      id: slot.id,
      size: slot.size,
      editing,
      canMoveLeft: index > 0,
      canMoveRight: index < activeSlots.length - 1,
      onResize: (next: WidgetSize) => { resizeSlot(slot.id, next) },
      onMove: (delta: -1 | 1) => { moveSlot(index, delta) },
      onRemove: () => { removeSlot(slot.id) },
    }

    const liveWidget = appWidgetMap.get(slot.id)
    if (liveWidget) {
      return <WidgetShell
        key={slot.id}
        {...commonShell}
        title={liveWidget.title}
        sourceLabel={liveWidget.appTitle}
        icon={appIconFallback(liveWidget.appEntry.app)}
        headerAction={<Button
          variant="ghost"
          size="sm"
          className={css.widgetLink}
          onClick={() => { void openApp(liveWidget.appEntry) }}
        >
          打开应用<IconChevronRightOutlineRegular size={13} aria-hidden="true" />
        </Button>}
      >
        <AppLiveWidgetBody
          descriptor={liveWidget}
          revision={attempt}
          readWidgetData={readWidgetData}
          onOpenApp={(entry) => { void openApp(entry) }}
          onRunAction={(entry, act) => { void triggerAction(entry, act) }}
        />
      </WidgetShell>
    }

    switch (slot.id) {
      case 'sys:apps':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="我的应用"
          sourceLabel={appsFailed || appsLoading ? undefined : `${apps.length} 个已启用`}
          icon={<IconAppsAddOutlineRegular size={16} />}
          headerAction={<Button variant="ghost" size="sm" className={css.widgetLink} onClick={browse}>
            应用商店<IconChevronRightOutlineRegular size={13} aria-hidden="true" />
          </Button>}
        >
          {apps.length > 0
            ? <ul className={css.appGrid}>
                {apps.map((entry) => {
                  const busy = openingKey === entry.app.name
                  return <li key={entry.app.name} className={css.appTile}>
                    <span className={css.appTileIcon} aria-hidden="true">{appIconFallback(entry.app)}</span>
                    <div className={css.appTileCopy}>
                      <strong>{entry.app.title}</strong>
                      {entry.app.description && <small>{entry.app.description}</small>}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => { void openApp(entry) }}
                    >
                      {busy ? '打开中…' : entryAction(entry)}
                    </Button>
                  </li>
                })}
              </ul>
            : <p className={css.empty}>
                {appsFailed ? '应用目录读取失败，请刷新重试。' : appsLoading ? '正在读取…' : '还没有启用应用，去应用商店挑几个吧。'}
              </p>}
        </WidgetShell>

      case 'sys:quota':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="用量与能力概况"
          icon={<IconDataOutlineRegular size={16} />}
        >
          <div className={css.quotaWrap}>
            <div className={css.quotaTop}>
              <div>
                <span className={css.quotaLabel}>本月 Token 用量</span>
                <div className={css.quotaNum}>{formatCompactTokens(monthTokens)}</div>
              </div>
              <span className={css.quotaMeta}>
                {monthlyLimit === null
                  ? '额度不限'
                  : monthlyLimit === undefined
                    ? '—'
                    : quotaPct !== undefined
                      ? `已用 ${quotaPct}% · 上限 ${formatCompactTokens(monthlyLimit)}`
                      : `上限 ${formatCompactTokens(monthlyLimit)}`}
              </span>
            </div>
            {quotaPct !== undefined && <div className={css.progressTrack} role="progressbar" aria-valuenow={quotaPct} aria-valuemin={0} aria-valuemax={100}>
              <div className={css.progressFill} data-warn={quotaPct >= 85 ? 'true' : undefined} style={{ width: `${Math.max(quotaPct, 3)}%` }} />
            </div>}
            <div className={css.statChips}>
              <button type="button" className={css.statChip} onClick={browse}>
                <span>已启用应用</span>
                <strong>{appsFailed || appsLoading ? '—' : apps.length}</strong>
              </button>
              <button type="button" className={css.statChip} onClick={() => { setGalleryOpen(true) }}>
                <span>可用小组件</span>
                <strong>{appWidgets.length}</strong>
              </button>
              <div className={css.statChip}>
                <span>已安装插件</span>
                <strong>{activity?.installed.length ?? '—'}</strong>
              </div>
            </div>
          </div>
        </WidgetShell>

      case 'sys:sessions':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="最近会话"
          icon={<IconFolderOpenOutlineRegular size={16} />}
        >
          <Rows
            items={recentSessions.slice(0, 5).map((item) => ({
              key: item.id,
              title: item.title || '未命名会话',
              detail: [item.workspace, relativeTime(item.updatedAt)].filter(Boolean).join(' · '),
              onClick: openSessionById ? () => { void openSessionById(item.id) } : undefined,
              action: openSessionById
                ? <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); void openSessionById(item.id) }}>继续</Button>
                : undefined,
            }))}
            empty="还没有最近会话，在左侧新建一个对话开始吧。"
          />
        </WidgetShell>

      case 'sys:starters':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="快捷任务"
          icon={<IconSparkleRegular size={16} />}
        >
          {starters.length > 0
            ? <div className={css.starterChips}>
                {starters.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={css.starterChip}
                    disabled={openingKey === `starter:${item.entry.app.name}:${item.text}`}
                    onClick={() => { void triggerStarter(item.entry, item.text) }}
                  >
                    <span className={css.starterApp}>{item.entry.app.title}</span>
                    <span className={css.starterText}>{item.text}</span>
                    <IconChevronRightOutlineRegular size={13} aria-hidden="true" />
                  </button>
                ))}
              </div>
            : <p className={css.empty}>启用带有快捷示例的企业应用后，会在这里一键唤起。</p>}
        </WidgetShell>

      case 'sys:team':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="我部门的应用"
          icon={<IconUsersOutlineRegular size={16} />}
          headerAction={<Button variant="ghost" size="sm" className={css.widgetLink} onClick={browse}>
            全部<IconChevronRightOutlineRegular size={13} aria-hidden="true" />
          </Button>}
        >
          <Rows
            items={activity?.picks_scope === 'department' ? picks : []}
            empty={!activity ? missing : department ? '暂无本部门同事在用的应用推荐。' : '当前账号尚未设置部门。'}
          />
        </WidgetShell>

      case 'sys:company':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="全公司在用"
          icon={<IconUsersOutlineRegular size={16} />}
        >
          <Rows items={activity?.picks_scope === 'company' ? picks : []} empty={!activity ? missing : '暂无全公司推荐。'} />
        </WidgetShell>

      case 'sys:built':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="我创建的应用"
          icon={<IconEditOutlineRegular size={16} />}
        >
          <Rows
            items={(authored?.assets ?? []).map(a => ({ key: String(a.id), title: a.title || a.slug, detail: `${a.users} 人使用` }))}
            empty={authored ? '还没有创建应用。' : missing}
          />
        </WidgetShell>

      case 'sys:plugins':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="我安装的插件"
          icon={<IconPluginPinwheelOutlineRegular size={16} />}
        >
          <Rows
            items={(activity?.installed ?? []).map(p => ({
              key: p.name,
              title: p.title || p.name,
              detail: `v${p.version}${p.has_update ? ' · 有更新' : ''}`,
            }))}
            empty={activity ? '还没有安装记录。' : missing}
          />
        </WidgetShell>

      case 'sys:shares':
        return <WidgetShell
          key={slot.id}
          {...commonShell}
          title="我分享的插件"
          icon={<IconArchiveOutlineRegular size={16} />}
        >
          <Rows
            items={(activity?.contributions ?? []).map(p => ({ key: p.name, title: p.title || p.name, detail: `${p.users} 位同事在用` }))}
            empty={activity ? '还没有分享记录。' : missing}
          />
        </WidgetShell>

      default:
        return null
    }
  }

  return <section className={css.page} data-ent-workbench aria-label="我的工作台">
    <div className={css.content}>
      <header className={css.topbar}>
        <div className={css.greeting}>
          <h1>{username ? `${greetingByHour()}，${username}` : '我的工作台'}</h1>
          <p className={css.identity}>
            {username && <><IconUserOutlineRegular size={14} aria-hidden="true" /><span>{username}</span></>}
            {department && <><span aria-hidden="true">·</span><span>{department}</span></>}
            {!username && <span>企业智能后台小组件仪表盘</span>}
          </p>
        </div>
        <div className={css.topActions}>
          <Button
            variant="outline"
            size="sm"
            icon={<IconPlusOutlineRegular size={14} aria-hidden="true" />}
            onClick={() => { setGalleryOpen(true) }}
          >
            添加小组件{unpinnedAppWidgetCount > 0 ? ` (${unpinnedAppWidgetCount})` : ''}
          </Button>
          <Button
            variant={editing ? 'primary' : 'outline'}
            size="sm"
            icon={editing ? <IconCheckOutlineRegular size={14} aria-hidden="true" /> : <IconSlidersTwoOutlineRegular size={14} aria-hidden="true" />}
            onClick={() => { setEditing(value => !value) }}
          >
            {editing ? '完成布局' : '编辑布局'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={css.iconOnly}
            aria-label="刷新"
            title="刷新全部小组件"
            onClick={() => { setAttempt(n => n + 1); void refreshApps() }}
            icon={<IconRefreshOutlineRegular size={15} aria-hidden="true" />}
          />
          {onLogout && <Button
            variant="ghost"
            size="sm"
            disabled={loggingOut}
            onClick={() => {
              setLoggingOut(true)
              setNotice('')
              void onLogout().catch((e) => {
                setNotice(e instanceof Error ? e.message : '退出登录失败，请重试。')
              }).finally(() => { setLoggingOut(false) })
            }}
          >
            {loggingOut ? '正在退出…' : '退出登录'}
          </Button>}
        </div>
      </header>

      {editing && <div className={css.editBanner} role="status">
        <span>正在编辑工作台布局：可切换小组件尺寸（S / M / L）、左右排序或移除不需要的卡片。</span>
        <div className={css.editBannerActions}>
          <Button variant="ghost" size="sm" onClick={resetLayout}>恢复默认</Button>
          <Button variant="primary" size="sm" onClick={() => { setEditing(false) }}>完成</Button>
        </div>
      </div>}

      {notice && <p className={css.noticeBanner} role="status">{notice}</p>}

      {activeSlots.length === 0
        ? <div className={css.emptyDashboard}>
            <IconSparkleRegular size={24} aria-hidden="true" />
            <h2>工作台目前为空</h2>
            <p>打开小组件库，把常用企业应用卡片、实时指标、表格或最近会话钉到这里。</p>
            <div className={css.emptyActions}>
              <Button variant="primary" size="sm" onClick={() => { setGalleryOpen(true) }}>添加小组件</Button>
              <Button variant="outline" size="sm" onClick={resetLayout}>恢复默认布局</Button>
            </div>
          </div>
        : <div className={css.bento}>
            {activeSlots.map((slot, index) => renderSlot(slot, index))}
          </div>}
    </div>

    <WidgetGalleryModal
      open={galleryOpen}
      onClose={() => { setGalleryOpen(false) }}
      items={galleryItems}
      pinnedIds={pinnedIds}
      onToggle={toggleGalleryItem}
      onResetDefault={resetLayout}
    />
    {children}
  </section>
}
