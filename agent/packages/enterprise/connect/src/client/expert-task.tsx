import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogExpert, ExpertDependency } from '../capabilities.js'
import type { capabilityActions } from '../capability-actions.js'
import css from './capability-center.module.css'
import { meetingLink } from '../meeting-source.js'
import { documentLink, personalSources, taskLinks, sourceNames, type PersonalSource } from '../document-source.js'
import { MeetingConnection } from './meeting-connection.js'

type Actions = ReturnType<typeof capabilityActions>
const states: Record<ExpertDependency['state'], string> = {
  ready: '可用', authorized: '已授权', enable: '待启用', disabled: '待启用', authorize: '待授权',
  request: '需申请', pending: '审批中', 'no-tools': '没有可调用的工具，请联系管理员', unavailable: '当前不可用，请联系管理员',
}

function draftKey(owner: string, name: string) {
  return `ent-expert-task/${owner}/${name}`
}

export function expertDraft(owner: string, name: string): string {
  try { return localStorage.getItem(draftKey(owner, name)) || '' } catch { return '' }
}

export function ExpertTask({ name, owner, starter, inSession, sessionId, sessionSources, actions, openWeb, onClose }: {
  name: string
  owner: string
  starter?: string
  inSession?: boolean
  actions: Actions
  sessionSources?: PersonalSource[]
  sessionId?: string
  openWeb: (url: string) => Promise<unknown>
  onClose: () => void
}) {
  const key = draftKey(owner, name)
  const [task, setTask] = useState(() => starter || expertDraft(owner, name))
  const [chosen, setChosen] = useState<PersonalSource>()
  const [connected, setConnected] = useState<Partial<Record<PersonalSource, boolean>>>({})
  const [expert, setExpert] = useState<CatalogExpert>()
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [applying, setApplying] = useState('')
  const [reason, setReason] = useState('')
  const continuing = useRef(false)
  const refresh = () => setRevision(value => value + 1)
  useEffect(() => {
    if (inSession) return
    try { if (task) localStorage.setItem(key, task); else localStorage.removeItem(key) } catch { /* window storage can be unavailable */ }
  }, [key, task, inSession])
  useEffect(() => {
    let live = true
    setLoading(true)
    void actions.catalog().then((result) => {
      if (!live) return
      const item = (result.applications as CatalogExpert[]).find(row => row.name === name)
      setExpert(item)
      setError(item ? '' : '此应用已不在你的可用范围内。')
    }).catch(() => { if (live) setError('暂时无法确认权限，请刷新后重试。') })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [actions, name, revision])
  const waiting = expert?.dependencies?.some(dep => dep.state === 'pending' || dep.state === 'authorize')
  useEffect(() => {
    const visible = () => { if (!document.hidden) refresh() }
    window.addEventListener('focus', visible)
    document.addEventListener('visibilitychange', visible)
    const timer = waiting ? window.setInterval(visible, 6000) : undefined
    return () => {
      window.removeEventListener('focus', visible)
      document.removeEventListener('visibilitychange', visible)
      window.clearInterval(timer)
    }
  }, [waiting])
  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    setBusy(true); setNotice('')
    try { await action(); done?.() }
    catch (cause) { setNotice(cause instanceof Error ? cause.message : '操作失败，请重试。') }
    finally { setBusy(false) }
  }
  const sources = personalSources(expert).filter(s => !inSession || sessionSources?.includes(s))
  const detected: PersonalSource[] = []
  if (!inSession) for (const url of taskLinks(task)) {
    const link = documentLink(url) ?? meetingLink(url)
    if (link && !detected.includes(link.source)) detected.push(link.source)
  }
  const choices = detected.length ? detected : sources
  const selected = chosen && choices.includes(chosen) ? chosen : detected[0]
  const allowed = !!selected && sources.includes(selected)
  const needsConnection = detected.some(s => !sources.includes(s) || !connected[s])
  const blocked = !expert || !!expert.missing?.length || !!error || needsConnection
  const onReady = useCallback((ready: boolean) => {
    if (selected) setConnected(old => old[selected] === ready ? old : { ...old, [selected]: ready })
  }, [selected])
  const resumeDocument = useCallback(() => {
    if (!sessionId || continuing.current) return
    continuing.current = true
    setBusy(true); setNotice('')
    void actions.resumeMeeting(sessionId, true).then(onClose)
      .catch(cause => setNotice(cause instanceof Error ? cause.message : '请返回原会话继续任务。'))
      .finally(() => { continuing.current = false; setBusy(false) })
  }, [actions, onClose, sessionId])
  const proceed = (text: string) => {
    if (!expert || blocked || loading || continuing.current) return
    if (inSession) {
      if (sessionId && selected && connected[selected]) {
        continuing.current = true
        void run(() => actions.resumeMeeting(sessionId, selected === 'feishu-docs' || selected === 'tencent-docs'), onClose).finally(() => { continuing.current = false })
      } else onClose()
      return
    }
    continuing.current = true
    void run(() => actions.openExpert(expert, text.trim()), () => {
      try { localStorage.removeItem(key) } catch { /* optional storage */ }
      onClose()
    }).finally(() => { continuing.current = false })
  }
  return <Modal open title={expert?.title || '应用详情'} closeLabel="关闭" onClose={onClose} className={css.expertDialog} contentClassName={css.expertScroll}
    footer={<>
      <Button variant="outline" disabled={loading || busy} onClick={refresh}>刷新权限</Button>
      {expert && !expert.enabled
        ? <Button variant="primary" disabled={busy || loading || !!error} onClick={() => void run(() => actions.enableExpert(name), refresh)}>启用应用</Button>
        : <Button variant="primary" disabled={busy || loading || blocked} onClick={() => proceed(task)}>
          {inSession ? (selected && connected[selected] && sessionId ? (selected === 'feishu-docs' || selected === 'tencent-docs' ? '继续任务' : '继续复盘') : '返回会话') : task ? '继续任务' : '开始对话'}
        </Button>}
    </>}>
    {expert && <div className={css.expertTask}>
      <p className={css.detailDescription}>{expert.description}</p>
      {!!expert.dependencies?.length && <section className={css.starters} aria-label="所需能力">
        <h3>所需能力</h3>
        <ul className={css.dependencies}>{expert.dependencies.map(dep => <li key={dep.kind + dep.name}>
          <div className={css.depIdentity}><strong>{dep.title}</strong>
            <span>{dep.kind === 'skill' ? '技能' : '连接器'} · {states[dep.state]}</span></div>
          {dep.state === 'enable' && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => actions.setSkill(dep.name, true), refresh)}>启用技能</Button>}
          {dep.detail_url && (dep.state === 'authorize' || dep.state === 'disabled') &&
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => openWeb(dep.detail_url!))}>
              {dep.state === 'authorize' ? '去授权' : '前往启用'}
            </Button>}
          {dep.state === 'request' && <Button size="sm" variant="outline" disabled={busy} onClick={() => { setApplying(dep.name); setReason('') }}>申请权限</Button>}
          {applying === dep.name && dep.state === 'request' && <form className={css.requestForm} onSubmit={(event) => {
            event.preventDefault()
            if (!reason.trim() || busy) return
            void run(() => actions.requestDependency(dep.kind, dep.name, name, reason.trim()), () => { setApplying(''); refresh() })
          }}>
            <label className={css.reason}>申请用途<textarea value={reason} maxLength={500} onChange={e => setReason(e.target.value)} /></label>
            <Button type="submit" variant="primary" size="sm" disabled={busy || !reason.trim()}>提交申请</Button>
          </form>}
        </li>)}</ul>
      </section>}
      {!expert.dependencies && !!expert.missing?.length && <p role="status">未就绪的能力：{expert.missing.join('、')}</p>}
      {!inSession && <>
        <label className={css.reason}>{expert.document_sources?.length ? '任务内容' : '会议或任务内容'}<textarea value={task} placeholder={sources.length ? (expert.document_sources?.length ? '粘贴文档链接，并说明需要整理什么' : '粘贴会后录制链接或会议笔记') : undefined} onChange={event => setTask(event.target.value)} /></label>
        {!!expert.starters.length && <section className={css.starters} aria-label="任务示例"><h3>任务示例</h3>
          {expert.starters.map(example => <button type="button" className={css.starter} key={example} disabled={busy || !expert.enabled}
            onClick={() => { setTask(example); if (!/https:\/\//.test(example) && !blocked && !loading) proceed(example) }}>{example}</button>)}
        </section>}
      </>}
      {(sources.length > 0 || detected.length > 0) && <section className={css.starters} aria-label="个人连接">
        <h3>个人连接</h3>
        {(detected.length !== 1) && <div className={css.actions}>{choices.map(s => <Button key={s} size="sm" variant={selected === s ? 'primary' : 'outline'}
          aria-pressed={selected === s} onClick={() => setChosen(s)}>{sourceNames[s]}</Button>)}</div>}
        {selected && !allowed && <p role="alert">管理员尚未为此应用开放{sourceNames[selected]}。</p>}
        {selected && allowed && expert.enabled && !expert.missing?.length && <MeetingConnection key={owner + selected}
          source={selected} name={name} owner={owner} actions={actions} onReady={onReady}
          onAuthorized={inSession && sessionId && selected === 'tencent-docs' ? resumeDocument : undefined} />}
      </section>}
    </div>}
    {(error || notice) && <p role="alert" className={css.feedback}>{error || notice}</p>}
    {!expert && loading && <p role="status">正在读取应用权限…</p>}
  </Modal>
}
