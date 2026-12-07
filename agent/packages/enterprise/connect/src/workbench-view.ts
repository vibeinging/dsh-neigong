import {
  Button, Checkbox, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular, Input, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { chartSeries, checkForm, checklistItems, formatDelta, formatValue, getPath, rowWriteOf, statusTone, tableRows, type Board, type PanelHandlers, type WidgetState, type WorkbenchAction, type WorkbenchPane, type WorkbenchWidget, type WidgetWidth } from './workbench.js'

type H = (...args: any[]) => any

export type { PanelHandlers, WidgetState } from './workbench.js'

/** 按钮文字：网页版里发给 AI 的按钮后面加「↗」（提交到表的表单不算）。 */
function actionLabel(handlers: PanelHandlers, action: WorkbenchAction): string {
  return handlers.viaDSH && !action.table ? `${action.label} ↗` : action.label
}

/** 按钮的样式：写表删除是红字，点过一次待确认时整个变红并改成「确认删除」。 */
function actionButton(h: H, handlers: PanelHandlers, key: string, action: WorkbenchAction, onClick: () => void) {
  const write = rowWriteOf(action)
  const armed = write === 'delete' && !!handlers.armed?.(key)
  return button(h, armed ? '确认删除' : actionLabel(handlers, action), onClick, handlers.sending.has(key), key, armed ? 'armed' : write === 'delete' ? 'danger' : 'default')
}

const muted = { color: 'var(--ee-muted)', fontSize: 12 }
const card = {
  border: '1px solid var(--ee-border)', borderRadius: 14, padding: '14px 16px',
  background: 'var(--dsw-alias-settings-card-fill)',
  boxSizing: 'border-box' as const, minWidth: 0, height: '100%',
}
const warn = 'var(--dsw-alias-state-warn-primary)'
/** 图表序列的颜色：亮色、暗色背景上都看得清 */
export const seriesColors = ['#10a37f', '#3b82f6', '#f59e0b', '#8b5cf6']
const widgetNames: Record<WorkbenchWidget['type'], string> = { metric: '指标', table: '表格', chart: '图表', checklist: '清单', form: '表单', actions: '快捷按钮', markdown: '说明', heading: '', board: 'AI 看板' }
const statusTones = { good: 'success', warn: 'warning', bad: 'danger', neutral: 'neutral' } as const

/**
 * 面板的样式表：变量、动画、12 栏网格与容器查询（窄面板三指标 3 列对称不截断、四指标 2×2 对称）、
 * 悬停与焦点效果。内联样式写不了这些，所以放在面板里的一个 <style> 里，类名都带 ent- 前缀。
 */
export const panelCss = [
  '@keyframes ent-in{from{opacity:.2;transform:translateY(3px)}to{opacity:1;transform:none}}',
  '@keyframes ent-pulse{0%,100%{opacity:.45}50%{opacity:.9}}',
  '.ent-root{container-type:inline-size;--ee-accent:#10a37f;--ee-border:var(--dsw-alias-settings-card-stroke);--ee-border-strong:var(--dsw-alias-border-l3);--ee-soft:var(--dsw-alias-bg-layer-2);--ee-muted:var(--dsw-alias-label-secondary)}',
  '.ent-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:11px;align-items:stretch}',
  '.ent-grid>.ent-w{grid-column:span 12;min-width:0}',
  '.ent-grid>.ent-w-metric{grid-column:span 6}',
  '.ent-grid>.ent-w-metric.ent-w-third{grid-column:span 4}',
  '@container (max-width:260px){.ent-grid>.ent-w-metric.ent-w-third{grid-column:span 12}}',
  '@container (min-width:580px){.ent-grid>.ent-w-quarter{grid-column:span 3}.ent-grid>.ent-w-third{grid-column:span 4}.ent-grid>.ent-w-half{grid-column:span 6}.ent-grid>.ent-w-wide{grid-column:span 8}.ent-grid>.ent-w-full{grid-column:span 12}.ent-grid>[data-widget="table"].ent-w-half{grid-column:span 12}.ent-grid{gap:14px}}',
  '@container (min-width:920px){.ent-grid>[data-widget="table"].ent-w-half{grid-column:span 6}}',
  '.ent-row-actions-inline{display:inline-flex;gap:6px}',
  '.ent-row-actions-col{display:inline-flex;gap:6px}',
  '.ent-row-actions-hint{display:inline-flex}',
  '.ent-row-actions-drawer{display:flex;flex-wrap:wrap;gap:6px;padding-top:4px;border-top:1px solid var(--ee-border)}',
  '@container (max-width:720px){.ent-row-actions-col{display:none}}',
  '@container (min-width:721px){.ent-row-actions-hint,.ent-row-actions-drawer{display:none}}',
  '.ent-card{transition:border-color .16s ease,box-shadow .16s ease}',
  '.ent-card:hover{border-color:color-mix(in srgb,var(--ee-accent) 32%,var(--ee-border))}',
  '.ent-card .ent-metric-refresh{opacity:.3;transition:opacity .15s ease;padding-inline:4px!important;min-width:22px!important;height:22px!important}',
  '.ent-card:hover .ent-metric-refresh,.ent-card .ent-metric-refresh:focus-visible{opacity:1}',
  '.ent-card-board{border-left:3px solid var(--ee-accent)!important}',
  '.ent-root .ent-danger{color:var(--dsw-alias-state-error-primary)}.ent-root .ent-armed{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary);--dsw-alias-button-primary-hover:var(--dsw-alias-state-error-primary)}',
  '.ent-root .ent-tile{justify-content:space-between;text-align:start;min-width:0;height:auto;min-height:38px;padding:7px 11px;border-radius:10px;transition:border-color .15s ease,background-color .15s ease}',
  '.ent-root .ent-tile:hover:not(:disabled){border-color:color-mix(in srgb,var(--ee-accent) 55%,var(--ee-border));background:color-mix(in srgb,var(--ee-accent) 8%,transparent)}',
  '.ent-root .ent-tile svg{flex:none;opacity:.65}',
  '.ent-root .ent-icon{padding-inline:6px}.ent-root .ent-checked span{color:var(--ee-muted);text-decoration:line-through}',
  '.ent-row{transition:background .12s}.ent-row:hover{background:var(--ee-soft)}',
  '.ent-bar{transition:filter .15s ease}.ent-bar:hover{filter:brightness(1.12)}',
  '.ent-table-search{width:100%;box-sizing:border-box;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--ee-border);background:var(--ee-soft);color:inherit;font:inherit;font-size:12px;margin-bottom:8px;outline:none;transition:border-color .15s ease}',
  '.ent-table-search:focus{border-color:var(--ee-accent)}',
  '.ent-table-search::placeholder{color:var(--ee-muted);opacity:.75}',
  '.ent-input:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--ee-accent));outline-offset:2px}',
  '@media(prefers-reduced-motion:reduce){.ent-root *{animation:none!important;transition:none!important}}',
].join('')

function button(h: H, label: string, onClick: () => void, disabled = false, key?: string, variant: 'default' | 'primary' | 'danger' | 'armed' = 'default') {
  const filled = variant === 'primary' || variant === 'armed'
  const className = variant === 'danger' ? 'ent-danger' : variant === 'armed' ? 'ent-armed' : undefined
  return h(Button, { key, size: 'sm', variant: filled ? 'primary' : 'outline', onClick, disabled, className }, label)
}

function refreshButton(h: H, onClick: () => void, className = 'ent-icon') {
  return h(Button, {
    size: 'sm', onClick, 'aria-label': '刷新', title: '刷新', className,
    icon: h(IconRefreshOutlineRegular, { size: 13, 'aria-hidden': true }),
  })
}

function header(h: H, widget: WorkbenchWidget, refresh?: () => void, aside?: any) {
  return h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10, minHeight: 22 } },
    h('strong', { style: { fontSize: 13.5, fontWeight: 600, letterSpacing: '-0.005em', minWidth: 0, lineHeight: 1.35, overflowWrap: 'anywhere' } }, widget.title || widgetNames[widget.type]),
    h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
      aside ?? null,
      refresh ? refreshButton(h, refresh) : null))
}

