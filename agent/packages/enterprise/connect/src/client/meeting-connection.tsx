import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { capabilityActions } from '../capability-actions.js'
import type { MeetingState } from '../meeting-source.js'
import { sourceNames, type PersonalSource } from '../document-source.js'
import css from './capability-center.module.css'

type Status = { state: MeetingState; url?: string; flow?: string; message?: string; writable?: boolean }

export function MeetingConnection({ source, name, owner, actions, onReady, onAuthorized }: {
  source: PersonalSource
  name?: string
  owner: string
  actions: ReturnType<typeof capabilityActions>
  onReady?: (ready: boolean) => void
  onAuthorized?: () => void
}) {
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const resumeFlow = useRef<string>()
  const requestId = useRef(0)
  const receive = useCallback((next: Status) => {
    setStatus(next)
    onReady?.(next.state === 'ready')
    if (next.state === 'ready' && next.flow && next.flow === resumeFlow.current) {
      resumeFlow.current = undefined
      onAuthorized?.()
    }
  }, [onReady, onAuthorized])
  const waiting = status?.state === 'waiting'
  useEffect(() => {
    let live = true
    const refresh = async () => {
      if (busy) return
      const id = ++requestId.current
      try {
        const next = source === 'feishu-docs' || source === 'tencent-docs'
          ? await actions.documentConnection({ owner, source }) : await actions.meetingConnection(name!, owner, source)
        if (live && id === requestId.current) { setError(''); receive(next) }
      } catch { if (live && id === requestId.current) { setError('暂时无法读取连接状态。'); onReady?.(false) } }
    }
    void refresh()
    const timer = waiting ? window.setInterval(refresh, 3500) : undefined
    window.addEventListener('focus', refresh)
    return () => { live = false; window.removeEventListener('focus', refresh); window.clearInterval(timer) }
  }, [name, owner, source, actions, revision, waiting, busy, onReady, receive])
  const connect = async (action: 'connect' | 'cancel' | 'disconnect' = 'connect', resume = false) => {
    ++requestId.current
    setBusy(true); setError('')
    try {
      const next: Status = source === 'tencent-docs' || source === 'feishu-docs'
        ? await actions.documentConnection({ owner, source, [action]: true })
        : await actions.meetingConnection(name!, owner, source, true)
      resumeFlow.current = resume && next.state === 'waiting' ? next.flow : undefined
      receive(next)
    } catch { setError('无法开始授权，请重试或检查平台连接。') }
    finally { setBusy(false) }
  }
  const label = sourceNames[source]
  return <div className={css.meetingConnection} aria-label={label + '个人连接'}>
    {status?.state === 'ready' && <><span role="status">{label}已连接{status.writable === false ? '（仅只读，可重新授权开启写入）' : ''}</span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void connect()}>重新授权</Button>
      {source === 'tencent-docs' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void connect('disconnect')}>断开连接</Button>}</>}
    {status?.state === 'setup' && <><span>首次连接需在飞书确认创建本账号专用的 CLI 应用。</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void connect()}>设置飞书个人连接</Button></>}
    {status?.state === 'authorize' && <Button size="sm" variant="outline" disabled={busy} onClick={() => void connect('connect', !!onAuthorized)}>
      {source === 'tencent-docs' ? (onAuthorized ? '去腾讯授权并继续任务' : '去腾讯授权') : '连接我的' + label}</Button>}
    {status?.state === 'waiting' && <><span>在平台完成确认后回到这里。</span>
      {status.url && <a href={status.url} target="_blank" rel="noopener noreferrer">打开{label}授权页</a>}
      {(source === 'tencent-docs' || source === 'feishu-docs') && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void connect('cancel')}>取消授权</Button>}</>}
    {status?.state === 'install' && <span>请先安装
      <a href={source === 'feishu' || source === 'feishu-docs' ? 'https://github.com/larksuite/cli' : 'https://meeting.tencent.com/meeting-cli/index.html'}
        target="_blank" rel="noopener noreferrer">{label}官方命令行工具</a>，然后刷新。</span>}
    {status?.message && <span role="status">{status.message}</span>}
    {!status && !error && <span>检查{label}连接…</span>}
    {error && <span role="alert">{error}</span>}
    {(error || status?.state === 'install' || waiting) &&
      <Button size="sm" variant="ghost" onClick={() => setRevision(n => n + 1)}>刷新连接</Button>}
  </div>
}
