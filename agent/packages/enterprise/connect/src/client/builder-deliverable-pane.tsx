import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconRefreshOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BuilderDeliverablesSnapshot } from '../builder-sessions.js'
import { checklistKey, fillPrompt, rowWriteOf, type PanelHandlers, type WidgetState, type WorkbenchAction } from '../workbench.js'
import type { WidgetData } from '../workbench-host.js'
import { panelView } from '../workbench-view.js'
import css from './builder-studio.module.css'

export interface BuilderDeliverablePaneProps {
  sessionId: string
  visible: boolean
  loadDeliverables: (appId?: number) => Promise<BuilderDeliverablesSnapshot>
  readWidgetData: (assetId: number, pane: string, widget: number) => Promise<WidgetData>
  linkApp: (appId: number, slug: string) => Promise<void>
  submitApp: (id: number, version: number) => Promise<{ ok: boolean; error?: string }>
  sendPromptToSession: (text: string) => Promise<void>
  openWeb: (url: string) => Promise<void>
  subscribeSessionIdle?: (listener: () => void) => () => void
}

function appStatusTag(status?: string, version?: number) {
  const ver = version ? ` v${version}` : ''
  switch (status) {
    case 'published': return <Tag tone="success">已上架{ver}</Tag>
    case 'pending': return <Tag tone="warning">待管理员审核{ver}</Tag>
    case 'rejected': return <Tag tone="danger">已驳回{ver}</Tag>
    default: return <Tag tone="info">部门草稿{ver}</Tag>
  }
}

function connectionTone(state: string): 'success' | 'warning' | 'danger' | 'neutral' {
  switch (state) {
    case 'ready':
    case 'authorized': return 'success'
    case 'authorize':
    case 'pending':
    case 'request': return 'warning'
    case 'disabled':
    case 'no-tools': return 'danger'
    default: return 'neutral'
  }
}

function connectionStateLabel(state: string): string {
  switch (state) {
    case 'ready': return '就绪'
    case 'authorized': return '已授权'
    case 'authorize': return '待个人授权'
    case 'pending': return '申请中'
    case 'request': return '可申请'
    case 'disabled': return '已停用'
    case 'no-tools': return '无可用工具'
    default: return state
  }
}