/** 状态标签：带颜色的小圆点 + 文字，颜色按文字里的关键词选。 */
export function statusPill(h: H, value: unknown, text: string) {
  const tone = statusTone(value)
  return h('span', { 'data-status': tone }, h(Tag, { tone: statusTones[tone] }, text))
}

/** 单元格：status 格式显示成标签，其余按格式出文字。 */
function cell(h: H, value: unknown, format?: string) {
  const text = formatValue(value, format === 'status' ? undefined : format)
  return format === 'status' && text !== '—' ? statusPill(h, value, text) : text
}

/** 骨架屏：几条呼吸的灰条，按组件的样子排。 */
export function skeleton(h: H, shape: 'metric' | 'rows' | 'chart' = 'rows') {
  const bar = (key: number, width: string, height = 10) => h('div', { key, style: { width, height, borderRadius: 4, background: 'color-mix(in srgb, currentColor 12%, transparent)', animation: 'ent-pulse 1.4s ease-in-out infinite' } })
  const bars = shape === 'metric' ? [bar(0, '45%', 22), bar(1, '30%', 8)]
    : shape === 'chart' ? [bar(0, '100%', 90)]
      : [bar(0, '90%'), bar(1, '75%'), bar(2, '82%')]
  return h('div', { 'data-state': 'loading', 'aria-busy': 'true', style: { display: 'grid', gap: 7, padding: '2px 0' } },
    ...bars,
    h('span', { style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' } }, '加载中…'))
}

/** 加载中、出错、无权限三种状态；返回 null 表示数据已就绪。简单场景用。 */
export function stateNote(h: H, state: WidgetState | undefined) {
  if (!state || state.status === 'loading') return skeleton(h)
  if (state.status === 'forbidden') return h('div', { 'data-state': 'forbidden', style: muted }, '无权限：你没有这个数据源的使用权限')
  if (state.status === 'error') return h('div', { 'data-state': 'error', style: { ...muted, color: warn, opacity: 1, overflowWrap: 'anywhere' } }, `取数失败：${state.error}`)
  return null
}

/**
 * 有数据源的组件的四种状态：加载中（骨架屏）、无权限（缺什么、去申请）、出错（原因 + 重试）；
 * 数据就绪返回 null，空数据由各组件调 emptyView。
 */
export function stateView(h: H, index: number, widget: WorkbenchWidget, state: WidgetState | undefined, handlers: PanelHandlers, shape: 'metric' | 'rows' | 'chart' = 'rows') {
  if (!state || state.status === 'loading') return skeleton(h, shape)
  if (state.status === 'forbidden') {
    const connection = widget.source?.connection ?? ''
    const href = connection ? handlers.requestHref?.(connection) : undefined
    return h('div', { 'data-state': 'forbidden', style: { fontSize: 12, display: 'grid', gap: 4 } },
      h('span', { style: { opacity: 0.8 } }, `无权限：你还没有「${connection || '这个数据源'}」里「${widget.source?.tool ?? ''}」的使用权限。`),
      href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', style: { color: 'inherit', textDecoration: 'underline', width: 'fit-content' } }, '去申请权限 ↗') : h('span', { style: muted }, '请联系管理员开通。'))
  }
  if (state.status === 'error') {
    return h('div', { 'data-state': 'error', role: 'alert', style: { fontSize: 12, display: 'grid', gap: 6, justifyItems: 'start' } },
      h('span', { style: { color: warn, overflowWrap: 'anywhere' } }, `取数失败：${state.error}`),
      button(h, '重试', () => handlers.refresh(index), false, 'retry'))
  }
  return null
}

/** 空状态：一句说明 + 一个建议操作（配置里没写时给默认说明）。 */
export function emptyView(h: H, index: number, widget: WorkbenchWidget, handlers: PanelHandlers, fallback = '暂无数据') {
  const action = widget.empty?.action
  const key = `${index}:empty`
  return h('div', { 'data-state': 'empty', style: { display: 'grid', gap: 8, justifyItems: 'center', textAlign: 'center', fontSize: 12, padding: '18px 14px', borderRadius: 11, border: '1px dashed var(--ee-border-strong)', background: 'var(--ee-soft)' } },
    h('span', { style: { color: 'var(--ee-muted)', lineHeight: 1.6, maxWidth: 360 } }, widget.empty?.text || fallback),
    action ? button(h, actionLabel(handlers, action), () => handlers.send(key, action, {}), handlers.sending.has(key), key) : null)
}

export function metricView(h: H, widget: WorkbenchWidget, state: WidgetState | undefined, refresh: () => void, handlers?: PanelHandlers, index = 0) {
  const note = handlers ? stateView(h, index, widget, state, handlers, 'metric') : stateNote(h, state)
  const title = widget.title || widgetNames.metric
  let body = note
  if (!note) {
    const value = getPath((state as any).value, widget.field)
    const numVal = typeof value === 'number' ? value : Number(value)
    const alertActive = /异常|高危|缺货|告警|预警|待办/.test(title) && Number.isFinite(numVal) && numVal > 0
    const text = formatValue(value, widget.format)
    const delta = widget.delta_field ? formatDelta(getPath((state as any).value, widget.delta_field)) : undefined
    const deltaColor = delta?.direction === 'up' ? 'var(--dsw-alias-state-success-primary)' : delta?.direction === 'down' ? 'var(--dsw-alias-state-error-primary)' : 'currentColor'
    body = h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
      // key 跟着值走：值变了重新挂载，播一次淡入
      h('span', { key: text, 'data-value': text, style: { fontSize: 24, lineHeight: 1.15, fontWeight: 650, letterSpacing: '-0.025em', fontVariantNumeric: 'tabular-nums', color: alertActive ? 'var(--dsw-alias-state-warn-primary)' : undefined, animation: 'ent-in .35s ease-out' } }, text),
      delta ? h('span', { style: { fontSize: 11, fontWeight: 500, padding: '1px 6px', borderRadius: 999, color: deltaColor, background: `color-mix(in srgb, ${deltaColor} 12%, transparent)`, opacity: delta.direction === 'flat' ? 0.7 : 1 } }, delta.text) : null)
  }
  return h('section', { className: 'ent-card', style: { ...card, padding: '11px 12px 13px', position: 'relative' } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginBottom: 6 } },
      h('span', { title, style: { fontSize: 11.5, fontWeight: 500, color: 'var(--ee-muted)', minWidth: 0, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
      refreshButton(h, refresh, 'ent-icon ent-metric-refresh')),
    body)
}

const th = { textAlign: 'left' as const, padding: '8px 10px', borderBottom: '1px solid var(--ee-border)', whiteSpace: 'nowrap' as const, fontWeight: 500, fontSize: 11.5, color: 'var(--ee-muted)', background: 'var(--ee-soft)' }
const td = { padding: '9px 10px', borderBottom: '1px solid var(--ee-border)', fontVariantNumeric: 'tabular-nums' as const, whiteSpace: 'nowrap' as const, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'middle' as const }

export function tableView(h: H, index: number, widget: WorkbenchWidget, state: WidgetState | undefined, handlers: PanelHandlers) {
  const note = stateView(h, index, widget, state, handlers)
  const columns = widget.columns ?? []
  const actions = widget.row_actions ?? []
  const detail = widget.detail ?? []
  const open = handlers.expandedRow?.(index)
  const filterQuery = handlers.tableFilter?.(index) ?? ''
  let body: any = note
  let count: any = null
  if (!note) {
    const { rows: allRows, total } = tableRows((state as any).value, widget.rows, Infinity)
    const indexedRows = allRows.map((row, origIndex) => {
      const rowKey = row && typeof row === 'object' && row.id != null && row.id !== ''
        ? `id:${String(row.id)}`
        : `idx:${origIndex}`
      return { row, origIndex, rowKey }
    })
    const kw = filterQuery.trim().toLowerCase()
    const matched = kw
      ? indexedRows.filter(({ row }) => {
          const fields = [...columns, ...detail]
          return fields.some(f => String(getPath(row, f.field) ?? '').toLowerCase().includes(kw))
        })
      : indexedRows
    const shown = matched.slice(0, 50)
    const expandable = detail.length > 0 || actions.length > 0
    const span = columns.length + (actions.length ? 1 : 0) + (expandable ? 1 : 0)
    if (allRows.length) {
      const label = kw ? `${matched.length}/${total} 条` : `${total} 条`
      count = h('span', { style: { fontSize: 11, fontWeight: 550, fontVariantNumeric: 'tabular-nums', padding: '1px 7px', borderRadius: 999, background: 'var(--ee-soft)', color: 'var(--ee-muted)' } }, label)
    }
    const searchBox = (allRows.length > 4 || Boolean(filterQuery)) && handlers.setTableFilter
      ? h('input', {
          type: 'search',
          className: 'ent-table-search',
          'aria-label': `筛选 ${widget.title || '表格'}`,
          placeholder: `快速筛选 ${total} 条记录（名称、编码、状态…）`,
          value: filterQuery,
          onChange: (event: { currentTarget: { value: string } }) => handlers.setTableFilter?.(index, event.currentTarget.value),
        })
      : null
    const tableContent = allRows.length === 0
      ? emptyView(h, index, widget, handlers)
      : shown.length === 0
        ? h('div', { style: { ...muted, padding: '16px 12px', textAlign: 'center' } }, `没有匹配「${filterQuery.trim()}」的记录`)
        : h('div', { style: { overflowX: 'auto', margin: '0 -16px', borderTop: '1px solid var(--ee-border)' } },
            h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 } },
              h('thead', null, h('tr', null,
                expandable ? h('th', { key: 'toggle', style: { ...th, width: 18, paddingLeft: 14, paddingRight: 0 } }) : null,
                ...columns.map((column, c) => h('th', { key: c, style: { ...th, paddingLeft: c === 0 && !expandable ? 16 : 10, textAlign: column.format === 'money' || column.format === 'number' || column.format === 'compact' ? 'right' : 'left' } }, column.title)),
                actions.length ? h('th', { key: 'actions', style: { ...th, paddingRight: 16, textAlign: 'right' } }, '操作') : null)),
              h('tbody', null, ...shown.flatMap(({ row, rowKey }, r) => {
                const expanded = typeof open === 'number' ? open === r : open === rowKey
                const line = h('tr', { key: rowKey, className: 'ent-row', style: { cursor: expandable ? 'pointer' : 'default', background: expanded ? 'var(--ee-soft)' : undefined }, onClick: expandable ? () => handlers.toggleRow?.(index, rowKey) : undefined },
                  expandable ? h('td', { key: 'toggle', style: { ...td, padding: '9px 0 9px 14px', color: 'var(--ee-muted)' } }, h(Button, {
                    size: 'sm', className: 'ent-icon', 'aria-expanded': expanded, 'aria-label': expanded ? '收起详情' : '展开详情',
                    onClick: (event: any) => { event.stopPropagation(); handlers.toggleRow?.(index, rowKey) },
                    icon: h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 13, 'aria-hidden': true }),
                  })) : null,
                  ...columns.map((column, c) => {
                    const value = getPath(row, column.field)
                    const numeric = column.format === 'money' || column.format === 'number' || column.format === 'compact'
                    return h('td', { key: c, style: { ...td, paddingLeft: c === 0 && !expandable ? 16 : 10, fontWeight: c === 0 ? 550 : 400, textAlign: numeric ? 'right' : 'left' }, title: String(formatValue(value, column.format === 'status' ? undefined : column.format) ?? '') }, cell(h, value, column.format))
                  }),
                  actions.length ? h('td', { key: 'actions', style: { ...td, paddingRight: 16, textAlign: 'right', maxWidth: 'none' }, onClick: (event: any) => event?.stopPropagation?.() },
                    h('span', { className: expandable ? 'ent-row-actions-col' : 'ent-row-actions-inline' },
                      ...actions.map((action, a) => {
                        const key = `${index}:row:${rowKey}:${a}`
                        return actionButton(h, handlers, key, action, () => handlers.send(key, action, { row }))
                      })),
                    expandable ? h('span', { className: 'ent-row-actions-hint' }, button(h, expanded ? '收起 ▴' : '操作 ▾', () => handlers.toggleRow?.(index, rowKey), false, 'hint')) : null) : null)
                if (!expanded) return [line]
                const allDetail = detail.length > 0 ? detail : columns
                return [line, h('tr', { key: `${rowKey}:detail` }, h('td', { colSpan: span, style: { padding: '12px 16px 14px 36px', borderBottom: '1px solid var(--ee-border)', background: 'var(--ee-soft)' } },
                  h('div', { style: { display: 'grid', gap: 10, animation: 'ent-in .2s ease-out' } },
                    h('dl', { 'data-detail': r, style: { margin: 0, display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '6px 16px', fontSize: 12.5 } },
                      ...allDetail.flatMap((field, f) => [
                        h('dt', { key: `t${f}`, style: { color: 'var(--ee-muted)' } }, field.title),
                        h('dd', { key: `d${f}`, style: { margin: 0, overflowWrap: 'anywhere' } }, cell(h, getPath(row, field.field), field.format)),
                      ])),
                    actions.length ? h('div', { className: 'ent-row-actions-drawer' },
                      ...actions.map((action, a) => {
                        const key = `${index}:row:${rowKey}:${a}`
                        return actionButton(h, handlers, key, action, () => handlers.send(key, action, { row }))
                      })) : null)))]
              }))),
            matched.length > shown.length ? h('div', { style: { ...muted, padding: '8px 16px 0' } }, `共 ${matched.length} 行，只显示前 ${shown.length} 行`) : null)
    body = searchBox ? h('div', null, searchBox, tableContent) : tableContent
  }
  return h('section', { className: 'ent-card', style: { ...card, paddingBottom: note || !count ? 14 : 8 } }, header(h, widget, () => handlers.refresh(index), count), body)
}

