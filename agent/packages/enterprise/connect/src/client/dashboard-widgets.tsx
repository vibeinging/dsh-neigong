import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button, IconAppsAddOutlineRegular, IconCheckOutlineRegular, IconChevronRightOutlineRegular,
  IconDataOutlineRegular, IconPinOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSearchOutlineRegular, IconSparkleRegular, Input, Modal, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogApp } from '../skills.js'
import {
  chartSeries, checklistItems, formatDelta, formatValue, getPath, statusTone, tableRows,
  type WorkbenchAction, type WorkbenchWidget,
} from '../workbench.js'
import type { WidgetData, WidgetRequest } from '../workbench-host.js'
import type { StoreApp } from './app-store.js'
import css from './employee-workbench.module.css'

export type WidgetSize = 'sm' | 'md' | 'lg'

export interface DashboardSlot {
  id: string
  size: WidgetSize
}

export interface AppWidgetDescriptor {
  id: string
  appEntry: StoreApp
  paneId: string
  paneTitle: string
  widgetIndex: number
  widget: WorkbenchWidget
  title: string
  appTitle: string
  appIcon?: string
  defaultSize: WidgetSize
  pinnedByDefault: boolean
  kindLabel: string
}

export interface GalleryWidgetItem {
  id: string
  title: string
  description: string
  groupKey: string
  groupLabel: string
  kindLabel: string
  defaultSize: WidgetSize
  icon?: ReactNode
}

const DASHBOARD_TYPES = new Set<WorkbenchWidget['type']>(['metric', 'chart', 'table', 'checklist', 'actions', 'markdown'])

const KIND_LABELS: Record<WorkbenchWidget['type'], string> = {
  metric: '指标',
  chart: '图表',
  table: '表格',
  checklist: '清单',
  actions: '快捷操作',
  markdown: '简报',
  form: '表单',
  heading: '分组',
  board: '看板',
}

const STATUS_TONES = { good: 'success', warn: 'warning', bad: 'danger', neutral: 'neutral' } as const
const CHART_STROKES = ['#10a37f', '#3b82f6', '#f59e0b', '#8b5cf6']

export function defaultWidgetSize(widget: WorkbenchWidget): WidgetSize {
  if (widget.type === 'metric') return 'sm'
  if (widget.width === 'quarter' || widget.width === 'third') return 'sm'
  if (widget.width === 'full' || widget.width === 'wide') return 'lg'
  if (widget.type === 'table') return 'md'
  return 'md'
}

export function discoverAppWidgets(apps: readonly StoreApp[]): AppWidgetDescriptor[] {
  const result: AppWidgetDescriptor[] = []
  for (const entry of apps) {
    if (!entry.enabled || !entry.app.workbench?.panes?.length) continue
    for (const pane of entry.app.workbench.panes) {
      if (pane.type !== 'panel' || !pane.widgets?.length) continue
      pane.widgets.forEach((widget, widgetIndex) => {
        if (!DASHBOARD_TYPES.has(widget.type)) return
        const id = `app:${entry.app.name}:${pane.id}:${widgetIndex}`
        result.push({
          id,
          appEntry: entry,
          paneId: pane.id,
          paneTitle: pane.title,
          widgetIndex,
          widget,
          title: widget.title || KIND_LABELS[widget.type],
          appTitle: entry.app.title,
          appIcon: entry.app.icon,
          defaultSize: defaultWidgetSize(widget),
          pinnedByDefault: Boolean(widget.home && widget.source),
          kindLabel: KIND_LABELS[widget.type],
        })
      })
    }
  }
  return result
}

function storageKey(owner: string): string {
  return `ent-dashboard-v2:${owner}`
}

