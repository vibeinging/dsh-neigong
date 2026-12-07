import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Button, IconAppsAddOutlineRegular, IconCheckOutlineRegular, IconChevronRightOutlineRegular,
  IconCopyOutlineRegular, IconLinkOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular,
  IconSkillOutlineRegular, Input, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogExpert, CatalogLibrarySkill, readConnections } from '../capabilities.js'
import type { capabilityActions } from '../capability-actions.js'
import { meetingNames, type MeetingSource } from '../meeting-source.js'
import { sourceNames, type PersonalSource } from '../document-source.js'
import { MeetingConnection } from './meeting-connection.js'
import css from './capability-center.module.css'

type Connection = Awaited<ReturnType<typeof readConnections>>[number]
type Catalog = { applications: CatalogExpert[]; skills: CatalogLibrarySkill[] }
type Selected =
  | { kind: 'skill'; item: CatalogLibrarySkill }
  | { kind: 'request'; item: Connection }
  | { kind: 'meeting'; name?: string; source: PersonalSource }

export type Category = 'apps' | 'skills' | 'connections'
type Tone = 'muted' | 'ready' | 'pending'

const categoryMeta: Record<Category, { label: string; Icon: typeof IconAppsAddOutlineRegular }> = {
  apps: { label: '应用', Icon: IconAppsAddOutlineRegular },
  skills: { label: '技能', Icon: IconSkillOutlineRegular },
  connections: { label: '连接器', Icon: IconLinkOutlineRegular },
}

const connectionStatus: Record<Connection['state'], { text: string; tone: Tone }> = {
  ready: { text: '企业已提供', tone: 'ready' },
  authorized: { text: '已授权', tone: 'ready' },
  authorize: { text: '待授权', tone: 'pending' },
  disabled: { text: '未启用', tone: 'muted' },
  request: { text: '待申请', tone: 'muted' },
  pending: { text: '审批中', tone: 'pending' },
  'no-tools': { text: '暂无可用工具', tone: 'muted' },
}

function isInteractiveTarget(target: EventTarget | null, currentTarget: EventTarget): boolean {
  if (!(target instanceof Element)) return false
  const hit = target.closest('button, a, input, select, textarea, label, [role="button"], [role="switch"]')
  return hit !== null && hit !== currentTarget
}

export function CapabilityMark({ category, icon, fallbackText }: {
  category: Category
  icon?: string
  fallbackText?: string
}) {
  const Icon = categoryMeta[category].Icon
  return <span aria-hidden="true" className={css.mark}>
    {icon || (fallbackText ? <span className={css.markGlyph}>{fallbackText}</span> : <Icon size={20} />)}
  </span>
}

export function StatusPill({ children, tone = 'muted' }: { children: ReactNode; tone?: Tone }) {
  return <span className={css.status} data-tone={tone}>{children}</span>
}

/** Calm centered card guiding unauthenticated users to connect to their enterprise server. */
export function EnterpriseGate({ category, title, description, children }: {
  category: Category
  title: string
  description: string
  children: ReactNode
}) {
  return <div className={css.gateWrap}>
    <div className={css.gateCard}>
      <div className={css.gateHeader}>
        <CapabilityMark category={category} />
        <div className={css.gateIntro}>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      <div className={css.gateBody}>{children}</div>
    </div>
  </div>
}

export function CapabilityEntry({ category, icon, fallbackText, title, description, status, details, children, preview }: {
  category: Category
  name?: string
  icon?: string
  fallbackText?: string
  title: string
  description?: string
  status?: ReactNode
  details?: () => void
  children: ReactNode
  preview?: ReactNode
}) {
  const onCardClick = (event: MouseEvent<HTMLLIElement>) => {
    if (!details || isInteractiveTarget(event.target, event.currentTarget)) return
    details()
  }

  return <li
    className={`${css.card}${details ? ` ${css.cardClickable}` : ''}`}
    onClick={details ? onCardClick : undefined}
  >
    <div className={css.cardIdentity}>
      <CapabilityMark category={category} icon={icon} fallbackText={fallbackText} />
      <div className={css.cardCopy}>
        <h3>
          {details
            ? <button type="button" className={css.titleButton} onClick={details}>
                <span>{title}</span>
                <IconChevronRightOutlineRegular className={css.titleChevron} size={14} aria-hidden="true" />
              </button>
            : title}
        </h3>
        {description && <p>{description}</p>}
      </div>
    </div>
    {preview}
    <div className={css.cardFooter}>
      <div>{status}</div>
      <div className={css.actions}>{children}</div>
    </div>
  </li>
}