/** 图表：SVG 自己画（折线、柱状、饼图），不引入图表库。 */
export function chartView(h: H, index: number, widget: WorkbenchWidget, state: WidgetState | undefined, handlers: PanelHandlers) {
  const note = stateView(h, index, widget, state, handlers, 'chart')
  let body: any = note
  if (!note) {
    const data = chartSeries((state as any).value, widget)
    body = data.labels.length === 0 ? emptyView(h, index, widget, handlers) : widget.chart === 'pie' ? pieChart(h, index, widget, handlers, data) : xyChart(h, widget.chart === 'bar' ? 'bar' : 'line', data)
  }
  return h('section', { className: 'ent-card', style: card }, header(h, widget, () => handlers.refresh(index)), body)
}

type ChartData = ReturnType<typeof chartSeries>

function legend(h: H, items: { label: string; color: string; value?: string }[]) {
  return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginTop: 6, fontSize: 11 } },
    ...items.map((item, i) => h('span', { key: i, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
      h('span', { style: { width: 8, height: 8, borderRadius: 2, background: item.color, display: 'inline-block' } }),
      item.label,
      item.value ? h('span', { style: { opacity: 0.6 } }, item.value) : null)))
}

function niceMax(max: number) {
  if (max <= 0) return 1
  const step = 10 ** Math.floor(Math.log10(max))
  return Math.ceil(max / step) * step
}