export function loadDashboardLayout(owner: string): DashboardSlot[] | undefined {
  if (!owner) return undefined
  try {
    const raw = localStorage.getItem(storageKey(owner))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return undefined
    const valid = parsed.filter((item): item is DashboardSlot =>
      Boolean(item)
      && typeof item === 'object'
      && typeof (item as DashboardSlot).id === 'string'
      && ((item as DashboardSlot).size === 'sm' || (item as DashboardSlot).size === 'md' || (item as DashboardSlot).size === 'lg'),
    )
    return valid.length > 0 ? valid : undefined
  } catch {
    return undefined
  }
}

export function saveDashboardLayout(owner: string, slots: readonly DashboardSlot[]): void {
  if (!owner) return
  try {
    localStorage.setItem(storageKey(owner), JSON.stringify(slots))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clearDashboardLayout(owner: string): void {
  if (!owner) return
  try {
    localStorage.removeItem(storageKey(owner))
  } catch {
    // Ignore storage restrictions.
  }
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; value: unknown }
  | { status: 'forbidden' }
  | { status: 'error'; error: string }

function CompactChart({ widget, value }: { widget: WorkbenchWidget; value: unknown }) {
  const data = chartSeries(value, widget)
  const firstSeries = data.series[0]
  if (!data.labels.length || !firstSeries) {
    return <p className={css.widgetEmpty}>{widget.empty?.text || '暂无图表数据'}</p>
  }
  const values = firstSeries.values
  const max = Math.max(...values, 1)

  if (widget.chart === 'pie') {
    const total = values.reduce((sum, n) => sum + Math.max(n, 0), 0)
    if (total <= 0) return <p className={css.widgetEmpty}>{widget.empty?.text || '暂无图表数据'}</p>
    const radius = 32
    const circumference = 2 * Math.PI * radius
    let offset = 0
    return <div className={css.pieWrap}>
      <svg className={css.pieSvg} viewBox="0 0 88 88" aria-hidden="true">
        {values.slice(0, 4).map((n, index) => {
          const share = Math.max(n, 0) / total
          const dash = share * circumference
          const seg = <circle
            key={index}
            cx="44"
            cy="44"
            r={radius}
            fill="none"
            stroke={CHART_STROKES[index % CHART_STROKES.length]}
            strokeWidth="12"
            strokeDasharray={`${dash} ${circumference}`}
            strokeDashoffset={-offset}
            transform="rotate(-90 44 44)"
          />
          offset += dash
          return seg
        })}
      </svg>
      <ul className={css.pieLegend}>
        {data.labels.slice(0, 4).map((label, index) => (
          <li key={index}>
            <span className={css.legendDot} style={{ background: CHART_STROKES[index % CHART_STROKES.length] }} />
            <span className={css.legendName}>{label}</span>
            <span className={css.legendVal}>{Math.round((Math.max(values[index] ?? 0, 0) / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  }

  if (widget.chart === 'line') {
    const count = values.length
    const points = values.map((v, i) => {
      const x = count === 1 ? 110 : 8 + (i / (count - 1)) * 204
      const y = 76 - (Math.max(v, 0) / max) * 62
      return `${x.toFixed(1)},${y.toFixed(1)}`
    }).join(' ')
    const areaPoints = `8,80 ${points} 212,80`
    return <div className={css.chartBox}>
      <svg className={css.sparkSvg} viewBox="0 0 220 84" preserveAspectRatio="none" aria-hidden="true">
        <polygon points={areaPoints} className={css.sparkArea} />
        <polyline points={points} fill="none" className={css.sparkLine} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div className={css.chartAxis}>
        <span>{data.labels[0]}</span>
        <span>{firstSeries.title ? `${firstSeries.title} · ` : ''}{formatValue(values[values.length - 1], firstSeries.format)}</span>
        <span>{data.labels[data.labels.length - 1]}</span>
      </div>
    </div>
  }

  // Default bar chart (up to 8 groups cleanly, supporting grouped multi-series + top value labels)
  const sliceCount = Math.min(data.labels.length, 8)
  const barLabels = data.labels.slice(0, sliceCount)
  const seriesList = data.series.slice(0, 2)
  const allVals = seriesList.flatMap(s => s.values.slice(0, sliceCount))
  const groupMax = Math.max(...allVals, 1)
  return <div className={css.barChart}>
    <div className={css.barCols}>
      {barLabels.map((label, index) => {
        const tooltip = seriesList
          .map(s => `${s.title ? `${s.title} ` : ''}${formatValue(s.values[index], s.format)}`)
          .join(' / ')
        const primaryVal = seriesList[0]?.values[index] ?? 0
        return <div key={index} className={css.barCol} title={`${label}: ${tooltip}`}>
          <span className={css.barVal}>
            {formatValue(primaryVal, seriesList[0]?.format === 'money' ? 'compact' : seriesList[0]?.format)}
          </span>
          <div className={css.barGroup}>
            {seriesList.map((s, si) => {
              const v = s.values[index] ?? 0
              const pct = Math.max(Math.round((Math.max(v, 0) / groupMax) * 100), 6)
              return <div key={si} className={css.barTrack}>
                <div
                  className={css.barFill}
                  style={{ height: `${pct}%`, background: CHART_STROKES[si % CHART_STROKES.length] }}
                />
              </div>
            })}
          </div>
          <span className={css.barLabel}>{label}</span>
        </div>
      })}
    </div>
    {seriesList.length > 1 && (
      <div className={css.barLegend}>
        {seriesList.map((s, si) => (
          <span key={si} className={css.barLegendItem}>
            <span className={css.legendDot} style={{ background: CHART_STROKES[si % CHART_STROKES.length] }} />
            <span>{s.title}</span>
          </span>
        ))}
      </div>
    )}
  </div>
}

export function AppLiveWidgetBody({
  descriptor,
  size = 'md',
  revision,
  readWidgetData,
  onOpenApp,
  onRunAction,
}: {
  descriptor: AppWidgetDescriptor
  size?: WidgetSize
  revision: number
  readWidgetData?: (request: WidgetRequest) => Promise<WidgetData>
  onOpenApp: (entry: StoreApp) => void
  onRunAction?: (entry: StoreApp, action: WorkbenchAction) => void
}) {
  const { widget, appEntry, paneId, widgetIndex } = descriptor
  const [state, setState] = useState<LoadState | undefined>(() => (widget.source ? { status: 'loading' } : undefined))

  const fetchNow = useCallback(async () => {
    if (!widget.source) return
    if (!readWidgetData) {
      setState({ status: 'error', error: '当前环境不支持小组件实时取数' })
      return
    }
    setState({ status: 'loading' })
    try {
      const result = await readWidgetData({ app: appEntry.app.name, pane: paneId, widget: widgetIndex })
      if ('forbidden' in result) setState({ status: 'forbidden' })
      else if ('error' in result) setState({ status: 'error', error: String(result.error) })
      else setState({ status: 'ready', value: result.value })
    } catch (error) {
      setState({ status: 'error', error: error instanceof Error ? error.message : '取数失败' })
    }
  }, [appEntry.app.name, paneId, readWidgetData, widget.source, widgetIndex])

  useEffect(() => {
    if (widget.source) void fetchNow()
  }, [fetchNow, revision, widget.source])

  if (widget.source) {
    if (!state || state.status === 'loading') {
      return <div className={css.skeleton} aria-busy="true">
        <span className={css.skelLg} />
        <span className={css.skelSm} />
      </div>
    }
    if (state.status === 'forbidden') {
      return <p className={css.widgetMuted}>暂无该数据源权限，请联系管理员开通。</p>
    }
    if (state.status === 'error') {
      return <div className={css.widgetError}>
        <span>{state.error}</span>
        <Button variant="ghost" size="sm" onClick={() => void fetchNow()} icon={<IconRefreshOutlineRegular size={13} />}>重试</Button>
      </div>
    }
  }

  const value = state?.status === 'ready' ? state.value : undefined

  switch (widget.type) {
    case 'metric': {
      const raw = getPath(value, widget.field)
      const numVal = typeof raw === 'number' ? raw : Number(raw)
      const isAlertTitle = /异常|高危|缺货|告警|预警|风险|待办|待审/.test(descriptor.title)
      const alertActive = isAlertTitle && Number.isFinite(numVal) && numVal > 0
      const delta = widget.delta_field ? formatDelta(getPath(value, widget.delta_field)) : undefined
      return <div
        className={`${css.metricBody} ${css.metricClickable}`}
        onClick={() => onOpenApp(appEntry)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenApp(appEntry) } }}
      >
        <div className={css.metricValueRow}>
          <div className={css.metricValue} data-alert={alertActive ? 'true' : undefined}>{formatValue(raw, widget.format)}</div>
          {delta && <span className={css.deltaPill} data-dir={delta.direction}>{delta.text}</span>}
          {!delta && alertActive && <span className={css.metricStatusBadge}>需关注</span>}
        </div>
      </div>
    }
    case 'chart':
      return <CompactChart widget={widget} value={value} />
    case 'table': {
      const maxRows = size === 'lg' ? 6 : 5
      const maxCols = size === 'lg' ? 6 : size === 'md' ? 4 : 2
      const rows = tableRows(value, widget.rows).rows.slice(0, maxRows)
      const cols = (widget.columns ?? []).slice(0, maxCols)
      if (!rows.length) return <p className={css.widgetEmpty}>{widget.empty?.text || '暂无数据'}</p>
      return <div className={css.miniTableWrap}>
        <table className={css.miniTable}>
          <thead>
            <tr>
              {cols.map((col) => {
                const numeric = col.format === 'money' || col.format === 'number' || col.format === 'compact'
                return <th key={col.field} style={numeric ? { textAlign: 'right' } : undefined}>{col.title}</th>
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row: unknown, rowIndex: number) => (
              <tr key={rowIndex} onClick={() => onOpenApp(appEntry)}>
                {cols.map((col) => {
                  const cellVal = getPath(row, col.field)
                  const text = formatValue(cellVal, col.format === 'status' ? undefined : col.format)
                  const numeric = col.format === 'money' || col.format === 'number' || col.format === 'compact'
                  return <td key={col.field} style={numeric ? { textAlign: 'right', fontVariantNumeric: 'tabular-nums' } : undefined} title={text}>
                    {col.format === 'status' && text !== '—'
                      ? <Tag tone={STATUS_TONES[statusTone(cellVal)]}>{text}</Tag>
                      : text}
                  </td>
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    }
    case 'checklist': {
      const items = checklistItems(widget, value).slice(0, 5)
      if (!items.length) return <p className={css.widgetEmpty}>{widget.empty?.text || '当前没有待处理清单'}</p>
      return <ul className={css.miniList}>
        {items.map((item) => (
          <li key={item.id}>
            <span className={css.checkBullet} aria-hidden="true" />
            <span>{item.text}</span>
          </li>
        ))}
      </ul>
    }
    case 'actions': {
      const actions = (widget.actions ?? []).slice(0, 4)
      if (!actions.length) return <p className={css.widgetEmpty}>暂无快捷操作</p>
      return <div className={css.actionGrid}>
        {actions.map((act, index) => (
          <button
            key={index}
            type="button"
            className={css.quickActionTile}
            onClick={() => {
              if (onRunAction) onRunAction(appEntry, act)
              else onOpenApp(appEntry)
            }}
          >
            <span>{act.label}</span>
            <IconChevronRightOutlineRegular size={13} aria-hidden="true" />
          </button>
        ))}
      </div>
    }
    case 'markdown': {
      const lines = (widget.text ?? '').split('\n').map(line => line.trim()).filter(Boolean).slice(0, 4)
      if (!lines.length) return <p className={css.widgetEmpty}>暂无说明内容</p>
      return <div className={css.briefing}>
        {lines.map((line, i) => <p key={i}>{line.replace(/^[-*#>\s]+/, '')}</p>)}
      </div>
    }
    default:
      return null
  }
}

export function WidgetGalleryModal({
  open,
  onClose,
  items,
  pinnedIds,
  onToggle,
  onResetDefault,
}: {
  open: boolean
  onClose: () => void
  items: readonly GalleryWidgetItem[]
  pinnedIds: ReadonlySet<string>
  onToggle: (item: GalleryWidgetItem) => void
  onResetDefault: () => void
}) {
  const [group, setGroup] = useState('all')
  const [query, setQuery] = useState('')

  const groups = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>()
    for (const item of items) {
      const existing = map.get(item.groupKey)
      if (existing) existing.count++
      else map.set(item.groupKey, { label: item.groupLabel, count: 1 })
    }
    return [...map.entries()]
  }, [items])

  const keyword = query.trim().toLocaleLowerCase()
  const visible = items.filter((item) => {
    if (group !== 'all' && item.groupKey !== group) return false
    if (!keyword) return true
    return `${item.title} ${item.description} ${item.groupLabel} ${item.kindLabel}`.toLocaleLowerCase().includes(keyword)
  })

  return <Modal
    open={open}
    title="添加小组件"
    description="将系统模块或企业应用的实时卡片添加到工作台仪表盘。"
    closeLabel="关闭"
    className={css.galleryModal}
    onClose={onClose}
    footer={<div className={css.galleryFooter}>
      <Button variant="ghost" size="sm" onClick={onResetDefault}>恢复默认布局</Button>
      <Button variant="primary" size="sm" onClick={onClose}>完成</Button>
    </div>}
  >
    <div className={css.galleryControls}>
      <Input
        type="search"
        aria-label="搜索小组件"
        placeholder="搜索应用或小组件…"
        value={query}
        icon={<IconSearchOutlineRegular size={14} aria-hidden="true" />}
        onChange={(event) => { setQuery(event.currentTarget.value) }}
      />
      <div className={css.galleryGroups} role="tablist" aria-label="小组件来源">
        <button
          type="button"
          role="tab"
          aria-selected={group === 'all'}
          className={css.galleryTab}
          onClick={() => { setGroup('all') }}
        >
          全部 ({items.length})
        </button>
        {groups.map(([key, info]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={group === key}
            className={css.galleryTab}
            onClick={() => { setGroup(key) }}
          >
            {info.label} ({info.count})
          </button>
        ))}
      </div>
    </div>

    {visible.length === 0
      ? <p className={css.galleryEmpty}>没有匹配的小组件。</p>
      : <ul className={css.galleryGrid}>
          {visible.map((item) => {
            const added = pinnedIds.has(item.id)
            return <li key={item.id} className={css.galleryCard}>
              <div className={css.galleryCardTop}>
                <span className={css.galleryIcon} aria-hidden="true">
                  {item.icon ?? (item.groupKey === 'system' ? <IconSparkleRegular size={16} /> : <IconDataOutlineRegular size={16} />)}
                </span>
                <div className={css.galleryCardCopy}>
                  <strong>{item.title}</strong>
                  <span className={css.galleryMeta}>{item.groupLabel} · {item.kindLabel}</span>
                </div>
              </div>
              <p className={css.galleryDesc}>{item.description}</p>
              <div className={css.galleryCardFoot}>
                <span className={css.sizeTag}>默认 {item.defaultSize === 'sm' ? 'S' : item.defaultSize === 'md' ? 'M' : 'L'}</span>
                <Button
                  size="sm"
                  variant={added ? 'outline' : 'primary'}
                  icon={added ? <IconCheckOutlineRegular size={13} aria-hidden="true" /> : <IconPlusOutlineRegular size={13} aria-hidden="true" />}
                  onClick={() => { onToggle(item) }}
                >
                  {added ? '已添加' : '添加'}
                </Button>
              </div>
            </li>
          })}
        </ul>}
  </Modal>
}

export function appIconFallback(app: CatalogApp): ReactNode {
  return app.icon || <IconAppsAddOutlineRegular size={15} aria-hidden="true" />
}

export { IconPinOutlineRegular }
