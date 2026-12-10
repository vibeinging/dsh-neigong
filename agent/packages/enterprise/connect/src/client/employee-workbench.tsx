import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react'
import {
  Button, IconAppsAddOutlineRegular, IconArchiveOutlineRegular, IconCheckOutlineRegular,
  IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconDataOutlineRegular, IconDragHandleOutlineRegular, IconEditOutlineRegular, IconFolderOpenOutlineRegular,
  IconPluginPinwheelOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSlidersTwoOutlineRegular, IconSparkleRegular, IconUserOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserNotificationView } from '../overview.js'
import type { WorkbenchAction } from '../workbench.js'
import type { WidgetData, WidgetRequest } from '../workbench-host.js'
import { entryAction, type StoreApp } from './app-store.js'
import {
  clampCols, clampHeight, colsToSize, computeResizedCols, findDropTargetIndex,
  GRID_COLS, reorderSlots, resolveSlotCols, type LastSwap, type WidgetRect,
} from './dashboard-layout.js'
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
  monthlyCostLimitFen?: number | null
  monthCostFen?: number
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
  onOpenTeamPermissions?: (tab?: 'members' | 'requests') => void
  pendingApprovals?: number
  notifications?: readonly UserNotificationView[]
  onDismissNotification?: (ids: number[]) => Promise<void> | void
  onOpenFeatureRequest?: () => void
  onLogout?: () => Promise<void>
  children?: ReactNode
}

type WidgetStyle = CSSProperties & { '--wb-cols'?: string }
type ResizeEdge = 'right' | 'bottom' | 'corner'

interface MoveOverlayState {
  id: string
  title: string
  sourceLabel?: string
  icon: ReactNode
  cols: number
  width: number
  height: number
  left: number
  top: number
}

const APP_SHOWROOM_ORDER = [
  'nocodb-erp-workbench',
  'gitea-ops',
  'exec-governance-hub',
  'travel-expense',
  'it-service-desk',
  'customer-brief',
]

const CONN_TAG_LABELS: Record<string, string> = {
  'nocodb-erp': 'NocoDB',
  'gitea-rd': 'Gitea 1.22',
  'demo-travel': '差旅财务',
  'demo-itsm': 'ITSM',
  'demo-crm': 'CRM',
}

function formatYuan(fen?: number): string {
  const n = typeof fen === 'number' && Number.isFinite(fen) ? fen / 100 : 0
  return `¥${n.toFixed(2)}`
}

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
  cols,
  height,
  title,
  sourceLabel,
  icon,
  headerAction,
  compactAction,
  editing,
  isDragging,
  isResizing,
  onStartMove,
  onStartResize,
  onResetHeight,
  onKeyMove,
  onKeyResize,
  onRemove,
  children,
}: {
  id: string
  size: WidgetSize
  cols: number
  height?: number
  title: string
  sourceLabel?: string
  icon: ReactNode
  headerAction?: ReactNode
  compactAction?: ReactNode
  editing: boolean
  isDragging?: boolean
  isResizing?: boolean
  onStartMove?: (event: ReactPointerEvent<HTMLElement>) => void
  onStartResize?: (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => void
  onResetHeight?: () => void
  onKeyMove?: (delta: -1 | 1) => void
  onKeyResize?: (deltaCols: number, deltaHeight: number, resetHeight?: boolean) => void
  onRemove: () => void
  children: ReactNode
}) {
  const compact = size === 'sm'
  const widgetStyle: WidgetStyle = {
    '--wb-cols': String(cols),
    ...(height !== undefined ? { height: `${height}px` } : {}),
  }

  return <section
    className={`${css.widget}${editing ? ` ${css.widgetEditing}` : ''}${compact ? ` ${css.widgetCompact}` : ''}`}
    data-widget-id={id}
    data-size={size}
    data-cols={cols}
    data-custom-height={height !== undefined ? 'true' : undefined}
    data-dragging={isDragging ? 'true' : undefined}
    data-resizing={isResizing ? 'true' : undefined}
    style={widgetStyle}
    aria-label={title}
    tabIndex={editing ? 0 : undefined}
    aria-roledescription={editing ? '可拖动小组件' : undefined}
    onPointerDown={editing ? onStartMove : undefined}
    onKeyDown={editing ? (event) => {
      if (event.currentTarget !== event.target) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        onKeyMove?.(-1)
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault()
        onKeyMove?.(1)
      }
    } : undefined}
  >
    {editing && (
      <button
        type="button"
        className={css.removeBadge}
        data-no-drag="true"
        aria-label={`移除 ${title}`}
        title="移除小组件"
        onPointerDown={(event) => { event.stopPropagation() }}
        onClick={(event) => { event.stopPropagation(); onRemove() }}
      >
        <IconCloseOutlineRegular size={11} aria-hidden="true" />
      </button>
    )}
    <header className={css.widgetHead}>
      <div className={css.widgetTitleWrap}>
        {editing && (
          <span className={css.dragGrip} aria-hidden="true">
            <IconDragHandleOutlineRegular size={14} />
          </span>
        )}
        <span className={css.widgetIcon} aria-hidden="true">{icon}</span>
        <div className={css.widgetTitles}>
          <h2 title={title}>{title}</h2>
          {!compact && sourceLabel && <span className={css.widgetSource}>{sourceLabel}</span>}
        </div>
      </div>
      {!editing && (
        compact
          ? (compactAction && <div className={css.widgetAction}>{compactAction}</div>)
          : (headerAction && <div className={css.widgetAction}>{headerAction}</div>)
      )}
    </header>
    <div className={css.widgetBody}>{children}</div>
    {compact && sourceLabel && <footer className={css.widgetFoot}><span>{sourceLabel}</span></footer>}
    {editing && (
      <>
        <div
          className={`${css.resizeHandle} ${css.resizeHandleRight}`}
          data-no-drag="true"
          data-resize-handle="right"
          aria-hidden="true"
          onPointerDown={(event) => { event.stopPropagation(); onStartResize?.('right', event) }}
        >
          <span className={css.resizePillV} />
        </div>
        <div
          className={`${css.resizeHandle} ${css.resizeHandleBottom}`}
          data-no-drag="true"
          data-resize-handle="bottom"
          aria-hidden="true"
          onPointerDown={(event) => { event.stopPropagation(); onStartResize?.('bottom', event) }}
          onDoubleClick={(event) => { event.stopPropagation(); onResetHeight?.() }}
        >
          <span className={css.resizePillH} />
        </div>
        <div
          className={`${css.resizeHandle} ${css.resizeHandleCorner}`}
          role="separator"
          tabIndex={0}
          data-no-drag="true"
          data-resize-handle="corner"
          aria-label={`拖动调整 ${title} 大小`}
          title="拖动调整大小（双击恢复自动高度）"
          onPointerDown={(event) => { event.stopPropagation(); onStartResize?.('corner', event) }}
          onDoubleClick={(event) => { event.stopPropagation(); onResetHeight?.() }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') { event.preventDefault(); onKeyResize?.(1, 0) }
            else if (event.key === 'ArrowLeft') { event.preventDefault(); onKeyResize?.(-1, 0) }
            else if (event.key === 'ArrowDown') { event.preventDefault(); onKeyResize?.(0, 32) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); onKeyResize?.(0, -32) }
            else if (event.key === '0' || event.key === 'Enter') { event.preventDefault(); onKeyResize?.(0, 0, true) }
          }}
        >
          <svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
            <path d="M5 15 A10 10 0 0 0 15 5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </div>
        {isResizing && (
          <span className={css.resizeBadge} aria-live="polite">
            {cols}/{GRID_COLS} 列{height !== undefined ? ` · ${height}px` : ''}
          </span>
        )}
      </>
    )}
  </section>
}

