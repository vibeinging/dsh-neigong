// 业务工作台的前端：在官方右侧栏注册标签页类型，打开应用时按配置打开窗格。
import { createElement, useEffect, useRef, useState } from 'react'
import { sendUnknownNotice } from './app-launcher.js'
import { currentSessionOf, sendToSession } from './host-session.js'
import type { CatalogApp } from './skills.js'
import { checklistKey, fillPrompt, parseWorkbenchAddress, rowWriteOf, workbenchScheme, type Board, type WorkbenchAction, type WorkbenchPane } from './workbench.js'
import { openWorkbench } from './workbench-open.js'
import { createWebOpener, interceptWebLinks } from './web-link.js'
import { missingPaneView, panelView, type PanelHandlers, type WidgetState } from './workbench-view.js'

export const workbenchTabId = '__ENT_CONNECT_PACKAGE__/workbench'
export const workbenchKind = 'ent-workbench'

function onScreenSession(ctx: any): string {
  const mounted = ctx.sidebarRight?.mounted?.getSnapshot?.()
  return typeof mounted === 'string' && mounted ? mounted : currentSessionOf(ctx.sessions?.list?.getSnapshot?.())
}

export interface WorkbenchDeps {
  remote: any
  unwrapRemote: (result: any) => any
  ownerNow: () => string
  appsNow: () => CatalogApp[]
  /** 第一次拉目录是否已经结束 */
  appsLoaded: () => boolean
  /** 拉一次目录（刷新页面后，标签页可能比侧栏先出现） */
  loadApps: () => Promise<void>
  /** 订阅目录变化，返回撤销函数 */
  subscribeApps: (listener: () => void) => () => void
}