function xyChart(h: H, kind: 'line' | 'bar', data: ChartData) {
  const W = 480, H = 192, left = 44, bottom = 24, top = 18, right = 8
  const rawMax = Math.max(0, ...data.series.flatMap(s => s.values))
  const max = data.series[0]?.format === 'percent' && rawMax <= 1 && rawMax > 0
    ? Math.max(0.01, Math.ceil(rawMax * 20) / 20)
    : niceMax(rawMax)
  const n = data.labels.length
  const plotW = W - left - right, plotH = H - top - bottom
  const y = (v: number) => top + plotH - (Math.max(0, v) / max) * plotH
  const slot = plotW / Math.max(n, 1)
  const xMid = (i: number) => left + slot * i + slot / 2
  const fmtFor = (v: number, format?: string) => {
    if (format === 'percent') return formatValue(v, 'percent')
    if (format === 'money' || format === 'compact') return formatValue(v, 'compact')
    return formatValue(v, 'number')
  }
  const axisFmt = (v: number) => fmtFor(v, data.series[0]?.format)
  const grid = [0, 0.5, 1].map(f => h('g', { key: `g${f}` },
    h('line', { x1: left, x2: W - right, y1: y(max * f), y2: y(max * f), stroke: 'currentColor', strokeOpacity: f === 0 ? 0.28 : 0.09, strokeDasharray: f === 0 ? undefined : '3 3' }),
    h('text', { x: left - 6, y: y(max * f) + 3.5, textAnchor: 'end', fontSize: 10, fill: 'currentColor', fillOpacity: 0.58 }, axisFmt(max * f))))
  const showBarVals = kind === 'bar' && n <= 8 && data.series.length <= 2
  const marks = data.series.flatMap((s, si) => {
    const color = seriesColors[si % seriesColors.length]
    if (kind === 'bar') {
      const groupW = slot * 0.68
      const gap = data.series.length > 1 ? Math.min(3, groupW * 0.15) : 0
      const barW = Math.max(1.5, (groupW - gap * (data.series.length - 1)) / data.series.length)
      return s.values.flatMap((v, i) => {
        const bx = left + slot * i + (slot - groupW) / 2 + (barW + gap) * si
        const by = y(v)
        const bh = Math.max(top + plotH - by, 2)
        const rect = h('rect', { key: `b${si}-${i}`, className: 'ent-bar', x: bx, y: by, width: barW, height: bh, rx: Math.min(4, barW / 2), fill: color, fillOpacity: 0.92 },
          h('title', null, `${data.labels[i]} · ${s.title}：${formatValue(v, s.format)}`))
        if (!showBarVals) return [rect]
        return [
          rect,
          h('text', { key: `bv${si}-${i}`, x: bx + barW / 2, y: Math.max(by - 4, 10), textAnchor: 'middle', fontSize: 9.5, fontWeight: 600, fill: 'currentColor', fillOpacity: 0.72 }, fmtFor(v, s.format)),
        ]
      })
    }
    const points = s.values.map((v, i) => `${xMid(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
    const area = si === 0 && n > 1 ? h('polygon', { key: `a${si}`, points: `${xMid(0).toFixed(1)},${(top + plotH).toFixed(1)} ${points} ${xMid(n - 1).toFixed(1)},${(top + plotH).toFixed(1)}`, fill: color, fillOpacity: 0.1 }) : null
    return [
      area,
      h('polyline', { key: `l${si}`, points, fill: 'none', stroke: color, strokeWidth: 2.2, strokeLinejoin: 'round', strokeLinecap: 'round' }),
      ...s.values.map((v, i) => h('circle', { key: `c${si}-${i}`, cx: xMid(i), cy: y(v), r: n > 24 ? 1.8 : 3, fill: color },
        h('title', null, `${data.labels[i]} · ${s.title}：${formatValue(v, s.format)}`))),
    ]
  })
  const ticks = n <= 1 ? [0] : n <= 6 ? data.labels.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1]
  const shortLabel = (lbl: string) => {
    const asciiOnly = /^[\x20-\x7e]+$/.test(lbl)
    const maxLen = asciiOnly ? 11 : 7
    return n >= 5 && lbl.length > maxLen ? `${lbl.slice(0, maxLen - 1)}…` : lbl
  }
  const xLabels = ticks.map(i => h('text', { key: `x${i}`, x: xMid(i), y: H - 5, textAnchor: 'middle', fontSize: 10, fill: 'currentColor', fillOpacity: 0.65 },
    shortLabel(data.labels[i]),
    h('title', null, data.labels[i])))
  return h('div', null,
    h('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': data.series.map(s => s.title).join('、'), style: { display: 'block', overflow: 'visible', maxHeight: 240 } }, ...grid, ...marks, ...xLabels),
    data.series.length > 1 ? legend(h, data.series.map((s, i) => ({ label: s.title, color: seriesColors[i % seriesColors.length] }))) : null)
}

function pieChart(h: H, index: number, widget: WorkbenchWidget, handlers: PanelHandlers, data: ChartData) {
  const series = data.series[0]
  const values = series?.values.map(v => Math.max(0, v)) ?? []
  const total = values.reduce((a, b) => a + b, 0)
  if (!total) return emptyView(h, index, widget, handlers)
  const R = 54, C = 60
  const palette = (i: number) => seriesColors[i % seriesColors.length]
  const shade = (i: number) => {
    const tier = Math.floor(i / seriesColors.length) % 3
    if (tier === 0) return palette(i)
    return `color-mix(in srgb, ${palette(i)} ${100 - 25 * tier}%, transparent)`
  }
  let angle = -Math.PI / 2
  const slices = values.map((v, i) => {
    const sweep = (v / total) * Math.PI * 2
    const a0 = angle
    angle += sweep
    const tip = `${data.labels[i]}：${formatValue(v, series.format)}（${Math.round((v / total) * 100)}%）`
    if (sweep >= Math.PI * 2 - 1e-6) return h('circle', { key: i, cx: C, cy: C, r: R, fill: shade(i) }, h('title', null, tip))
    const p = (a: number) => `${(C + R * Math.cos(a)).toFixed(2)} ${(C + R * Math.sin(a)).toFixed(2)}`
    return h('path', { key: i, d: `M ${C} ${C} L ${p(a0)} A ${R} ${R} 0 ${sweep > Math.PI ? 1 : 0} 1 ${p(angle)} Z`, fill: shade(i), stroke: 'var(--dsw-alias-settings-card-fill, transparent)', strokeWidth: 1 }, h('title', null, tip))
  })
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
    h('svg', { viewBox: '0 0 120 120', width: 120, height: 120, role: 'img', 'aria-label': series.title }, ...slices, h('circle', { cx: C, cy: C, r: 26, fill: 'var(--dsw-alias-settings-card-fill, Canvas)' })),
    h('div', { style: { flex: 1, minWidth: 120 } }, legend(h, data.labels.map((label, i) => ({ label, color: shade(i), value: `${Math.round((values[i] / total) * 100)}%` })))))
}

/** 清单：员工可以勾选；AI 也能用 ent_workbench 更新。勾选状态按会话保存在本机。 */
export function checklistView(h: H, index: number, widget: WorkbenchWidget, state: WidgetState | undefined, handlers: PanelHandlers) {
  const fromSource = !!widget.source && !widget.items?.length
  const note = fromSource ? stateView(h, index, widget, state, handlers) : null
  const items = note ? [] : checklistItems(widget, (state as any)?.value)
  const checked = handlers.checked?.(index) ?? []
  const done = items.filter(item => checked.includes(item.id)).length
  let body: any = note
  if (!note) {
    body = items.length === 0 ? emptyView(h, index, widget, handlers) : h('div', { style: { display: 'grid', gap: 10 } },
      h('div', { style: { height: 6, borderRadius: 999, background: 'var(--ee-soft)', overflow: 'hidden' } },
        h('div', { style: { width: `${(done / items.length) * 100}%`, height: '100%', borderRadius: 999, background: 'var(--ee-accent)', transition: 'width .3s ease-out' } })),
      h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 2 } },
        ...items.map((item) => {
          const on = checked.includes(item.id)
          return h('li', { key: item.id },
            h(Checkbox, {
              label: item.text, checked: on, onChange: () => handlers.toggleCheck?.(index, item.id),
              className: on ? 'ent-checked' : undefined,
            }))
        })))
  }
  const pct = items.length ? Math.round((done / items.length) * 100) : 0
  const progress = items.length ? h(Tag, { tone: done === items.length ? 'success' : 'neutral' }, `${done}/${items.length} · ${pct}%`) : null
  return h('section', { className: 'ent-card', style: card }, header(h, widget, fromSource ? () => handlers.refresh(index) : undefined, progress), body)
}

/** 分组标题：把后面几个组件归到一组。 */
export function headingView(h: H, widget: WorkbenchWidget) {
  return h('h3', { style: { margin: '8px 2px 0', fontSize: 14, fontWeight: 500, letterSpacing: '0.01em', display: 'flex', alignItems: 'center', gap: 8 } }, widget.title)
}

const selectStyle = { width: '100%', minHeight: 32, padding: '0 8px', borderRadius: 'var(--dsw-radius-md)', border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit' }

export function formView(h: H, index: number, widget: WorkbenchWidget, handlers: PanelHandlers) {
  const values = handlers.formValues(index)
  const fields = widget.fields ?? []
  const key = `${index}:form`
  const submit = () => {
    const error = checkForm(fields, values)
    handlers.setFormError(index, error)
    if (!error && widget.submit) handlers.send(key, widget.submit, { form: values })
  }
  const input = (field: (typeof fields)[number]) => {
    const common = {
      'aria-label': field.label,
      value: values[field.name] ?? '',
      onChange: (event: { currentTarget: { value: string } }) => handlers.setFormValue(index, field.name, event.currentTarget.value),
    }
    if (field.kind === 'select') {
      return h('select', { ...common, className: 'ent-input', style: selectStyle }, h('option', { value: '' }, '请选择'), ...(field.options ?? []).map(option => h('option', { key: option, value: option }, option)))
    }
    return h(Input, { ...common, type: field.kind === 'number' ? 'number' : field.kind === 'date' ? 'date' : 'text' })
  }
  return h('section', { className: 'ent-card', style: card },
    header(h, widget),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 170px), 1fr))', gap: '10px 12px' } },
      ...fields.map(field => h('label', { key: field.name, style: { display: 'grid', gap: 5, fontSize: 12, fontWeight: 500, alignContent: 'start' } },
        h('span', null, field.label, field.required ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, ' *') : null),
        input(field)))),
    handlers.formError(index) ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, marginTop: 8 } }, handlers.formError(index)) : null,
    h('div', { style: { marginTop: 12, display: 'flex', justifyContent: 'flex-end' } }, button(h, widget.submit ? actionLabel(handlers, widget.submit) || '提交' : '提交', submit, handlers.sending.has(key), undefined, 'primary')))
}

export function actionsView(h: H, index: number, widget: WorkbenchWidget, handlers: PanelHandlers) {
  return h('section', { className: 'ent-card', style: card },
    header(h, widget),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 144px), 1fr))', gap: 8 } },
      ...(widget.actions ?? []).map((action, a) => {
        const key = `${index}:action:${a}`
        const disabled = handlers.sending.has(key)
        return h(Button, {
          key, variant: 'outline', size: 'sm', disabled, className: 'ent-tile',
          onClick: () => handlers.send(key, action, {}),
        },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, overflow: 'hidden' } },
          h('span', { 'aria-hidden': true, style: { width: 6, height: 6, borderRadius: 999, background: 'var(--ee-accent)', flex: 'none' } }),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, actionLabel(handlers, action))),
        h(IconChevronRightOutlineRegular, { size: 13, 'aria-hidden': true }))
      })))
}

/** 说明文字里的一行：只认 **加粗**，其余按纯文字显示，不解析 HTML。 */
function inline(h: H, text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean)
  return parts.map((part, i) => (part.startsWith('**') && part.endsWith('**') && part.length > 4 ? h('strong', { key: i, style: { fontWeight: 500 } }, part.slice(2, -2)) : part))
}

/** 说明文字：段落、「- 」列表和 **加粗**，其余按纯文字显示（不解析 HTML）。 */
export function markdownView(h: H, widget: WorkbenchWidget) {
  const blocks: any[] = []
  let list: string[] = []
  const flush = () => {
    if (!list.length) return
    blocks.push(h('ul', { key: `l${blocks.length}`, style: { margin: 0, paddingLeft: 18, display: 'grid', gap: 3 } }, ...list.map((item, i) => h('li', { key: i }, ...inline(h, item)))))
    list = []
  }
  for (const line of (widget.text ?? '').split('\n')) {
    const item = /^\s*[-*]\s+(.*)$/.test(line) ? line.match(/^\s*[-*]\s+(.*)$/) : undefined
    if (item) {
      list.push(item[1])
      continue
    }
    flush()
    if (line.trim()) blocks.push(h('p', { key: `p${blocks.length}`, style: { margin: 0 } }, ...inline(h, line)))
  }
  flush()
  return h('section', { className: 'ent-card', style: card }, widget.title ? header(h, widget) : null, h('div', { style: { display: 'grid', gap: 6, fontSize: 12.5, lineHeight: 1.7, color: 'color-mix(in srgb, currentColor 85%, transparent)' } }, ...blocks))
}

/** AI 看板：内容只当文字显示，支持 **加粗**。 */
export function boardView(h: H, widget: WorkbenchWidget, board: Board | null | undefined) {
  let body: any
  const hasData = Boolean(board?.blocks?.length)
  if (!hasData) {
    body = h('div', { style: { ...muted, padding: '16px 14px', borderRadius: 10, border: '1px dashed var(--ee-border-strong)', background: 'var(--ee-soft)', textAlign: 'center', lineHeight: 1.65 } }, '点击上方「一键巡检」或向左侧 AI 提问，实时分析结论与核查清单将自动同步至此看板。')
  } else {
    body = h('div', { style: { display: 'grid', gap: 10 } },
      ...board!.blocks.map((block, b) => {
        if (block.type === 'text') return h('div', { key: b, style: { whiteSpace: 'pre-wrap', fontSize: 12.5, lineHeight: 1.7 } }, ...inline(h, block.text))
        if (block.type === 'list') return h('ul', { key: b, style: { margin: 0, paddingLeft: 18, display: 'grid', gap: 3, fontSize: 12.5, lineHeight: 1.7 } }, ...block.items.map((item, i) => h('li', { key: i }, ...inline(h, item))))
        return h('div', { key: b, style: { overflowX: 'auto', border: '1px solid var(--ee-border)', borderRadius: 10 } },
          h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 } },
            h('thead', null, h('tr', null, ...block.columns.map((column, c) => h('th', { key: c, style: th }, column)))),
            h('tbody', null, ...block.rows.map((row, r) => h('tr', { key: r, className: 'ent-row' }, ...row.map((value, c) => h('td', { key: c, style: { ...td, whiteSpace: 'normal', maxWidth: 'none', borderBottom: r === block.rows.length - 1 ? 0 : td.borderBottom } }, ...inline(h, value))))))))
      }),
      h('div', { style: { ...muted, fontSize: 11 } }, `实时同步于 ${new Date(board!.updatedAt).toLocaleString('zh-CN')}`))
  }
  return h('section', { className: `ent-card${hasData ? ' ent-card-board' : ''}`, style: card }, header(h, widget, undefined, h(Tag, { tone: hasData ? 'success' : 'info' }, hasData ? 'AI 已更新' : 'AI 看板')), body)
}

export interface PanelState {
  data: Record<number, WidgetState>
  board?: Board | null
  notice?: string
}

/** 没写宽度时按类型排：连续的几个指标平分一行（最多 4 个一行），其余占满。 */
export function widgetWidths(widgets: WorkbenchWidget[]): WidgetWidth[] {
  const out: WidgetWidth[] = widgets.map(w => w.width ?? 'full')
  for (let i = 0; i < widgets.length;) {
    if (widgets[i].type !== 'metric' || widgets[i].width) { i++; continue }
    let j = i
    while (j < widgets.length && widgets[j].type === 'metric' && !widgets[j].width) j++
    const run = j - i
    for (let k = i; k < j; k++) {
      const left = run - Math.floor((k - i) / 4) * 4
      const n = Math.min(left, 4)
      out[k] = n >= 4 ? 'quarter' : n === 3 ? 'third' : n === 2 ? 'half' : 'full'
    }
    i = j
  }
  return out
}

/** 一个业务面板窗格：12 栏网格的仪表盘，宽面板上按 width 并排，窄面板上叠成一列。 */
export function panelView(h: H, pane: WorkbenchPane, state: PanelState, handlers: PanelHandlers) {
  const widgets = pane.widgets ?? []
  const widths = widgetWidths(widgets)
  const render = (widget: WorkbenchWidget, index: number) => {
    switch (widget.type) {
      case 'metric': return metricView(h, widget, state.data[index], () => handlers.refresh(index), handlers, index)
      case 'table': return tableView(h, index, widget, state.data[index], handlers)
      case 'chart': return chartView(h, index, widget, state.data[index], handlers)
      case 'checklist': return checklistView(h, index, widget, state.data[index], handlers)
      case 'form': return formView(h, index, widget, handlers)
      case 'actions': return actionsView(h, index, widget, handlers)
      case 'markdown': return markdownView(h, widget)
      case 'heading': return headingView(h, widget)
      case 'board': return boardView(h, widget, state.board)
      default: return null
    }
  }
  return h('div', { 'data-ent-ui': 'workbench', className: 'ent-root', style: { padding: 14, fontSize: 13, overflowY: 'auto', height: '100%', boxSizing: 'border-box' } },
    h('style', { key: 'css' }, panelCss),
    state.notice ? h('p', { role: 'status', style: { margin: '0 0 12px', fontSize: 12, padding: '8px 12px', borderRadius: 8, background: 'color-mix(in srgb, var(--ee-accent) 9%, transparent)', border: '1px solid color-mix(in srgb, var(--ee-accent) 22%, transparent)', overflowWrap: 'anywhere' } }, state.notice) : null,
    h('div', { className: 'ent-grid' },
      ...widgets.map((widget, index) => {
        const width = widget.type === 'heading' ? 'full' : widths[index]
        // 窄面板里指标默认两个一行；明确写了 full 的指标照样占满
        const narrow = widget.type === 'metric' && width !== 'full' ? ' ent-w-metric' : ''
        return h('div', { key: `w${index}`, className: `ent-w ent-w-${width}${narrow}`, 'data-widget': widget.type }, render(widget, index))
      })))
}

/** 地址对应的应用或窗格已经不在目录里（被停用、改了配置）。 */
export function missingPaneView(h: H) {
  return h('div', { style: { padding: 16, fontSize: 13, opacity: 0.7 } }, '这个工作台已经不可用：应用可能已停用，或者工作台配置改了。可以关掉这个标签页。')
}
