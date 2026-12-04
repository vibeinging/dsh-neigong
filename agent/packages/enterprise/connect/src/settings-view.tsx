import { useEffect, useState } from 'react'
import {
  Button, IconCordisPluginOutlineMedium, IconDownloadOutlineRegular, IconGlobeOutlineMedium,
  IconLinkOutlineMedium, IconUserOutlineRegular, Input, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectUpdate } from './connect-update.js'
import type { OverviewSnapshot } from './overview.js'
import type { ServerSettings, ServerTest } from './server-settings.js'
import css from './client/enterprise-settings.module.css'

export const settingsSectionId = 'dsh-ent'

interface ServerSettingsState {
  settings?: ServerSettings
  draft: string
  busy?: 'test' | 'save' | 'reset' | 'update' | 'logout'
  test?: ServerTest
  update?: ConnectUpdate
  notice?: string
  error?: string
}

function ConnectionChecks({ test }: { test: ServerTest }) {
  return <div className={css.result} role="status" data-ent-test={test.ok ? 'ok' : 'fail'}>
    <h4>{test.ok ? '连接正常' : '连接检查未通过'}</h4>
    <ul>
      {test.checks.map(check => <li key={check.id}>
        <StateDot state={check.ok ? 'done' : 'error'} size={12} appearance="step" />
        <div className={css.copy}>
          <span>{check.title}</span>
          {check.detail && <p>{check.detail}</p>}
        </div>
      </li>)}
    </ul>
  </div>
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function registerServerSettings(ctx: any, deps: {
  remote: any
  unwrapRemote: (value: any) => any
  onSaved: () => void
  useOverview?: () => OverviewSnapshot
  onLogout?: () => Promise<string | void>
}) {
  const { remote, unwrapRemote } = deps
  let addressInput: HTMLInputElement | null = null
  let focusOnMount = false
  const bindAddressInput = (input: HTMLInputElement | null) => {
    addressInput = input
    if (input && focusOnMount) {
      focusOnMount = false
      input.focus()
    }
  }

  function Section() {
    const overview = deps.useOverview?.()
    const signedIn = overview?.data?.me
    const [state, setState] = useState<ServerSettingsState>({ draft: '' })
    const [attempt, retry] = useState(0)
    const patch = (next: Partial<ServerSettingsState>) => setState(prev => ({ ...prev, ...next }))
    useEffect(() => {
      let active = true
      void (async () => {
        try {
          const settings = unwrapRemote(await remote.serverSettings()) as ServerSettings
          if (active) patch({ settings, draft: settings.base })
        } catch (error) {
          if (active) patch({ error: `读取设置失败：${message(error)}` })
        }
      })()
      return () => { active = false }
    }, [attempt])

    const { settings, draft, busy, error, notice } = state
    const address = draft.trim().replace(/\/+$/, '')
    const test = async () => {
      if (busy || !address) return
      patch({ busy: 'test', test: undefined, notice: undefined, error: undefined })
      try {
        patch({ test: unwrapRemote(await remote.testServer({ base: draft })) })
      } catch (error) {
        patch({ error: `测试失败：${message(error)}` })
      } finally {
        patch({ busy: undefined })
      }
    }
    const save = async (base: string | null) => {
      if (busy) return
      patch({ busy: base === null ? 'reset' : 'save', test: undefined, notice: undefined, error: undefined, update: undefined })
      try {
        const settings = unwrapRemote(await remote.saveServer({ base })) as ServerSettings
        patch({ settings, draft: settings.base, notice: base === null ? '已恢复插件附带的地址。' : '地址已保存，并用于同步企业内容。' })
        deps.onSaved()
      } catch (error) {
        patch({ error: `保存失败：${message(error)}` })
      } finally {
        patch({ busy: undefined })
      }
    }
    const update = async () => {
      if (busy) return
      patch({ busy: 'update', update: undefined })
      try {
        patch({ update: unwrapRemote(await remote.updatePlugin()) })
      } catch (error) {
        patch({ update: { ok: false, version: settings?.version ?? '', message: `更新失败：${message(error)}` } })
      } finally {
        patch({ busy: undefined })
      }
    }
    const signOut = async () => {
      if (busy || !deps.onLogout) return
      patch({ busy: 'logout', notice: undefined, error: undefined })
      try {
        const msg = await deps.onLogout()
        patch({ notice: typeof msg === 'string' && msg ? msg : '已退出企业账号。' })
      } catch (error) {
        patch({ error: `退出登录失败：${message(error)}` })
      } finally {
        patch({ busy: undefined })
      }
    }

    return <div className={css.section} data-ent-settings={settings ? 'ready' : 'loading'}>
      <header className={css.heading}>
        <h2>企业连接</h2>
        <p>管理账号登录状态、服务器地址和接入插件。</p>
      </header>
      {signedIn && deps.onLogout && <section className={css.card} aria-labelledby="ent-account-title">
        <div className={css.row}>
          <div className={css.identity}>
            <span className={css.tile}><IconUserOutlineRegular size={18} aria-hidden="true" /></span>
            <div className={css.copy}>
              <h3 id="ent-account-title">{signedIn.username} <Tag tone="success">已登录</Tag></h3>
              <p>{signedIn.department || '企业成员'}</p>
            </div>
          </div>
          <Button variant="outline" disabled={Boolean(busy)} onClick={() => { void signOut() }}>
            {busy === 'logout' ? '正在退出…' : '退出登录'}
          </Button>
        </div>
      </section>}
      {settings ? <>
        <section className={css.card} aria-labelledby="platform-title">
          <div className={css.identity}>
            <span className={css.tile}><IconGlobeOutlineMedium size={18} aria-hidden="true" /></span>
            <div className={css.copy}>
              <h3 id="platform-title">企业服务器</h3>
              <p>通过这个地址访问企业应用和模型。</p>
            </div>
          </div>
          <form className={css.form} noValidate onSubmit={(event) => { event.preventDefault(); void test() }}>
            <label htmlFor="ent-base">服务器地址</label>
            <Input id="ent-base" ref={bindAddressInput} type="url" className={css.input} value={draft}
              placeholder="https://ee.example.com" disabled={Boolean(busy)}
              autoComplete="off" spellCheck={false} aria-describedby="ent-address-hint"
              onChange={event => patch({ draft: event.currentTarget.value, test: undefined, error: undefined, notice: undefined })} />
            <p id="ent-address-hint" className={css.hint}>
              {settings.overridden ? <>默认地址 <span>{settings.packaged}</span></> : '默认地址由企业管理员提供。修改只影响这台电脑。'}
            </p>
            <div className={css.addressActions}>
              {settings.overridden && <Button onClick={() => void save(null)} disabled={Boolean(busy)}>
                {busy === 'reset' ? '正在恢复…' : '恢复默认地址'}
              </Button>}
              <div className={css.actions}>
                <Button type="submit" variant="outline" disabled={Boolean(busy) || !address}>
                  {busy === 'test' ? '正在测试…' : '测试连接'}
                </Button>
                <Button variant="primary" onClick={() => void save(draft)}
                  disabled={Boolean(busy) || !address || address === settings.base}>
                  {busy === 'save' ? '正在保存…' : '保存'}
                </Button>
              </div>
            </div>
          </form>
          {state.test && <ConnectionChecks test={state.test} />}
          {notice && <p className={css.hint} role="status">{notice}</p>}
          {error && <p className={css.error} role="alert">{error}</p>}
        </section>
        <section className={css.card} aria-labelledby="dsh-connect-plugin-title" data-dsh-connect-plugin-update>
          <div className={css.row}>
            <div className={css.identity}>
              <span className={css.tile}><IconCordisPluginOutlineMedium size={18} aria-hidden="true" /></span>
              <div className={css.copy}>
                <h3 id="dsh-connect-plugin-title">接入插件 <Tag tone="neutral">{settings.version}</Tag></h3>
                <p>更新后重启 Ent Agent 生效。</p>
              </div>
            </div>
            <Button variant="outline" icon={<IconDownloadOutlineRegular size={14} aria-hidden="true" />}
              onClick={() => void update()} disabled={Boolean(busy)}>{busy === 'update' ? '正在更新…' : '更新插件'}</Button>
          </div>
          {state.update && <p className={state.update.ok ? css.hint : css.error} role={state.update.ok ? 'status' : 'alert'}
            data-ent-update={state.update.ok ? 'ok' : 'fail'}>{state.update.message}</p>}
        </section>
      </> : <div className={css.card}>
        {error ? <div className={css.row}><p className={css.error} role="alert">{error}</p>
          <Button variant="outline" onClick={() => { patch({ error: undefined }); retry(value => value + 1) }}>重试</Button>
        </div> : <div className={css.identity} role="status"><StateDot state="ongoing" />正在读取连接设置…</div>}
      </div>}
    </div>
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register(
    { name: 'settings.section', id: settingsSectionId, order: 80, label: () => '企业连接' },
    Section,
  ))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
    { name: 'settings.section.icon', id: settingsSectionId },
    ({ size }: { size: number }) => <IconLinkOutlineMedium size={size} aria-hidden="true" />,
  ))
  return () => {
    if (addressInput) addressInput.focus()
    else focusOnMount = true
  }
}