export function BuilderDeliverablePane({
  sessionId,
  visible,
  loadDeliverables,
  readWidgetData,
  linkApp,
  submitApp,
  sendPromptToSession,
  openWeb,
  subscribeSessionIdle,
}: BuilderDeliverablePaneProps) {
  const [snapshot, setSnapshot] = useState<BuilderDeliverablesSnapshot>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [widgetData, setWidgetData] = useState<Record<number, WidgetState>>({})
  const [forms, setForms] = useState<Record<number, Record<string, any>>>({})
  const [expanded, setExpanded] = useState<Record<number, number | string | undefined>>({})
  const [tableFilters, setTableFilters] = useState<Record<number, string>>({})
  const [checks, setChecks] = useState<Record<string, string[]>>({})
  const [sending, setSending] = useState<Set<string>>(() => new Set())
  const [armedSubmit, setArmedSubmit] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const seqRef = useRef<Record<number, number>>({})
  const refreshSeqRef = useRef(0)
  const selectedAppIdRef = useRef<number | undefined>(undefined)
  const loadedPreviewKeyRef = useRef('')
  const loadDeliverablesRef = useRef(loadDeliverables)
  loadDeliverablesRef.current = loadDeliverables
  const readWidgetDataRef = useRef(readWidgetData)
  readWidgetDataRef.current = readWidgetData
  const subscribeSessionIdleRef = useRef(subscribeSessionIdle)
  subscribeSessionIdleRef.current = subscribeSessionIdle
  const hasSubscription = Boolean(subscribeSessionIdle)

  const selectedApp = snapshot?.selectedApp
  const previewPane = useMemo(
    () => selectedApp?.workbench?.panes?.find(p => p.type === 'panel'),
    [selectedApp],
  )

  const fetchWidget = useCallback(async (assetId: number, paneId: string, index: number, opts?: { background?: boolean }) => {
    const seq = (seqRef.current[index] = (seqRef.current[index] ?? 0) + 1)
    if (opts?.background) {
      setWidgetData(cur => (cur[index]?.status === 'ready' ? cur : { ...cur, [index]: { status: 'loading' } }))
    } else {
      setWidgetData(cur => ({ ...cur, [index]: { status: 'loading' } }))
    }
    try {
      const result = await readWidgetDataRef.current(assetId, paneId, index)
      if (seqRef.current[index] !== seq) return
      const state: WidgetState = 'forbidden' in result
        ? { status: 'forbidden' }
        : 'error' in result
          ? { status: 'error', error: String(result.error) }
          : { status: 'ready', value: result.value }
      setWidgetData(cur => ({ ...cur, [index]: state }))
    } catch (err) {
      if (seqRef.current[index] !== seq) return
      setWidgetData(cur => ({ ...cur, [index]: { status: 'error', error: err instanceof Error ? err.message : '取数失败' } }))
    }
  }, [])

  const refreshAll = useCallback(async (explicitAppId?: number, opts?: { background?: boolean }) => {
    const seq = ++refreshSeqRef.current
    if (!opts?.background) {
      setLoading(true)
      setError('')
    }
    try {
      const next = await loadDeliverablesRef.current(explicitAppId ?? selectedAppIdRef.current)
      if (refreshSeqRef.current !== seq) return
      setError('')
      setSnapshot(next)
      selectedAppIdRef.current = next.selectedApp?.id
      const pane = next.selectedApp?.workbench?.panes?.find(p => p.type === 'panel')
      const nextPreviewKey = `${next.selectedApp?.id ?? ''}:${pane?.id ?? ''}:${pane?.widgets?.length ?? 0}`
      const previewChanged = nextPreviewKey !== loadedPreviewKeyRef.current
      loadedPreviewKeyRef.current = nextPreviewKey
      if (!opts?.background || previewChanged) {
        setWidgetData({})
      }
      if (next.selectedApp && pane) {
        (pane.widgets ?? []).forEach((w, idx) => {
          if (w.source) void fetchWidget(next.selectedApp!.id, pane.id, idx, { background: Boolean(opts?.background && !previewChanged) })
        })
      }
      if (!pane && next.connections.length > 0) setConnectionsOpen(true)
    } catch (err) {
      if (refreshSeqRef.current !== seq) return
      if (!opts?.background) {
        setError(err instanceof Error ? err.message : '无法加载会话成果')
      }
    } finally {
      if (!opts?.background && refreshSeqRef.current === seq) setLoading(false)
    }
  }, [fetchWidget])

  useEffect(() => {
    refreshSeqRef.current += 1
    selectedAppIdRef.current = undefined
    loadedPreviewKeyRef.current = ''
    setArmedSubmit(false)
    setNotice('')
    setWidgetData({})
    void refreshAll()
  }, [sessionId, refreshAll])

  useEffect(() => {
    if (!visible || !hasSubscription) return
    return subscribeSessionIdleRef.current?.(() => {
      void refreshAll(selectedAppIdRef.current, { background: true })
    })
  }, [visible, sessionId, hasSubscription, refreshAll])

  const handleSelectApp = async (nextId: number) => {
    selectedAppIdRef.current = nextId
    setArmedSubmit(false)
    const found = snapshot?.apps.find(a => a.id === nextId)
    if (found) {
      void linkApp(found.id, found.slug).catch(() => {})
    }
    await refreshAll(nextId)
  }

  const handleSubmitForReview = async () => {
    if (!selectedApp) return
    if (!armedSubmit) {
      setArmedSubmit(true)
      return
    }
    setSubmitting(true)
    setNotice('')
    try {
      const res = await submitApp(selectedApp.id, selectedApp.version)
      if (!res.ok) {
        setNotice(res.error || '提交审核失败')
      } else {
        setArmedSubmit(false)
        setNotice(`已提交「${selectedApp.title}」v${selectedApp.version} 到管理后台审核`)
        await refreshAll(selectedApp.id)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handlers: PanelHandlers | undefined = selectedApp && previewPane ? {
    sending,
    refresh: index => void fetchWidget(selectedApp.id, previewPane.id, index),
    send: (key: string, action: WorkbenchAction, values: { row?: any; form?: Record<string, any> }) => {
      if (sending.has(key)) return
      if (action.table && values.form) {
        setNotice('预览模式不向应用自带表写入真实数据；提交上架后可在正式工作台使用。')
        return
      }
      if (values.row && rowWriteOf(action)) {
        setNotice('预览模式默认拦截直接写表按钮；请在主控对话内试跑或上架后使用。')
        return
      }
      const prompt = fillPrompt(action.prompt, values)
      if (!prompt) return
      setSending(cur => new Set(cur).add(key))
      setNotice('')
      void sendPromptToSession(prompt)
        .then(() => { setNotice(`已将预览动作发往主控：${action.label}`) })
        .catch(() => { setNotice('未能发往当前主控会话，请确认主控会话处于打开状态') })
        .finally(() => {
          setSending(cur => {
            const next = new Set(cur)
            next.delete(key)
            return next
          })
        })
    },
    formValues: index => forms[index] ?? {},
    setFormValue: (index, name, value) => setForms(cur => ({ ...cur, [index]: { ...(cur[index] ?? {}), [name]: value } })),
    formError: () => '',
    setFormError: () => {},
    checked: index => checks[checklistKey(previewPane.id, index)] ?? [],
    toggleCheck: (index, id) => {
      const k = checklistKey(previewPane.id, index)
      setChecks(cur => {
        const list = cur[k] ?? []
        return { ...cur, [k]: list.includes(id) ? list.filter(x => x !== id) : [...list, id] }
      })
    },
    expandedRow: index => expanded[index],
    toggleRow: (index, row) => setExpanded(cur => ({ ...cur, [index]: cur[index] === row ? undefined : row })),
    tableFilter: index => tableFilters[index] ?? '',
    setTableFilter: (index, query) => setTableFilters(cur => ({ ...cur, [index]: query })),
  } : undefined

  const isDraft = selectedApp?.status === 'draft'
  const needsConnectionGates = Boolean(snapshot?.gates?.lastReplay)
    || (snapshot?.linkedConnections?.length ?? 0) > 0
  const hasEnterpriseArtifacts = needsConnectionGates
    || Boolean(snapshot?.gates?.lastValidate)
    || Boolean(selectedApp)
  const showEnterpriseGates = hasEnterpriseArtifacts
  const showConnectionsDrawer = needsConnectionGates || (snapshot?.connections.length ?? 0) > 0

  return (
    <div className={css.delivRoot} data-ent-ui="builder-deliverable">
      <header className={css.delivHeader}>
        <div className={css.delivTitleBlock}>
          <h2>{selectedApp ? selectedApp.title : '成果与交付'}</h2>
          {selectedApp && appStatusTag(selectedApp.status, selectedApp.version)}
        </div>
        <div className={css.delivControls}>
          {snapshot && snapshot.apps.length > 0 && (
            <select
              className={css.delivSelect}
              aria-label="切换预览的微应用草稿"
              value={selectedApp?.id ? String(selectedApp.id) : ''}
              onChange={(e) => {
                const nextId = Number(e.target.value)
                if (Number.isInteger(nextId) && nextId > 0) void handleSelectApp(nextId)
              }}
            >
              {!selectedApp && <option value="">选择已有应用草稿…</option>}
              {snapshot.apps.map(a => (
                <option key={a.id} value={a.id}>{a.title} ({a.slug})</option>
              ))}
            </select>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-label="刷新成果预览"
            title="刷新微应用草稿与连接列表"
            disabled={loading}
            icon={<IconRefreshOutlineRegular size={14} aria-hidden="true" />}
            onClick={() => { void refreshAll(selectedApp?.id) }}
          />
        </div>
      </header>

      <div className={css.delivBody}>
        {error && <p className={css.notice} role="alert">{error}</p>}
        {notice && <p className={css.notice} role="status">{notice}</p>}

        {showEnterpriseGates && (
          <div className={css.delivGates} aria-label="交付门禁检查">
            {needsConnectionGates && (
              <>
                <div className={css.delivGateItem} title={snapshot?.gates?.lastReplay?.summary ?? '尚未运行 ent_connect replay'}>
                  <span>Replay 实测</span>
                  <Tag tone={snapshot?.gates?.lastReplay ? (snapshot.gates.lastReplay.ok ? 'success' : 'danger') : 'neutral'}>
                    {snapshot?.gates?.lastReplay ? (snapshot.gates.lastReplay.ok ? '通过' : '失败') : '待实测'}
                  </Tag>
                </div>
                <div className={css.delivGateItem} title={snapshot?.linkedConnections?.join('、') || '暂无本会话关联连接'}>
                  <span>会话连接</span>
                  <Tag tone={(snapshot?.linkedConnections.length ?? 0) > 0 ? 'success' : 'neutral'}>
                    {(snapshot?.linkedConnections.length ?? 0) > 0 ? `${snapshot!.linkedConnections.length} 个已建连` : '待建连'}
                  </Tag>
                </div>
              </>
            )}
            <div className={css.delivGateItem} title={snapshot?.gates?.lastValidate?.summary ?? '尚未运行 ent_hub validate'}>
              <span>Validate 校验</span>
              <Tag tone={snapshot?.gates?.lastValidate ? (snapshot.gates.lastValidate.ok ? 'success' : 'danger') : 'neutral'}>
                {snapshot?.gates?.lastValidate ? (snapshot.gates.lastValidate.ok ? '通过' : '未过') : '待校验'}
              </Tag>
            </div>
            <div className={css.delivGateItem}>
              <span>{isDraft ? '应用草稿' : '当前应用'}</span>
              <Tag tone={selectedApp ? 'success' : 'neutral'}>
                {selectedApp ? selectedApp.slug : '待生成'}
              </Tag>
            </div>
          </div>
        )}

        {snapshot?.gates?.lastReplay?.ok === false && (
          <p className={css.notice} role="status">{snapshot.gates.lastReplay.summary}</p>
        )}
        {snapshot?.gates?.lastValidate?.ok === false && (
          <p className={css.notice} role="status">{snapshot.gates.lastValidate.summary}</p>
        )}

        {selectedApp && previewPane && handlers ? (
          <div className={css.delivPreviewCard}>
            {panelView(createElement, previewPane, { data: widgetData, notice: '' }, handlers)}
          </div>
        ) : !hasEnterpriseArtifacts && !selectedApp ? (
          <div className={css.delivEmptyCard}>
            <strong>{loading ? '正在拉取会话成果…' : '创造模式已就绪'}</strong>
            <p>
              直接在左侧用自然语言描述目标（升级现有应用、新建工具、定制本机插件或对接外部系统），AI 开发团队产生的微应用草稿、线上版本对照与连接器会自动同步在此预览。
            </p>
          </div>
        ) : (
          <div className={css.delivEmptyCard}>
            <strong>{loading ? '正在拉取会话成果…' : selectedApp ? '微应用尚未配置工作台面板' : '暂无可预览的微应用草稿'}</strong>
            <p>
              当微应用与插件工程师（<code>app-builder</code>）完成 <code>ent_hub validate</code> 与草稿创建后，这里会自动同步渲染实时工作台卡片，无需切换面板。
            </p>
          </div>
        )}

        {showConnectionsDrawer && (
          <details
            className={css.delivDetails}
            open={connectionsOpen}
            onToggle={(e) => setConnectionsOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary className={css.delivSummary}>
              <span>底层连接器（{snapshot?.connections.length ?? 0}）</span>
              {connectionsOpen ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
            </summary>
            <div className={css.delivConnList}>
              {(snapshot?.connections ?? []).length === 0 ? (
                <p className={css.delivHint}>暂未检测到当前账号名下的连接器；连接工程师完成 <code>ent_connect create</code> 后点右上角刷新即可查看。</p>
              ) : (
                (snapshot?.connections ?? []).map(conn => (
                  <div key={conn.slug} className={css.delivConnRow}>
                    <div className={css.delivConnMeta}>
                      <strong>{conn.title}</strong>
                      <span>{conn.slug}</span>
                    </div>
                    <div className={css.delivShipActions}>
                      <Tag tone={connectionTone(conn.state)}>{connectionStateLabel(conn.state)}</Tag>
                      {conn.detail_url && (
                        <Button size="sm" variant="ghost" onClick={() => { void openWeb(conn.detail_url!) }}>
                          管理
                        </Button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </details>
        )}

        {selectedApp && (
          <div className={css.delivShipBar}>
            <div className={css.delivShipCopy}>
              <strong>
                {isDraft
                  ? `部门草稿 v${selectedApp.version} 已就绪`
                  : selectedApp.status === 'published'
                    ? `当前线上版本 v${selectedApp.version}（预览对照）`
                    : `当前版本 v${selectedApp.version}`}
              </strong>
              <span>
                {isDraft
                  ? snapshot?.canPublishApps === false
                    ? '个人草稿已就绪；如需分享给部门上架，请联系管理员开通发布权限。'
                    : '确认预览效果无误后，提交管理后台审核并开放部门可见范围。'
                  : selectedApp.status === 'published'
                    ? '在左侧对话告诉 AI 开发团队要新增或改造的内容，生成新版本草稿后可在此实时预览并提交审核。'
                    : '可在管理后台查看审核进度与员工共享范围。'}
              </span>
            </div>
            <div className={css.delivShipActions}>
              {isDraft && snapshot?.canPublishApps !== false && (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={submitting}
                    onClick={() => { void handleSubmitForReview() }}
                  >
                    {submitting ? '提交中…' : armedSubmit ? `确认提交 v${selectedApp.version}` : '提交审核上架'}
                  </Button>
                  {armedSubmit && (
                    <Button size="sm" variant="ghost" onClick={() => setArmedSubmit(false)}>
                      取消
                    </Button>
                  )}
                </>
              )}
              <Button size="sm" variant="outline" onClick={() => { void openWeb(selectedApp.detail_url) }}>
                管理后台查看
              </Button>
            </div>
          </div>
        )}

        <p className={css.delivHint}>
          提示：需要查看或接管某个专家的完整工作过程时，直接点击聊天顶部原生「子代理 / 团队」列表右侧的 → 即可在右侧栏打开对应子会话。
        </p>
      </div>
    </div>
  )
}