export function EmployeeWorkbench({
  owner,
  username,
  department,
  monthTokens,
  monthlyLimit,
  monthlyCostLimitFen,
  monthCostFen,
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
  onOpenTeamPermissions,
  pendingApprovals = 0,
  notifications = [],
  onDismissNotification,
  onOpenFeatureRequest,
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
  const [draftSlots, setDraftSlots] = useState<DashboardSlot[] | null>(null)
  const [moveOverlay, setMoveOverlay] = useState<MoveOverlayState | null>(null)
  const [resizingId, setResizingId] = useState<string | null>(null)

  const pageRef = useRef<HTMLElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const flipRectsRef = useRef<Map<string, DOMRect>>(new Map())
  const cleanupInteractionRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    cleanupInteractionRef.current?.()
    setCustomSlots(loadDashboardLayout(owner ?? ''))
    setEditing(false)
    setGalleryOpen(false)
  }, [owner])

  useEffect(() => {
    if (!editing) cleanupInteractionRef.current?.()
  }, [editing])

  useEffect(() => () => { cleanupInteractionRef.current?.() }, [])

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

  const orderedApps = useMemo(() => {
    return [...apps].sort((a, b) => {
      const ia = APP_SHOWROOM_ORDER.indexOf(a.app.name)
      const ib = APP_SHOWROOM_ORDER.indexOf(b.app.name)
      const rankA = ia >= 0 ? ia : 100
      const rankB = ib >= 0 ? ib : 100
      if (rankA !== rankB) return rankA - rankB
      return a.app.title.localeCompare(b.app.title, 'zh-CN')
    })
  }, [apps])

  const appWidgets = useMemo(() => discoverAppWidgets(orderedApps), [orderedApps])
  const appWidgetMap = useMemo(() => new Map<string, AppWidgetDescriptor>(appWidgets.map(w => [w.id, w])), [appWidgets])

  const starters = useMemo(() => {
    const out: { key: string; entry: StoreApp; text: string }[] = []
    for (const entry of orderedApps) {
      const first = (entry.app.starters ?? []).find(t => t.trim())
      if (first) out.push({ key: `${entry.app.name}:${first}`, entry, text: first })
      if (out.length >= 4) return out
    }
    return out
  }, [orderedApps])

  const namedSessions = useMemo(
    () => recentSessions.filter(s => s.title && s.title !== '未命名会话'),
    [recentSessions],
  )

  const defaultSlots = useMemo<DashboardSlot[]>(() => {
    const slots: DashboardSlot[] = []
    const pinned = appWidgets.filter(w => w.pinnedByDefault)
    const pinnedMetrics = pinned.filter(w => w.widget.type === 'metric')
    const pinnedLarge = pinned.filter(w => w.widget.type !== 'metric' && w.defaultSize === 'lg')
    const pinnedMedium = pinned.filter(w => w.widget.type !== 'metric' && w.defaultSize !== 'lg')

    // 1. 顶部 KPI 指标带（2 个用 md 双拼，4 个用 sm 四连排，单个保持 sm 紧凑卡片）
    if (pinnedMetrics.length === 2) {
      for (const w of pinnedMetrics) slots.push({ id: w.id, size: 'md' })
    } else {
      for (const w of pinnedMetrics.slice(0, 4)) slots.push({ id: w.id, size: 'sm' })
    }

    // 2. 紧贴 KPI 的全宽「我的企业应用」样板间启动矩阵（首屏直达全部核心应用）
    slots.push({ id: 'sys:apps', size: 'lg' })

    // 3. 实时业务数据明细与可视化卡片（宽表全宽，双卡并排填满 12 列）
    for (const w of pinnedLarge) slots.push({ id: w.id, size: 'lg' })
    for (const w of pinnedMedium) slots.push({ id: w.id, size: 'md' })

    // 4. 预算用量与快捷任务（双卡成对 6+6）
    slots.push({ id: 'sys:quota', size: 'md' })
    if (starters.length > 0) slots.push({ id: 'sys:starters', size: 'md' })
    else if (namedSessions.length > 0) slots.push({ id: 'sys:sessions', size: 'md' })

    // 5. 其余动态有数据或读取异常时展示，避免空卡片破坏视觉节奏
    if (namedSessions.length > 0 && starters.length > 0) slots.push({ id: 'sys:sessions', size: 'lg' })
    if (error) {
      slots.push({ id: 'sys:team', size: 'md' })
    } else if (picks.length > 0) {
      slots.push({ id: 'sys:team', size: 'md' })
      if (activity?.picks_scope === 'company') slots.push({ id: 'sys:company', size: 'md' })
    }
    if ((authored?.assets.length ?? 0) > 0) slots.push({ id: 'sys:built', size: 'md' })
    if ((activity?.installed.length ?? 0) > 0) slots.push({ id: 'sys:plugins', size: 'md' })
    if ((activity?.contributions.length ?? 0) > 0) slots.push({ id: 'sys:shares', size: 'md' })
    return slots
  }, [activity?.contributions.length, activity?.installed.length, activity?.picks_scope, appWidgets, authored?.assets.length, error, namedSessions.length, picks.length, starters.length])

  const activeSlots = useMemo(() => {
    const source = customSlots ?? defaultSlots
    return source.filter((slot) => slot.id.startsWith('sys:') || appWidgetMap.has(slot.id))
  }, [appWidgetMap, customSlots, defaultSlots])

  const displayedSlots = draftSlots ?? activeSlots
  const pinnedIds = useMemo(() => new Set(activeSlots.map(slot => slot.id)), [activeSlots])

  const commitSlots = useCallback((next: DashboardSlot[]) => {
    let merged = [...next]
    if ((appsLoading || appsFailed) && customSlots) {
      const seen = new Set(merged.map(s => s.id))
      for (const prev of customSlots) {
        if (!prev.id.startsWith('sys:') && !appWidgetMap.has(prev.id) && !seen.has(prev.id)) {
          seen.add(prev.id)
          merged.push(prev)
        }
      }
    }
    setCustomSlots(merged)
    if (owner) saveDashboardLayout(owner, merged)
  }, [appWidgetMap, appsFailed, appsLoading, customSlots, owner])

  const resetSlotHeight = useCallback((id: string) => {
    commitSlots(activeSlots.map((slot) => {
      if (slot.id !== id) return slot
      const { height: _omit, ...rest } = slot
      return rest
    }))
  }, [activeSlots, commitSlots])

  const keyResizeSlot = useCallback((
    id: string,
    deltaCols: number,
    deltaHeight: number,
    resetHeight?: boolean,
  ) => {
    commitSlots(activeSlots.map((slot) => {
      if (slot.id !== id) return slot
      const nextCols = deltaCols !== 0
        ? clampCols(resolveSlotCols(slot) + deltaCols)
        : resolveSlotCols(slot)
      const next: DashboardSlot = { ...slot, cols: nextCols, size: colsToSize(nextCols) }
      if (resetHeight) {
        delete next.height
      } else if (deltaHeight !== 0) {
        const cardEl = gridRef.current?.querySelector(`[data-widget-id="${CSS.escape(id)}"]`) as HTMLElement | null
        const baseHeight = slot.height ?? cardEl?.getBoundingClientRect().height ?? 180
        next.height = clampHeight(baseHeight + deltaHeight)
      }
      return next
    }))
  }, [activeSlots, commitSlots])

  const keyMoveSlot = useCallback((index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= activeSlots.length) return
    commitSlots(reorderSlots(activeSlots, index, target))
  }, [activeSlots, commitSlots])

  const removeSlot = useCallback((id: string) => {
    commitSlots(activeSlots.filter(slot => slot.id !== id))
  }, [activeSlots, commitSlots])

  const toggleGalleryItem = (item: GalleryWidgetItem) => {
    if (pinnedIds.has(item.id)) {
      removeSlot(item.id)
    } else {
      commitSlots([...activeSlots, { id: item.id, size: item.defaultSize }])
    }
  }

  const resetLayout = () => {
    cleanupInteractionRef.current?.()
    if (owner) clearDashboardLayout(owner)
    setCustomSlots(undefined)
  }

  const startMove = useCallback((
    meta: { id: string; title: string; sourceLabel?: string; icon: ReactNode; cols: number },
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (!editing || event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('[data-no-drag]')) return

    const cardEl = event.currentTarget
    const originRect = cardEl.getBoundingClientRect()
    event.preventDefault()

    cleanupInteractionRef.current?.()

    const startX = event.clientX
    const startY = event.clientY
    const activePointerId = event.pointerId
    const hadButtons = event.buttons !== 0
    const offsetX = startX - originRect.left
    const offsetY = startY - originRect.top
    const initialIds = activeSlots.map(s => s.id)
    let workingSlots = [...activeSlots]
    let lastSwap: LastSwap | null = null
    let activated = false
    let latestX = startX
    let latestY = startY
    let rafId = 0

    const stopAutoScroll = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const evaluateSwap = (clientX: number, clientY: number) => {
      const rects = measureRects()
      const decision = findDropTargetIndex(rects, meta.id, clientX, clientY, lastSwap)
      if (!decision) return
      if (decision.clearLastSwap) {
        lastSwap = null
        return
      }
      const currentIndex = workingSlots.findIndex(s => s.id === meta.id)
      if (currentIndex < 0 || decision.targetIndex === currentIndex) return

      const grid = gridRef.current
      if (grid) {
        const snapshot = new Map<string, DOMRect>()
        for (const el of grid.querySelectorAll('[data-widget-id]')) {
          const wid = (el as HTMLElement).dataset.widgetId
          if (wid && wid !== meta.id) snapshot.set(wid, el.getBoundingClientRect())
        }
        flipRectsRef.current = snapshot
      }

      workingSlots = reorderSlots(workingSlots, currentIndex, decision.targetIndex)
      lastSwap = decision.targetId ? { targetId: decision.targetId, x: clientX, y: clientY } : null
      setDraftSlots(workingSlots)
    }

    const stepAutoScroll = () => {
      const container = pageRef.current
      if (!container || !activated) {
        rafId = 0
        return
      }
      const rect = container.getBoundingClientRect()
      const threshold = 48
      let delta = 0
      if (latestY < rect.top + threshold) {
        delta = -Math.ceil(((rect.top + threshold - latestY) / threshold) * 14)
      } else if (latestY > rect.bottom - threshold) {
        delta = Math.ceil(((latestY - (rect.bottom - threshold)) / threshold) * 14)
      }
      if (delta !== 0) {
        const before = container.scrollTop
        container.scrollTop += delta
        if (container.scrollTop !== before) evaluateSwap(latestX, latestY)
        rafId = requestAnimationFrame(stepAutoScroll)
      } else {
        rafId = 0
      }
    }

    const measureRects = (): WidgetRect[] => {
      const grid = gridRef.current
      if (!grid) return []
      const gridRect = grid.getBoundingClientRect()
      const useLayoutOffsets = grid.offsetWidth > 0
      const map = new Map<string, { left: number; right: number; top: number; bottom: number; width: number; height: number }>()
      for (const el of grid.querySelectorAll('[data-widget-id]')) {
        const node = el as HTMLElement
        const wid = node.dataset.widgetId
        if (!wid) continue
        // Read transform-free layout coordinates so active FLIP transitions do not keep swapped siblings under the pointer.
        if (useLayoutOffsets && node.offsetParent === grid && node.offsetWidth > 0) {
          const left = gridRect.left + node.offsetLeft
          const top = gridRect.top + node.offsetTop
          const width = node.offsetWidth
          const height = node.offsetHeight
          map.set(wid, { left, right: left + width, top, bottom: top + height, width, height })
        } else {
          const rect = node.getBoundingClientRect()
          map.set(wid, { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height })
        }
      }
      const out: WidgetRect[] = []
      workingSlots.forEach((slot, index) => {
        const r = map.get(slot.id)
        if (!r) return
        out.push({
          id: slot.id,
          index,
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        })
      })
      return out
    }

    const cleanup = () => {
      stopAutoScroll()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      flipRectsRef.current.clear()
      setMoveOverlay(null)
      setDraftSlots(null)
      if (cleanupInteractionRef.current === cleanup) {
        cleanupInteractionRef.current = null
      }
    }

    const onUp = (e?: PointerEvent) => {
      if (e && activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      const didActivate = activated
      const finalSlots = workingSlots
      cleanup()
      if (!didActivate) return
      const changed = finalSlots.some((s, i) => s.id !== initialIds[i])
      if (changed) commitSlots(finalSlots)
    }

    const onMove = (e: PointerEvent) => {
      if (activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      if (hadButtons && e.buttons === 0 && activated) {
        onUp()
        return
      }
      latestX = e.clientX
      latestY = e.clientY
      if (!activated) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return
        activated = true
        setDraftSlots(workingSlots)
      }

      setMoveOverlay({
        id: meta.id,
        title: meta.title,
        sourceLabel: meta.sourceLabel,
        icon: meta.icon,
        cols: meta.cols,
        width: originRect.width,
        height: originRect.height,
        left: e.clientX - offsetX,
        top: e.clientY - offsetY,
      })

      if (!rafId) rafId = requestAnimationFrame(stepAutoScroll)
      evaluateSwap(e.clientX, e.clientY)
    }

    const onCancel = (e?: Event) => {
      if (e instanceof PointerEvent && activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      cleanup()
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cleanup()
      }
    }

    cleanupInteractionRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyDown)
  }, [activeSlots, commitSlots, editing])

  const startResize = useCallback((
    id: string,
    edge: ResizeEdge,
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (!editing || event.button !== 0) return
    const slot = activeSlots.find(s => s.id === id)
    const gridEl = gridRef.current
    const cardEl = event.currentTarget.closest('[data-widget-id]') as HTMLElement | null
    if (!slot || !gridEl || !cardEl) return

    event.preventDefault()
    cleanupInteractionRef.current?.()

    const startX = event.clientX
    const startY = event.clientY
    const activePointerId = event.pointerId
    const hadButtons = event.buttons !== 0
    const startCols = resolveSlotCols(slot)
    const startHeight = cardEl.getBoundingClientRect().height
    const hadExplicitHeight = slot.height !== undefined
    const gridWidth = gridEl.getBoundingClientRect().width
    const computedGap = Number.parseFloat(getComputedStyle(gridEl).columnGap)
    const gap = Number.isFinite(computedGap) ? computedGap : 14

    let workingSlots = [...activeSlots]
    let didMove = false
    setResizingId(id)
    setDraftSlots(workingSlots)

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      setResizingId(null)
      setDraftSlots(null)
      if (cleanupInteractionRef.current === cleanup) {
        cleanupInteractionRef.current = null
      }
    }

    const onUp = (e?: PointerEvent) => {
      if (e && activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      const finalSlots = workingSlots
      const moved = didMove
      cleanup()
      if (!moved) return
      const before = slot
      const after = finalSlots.find(item => item.id === id)
      const changed = after && (resolveSlotCols(before) !== resolveSlotCols(after) || before.height !== after.height)
      if (changed) commitSlots(finalSlots)
    }

    const onMove = (e: PointerEvent) => {
      if (activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      if (hadButtons && e.buttons === 0 && didMove) {
        onUp()
        return
      }
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      if (!didMove && Math.hypot(dx, dy) < 2) return
      didMove = true

      const nextCols = edge === 'right' || edge === 'corner'
        ? computeResizedCols(startCols, dx, gridWidth, gap)
        : startCols

      let nextHeight: number | undefined = slot.height
      if (edge === 'bottom') {
        nextHeight = clampHeight(startHeight + dy)
      } else if (edge === 'corner') {
        if (hadExplicitHeight || Math.abs(dy) >= 12) {
          nextHeight = clampHeight(startHeight + dy)
        } else {
          nextHeight = undefined
        }
      }

      workingSlots = workingSlots.map((item) => {
        if (item.id !== id) return item
        const updated: DashboardSlot = { ...item, cols: nextCols, size: colsToSize(nextCols) }
        if (nextHeight !== undefined) updated.height = nextHeight
        else delete updated.height
        return updated
      })
      setDraftSlots(workingSlots)
    }

    const onCancel = (e?: Event) => {
      if (e instanceof PointerEvent && activePointerId !== undefined && e.pointerId !== undefined && e.pointerId !== activePointerId) return
      cleanup()
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cleanup()
      }
    }

    cleanupInteractionRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyDown)
  }, [activeSlots, commitSlots, editing])

  const displayedOrderKey = displayedSlots.map(s => s.id).join(',')
  useLayoutEffect(() => {
    const prev = flipRectsRef.current
    if (prev.size === 0) return
    flipRectsRef.current = new Map()

    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return
    }
    const grid = gridRef.current
    if (!grid) return

    const animations: HTMLElement[] = []
    for (const el of grid.querySelectorAll('[data-widget-id]')) {
      const node = el as HTMLElement
      const wid = node.dataset.widgetId
      if (!wid) continue
      const oldRect = prev.get(wid)
      if (!oldRect) continue
      node.style.transition = 'none'
      node.style.transform = ''
      const newRect = node.getBoundingClientRect()
      const dx = oldRect.left - newRect.left
      const dy = oldRect.top - newRect.top
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
        node.style.transition = ''
        continue
      }
      node.style.transform = `translate3d(${dx}px, ${dy}px, 0)`
      animations.push(node)
    }

    if (animations.length === 0) return
    void grid.offsetHeight
    for (const node of animations) {
      node.style.transition = 'transform 180ms cubic-bezier(0.2, 0, 0, 1)'
      node.style.transform = ''
      const onEnd = () => {
        node.style.transition = ''
        node.removeEventListener('transitionend', onEnd)
      }
      node.addEventListener('transitionend', onEnd)
    }
  }, [displayedOrderKey])

  const galleryItems = useMemo<GalleryWidgetItem[]>(() => {
    const sys: GalleryWidgetItem[] = [
      {
        id: 'sys:apps',
        title: '我的应用',
        description: '快速启动已启用的企业微应用与专家助手。',
        groupKey: 'system',
        groupLabel: '系统组件',
        kindLabel: '启动器',
        defaultSize: 'lg',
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

  const costQuotaActive = monthlyCostLimitFen !== null && monthlyCostLimitFen !== undefined
  const costPct = costQuotaActive && monthlyCostLimitFen > 0
    ? Math.min(100, Math.round(((monthCostFen ?? 0) / monthlyCostLimitFen) * 100))
    : undefined
  const quotaPct = monthlyLimit && monthlyLimit > 0 && monthTokens !== undefined
    ? Math.min(100, Math.round((monthTokens / monthlyLimit) * 100))
    : undefined

  const renderSlot = (slot: DashboardSlot, index: number) => {
    const cols = resolveSlotCols(slot)
    const makeShellProps = (meta: { title: string; sourceLabel?: string; icon: ReactNode }) => ({
      id: slot.id,
      size: slot.size,
      cols,
      height: slot.height,
      title: meta.title,
      sourceLabel: meta.sourceLabel,
      icon: meta.icon,
      editing,
      isDragging: moveOverlay?.id === slot.id,
      isResizing: resizingId === slot.id,
      onStartMove: (event: ReactPointerEvent<HTMLElement>) => {
        startMove({ id: slot.id, title: meta.title, sourceLabel: meta.sourceLabel, icon: meta.icon, cols }, event)
      },
      onStartResize: (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => {
        startResize(slot.id, edge, event)
      },
      onResetHeight: () => { resetSlotHeight(slot.id) },
      onKeyMove: (delta: -1 | 1) => { keyMoveSlot(index, delta) },
      onKeyResize: (deltaCols: number, deltaHeight: number, resetHeight?: boolean) => {
        keyResizeSlot(slot.id, deltaCols, deltaHeight, resetHeight)
      },
      onRemove: () => { removeSlot(slot.id) },
    })

    const liveWidget = appWidgetMap.get(slot.id)
    if (liveWidget) {
      return <WidgetShell
        key={slot.id}
        {...makeShellProps({
          title: liveWidget.title,
          sourceLabel: liveWidget.appTitle,
          icon: appIconFallback(liveWidget.appEntry.app),
        })}
        compactAction={<button
          type="button"
          className={css.compactOpenBtn}
          aria-label={`打开 ${liveWidget.appTitle}`}
          title={`打开 ${liveWidget.appTitle}`}
          onClick={() => { void openApp(liveWidget.appEntry) }}
        >
          <IconChevronRightOutlineRegular size={14} aria-hidden="true" />
        </button>}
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
          size={slot.size}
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
          {...makeShellProps({
            title: '企业应用样板间',
            sourceLabel: appsFailed || appsLoading ? undefined : `${orderedApps.length} 个已就绪`,
            icon: <IconAppsAddOutlineRegular size={16} />,
          })}
          headerAction={<Button variant="ghost" size="sm" className={css.widgetLink} onClick={browse}>
            全部应用<IconChevronRightOutlineRegular size={13} aria-hidden="true" />
          </Button>}
        >
          {orderedApps.length > 0
            ? <ul className={`${css.appGrid}${slot.size === 'lg' ? ` ${css.appGridWide}` : ''}`}>
                {orderedApps.map((entry) => {
                  const busy = openingKey === entry.app.name
                  const rawConns = (entry.app.connections ?? []).filter(c => c && c !== 'app')
                  const badge = rawConns.length >= 3
                    ? `跨 ${rawConns.length} 系统`
                    : rawConns[0]
                      ? (CONN_TAG_LABELS[rawConns[0]] ?? rawConns[0])
                      : undefined
                  const liveWeb = Boolean(entry.app.workbench?.panes?.some(p => p.type === 'web'))
                  return <li
                    key={entry.app.name}
                    className={`${css.appTile}${liveWeb ? ` ${css.appTileFeatured}` : ''}`}
                    onClick={() => { if (!busy) void openApp(entry) }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !busy) { e.preventDefault(); void openApp(entry) } }}
                  >
                    <div className={css.appTileHead}>
                      <span className={css.appTileIcon} aria-hidden="true">{appIconFallback(entry.app)}</span>
                      <div className={css.appTileCopy}>
                        <strong title={entry.app.title}>{entry.app.title}</strong>
                        {entry.app.description && <small title={entry.app.description}>{entry.app.description}</small>}
                      </div>
                    </div>
                    <div className={css.appTileFoot}>
                      <div className={css.appTileTags}>
                        {badge && <span className={css.appTileTag}>{badge}</span>}
                        {liveWeb && <span className={css.appTileWeb}>实时原库</span>}
                      </div>
                      <Button
                        size="sm"
                        variant={liveWeb ? 'primary' : 'outline'}
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); void openApp(entry) }}
                      >
                        {busy ? '打开中…' : entryAction(entry)}
                      </Button>
                    </div>
                  </li>
                })}
              </ul>
            : appsFailed || appsLoading
              ? <p className={css.empty}>
                  {appsFailed ? '应用目录读取失败，请刷新重试。' : '正在读取…'}
                </p>
              : <div className={css.space}>
                  <p className={css.empty}>还没有启用应用，可先从下面三个开箱能力快速开始：</p>
                  <ul className={`${css.appGrid} ${css.appGridWide}`}>
                    <li className={css.appTile}>
                      <div className={css.appTileHead}>
                        <span className={css.appTileIcon} aria-hidden="true">📄</span>
                        <div className={css.appTileCopy}>
                          <strong>本机文件就地分析</strong>
                          <small>在左侧新建对话，直接拖入 Excel / PDF / 代码，端侧就地处理。</small>
                        </div>
                      </div>
                    </li>
                    <li
                      className={css.appTile}
                      role="button"
                      tabIndex={0}
                      onClick={browse}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); browse() } }}
                    >
                      <div className={css.appTileHead}>
                        <span className={css.appTileIcon} aria-hidden="true">🔗</span>
                        <div className={css.appTileCopy}>
                          <strong>授权云文档与能力中心</strong>
                          <small>前往企业能力中心启用应用，或授权本人飞书 / 腾讯文档。</small>
                        </div>
                      </div>
                    </li>
                    <li
                      className={`${css.appTile} ${css.appTileFeatured}`}
                      role="button"
                      tabIndex={0}
                      onClick={browse}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); browse() } }}
                    >
                      <div className={css.appTileHead}>
                        <span className={css.appTileIcon} aria-hidden="true">🧩</span>
                        <div className={css.appTileCopy}>
                          <strong>发现与申请岗位应用</strong>
                          <small>在应用商店浏览公司已上架能力，或向管理员发起业务系统接入申请。</small>
                        </div>
                      </div>
                    </li>
                  </ul>
                </div>}
        </WidgetShell>

      case 'sys:quota':
        return <WidgetShell
          key={slot.id}
          {...makeShellProps({
            title: costQuotaActive ? '专属预算与能力概况' : '用量与能力概况',
            icon: <IconDataOutlineRegular size={16} />,
          })}
        >
          <div className={css.quotaWrap}>
            {costQuotaActive ? (
              <>
                <div className={css.quotaTop}>
                  <div>
                    <span className={css.quotaLabel}>模型费用预算（已用 / 总额）</span>
                    <div className={css.quotaNum}>
                      {formatYuan(monthCostFen)}
                      <span className={css.quotaDenom}> / {formatYuan(monthlyCostLimitFen)}</span>
                    </div>
                  </div>
                  <span className={css.quotaMeta}>
                    {monthlyCostLimitFen <= 0
                      ? '只读参观账号'
                      : `剩余 ${formatYuan(Math.max(0, monthlyCostLimitFen - (monthCostFen ?? 0)))}`}
                  </span>
                </div>
                {costPct !== undefined && <div className={css.progressTrack} role="progressbar" aria-valuenow={costPct} aria-valuemin={0} aria-valuemax={100}>
                  <div className={css.progressFill} data-warn={costPct >= 80 ? 'true' : undefined} style={{ width: `${Math.max(costPct, 3)}%` }} />
                </div>}
              </>
            ) : (
              <>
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
              </>
            )}
            <div className={css.statChips}>
              <button type="button" className={css.statChip} onClick={browse}>
                <span>已启用应用</span>
                <strong>{appsFailed || appsLoading ? '—' : orderedApps.length}</strong>
              </button>
              <button type="button" className={css.statChip} onClick={() => { setGalleryOpen(true) }}>
                <span>可用小组件</span>
                <strong>{galleryItems.length}</strong>
              </button>
              <div className={css.statChip}>
                <span>累计 Token</span>
                <strong>{formatCompactTokens(monthTokens)}</strong>
              </div>
            </div>
          </div>
        </WidgetShell>

      case 'sys:sessions':
        return <WidgetShell
          key={slot.id}
          {...makeShellProps({
            title: '最近会话',
            icon: <IconFolderOpenOutlineRegular size={16} />,
          })}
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
          {...makeShellProps({
            title: '快捷任务',
            icon: <IconSparkleRegular size={16} />,
          })}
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
          {...makeShellProps({
            title: '我部门的应用',
            icon: <IconUsersOutlineRegular size={16} />,
          })}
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
          {...makeShellProps({
            title: '全公司在用',
            icon: <IconUsersOutlineRegular size={16} />,
          })}
        >
          <Rows items={activity?.picks_scope === 'company' ? picks : []} empty={!activity ? missing : '暂无全公司推荐。'} />
        </WidgetShell>

      case 'sys:built':
        return <WidgetShell
          key={slot.id}
          {...makeShellProps({
            title: '我创建的应用',
            icon: <IconEditOutlineRegular size={16} />,
          })}
        >
          <Rows
            items={(authored?.assets ?? []).map(a => ({ key: String(a.id), title: a.title || a.slug, detail: `${a.users} 人使用` }))}
            empty={authored ? '还没有创建应用。' : missing}
          />
        </WidgetShell>

      case 'sys:plugins':
        return <WidgetShell
          key={slot.id}
          {...makeShellProps({
            title: '我安装的插件',
            icon: <IconPluginPinwheelOutlineRegular size={16} />,
          })}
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
          {...makeShellProps({
            title: '我分享的插件',
            icon: <IconArchiveOutlineRegular size={16} />,
          })}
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

  const displayName = username && /^trial_/i.test(username) ? '星河体验官' : username

  return <section
    ref={pageRef}
    className={css.page}
    data-ent-workbench
    data-dragging={moveOverlay ? 'true' : undefined}
    aria-label="我的工作台"
  >
    <div className={css.content}>
      <header className={css.topbar}>
        <div className={css.greeting}>
          <h1>{displayName ? `${greetingByHour()}，${displayName}` : '我的工作台'}</h1>
          <p className={css.identity}>
            {displayName && <><IconUserOutlineRegular size={14} aria-hidden="true" /><span>{displayName}</span></>}
            {department && <><span aria-hidden="true">·</span><span>{department}</span></>}
            {!displayName && <span>企业智能后台小组件仪表盘</span>}
          </p>
        </div>
        <div className={css.topActions}>
          {onOpenTeamPermissions && <Button
            variant="outline"
            size="sm"
            icon={<IconUsersOutlineRegular size={14} aria-hidden="true" />}
            onClick={() => onOpenTeamPermissions(pendingApprovals > 0 ? 'requests' : 'members')}
          >
            {pendingApprovals > 0 ? `团队权限管理 (${pendingApprovals} 待审)` : '团队权限管理'}
          </Button>}
          {onOpenFeatureRequest && <Button
            variant="outline"
            size="sm"
            onClick={onOpenFeatureRequest}
          >
            申请功能权限
          </Button>}
          <Button
            variant="outline"
            size="sm"
            icon={<IconPlusOutlineRegular size={14} aria-hidden="true" />}
            onClick={() => { setGalleryOpen(true) }}
          >
            添加小组件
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
        <span>正在编辑工作台布局：拖动卡片调整位置，拖动右侧、底边或右下角调整大小，点击左上角 × 移除卡片。</span>
        <div className={css.editBannerActions}>
          <Button variant="ghost" size="sm" onClick={resetLayout}>恢复默认</Button>
          <Button variant="primary" size="sm" onClick={() => { setEditing(false) }}>完成</Button>
        </div>
      </div>}

      {onOpenTeamPermissions && pendingApprovals > 0 && (
        <div className={css.reminderBanner} role="status" data-ent-workbench-approval-reminder>
          <div className={css.reminderCopy}>
            <strong>待您审批：当前有 {pendingApprovals} 条团队成员的功能权限申请待处理</strong>
            <span className={css.reminderSub}>点击右侧按钮可直接进入权限申请审批队列。</span>
          </div>
          <Button variant="primary" size="sm" onClick={() => onOpenTeamPermissions('requests')}>
            前往审批
          </Button>
        </div>
      )}

      {notifications.filter(n => n.kind !== 'feature_request.pending').slice(0, 2).map(n => (
        <div
          key={n.id}
          className={`${css.reminderBanner} ${n.kind === 'feature_request.approved' || n.kind === 'feature_grant.assigned' ? css.reminderBannerSuccess : ''}`}
          role="status"
          data-ent-workbench-notification={n.kind}
        >
          <div className={css.reminderCopy}>
            <strong>{n.title}</strong>
            {n.body && <span className={css.reminderSub}>{n.body}</span>}
          </div>
          {onDismissNotification && (
            <Button variant="outline" size="sm" onClick={() => { void onDismissNotification([n.id]) }}>
              知道了
            </Button>
          )}
        </div>
      ))}

      {notice && <p className={css.noticeBanner} role="status">{notice}</p>}

      {displayedSlots.length === 0
        ? <div className={css.emptyDashboard}>
            <IconSparkleRegular size={24} aria-hidden="true" />
            <h2>工作台目前为空</h2>
            <p>打开小组件库，把常用企业应用卡片、实时指标、表格或最近会话钉到这里。</p>
            <div className={css.emptyActions}>
              <Button variant="primary" size="sm" onClick={() => { setGalleryOpen(true) }}>添加小组件</Button>
              <Button variant="outline" size="sm" onClick={resetLayout}>恢复默认布局</Button>
            </div>
          </div>
        : <div
            ref={gridRef}
            className={css.bento}
            data-editing={editing ? 'true' : undefined}
            data-interacting={moveOverlay || resizingId ? 'true' : undefined}
          >
            {editing && (
              <div className={css.gridGuides} aria-hidden="true">
                {Array.from({ length: GRID_COLS }, (_, colIndex) => (
                  <span key={colIndex} className={css.gridGuideCol} />
                ))}
              </div>
            )}
            {displayedSlots.map((slot, index) => renderSlot(slot, index))}
          </div>}
    </div>

    {moveOverlay && (
      <div
        className={css.dragOverlay}
        aria-hidden="true"
        style={{
          left: `${moveOverlay.left}px`,
          top: `${moveOverlay.top}px`,
          width: `${moveOverlay.width}px`,
          height: `${moveOverlay.height}px`,
        }}
      >
        <div className={css.dragOverlayHead}>
          <span className={css.dragGrip}>
            <IconDragHandleOutlineRegular size={14} />
          </span>
          <span className={css.widgetIcon}>{moveOverlay.icon}</span>
          <div className={css.widgetTitles}>
            <strong>{moveOverlay.title}</strong>
            {moveOverlay.sourceLabel && <span className={css.widgetSource}>{moveOverlay.sourceLabel}</span>}
          </div>
          <span className={css.dragOverlayCols}>{moveOverlay.cols}/{GRID_COLS} 列</span>
        </div>
      </div>
    )}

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
