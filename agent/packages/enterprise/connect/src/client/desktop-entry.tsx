import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AccountRequest } from '../types.js'
import { AccountForm, type BrowserLoginActions } from './account-form.js'
import type { DesktopSession } from './desktop-session.js'
import { SignInLayout } from './sign-in-layout.js'
import css from './enterprise-settings.module.css'

interface EntryProps {
  workspace: ReactNode
  session: DesktopSession
  readBase(): Promise<string>
  saveBase(base: string): Promise<void>
  authenticate(request: AccountRequest): Promise<void>
  browserLogin?: BrowserLoginActions
  demoAutoLogin?: () => Promise<boolean>
  isManualLogout?: () => boolean
}

function ServerEditor({ readBase, saveBase, close }: Pick<EntryProps, 'readBase' | 'saveBase'> & { close(): void }) {
  const [base, setBase] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    void readBase().then(value => {
      if (active) setBase(value)
    }).catch(() => {
      if (!active) return
      setBase('')
      setError('无法读取服务器地址，请重新输入。')
    })
    return () => { active = false }
  }, [readBase])
  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy || !base?.trim()) return
    setBusy(true)
    setError('')
    try {
      await saveBase(base.trim())
      close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
      setBusy(false)
    }
  }
  return <section className={css.auth}>
    <header className={css.authHeading}><h2>企业服务器</h2>
      <button type="button" className={css.switchMode} disabled={busy} onClick={close}>返回登录</button>
    </header>
    <form className={css.authForm} onSubmit={save}>
      <label>服务器地址<Input required type="url" disabled={base === undefined || busy} value={base ?? ''} onChange={event => setBase(event.target.value)} /></label>
      {error && <p role="alert" className={css.error}>{error}</p>}
      <Button type="submit" variant="primary" disabled={busy || !base?.trim()}>保存</Button>
    </form>
  </section>
}

const DESKTOP_SESSION_POLL_MS = 45_000

export function DesktopEntry({ session, workspace, readBase, saveBase, authenticate, browserLogin, demoAutoLogin, isManualLogout }: EntryProps) {
  const snapshot = useSyncExternalStore(session.subscribe, session.snapshot)
  const [editing, setEditing] = useState(false)
  const [autoLoggingIn, setAutoLoggingIn] = useState(false)
  const autoTriedRef = useRef(false)
  useEffect(() => {
    void session.reset()
    const check = () => {
      if (!document.hidden && session.snapshot().state !== 'signed-out') void session.check()
    }
    const timer = setInterval(check, DESKTOP_SESSION_POLL_MS)
    window.addEventListener('focus', check)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', check)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [session])
  useEffect(() => {
    if (snapshot.state === 'authenticated') {
      autoTriedRef.current = false
      setAutoLoggingIn(false)
      return
    }
    if (snapshot.state !== 'signed-out' || editing || autoTriedRef.current || !demoAutoLogin || !browserLogin) return
    if (isManualLogout?.()) return
    autoTriedRef.current = true
    let active = true
    void (async () => {
      try {
        const enabled = await demoAutoLogin()
        if (!active || !enabled) return
        setAutoLoggingIn(true)
        const base = (await readBase()).trim()
        if (!active || !base) return
        const methods = await browserLogin.readAuthMethods()
        if (!active || !methods.demo || methods.demo.trial_code_required) return
        await authenticate({
          mode: 'login',
          base,
          username: methods.demo.username,
          password: methods.demo.password,
        })
      } catch {
        // 自动体验登录失败时优雅降级为常规登录表单，用户可手动重试或切换服务器
      } finally {
        if (active) setAutoLoggingIn(false)
      }
    })()
    return () => { active = false }
  }, [snapshot.state, editing, demoAutoLogin, browserLogin, isManualLogout, readBase, authenticate])
  if (snapshot.state === 'authenticated') {
    return <Fragment key={snapshot.owner}>
      {snapshot.offline && <div role="status" className={css.offlineBanner}>
        <span>企业服务器暂时无法连接，已保留当前工作区，网络恢复后将自动重连。</span>
        <Button size="sm" variant="ghost" onClick={() => void session.check()}>立即重连</Button>
      </div>}
      {workspace}
    </Fragment>
  }
  return <main className={css.desktopEntry} data-ent-desktop-entry>
    <SignInLayout>
      {editing ? <ServerEditor readBase={readBase} saveBase={saveBase} close={() => setEditing(false)} />
        : snapshot.state === 'checking' ? <p role="status">正在验证企业账号…</p>
        : autoLoggingIn ? <p role="status">正在自动登录在线体验工作台…</p>
        : <>
          {snapshot.state === 'unavailable' && <div role="status">无法验证企业账号，请检查服务器连接。
            <Button variant="ghost" onClick={() => void session.reset()}>重试</Button>
          </div>}
          <AccountForm readBase={readBase} authenticate={authenticate} browserLogin={browserLogin} openServerEditor={() => setEditing(true)} />
        </>}
    </SignInLayout>
  </main>
}
