import type { ReactNode } from 'react'
import {
  Button, IconRefreshOutlineRegular, IconUsersOutlineRegular, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import css from './client/enterprise-status.module.css'
import type { EnterpriseOverview, OverviewFailure, UsageViewData } from './overview.js'

const enterpriseTabId = '__ENT_CONNECT_PACKAGE__'
export const enterpriseTabKind = 'ent-enterprise'

export interface DoctorViewData {
  summary: string
  checks: { id: string; status: 'ok' | 'warn' | 'fail'; title: string; detail?: string; fix?: string }[]
}

export interface EnterprisePanelState {
  data?: EnterpriseOverview
  failed: boolean
  failure?: OverviewFailure
  busy?: boolean
  notice?: string
  doctor?: DoctorViewData
}

export interface EnterprisePanelActions {
  refresh: () => void
  doctor: () => void
  logout?: () => void
  downloadDesktopUpdate?: () => void
  openDesktopUpdate?: () => void
}

export interface QuotaViewData {
  used: number
  limit: number
  remainingPercent: number
  usedRatio: number
}

export function effectiveQuota(usage?: UsageViewData): QuotaViewData | null | undefined {
  if (!usage) return undefined
  const quotas = [usage.quota, ...(usage.current_token ? [usage.current_token] : [])].filter(quota => quota.monthly_token_limit !== null && quota.monthly_token_limit !== undefined)
  if (!quotas.length) return null
  const selected = quotas.reduce((best, quota) => {
    const limit = quota.monthly_token_limit as number
    const remaining = Math.max(0, limit - quota.month_tokens)
    const bestRemaining = Math.max(0, (best.monthly_token_limit as number) - best.month_tokens)
    return remaining < bestRemaining ? quota : best
  })
  const limit = selected.monthly_token_limit as number
  const used = selected.month_tokens
  return {
    used,
    limit,
    remainingPercent: limit > 0 ? Math.max(0, Math.floor(((limit - used) / limit) * 100)) : 0,
    usedRatio: limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 1,
  }
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}m`
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`
  return String(value)
}

