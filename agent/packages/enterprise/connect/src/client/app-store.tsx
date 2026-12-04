import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button, IconChevronLeftOutlineRegular, IconPluginPinwheelOutlineRegular,
  IconRefreshOutlineRegular, IconSearchOutlineRegular, Input, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogApp } from '../skills.js'
import { CapabilityEntry, CapabilityMark, EnterpriseGate, StatusPill } from './capability-center.js'
import css from './app-store.module.css'

export interface StoreApp {
  app: CatalogApp
  enabled: boolean
}

interface StoreProps {
  loggedIn: boolean
  loading: boolean
  failed: boolean
  apps: readonly StoreApp[]
  connectionControls: ReactNode
  packageIndex: ReactNode
  refresh: () => void
  open: (entry: StoreApp) => Promise<string>
  setEnabled: (app: CatalogApp, enabled: boolean) => Promise<string>
  details: (entry: StoreApp) => void
}

export function entryAction({ app, enabled }: StoreApp) {
  if (!enabled) return '启用'
  if (app.launch === 'dedicated') return '开始对话'
  return app.workbench ? '打开工作台' : '打开'
}

/** Company catalog, composed cleanly alongside custom package index sources. */
export function AppStore(props: StoreProps) {
  const [query, setQuery] = useState('')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const [indexOpen, setIndexOpen] = useState(false)
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState('')
  const [confirmDisable, setConfirmDisable] = useState<CatalogApp>()

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timer)
  }, [notice])

  const keyword = query.trim().toLocaleLowerCase()
  const index = useMemo(() => new TextSearchIndex(props.apps, ({ app }) => ({
    fuzzy: [app.name, app.title],
    substring: [app.description, ...(app.starters ?? [])],
  })), [props.apps])
  const searched = index.search(keyword)
  const enabledCount = useMemo(() => props.apps.filter(entry => entry.enabled).length, [props.apps])
  const matches = onlyEnabled ? searched.filter(entry => entry.enabled) : searched
  const featured = props.loggedIn && !keyword && !onlyEnabled
    ? matches.find(entry => entry.enabled) ?? matches[0]
    : undefined
  const shown = matches.filter(entry => entry !== featured)

  const isBusy = (name: string) => busyKeys.has(name)

  const run = async (key: string, operation: () => Promise<string>) => {
    setBusyKeys((prev) => new Set(prev).add(key))
    setNotice('')
    try {
      setNotice(await operation())
    } catch {
      setNotice('操作未完成，请重试。')
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const action = (entry: StoreApp) => {
    void run(entry.app.name, () => entry.enabled ? props.open(entry) : props.setEnabled(entry.app, true))
  }

  const subscriptionAction = ({ app, enabled }: StoreApp) => {
    if (!enabled || app.delivery !== 'optional') return null
    return <Button size="sm" variant="ghost" disabled={isBusy(app.name)} onClick={() => setConfirmDisable(app)}>停用</Button>
  }

  const canInspect = (app: CatalogApp) => app.launch === 'dedicated' || Boolean(app.detail_url)

  return <section className={css.store} data-ent-app-store>
    {indexOpen
      ? <div className={css.indexBar}>
          <div className={css.indexLead}>
            <Button variant="ghost" size="sm" onClick={() => setIndexOpen(false)}
              icon={<IconChevronLeftOutlineRegular size={15} aria-hidden="true" />}>
              返回应用商店
            </Button>
            <span className={css.indexDivider} aria-hidden="true">/</span>
            <span className={css.indexTitle}>自定义索引源</span>
          </div>
        </div>
      : <div className={css.toolbar}>
          <div className={css.toolbarMain}>
            {props.loggedIn && <>
              <Input
                className={css.search}
                icon={<IconSearchOutlineRegular size={15} aria-hidden="true" />}
                type="search"
                aria-label="搜索应用"
                placeholder="搜索应用…"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
              <div className={css.filterGroup} role="group" aria-label="筛选应用">
                <button
                  type="button"
                  className={css.filterPill}
                  aria-pressed={!onlyEnabled}
                  onClick={() => setOnlyEnabled(false)}
                >
                  全部<span className={css.pillCount}>{props.apps.length}</span>
                </button>
                <button
                  type="button"
                  className={css.filterPill}
                  aria-pressed={onlyEnabled}
                  onClick={() => setOnlyEnabled(true)}
                >
                  已启用<span className={css.pillCount}>{enabledCount}</span>
                </button>
              </div>
            </>}
          </div>
          <div className={css.toolbarActions}>
            {props.loggedIn && <Button
              variant="ghost"
              size="sm"
              className={css.refresh}
              aria-label="刷新"
              title="刷新"
              disabled={props.loading}
              onClick={props.refresh}
              icon={<IconRefreshOutlineRegular size={15} aria-hidden="true" />}
            />}
            <Button
              variant="outline"
              size="sm"
              icon={<IconPluginPinwheelOutlineRegular size={14} aria-hidden="true" />}
              onClick={() => setIndexOpen(true)}
            >
              索引源
            </Button>
          </div>
        </div>}

    {indexOpen
      ? <div className={css.indexContent}>{props.packageIndex}</div>
      : <>
          {!props.loggedIn && (props.loading
            ? <p className={css.loading} role="status"><StateDot state="ongoing" />正在检查企业连接…</p>
            : <EnterpriseGate
                category="apps"
                title="连接企业应用商店"
                description="登录企业账号后即可浏览、启用并一键唤起公司发布的微应用与专家助手。"
              >
                {props.connectionControls}
              </EnterpriseGate>)}

          {props.loggedIn && props.loading && props.apps.length === 0 && (
            <p className={css.loading} role="status"><StateDot state="ongoing" />正在读取应用商店…</p>
          )}

          {props.loggedIn && props.failed && <div className={css.feedbackBanner} role="alert">
            <span>暂时无法刷新企业应用目录，请稍后重试。</span>
            <Button variant="outline" size="sm" onClick={props.refresh} disabled={props.loading}>重试</Button>
          </div>}

          {notice && <p className={css.notice} role="status">{notice}</p>}

          {featured && <section className={css.feature} aria-labelledby="ent-featured-app">
            <div className={css.featureHeader}>
              <span className={css.eyebrow}>精选应用</span>
              <StatusPill tone={featured.enabled ? 'ready' : 'muted'}>{featured.enabled ? '已启用' : '可启用'}</StatusPill>
            </div>
            <div className={css.featureMain}>
              <CapabilityMark category="apps" icon={featured.app.icon} fallbackText={Array.from(featured.app.title)[0]} />
              <div className={css.featureCopy}>
                <h2 id="ent-featured-app">{featured.app.title}</h2>
                {featured.app.description && <p>{featured.app.description}</p>}
              </div>
            </div>
            <div className={css.featureActions}>
              <Button
                variant="primary"
                size="sm"
                className={css.primary}
                aria-label={`${entryAction(featured)} ${featured.app.title}`}
                onClick={() => action(featured)}
                disabled={isBusy(featured.app.name)}
              >
                {isBusy(featured.app.name) ? '处理中…' : entryAction(featured)}
              </Button>
              {canInspect(featured.app) && (
                <Button variant="outline" size="sm" onClick={() => props.details(featured)}>查看详情</Button>
              )}
              {subscriptionAction(featured)}
            </div>
          </section>}

          {props.loggedIn && shown.length > 0 && <section className={css.section}>
            <div className={css.sectionHead}>
              <h2 className={css.heading}>{featured ? '更多应用' : onlyEnabled ? '已启用应用' : '全部应用'}</h2>
              <span className={css.sectionCount}>{shown.length}</span>
            </div>
            <ul className={css.list}>
              {shown.map((entry) => {
                const { app, enabled } = entry
                const itemBusy = isBusy(app.name)
                return <CapabilityEntry
                  key={app.name}
                  category="apps"
                  name={app.name}
                  icon={app.icon}
                  fallbackText={Array.from(app.title)[0]}
                  title={app.title}
                  description={app.description}
                  details={canInspect(app) ? () => props.details(entry) : undefined}
                  status={<StatusPill tone={enabled ? 'ready' : 'muted'}>{app.delivery === 'auto' ? '企业已提供' : enabled ? '已启用' : '可启用'}</StatusPill>}
                >
                  {subscriptionAction(entry)}
                  <Button
                    size="sm"
                    variant={enabled ? 'outline' : 'primary'}
                    disabled={itemBusy}
                    aria-label={`${entryAction(entry)} ${app.title}`}
                    onClick={() => action(entry)}
                  >
                    {itemBusy ? '处理中…' : entryAction(entry)}
                  </Button>
                </CapabilityEntry>
              })}
            </ul>
          </section>}

          {props.loggedIn && !props.loading && !props.failed && !featured && !shown.length && (
            <div className={css.emptyBox} role="status">
              <CapabilityMark category="apps" />
              <h3>{keyword || onlyEnabled ? '没有找到匹配的应用' : '暂时没有可用的企业应用'}</h3>
              <p>{keyword || onlyEnabled ? '尝试更换关键词或切换到「全部」查看。' : '管理员在企业控制台发布应用后会自动同步到这里。'}</p>
              {(keyword || onlyEnabled) && (
                <Button variant="outline" size="sm" onClick={() => { setQuery(''); setOnlyEnabled(false) }}>清除筛选</Button>
              )}
            </div>
          )}
        </>}

    {confirmDisable && <Modal open title={`停用「${confirmDisable.title}」？`} closeLabel="关闭" tone="warning"
      onClose={() => setConfirmDisable(undefined)}
      description="停用后可随时在应用商店重新启用。"
      footer={<>
        <Button variant="outline" data-modal-autofocus onClick={() => setConfirmDisable(undefined)}>取消</Button>
        <Button variant="primary" disabled={isBusy(confirmDisable.name)} onClick={() => {
          const app = confirmDisable
          setConfirmDisable(undefined)
          void run(app.name, () => props.setEnabled(app, false))
        }}>确认停用</Button>
      </>} />}
  </section>
}