function EmptyState({ category, title, children }: { category: Category; title?: string; children: ReactNode }) {
  return <div className={css.empty}>
    <CapabilityMark category={category} />
    {title && <h3>{title}</h3>}
    <div className={css.emptyBody}>{children}</div>
  </div>
}

/** Single-level tab panel rendered inside PluginManagerPage for Skills or Connectors. */
export function CapabilityTab({ category, actions, account, connectionControls, openWeb }: {
  category: 'skills' | 'connections'
  actions: ReturnType<typeof capabilityActions>
  account: string
  connectionControls: ReactNode
  openWeb: (url: string) => Promise<unknown>
}) {
  const [query, setQuery] = useState('')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const [catalog, setCatalog] = useState<Catalog>()
  const [connections, setConnections] = useState<Connection[]>()
  const [revision, refresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState<Selected>()
  const [connectedMeetings, setConnectedMeetings] = useState<PersonalSource[]>([])
  const [reason, setReason] = useState('')
  const [copiedCommand, setCopiedCommand] = useState(false)
  const reload = () => refresh(value => value + 1)

  useEffect(() => {
    setCatalog(undefined)
    setConnections(undefined)
    setSelected(undefined)
    setNotice('')
  }, [account])

  useEffect(() => {
    if (!account) return
    let current = true
    setLoadError(false)
    setLoading(true)
    const request = category === 'connections'
      ? Promise.all([
          actions.connections().then((data) => { if (current) setConnections(data) }),
          actions.catalog().then((data) => { if (current) setCatalog(data) }).catch(() => {}),
        ])
      : actions.catalog().then((data) => { if (current) setCatalog(data) })
    void request.catch(() => { if (current) setLoadError(true) }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [category, account, actions, revision])

  useEffect(() => {
    if (category !== 'connections' || !account) return
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [category, account])

  useEffect(() => {
    if (!notice || selected) return
    const timer = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timer)
  }, [notice, selected])

  const label = categoryMeta[category].label
  const keyword = query.trim().toLocaleLowerCase()
  const matches = (title: string, description: string, name: string) =>
    `${title} ${description} ${name}`.toLocaleLowerCase().includes(keyword)

  const allSkills = catalog?.skills ?? []
  const enabledSkillCount = allSkills.filter(item => item.enabled).length
  const skills = allSkills.filter(item =>
    (!onlyEnabled || item.enabled) && matches(item.title, item.description, item.name))

  const statusFor = (state: string) => connectionStatus[state as keyof typeof connectionStatus] ?? { tone: 'neutral' as const, text: state || '未知状态' }
  const allConnections = (connections ?? []).filter(item => !item.document_source || item.state === 'disabled')
  const readyConnectionCount = allConnections.filter(item => statusFor(item.state).tone === 'ready').length
  const shownConnections = allConnections.filter(item =>
    (!onlyEnabled || statusFor(item.state).tone === 'ready') && matches(item.title, item.description, item.slug))

  const personal: { source: PersonalSource; title: string; description: string; name?: string }[] = []
  for (const item of connections ?? []) {
    if (item.document_source && item.state === 'ready') {
      personal.push({
        source: item.document_source,
        title: item.title,
        description: item.description || '在对话与企业应用中搜索、读取文档与表格，经人工确认后可新建草稿、批注或回写。',
      })
    }
  }
  for (const source of Object.keys(meetingNames) as MeetingSource[]) {
    const expert = catalog?.applications.find(e => e.enabled && !e.missing?.length && e.meeting_sources?.includes(source))
    if (expert) {
      personal.push({
        source,
        title: sourceNames[source],
        name: expert.name,
        description: source === 'feishu' ? '读取我有权查看的妙记逐字稿' : '读取我有权查看的会议录制转写',
      })
    }
  }

  const personalKey = personal.map(p => `${p.source}:${p.name ?? ''}`).join(',')

  useEffect(() => {
    let live = true
    if (category === 'connections' && account && personal.length > 0) {
      void Promise.all(personal.map(async ({ source, name }) =>
        (await (source === 'feishu-docs' || source === 'tencent-docs'
          ? actions.documentConnection({ owner: account, source })
          : actions.meetingConnection(name!, account, source)).catch(() => undefined))?.state === 'ready' ? [source] : [],
      )).then((result) => { if (live) setConnectedMeetings(result.flat()) })
    } else if (personal.length === 0) {
      setConnectedMeetings([])
    }
    return () => { live = false }
  }, [category, personalKey, account, actions, revision])

  const meetingSources = personal.filter(({ source, title, description }) =>
    (!onlyEnabled || connectedMeetings.includes(source)) && matches(title, description, source))
  const shownCount = category === 'skills' ? skills.length : shownConnections.length + meetingSources.length
  const hasData = category === 'connections' ? connections !== undefined : catalog !== undefined
  const activeCount = category === 'skills' ? enabledSkillCount : readyConnectionCount + connectedMeetings.length
  const totalCount = category === 'skills' ? allSkills.length : allConnections.length + personal.length
  const filterLabel = category === 'skills' ? '已启用' : '可用连接'

  const isBusy = (key: string) => busyKeys.has(key)

  const run = async (key: string, action: () => Promise<unknown>, message = '', after?: () => void) => {
    setBusyKeys((prev) => new Set(prev).add(key))
    setNotice('')
    try {
      await action()
      setNotice(message)
      after?.()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败，请重试')
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const openDetails = (item: Selected) => {
    setNotice('')
    setReason('')
    setCopiedCommand(false)
    setSelected(item)
  }

  const close = () => {
    setSelected(undefined)
    setNotice('')
    setCopiedCommand(false)
  }

  const toggleSkill = (item: CatalogLibrarySkill) =>
    void run(`skill:${item.name}`, () => actions.setSkill(item.name, !item.enabled), item.enabled ? `已停用「${item.title}」` : `已启用「${item.title}」`, () => {
      setSelected(undefined)
      reload()
    })

  const copyCommand = async (name: string) => {
    try {
      await navigator.clipboard.writeText(`/${name}`)
      setCopiedCommand(true)
      setTimeout(() => setCopiedCommand(false), 1800)
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  if (!account) {
    return <section className={css.tabView} data-ent-capability-tab={category}>
      <EnterpriseGate
        category={category}
        title={category === 'skills' ? '连接企业技能库' : '连接企业与个人数据源'}
        description={category === 'skills'
          ? '登录企业账号后可浏览、启用并在对话中直接调用团队共享技能。'
          : '登录企业账号后可管理企业 MCP 连接器、审批权限以及个人文档和会议授权。'}
      >
        {connectionControls}
      </EnterpriseGate>
    </section>
  }

  return <section className={css.tabView} data-ent-capability-tab={category}>
    <div className={css.toolbar}>
      <div className={css.toolbarMain}>
        <Input
          className={css.search}
          type="search"
          aria-label={`搜索${label}`}
          placeholder={`搜索${label}…`}
          value={query}
          icon={<IconSearchOutlineRegular size={15} aria-hidden="true" />}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <div className={css.filterGroup} role="group" aria-label={`筛选${label}`}>
          <button
            type="button"
            className={css.filterPill}
            aria-pressed={!onlyEnabled}
            onClick={() => setOnlyEnabled(false)}
          >
            全部{hasData ? <span className={css.pillCount}>{totalCount}</span> : null}
          </button>
          <button
            type="button"
            className={css.filterPill}
            aria-pressed={onlyEnabled}
            onClick={() => setOnlyEnabled(true)}
          >
            {filterLabel}{hasData ? <span className={css.pillCount}>{activeCount}</span> : null}
          </button>
        </div>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className={css.refresh}
        aria-label="刷新"
        title="刷新"
        disabled={loading}
        onClick={reload}
        icon={<IconRefreshOutlineRegular size={15} aria-hidden="true" />}
      />
    </div>

    {!loadError && !hasData && <p className={css.feedback} role="status"><StateDot state="ongoing" />正在读取{label}…</p>}
    {loadError && <div className={css.feedbackBanner} role="alert">
      <span>暂时无法读取{label}，请刷新后重试。</span>
      <Button variant="outline" size="sm" onClick={reload}>重试</Button>
    </div>}
    {notice && !selected && <p className={css.noticeBanner} role="status">{notice}</p>}

    {hasData && !loading && !loadError && shownCount === 0 && <EmptyState
      category={category}
      title={keyword || onlyEnabled ? `没有匹配的${label}` : `暂时没有可用的${label}`}
    >
      <p>{keyword || onlyEnabled ? '尝试调整搜索关键词或切换回「全部」查看。' : `管理员在企业控制台发布${label}后会自动同步到这里。`}</p>
      {(keyword || onlyEnabled) && <Button variant="outline" size="sm" onClick={() => { setQuery(''); setOnlyEnabled(false) }}>清除筛选</Button>}
    </EmptyState>}

    {category === 'skills' && skills.length > 0 && <section className={css.section}>
      <div className={css.sectionHead}>
        <h2 className={css.sectionTitle}>{onlyEnabled ? '已启用技能' : '技能目录'}</h2>
        <span className={css.sectionCount}>{skills.length}</span>
      </div>
      <ul className={css.list}>
        {skills.map((item) => {
          const itemBusy = isBusy(`skill:${item.name}`)
          return <CapabilityEntry
            key={item.name}
            category="skills"
            name={item.name}
            title={item.title}
            description={item.description}
            details={() => openDetails({ kind: 'skill', item })}
            status={<StatusPill tone={item.enabled ? 'ready' : 'muted'}>{item.delivery === 'auto' ? '企业已提供' : item.enabled ? '已启用' : '可启用'}</StatusPill>}
          >
            {item.delivery === 'optional' && <Button variant={item.enabled ? 'ghost' : 'primary'} size="sm" disabled={itemBusy}
              onClick={() => toggleSkill(item)}>{itemBusy ? '处理中…' : item.enabled ? '停用' : '启用'}</Button>}
            {item.enabled && <Button variant="outline" size="sm" disabled={itemBusy}
              onClick={() => void run(`skill:${item.name}`, () => actions.useSkill(item.name))}>在会话中使用</Button>}
          </CapabilityEntry>
        })}
      </ul>
    </section>}

    {category === 'connections' && meetingSources.length > 0 && <section className={css.section}>
      <div className={css.sectionHead}>
        <h2 className={css.sectionTitle}>个人连接</h2>
        <span className={css.sectionCount}>{meetingSources.length}</span>
      </div>
      <ul className={css.list}>
        {meetingSources.map(({ source, title, description, name }) => <CapabilityEntry
          key={source}
          category="connections"
          name={source}
          title={title}
          description={description}
          details={() => openDetails({ kind: 'meeting', name, source })}
          status={<StatusPill tone={connectedMeetings.includes(source) ? 'ready' : 'muted'}>{connectedMeetings.includes(source) ? '已连接' : '个人授权'}</StatusPill>}
        >
          <Button size="sm" variant="outline" onClick={() => openDetails({ kind: 'meeting', name, source })}>管理连接</Button>
        </CapabilityEntry>)}
      </ul>
    </section>}

    {category === 'connections' && shownConnections.length > 0 && <section className={css.section}>
      <div className={css.sectionHead}>
        <h2 className={css.sectionTitle}>{onlyEnabled ? '可用连接器' : '企业连接器'}</h2>
        <span className={css.sectionCount}>{shownConnections.length}</span>
      </div>
      <ul className={css.list}>
        {shownConnections.map((item) => {
          const itemBusy = isBusy(`conn:${item.slug}`)
          const openDetail = item.state === 'request'
            ? () => openDetails({ kind: 'request', item })
            : item.detail_url
              ? () => void run(`conn:${item.slug}`, () => openWeb(item.detail_url!))
              : undefined
          return <CapabilityEntry
            key={item.slug}
            category="connections"
            name={item.slug}
            title={item.title}
            description={item.description}
            details={openDetail}
            status={<StatusPill tone={statusFor(item.state).tone}>{statusFor(item.state).text}</StatusPill>}
          >
            {item.state === 'request' && <Button size="sm" variant="outline" onClick={() => openDetails({ kind: 'request', item })}>申请权限</Button>}
            {item.detail_url && <Button size="sm" variant={item.state === 'authorize' ? 'primary' : 'outline'} disabled={itemBusy}
              onClick={() => void run(`conn:${item.slug}`, () => openWeb(item.detail_url!))}>
              {item.state === 'authorize' ? '连接' : item.state === 'disabled' ? '前往启用' : '查看详情'}
            </Button>}
          </CapabilityEntry>
        })}
      </ul>
    </section>}

    {selected?.kind === 'meeting' && <Modal open title={sourceNames[selected.source]} closeLabel="关闭" onClose={() => { close(); reload() }}>
      <MeetingConnection source={selected.source} name={selected.name} owner={account} actions={actions} />
    </Modal>}

    {selected?.kind === 'skill' && <Modal open title={selected.item.title} description={selected.item.description} closeLabel="关闭" onClose={close}
      footer={<>
        {selected.item.delivery === 'optional' && <Button variant="outline" disabled={isBusy(`skill:${selected.item.name}`)} onClick={() => toggleSkill(selected.item)}>
          {selected.item.enabled ? '停用' : '启用'}
        </Button>}
        {selected.item.enabled && <Button variant="primary" disabled={isBusy(`skill:${selected.item.name}`)}
          onClick={() => void run(`skill:${selected.item.name}`, () => actions.useSkill(selected.item.name), '', close)}>在会话中使用</Button>}
      </>}>
      {selected.item.when_to_use && <div className={css.detailCallout}>
        <span className={css.detailLabel}>适用场景</span>
        <p>{selected.item.when_to_use}</p>
      </div>}
      {selected.item.enabled && <div className={css.commandRow}>
        <kbd className={css.command}>/{selected.item.name}</kbd>
        <Button variant="ghost" size="sm" onClick={() => void copyCommand(selected.item.name)}
          icon={copiedCommand ? <IconCheckOutlineRegular size={14} aria-hidden="true" /> : <IconCopyOutlineRegular size={14} aria-hidden="true" />}>
          {copiedCommand ? '已复制' : '复制指令'}
        </Button>
      </div>}
      {notice && <p role="alert" className={css.feedback}>{notice}</p>}
    </Modal>}

    {selected?.kind === 'request' && <Modal open title={`申请使用 ${selected.item.title}`}
      closeLabel="关闭" onClose={close} footer={<Button variant="primary" disabled={isBusy(`req:${selected.item.slug}`) || !reason.trim()}
        onClick={() => void run(`req:${selected.item.slug}`, () => actions.request(selected.item.slug, reason), '申请已提交', () => { setSelected(undefined); reload() })}>提交申请</Button>}>
      <label className={css.reason}>
        <span>申请用途</span>
        <textarea value={reason} maxLength={500} placeholder="简要说明使用场景与业务需要…" onChange={(event) => setReason(event.currentTarget.value)} />
      </label>
      {notice && <p role="alert" className={css.feedback}>{notice}</p>}
    </Modal>}
  </section>
}