export function adminRemaining(me: EnterpriseOverview['me'], now = Date.now()): string {
  if (!me.admin_live || !me.admin_until) return me.admin_live ? '已开启' : '未开启'
  const minutes = Math.max(0, Math.ceil((new Date(me.admin_until).getTime() - now) / 60_000))
  if (minutes >= 60) return `还剩 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return `还剩 ${minutes} 分钟`
}

function failureText(failure?: OverviewFailure): string {
  switch (failure?.reason) {
    case 'auth': return '企业登录已失效，请重新登录。'
    case 'server': return `企业服务器返回错误（${failure.detail}），请稍后刷新。`
    case 'unreachable': return '无法连接企业服务器。请在「设置 → 企业连接」检查服务器地址。'
    default: return '请登录企业账号，或在设置中测试连接。'
  }
}

export function EnterprisePanelView({ title, state, actions, connectionControls }: {
  title: string
  state: EnterprisePanelState
  actions: EnterprisePanelActions
  connectionControls: ReactNode
}) {
  const { data, failed, failure, busy, notice, doctor } = state
  const me = data?.me
  const quota = effectiveQuota(data?.usage)
  const costLimitFen = data?.usage?.quota?.monthly_cost_limit_fen
  const costUsedFen = data?.usage?.quota?.month_cost_fen ?? 0
  const hasCostBudget = typeof costLimitFen === 'number'
  const costRemainingFen = hasCostBudget ? Math.max(0, costLimitFen - costUsedFen) : 0
  const costRatio = hasCostBudget && costLimitFen > 0 ? Math.min(1, Math.max(0, costUsedFen / costLimitFen)) : hasCostBudget ? 1 : 0
  const formatYuan = (fen: number) => `¥${(fen / 100).toFixed(2)}`

  return <div className={css.panel} data-ent-ui="panel" data-ent-state={me ? 'connected' : failed ? 'disconnected' : 'loading'}>
    <header className={css.header}>
      <h2>{title}</h2>
      <Button size="sm" icon={<IconRefreshOutlineRegular size={14} aria-hidden="true" />}
        aria-label="刷新企业状态" title="刷新企业状态" disabled={busy} onClick={actions.refresh} />
    </header>
    {!data || !me ? <section className={css.card} aria-label="企业账号">
      {failed ? <><p role="status">{failureText(failure)}</p>{connectionControls}</>
        : <p className={css.status} role="status"><StateDot state="ongoing" />正在读取企业账号…</p>}
    </section> : <>
      <section className={css.card} aria-labelledby="ent-panel-account">
        <div className={css.row}><h3 id="ent-panel-account">企业账号</h3><Tag tone="success">已连接</Tag></div>
        <dl className={css.details}>
          <dt>账号</dt><dd>{me.username}</dd>
          <dt>部门</dt><dd>{me.department || '未设置'}</dd>
          <dt>令牌有效期</dt><dd>{me.expires_at ? `${me.expires_at.slice(0, 10)} 到期` : '长期有效'}</dd>
          <dt>管理模式</dt><dd>{adminRemaining(me)}</dd>
        </dl>
        {actions.logout && <Button size="sm" variant="outline" className={css.left} disabled={busy} onClick={actions.logout}>
          退出登录
        </Button>}
      </section>
      <section className={css.card} aria-labelledby="ent-panel-quota">
        <div className={css.row}>
          <h3 id="ent-panel-quota">{hasCostBudget ? '专属费用预算' : '本月额度'}</h3>
          {hasCostBudget
            ? <Tag tone={costLimitFen <= 0 || costRatio >= 0.85 ? 'warning' : 'neutral'}>
                {costLimitFen <= 0 ? '只读参观' : `剩余 ${formatYuan(costRemainingFen)}`}
              </Tag>
            : quota && <Tag tone={quota.usedRatio >= 0.9 ? 'warning' : 'neutral'}>剩余 {quota.remainingPercent}%</Tag>}
        </div>
        {hasCostBudget ? <>
          <p>{formatYuan(costUsedFen)} / {formatYuan(costLimitFen)}</p>
          {costLimitFen > 0 && <div className={css.meter} role="progressbar" aria-label="已用预算"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(costRatio * 100)}>
            <div data-low={costRatio >= 0.85} style={{ width: `${Math.max(costRatio * 100, 3)}%` }} />
          </div>}
        </> : quota === undefined ? <p>额度信息不可用</p> : quota === null ? <p>不限额</p> : <>
          <p>{formatTokens(quota.used)} / {formatTokens(quota.limit)}</p>
          <div className={css.meter} role="progressbar" aria-label="已用额度"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(quota.usedRatio * 100)}>
            <div data-low={quota.usedRatio >= 0.9} style={{ width: `${quota.usedRatio * 100}%` }} />
          </div>
        </>}
      </section>
      <section className={css.card} aria-labelledby="ent-panel-models">
        <h3 id="ent-panel-models">企业模型</h3>
        <dl className={css.details}><dt>默认模型</dt><dd>{data.default_model || '未设置'}</dd></dl>
        <p>{data.models.length ? data.models.join('、') : '没有可用模型或模型列表不可用。'}</p>
      </section>
      {data.desktop_update && data.desktop_update.mode !== 'off' && data.desktop_update.updateAvailable && data.desktop_update.available && (
        <section className={css.card} aria-labelledby="ent-panel-desktop-update" data-ent-desktop-update>
          <div className={css.row}>
            <h3 id="ent-panel-desktop-update">桌面端新版本</h3>
            <Tag tone="warning">{data.desktop_update.available.version}</Tag>
          </div>
          <p>当前版本 {data.desktop_update.currentVersion}，企业推荐升级到 {data.desktop_update.available.version}。</p>
          {data.desktop_update.note && <p>{data.desktop_update.note}</p>}
          {data.desktop_update.download.state === 'downloading' && (
            <p role="status">
              正在下载安装包…
              {data.desktop_update.download.totalBytes
                ? ` ${Math.min(100, Math.round(((data.desktop_update.download.bytesDownloaded ?? 0) / data.desktop_update.download.totalBytes) * 100))}%`
                : ''}
            </p>
          )}
          {data.desktop_update.download.state === 'ready' && (
            <p role="status">
              {data.desktop_update.download.verified ? '已完成 SHA-512 校验，' : ''}安装包已就绪：{data.desktop_update.download.filePath}
            </p>
          )}
          {data.desktop_update.download.state === 'error' && data.desktop_update.download.error && (
            <p role="alert">{data.desktop_update.download.error}</p>
          )}
          {data.desktop_update.download.state === 'ready'
            ? actions.openDesktopUpdate && (
                <Button size="sm" variant="primary" className={css.left} disabled={busy} onClick={actions.openDesktopUpdate}>
                  打开安装包
                </Button>
              )
            : actions.downloadDesktopUpdate && (
                <Button size="sm" variant="outline" className={css.left}
                  disabled={busy || data.desktop_update.download.state === 'downloading'}
                  onClick={actions.downloadDesktopUpdate}>
                  {data.desktop_update.download.state === 'downloading' ? '正在下载…' : '下载安装包'}
                </Button>
              )}
        </section>
      )}
      <section className={css.card} aria-labelledby="ent-panel-plugin">
        <div className={css.row}>
          <h3 id="ent-panel-plugin">接入插件</h3><Tag tone="neutral">{data.version}</Tag>
        </div>
        {data.latest_version && <p>{data.latest_version !== data.version ? `有新版本 ${data.latest_version}` : '已是最新版本'}</p>}
        <Button size="sm" variant="outline" className={css.left} disabled={busy} onClick={actions.doctor}>
          {busy ? '正在检查…' : '运行诊断'}
        </Button>
      </section>
    </>}
    {notice && <p role="alert">{notice}</p>}
    {doctor && <section className={css.card} role="status" aria-label="诊断结果">
      <h3>{doctor.summary}</h3>
      <ul className={css.checks}>
        {doctor.checks.map(check => <li key={check.id}>
          <StateDot size={12} appearance="step" state={check.status === 'ok' ? 'done' : check.status === 'warn' ? 'warning' : 'error'} />
          <div>{check.title}{check.detail && <p>{check.detail}</p>}{check.fix && <p>{check.fix}</p>}</div>
        </li>)}
      </ul>
    </section>}
  </div>
}

export function EnterpriseHeaderView({ data, failed, onClick }: {
  data?: EnterpriseOverview
  failed: boolean
  onClick: () => void
}) {
  const me = data?.me
  const quota = effectiveQuota(data?.usage)
  const costLimitFen = data?.usage?.quota?.monthly_cost_limit_fen
  const costUsedFen = data?.usage?.quota?.month_cost_fen ?? 0
  const costLabel = typeof costLimitFen === 'number'
    ? (costLimitFen <= 0
        ? '只读体验账号'
        : `企业模型 · 余额 ¥${(Math.max(0, costLimitFen - costUsedFen) / 100).toFixed(2)}`)
    : undefined
  const label = !me
    ? (failed ? '企业 · 未连接' : '企业 · 检查中')
    : me.admin_live
      ? `管理模式 · ${adminRemaining(me)}`
      : costLabel
        ? costLabel
        : quota
          ? `企业模型 · 剩余 ${quota.remainingPercent}%`
          : quota === null
            ? '企业模型 · 不限额'
            : `企业模型 · ${me.username}`
  return <Button size="sm" icon={<IconUsersOutlineRegular size={14} aria-hidden="true" />}
    onClick={onClick} className={css.trigger}
    data-ent-ui="header" data-ent-state={me ? 'connected' : failed ? 'disconnected' : 'loading'}
    aria-label={label} title={me ? `${me.username}${me.department ? `（${me.department}）` : ''}` : '企业连接'}>
    {label}
  </Button>
}

export function registerEnterpriseStatus(ctx: any, org: string, EnterprisePanel: any, EnterpriseHeader: any): void {
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: enterpriseTabId,
    kind: enterpriseTabKind,
    title: () => org,
    guide: [{ id: 'open', order: 10, title: () => org, description: () => '查看企业账号、额度、模型与接入状态' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab', key: enterpriseTabId },
    EnterprisePanel,
  ))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
    { name: 'conversation.session.header.utilities', id: 'ent-status', order: 100, label: org },
    EnterpriseHeader,
  ))
}