export function registerWorkbench(ctx: any, deps: WorkbenchDeps) {
  const { remote, unwrapRemote } = deps
  // 「去申请」等链接用的 dsh-neigong 地址；员工在设置里改了地址，下次打开面板时重读
  let docBase = ''
  const loadDocBase = () => Promise.resolve(remote.serverSettings?.()).then((value: any) => { docBase = unwrapRemote(value)?.base ?? docBase }, () => undefined)
  void loadDocBase()
  // 面板里指向 dsh-neigong 网页的链接（去申请权限）走免登录链接
  const onLinkClick = interceptWebLinks(() => docBase, createWebOpener(remote, unwrapRemote))
  const titleOf = (address: string) => {
    const parsed = parseWorkbenchAddress(address)
    const pane = deps.appsNow().find(app => app.name === parsed?.app)?.workbench?.panes.find(item => item.id === parsed?.pane)
    return pane?.title || '工作台'
  }

  const useAppsList = () => {
    const [apps, setApps] = useState(deps.appsNow())
    const [loaded, setLoaded] = useState(deps.appsLoaded())
    useEffect(() => {
      const dispose = deps.subscribeApps(() => {
        setApps(deps.appsNow())
        setLoaded(deps.appsLoaded())
      })
      if (!deps.appsLoaded()) void deps.loadApps()
      return dispose
    }, [])
    return { apps, loaded }
  }

  const useSending = (sessionId: string) => {
    const [sending, setSending] = useState<Set<string>>(new Set())
    const [notice, setNotice] = useState('')
    /** 把一段话发到屏幕上的会话；返回是否发出 */
    const send = (key: string, text: string, label: string, done?: () => void) => {
      if (sending.has(key)) return
      if (!sessionId) return setNotice('没有找到当前会话，请先打开这个应用的会话')
      setSending(current => new Set(current).add(key))
      setNotice('')
      sendToSession(ctx, sessionId, text)
        .then(() => {
          setNotice(`已发给 AI：${label}`)
          done?.()
        })
        // 发送失败时消息可能已经到了宿主：只提示，不自动重试
        .catch(() => setNotice(sendUnknownNotice))
        .finally(() => setSending((current) => {
          const next = new Set(current)
          next.delete(key)
          return next
        }))
    }
    return { sending, notice, setNotice, send }
  }

  const PanelPane = ({ app, pane, info, visible, sessionId }: { sessionId: string; app: CatalogApp; pane: WorkbenchPane; info: any; visible: boolean }) => {
    const [data, setData] = useState<Record<number, WidgetState>>({})
    const [board, setBoard] = useState<Board | null | undefined>(undefined)
    const [forms, setForms] = useState<Record<number, Record<string, any>>>({})
    const [formErrors, setFormErrors] = useState<Record<number, string>>({})
    const [checks, setChecks] = useState<Record<string, string[]>>({})
    // 写表的行按钮：正在写的按钮、点过一次等确认的删除按钮
    const [writing, setWriting] = useState<Set<string>>(new Set())
    const [armed, setArmed] = useState('')
    const [expanded, setExpanded] = useState<Record<number, number | string | undefined>>({})
    const [tableFilters, setTableFilters] = useState<Record<number, string>>({})
    const loadSeqRef = useRef<Record<number, number>>({})
    const checkSeqRef = useRef<Record<string, number>>({})
    const { sending, notice, setNotice, send: sendText } = useSending(sessionId)

    const load = async (index: number) => {
      const seq = (loadSeqRef.current[index] = (loadSeqRef.current[index] ?? 0) + 1)
      setData(current => ({ ...current, [index]: { status: 'loading' } }))
      try {
        const result = unwrapRemote(await remote.workbenchData({ app: app.name, pane: pane.id, widget: index }))
        if (loadSeqRef.current[index] !== seq) return
        const state: WidgetState = result?.forbidden ? { status: 'forbidden' } : result?.error ? { status: 'error', error: String(result.error) } : { status: 'ready', value: result?.value }
        setData(current => ({ ...current, [index]: state }))
      } catch (error) {
        if (loadSeqRef.current[index] !== seq) return
        setData(current => ({ ...current, [index]: { status: 'error', error: error instanceof Error ? error.message : '网络错误' } }))
      }
    }
    const loadAll = () => (pane.widgets ?? []).forEach((widget, index) => { if (widget.source) void load(index) })
    const loadBoard = async () => {
      if (!sessionId) return
      try {
        setBoard(unwrapRemote(await remote.board({ app: app.name, sessionId: sessionId })))
      } catch {
        // 看板读不到时保留上一次的内容
      }
    }
    const hasBoard = !!pane.widgets?.some(widget => widget.type === 'board')
    const hasChecklist = !!pane.widgets?.some(widget => widget.type === 'checklist')
    const loadChecks = async () => {
      if (!sessionId) return
      const snapshot = { ...checkSeqRef.current }
      try {
        const lists = unwrapRemote(await remote.checklists({ app: app.name, sessionId: sessionId }))
        if (lists && typeof lists === 'object') {
          setChecks((current) => {
            const next = { ...lists }
            for (const [k, v] of Object.entries(snapshot)) {
              if ((checkSeqRef.current[k] ?? 0) !== v && k in current) next[k] = current[k]
            }
            return next
          })
        }
      } catch {
        // 读不到时保留上一次的勾选
      }
    }
    const toggleCheck = (index: number, id: string) => {
      const key = checklistKey(pane.id, index)
      if (!sessionId) return setNotice('没有找到当前会话，勾选不会保存')
      const prev = checks[key] ?? []
      const done = !prev.includes(id)
      const seq = (checkSeqRef.current[key] = (checkSeqRef.current[key] ?? 0) + 1)
      setChecks(current => ({ ...current, [key]: done ? [...(current[key] ?? []), id] : (current[key] ?? []).filter(x => x !== id) }))
      Promise.resolve(remote.setChecklist({ app: app.name, sessionId: sessionId, key, id, done }))
        .then((raw: any) => {
          if (checkSeqRef.current[key] !== seq) return
          const next = unwrapRemote(raw)
          if (Array.isArray(next)) setChecks(current => ({ ...current, [key]: next }))
        })
        .catch(() => {
          if (checkSeqRef.current[key] === seq) {
            setChecks(current => ({ ...current, [key]: prev }))
          }
          setNotice('勾选没有保存，请稍后再试')
        })
    }

    // 打开标签页或配置变化时取一次数；不做定时刷新，组件上有刷新按钮
    useEffect(loadAll, [app.name, app.version, pane.id])
    useEffect(() => { void loadDocBase() }, [app.name])
    // 看板与清单：标签页可见时每 3 秒读一次本机文件（AI 会更新它们），不可见时停止
    useEffect(() => {
      if ((!hasBoard && !hasChecklist) || !visible) return
      const tick = () => {
        if (hasBoard) void loadBoard()
        if (hasChecklist) void loadChecks()
      }
      tick()
      const timer = setInterval(tick, 3000)
      return () => clearInterval(timer)
    }, [hasBoard, hasChecklist, visible, app.name])
    // 右侧栏的「刷新」命令：重新取数
    useEffect(() => info?.tab?.actions?.bindCommands?.({ refresh: () => { loadAll(); void loadBoard(); void loadChecks() } }), [info?.tab?.id, app.version])

    const sendPrompt = (key: string, action: WorkbenchAction, values: { row?: any; form?: Record<string, any> }) => {
      sendText(key, fillPrompt(action.prompt, values), action.label, () => {
        if (values.form) {
          const index = Number(key.split(':')[0])
          setForms(current => ({ ...current, [index]: {} }))
        }
      })
    }
    // 表单提交到应用自带的表：直接插入一行，刷新读这张表的组件；配置了 prompt 的再发给 AI
    const saveToTable = (key: string, action: WorkbenchAction, form: Record<string, any>) => {
      const index = Number(key.split(':')[0])
      if (sending.has(key) || writing.has(key)) return
      setFormError(index, '')
      setWriting(current => new Set(current).add(key))
      Promise.resolve(remote.insertFormRow?.({ app: app.name, pane: pane.id, widget: index, values: form }))
        .then((raw: any) => {
          const result = unwrapRemote(raw)
          if (!result?.ok) return setFormError(index, result?.error || '没有保存，请把接入插件更新到最新版本')
          setForms(current => ({ ...current, [index]: {} }))
          setNotice(`已保存：${action.label}`);
          (pane.widgets ?? []).forEach((widget, i) => { if (widget.source?.table === action.table) void load(i) })
          if (action.prompt) sendText(key, fillPrompt(action.prompt, { form }), action.label)
        })
        .catch(() => setFormError(index, '没有保存，请检查网络后重试'))
        .finally(() => setWriting((current) => {
          const next = new Set(current)
          next.delete(key)
          return next
        }))
    }
    const setFormError = (index: number, error: string) => setFormErrors(current => ({ ...current, [index]: error }))
    // 表格的行按钮写表：改状态或删除这一行（删除要点两次），完了刷新读这张表的组件
    const writeRow = (key: string, action: WorkbenchAction, row: any) => {
      const write = rowWriteOf(action)
      if (writing.has(key)) return
      if (write === 'delete' && armed !== key) {
        setArmed(key)
        setTimeout(() => setArmed(current => (current === key ? '' : current)), 4000)
        return
      }
      setArmed('')
      const parts = key.split(':')
      const index = Number(parts[0])
      const a = Number(parts[parts.length - 1])
      setWriting(current => new Set(current).add(key))
      Promise.resolve(remote.writeTableRow?.({ app: app.name, pane: pane.id, widget: index, action: a, id: Number(row?.id) }))
        .then((raw: any) => {
          const result = unwrapRemote(raw)
          if (!result?.ok) return setNotice(`没有${write === 'delete' ? '删除' : '保存'}：${result?.error || '请把接入插件更新到最新版本'}`)
          setNotice(write === 'delete' ? '已删除这一行' : `已更新：${action.label}`);
          (pane.widgets ?? []).forEach((widget, i) => { if (widget.source?.table === action.table) void load(i) })
          if (action.prompt) sendPrompt(key, action, { row })
        })
        .catch(() => setNotice('没有保存，请检查网络后重试'))
        .finally(() => setWriting((current) => {
          const next = new Set(current)
          next.delete(key)
          return next
        }))
    }
    const send = (key: string, action: WorkbenchAction, values: { row?: any; form?: Record<string, any> }) => {
      if (action.table && values.form) return saveToTable(key, action, values.form)
      if (values.row && rowWriteOf(action)) return writeRow(key, action, values.row)
      sendPrompt(key, action, values)
    }
    const handlers: PanelHandlers = {
      sending: writing.size ? new Set([...sending, ...writing]) : sending,
      armed: key => armed === key,
      send,
      refresh: index => void load(index),
      formValues: index => forms[index] ?? {},
      setFormValue: (index, name, value) => setForms(current => ({ ...current, [index]: { ...(current[index] ?? {}), [name]: value } })),
      formError: index => formErrors[index] ?? '',
      setFormError: (index, error) => setFormErrors(current => ({ ...current, [index]: error })),
      checked: index => checks[checklistKey(pane.id, index)] ?? [],
      toggleCheck,
      expandedRow: index => expanded[index],
      toggleRow: (index, row) => setExpanded(current => ({ ...current, [index]: current[index] === row ? undefined : row })),
      tableFilter: index => tableFilters[index] ?? '',
      setTableFilter: (index, query) => setTableFilters(current => ({ ...current, [index]: query })),
      // 无权限时「去申请」：dsh-neigong 网页上这个连接的页面（有申请入口）
      requestHref: connection => (docBase ? `${docBase}/connections/${encodeURIComponent(connection)}?app=${encodeURIComponent(app.name)}` : undefined),
    }
    return createElement('div', { onClickCapture: onLinkClick, style: { display: 'contents' } }, panelView(createElement, pane, { data, board, notice }, handlers))
  }

  const WorkbenchTab = (props: any) => {
    const info = props.useTabInfo?.()
    const address = info?.tab?.navigation?.address || info?.tab?.contentId || ''
    const visible = info?.tab?.visible !== false
    const parsed = parseWorkbenchAddress(address)
    const { apps, loaded } = useAppsList()
    const app = apps.find(item => item.name === parsed?.app)
    const owner = deps.ownerNow()
    const sessionId = props.sessionId ?? onScreenSession(ctx)
    const identity = JSON.stringify([owner, app?.name, sessionId])
    const [checkState, setCheckState] = useState<{ identity: string; status: 'checking' | 'ok' | 'denied' }>({ identity: '', status: 'checking' })
    useEffect(() => {
      let live = true
      setCheckState({ identity, status: 'checking' })
      if (!owner || !app || !sessionId) {
        setCheckState({ identity, status: 'checking' })
        return () => { live = false }
      }
      void Promise.resolve(remote.appSessionMatches({ name: app.name, sessionId }))
        .then((result) => {
          if (live) setCheckState({ identity, status: unwrapRemote(result) === true ? 'ok' : 'denied' })
        })
        .catch(() => {
          if (live) setCheckState({ identity, status: 'denied' })
        })
      return () => { live = false }
    }, [identity])
    const pane = app?.workbench?.panes.find(item => item.id === parsed?.pane && item.type === 'panel')
    if (!owner) return createElement('p', { role: 'status', style: { padding: 16, fontSize: 13, opacity: 0.7 } }, '请先登录企业账号。')
    if (!app || !pane) return loaded ? missingPaneView(createElement) : createElement('div', { style: { padding: 16, fontSize: 13, opacity: 0.65 } }, '加载中…')
    if (checkState.identity !== identity || checkState.status === 'checking') {
      return createElement('div', { style: { padding: 16, fontSize: 13, opacity: 0.65 } }, '正在加载工作台…')
    }
    if (checkState.status === 'denied') return createElement('p', { role: 'status' }, '请从当前账号的工作台打开此页面。')
    return createElement(PanelPane, { key: `${identity}:${pane.id}:${app.version}`, app, pane, info, visible, sessionId })
  }

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: workbenchTabId,
    kind: workbenchKind,
    patterns: [`${workbenchScheme}**`],
    keepMounted: true,
    title: titleOf,
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: workbenchTabId }, WorkbenchTab))

  return {
    openWorkbench: (app: CatalogApp, sessionId: string, force = false) => openWorkbench(ctx, app, sessionId, force),
  }
}
