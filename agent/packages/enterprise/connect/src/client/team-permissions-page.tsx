import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { featureLabelOf } from './feature-request-dialog.js'
import css from './team-permissions.module.css'

export interface ScopedScopeSummary {
  scope_type: 'department' | 'project'
  scope_id: number
  scope_name: string
  include_descendants: boolean
  delegated_features: string[]
  can_approve_requests: boolean
  pending_requests: number
}

interface ScopedMemberFeatureTrace {
  feature: string
  allowed: boolean
  source_type: string
  effect: string
  reason?: string
}

export interface ScopedMemberItem {
  user_id: number
  username: string
  display_name?: string
  department_id?: number
  title?: string
  is_lead?: boolean
  role_ids: number[]
  features: Record<string, ScopedMemberFeatureTrace>
}

export interface ScopedGrantItem {
  id: number
  feature: string
  target_type: 'department' | 'project' | 'user' | 'global_role'
  target_id: number
  target_name?: string
  effect: 'allow' | 'deny'
  include_descendants: boolean
  bound_scope_type?: string
  bound_scope_id?: number
  expires_at?: string
  reason?: string
  granted_by_name?: string
}

export interface ScopedRequestItem {
  id: number
  user_id: number
  username?: string
  display_name?: string
  feature: string
  scope_type?: string
  scope_id?: number
  scope_name?: string
  reason: string
  requested_days: number
  status: string
  review_note?: string
  created_at: string
}

interface TeamPermissionsPageProps {
  currentUserId?: number
  requestedTab?: { tab: 'members' | 'requests'; seq: number }
  loadScopes: () => Promise<{ is_hq: boolean; scopes: ScopedScopeSummary[]; pending_total: number }>
  loadMembers: (params: { scope_type: string; scope_id: number; include_descendants?: boolean }) => Promise<{
    features: string[]
    members: ScopedMemberItem[]
    grants: ScopedGrantItem[]
  }>
  createGrant: (req: {
    feature: string
    target_type: 'department' | 'project' | 'user'
    target_id: number
    effect: 'allow' | 'deny'
    include_descendants?: boolean
    bound_scope_type?: string
    bound_scope_id?: number
    expires_at?: string | null
    reason?: string
  }) => Promise<unknown>
  revokeGrant: (id: number) => Promise<unknown>
  loadRequests: (params?: { status?: string; scope_type?: string; scope_id?: number }) => Promise<{ requests: ScopedRequestItem[] }>
  decideRequest: (req: { id: number; action: 'approve' | 'reject'; note?: string; days?: number }) => Promise<unknown>
  onPermissionsChanged?: () => void
}

const SOURCE_TEXT: Record<string, string> = {
  super: '超级管理员',
  user: '个人授权',
  department: '部门授权',
  project: '项目组授权',
  global_role: '全局角色',
  policy: '默认开放',
  denied: '未开通',
}

function isoAfterDays(days: number): string | null {
  if (!Number.isFinite(days) || days <= 0) return null
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
}

export function TeamPermissionsPage({
  currentUserId,
  requestedTab,
  loadScopes,
  loadMembers,
  createGrant,
  revokeGrant,
  loadRequests,
  decideRequest,
  onPermissionsChanged,
}: TeamPermissionsPageProps) {
  const [scopes, setScopes] = useState<ScopedScopeSummary[]>([])
  const [isHQ, setIsHQ] = useState(false)
  const [pendingTotal, setPendingTotal] = useState(0)
  const [selectedKey, setSelectedKey] = useState('')
  const [tab, setTab] = useState<'members' | 'requests'>(requestedTab?.tab ?? 'members')

  useEffect(() => {
    if (requestedTab) setTab(requestedTab.tab)
  }, [requestedTab?.seq, requestedTab?.tab])

  const [features, setFeatures] = useState<string[]>([])
  const [members, setMembers] = useState<ScopedMemberItem[]>([])
  const [grants, setGrants] = useState<ScopedGrantItem[]>([])
  const [requests, setRequests] = useState<ScopedRequestItem[]>([])
  const [reqFilter, setReqFilter] = useState<'pending' | ''>('pending')
  const [search, setSearch] = useState('')

  const [bulkFeature, setBulkFeature] = useState('creative.use')
  const [bulkEffect, setBulkEffect] = useState<'allow' | 'deny'>('allow')
  const [bulkDays, setBulkDays] = useState(0)
  const [bulkReason, setBulkReason] = useState('')

  const [reviewNotes, setReviewNotes] = useState<Record<number, string>>({})
  const [reviewDays, setReviewDays] = useState<Record<number, number>>({})

  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const selectedScope = useMemo(
    () => scopes.find(s => `${s.scope_type}:${s.scope_id}` === selectedKey) ?? scopes[0],
    [scopes, selectedKey],
  )

  const refreshScopes = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await loadScopes()
      const list = Array.isArray(res?.scopes) ? res.scopes : []
      setIsHQ(Boolean(res?.is_hq))
      setScopes(list)
      setPendingTotal(Number(res?.pending_total ?? 0))
      if (list.length > 0) {
        setSelectedKey(prev => (list.some(s => `${s.scope_type}:${s.scope_id}` === prev) ? prev : `${list[0].scope_type}:${list[0].scope_id}`))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载管辖范围失败')
    } finally {
      setLoading(false)
    }
  }, [loadScopes])

  const refreshScopeData = useCallback(async (scope: ScopedScopeSummary | undefined) => {
    if (!scope) return
    setError('')
    try {
      const [mRes, rRes] = await Promise.all([
        loadMembers({
          scope_type: scope.scope_type,
          scope_id: scope.scope_id,
          include_descendants: scope.include_descendants,
        }),
        loadRequests({
          ...(reqFilter ? { status: reqFilter } : {}),
          scope_type: scope.scope_type,
          scope_id: scope.scope_id,
        }),
      ])
      const feats = Array.isArray(mRes?.features) ? mRes.features : scope.delegated_features
      setFeatures(feats)
      if (feats.length > 0 && !feats.includes(bulkFeature)) {
        setBulkFeature(feats[0])
      }
      setMembers(Array.isArray(mRes?.members) ? mRes.members : [])
      setGrants(Array.isArray(mRes?.grants) ? mRes.grants : [])
      setRequests(Array.isArray(rRes?.requests) ? rRes.requests : [])
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载团队成员权限失败')
    }
  }, [loadMembers, loadRequests, reqFilter, bulkFeature])

  useEffect(() => {
    void refreshScopes()
  }, [refreshScopes])

  useEffect(() => {
    if (selectedScope) void refreshScopeData(selectedScope)
  }, [selectedScope, refreshScopeData])

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return members
    return members.filter(m =>
      m.username.toLowerCase().includes(q)
      || (m.display_name ?? '').toLowerCase().includes(q)
      || (m.title ?? '').toLowerCase().includes(q),
    )
  }, [members, search])

  const findBoundUserGrant = (userId: number, feature: string): ScopedGrantItem | undefined =>
    grants.find(g => g.target_type === 'user' && g.target_id === userId && g.feature === feature)

  const handleMemberGrant = async (userId: number, feature: string, effect: 'allow' | 'deny') => {
    if (!selectedScope) return
    const key = `m:${userId}:${feature}:${effect}`
    setBusyKey(key)
    setError('')
    setNotice('')
    try {
      await createGrant({
        feature,
        target_type: 'user',
        target_id: userId,
        effect,
        include_descendants: selectedScope.include_descendants,
        bound_scope_type: selectedScope.scope_type,
        bound_scope_id: selectedScope.scope_id,
        reason: effect === 'allow' ? `${selectedScope.scope_name}团队授权` : `${selectedScope.scope_name}团队禁用`,
      })
      setNotice(effect === 'allow' ? '已为该成员开通功能权限（随离开本范围自动失效）' : '已禁用该成员此项功能权限')
      await refreshScopeData(selectedScope)
      onPermissionsChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败')
    } finally {
      setBusyKey('')
    }
  }

  const handleRevokeGrant = async (id: number) => {
    if (!selectedScope) return
    setBusyKey(`revoke:${id}`)
    setError('')
    setNotice('')
    try {
      await revokeGrant(id)
      setNotice('已收回该项授权')
      await refreshScopeData(selectedScope)
      onPermissionsChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : '收回失败')
    } finally {
      setBusyKey('')
    }
  }

  const handleBulkGrant = async () => {
    if (!selectedScope || !bulkFeature) return
    setBusyKey('bulk')
    setError('')
    setNotice('')
    try {
      await createGrant({
        feature: bulkFeature,
        target_type: selectedScope.scope_type,
        target_id: selectedScope.scope_id,
        effect: bulkEffect,
        include_descendants: selectedScope.scope_type === 'department' ? selectedScope.include_descendants : false,
        expires_at: isoAfterDays(bulkDays),
        reason: bulkReason.trim() || `${selectedScope.scope_name}团队批量设置`,
      })
      setBulkReason('')
      setNotice(`已保存「${selectedScope.scope_name}」的${bulkEffect === 'allow' ? '允许' : '禁用'}规则`)
      await refreshScopeData(selectedScope)
      onPermissionsChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存团队规则失败')
    } finally {
      setBusyKey('')
    }
  }

  const handleDecide = async (item: ScopedRequestItem, action: 'approve' | 'reject') => {
    setBusyKey(`req:${item.id}:${action}`)
    setError('')
    setNotice('')
    try {
      const days = reviewDays[item.id] ?? item.requested_days
      await decideRequest({
        id: item.id,
        action,
        note: reviewNotes[item.id] ?? '',
        ...(action === 'approve' ? { days } : {}),
      })
      setNotice(action === 'approve' ? '已批准该申请，权限已实时推送生效' : '已驳回该申请')
      await Promise.all([refreshScopes(), refreshScopeData(selectedScope)])
      onPermissionsChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : '审批操作失败')
    } finally {
      setBusyKey('')
    }
  }

  const selectedPending = selectedScope ? selectedScope.pending_requests : pendingTotal
  const canApproveSelected = isHQ || Boolean(selectedScope?.can_approve_requests)

  return (
    <section className={css.page} aria-label="团队权限管理台">
      <div className={css.inner}>
        <header className={css.header}>
          <div>
            <h1 className={css.title}>团队功能权限管理</h1>
            <p className={css.subtitle}>
              {isHQ
                ? '总部权限视图：可直接管理各部门与项目组的功能权限开关及成员申请。'
                : '一级下放权限台：仅管理总部委派给您的部门或项目组内功能权限；成员转岗离开范围后授权自动失效。'}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => { void refreshScopes(); if (selectedScope) void refreshScopeData(selectedScope) }}>
            刷新
          </Button>
        </header>

        {error && <div className={css.error} role="alert">{error}</div>}
        {notice && <div className={css.notice} role="status">{notice}</div>}

        {loading && scopes.length === 0 ? (
          <p className={css.empty}>正在加载管辖范围…</p>
        ) : scopes.length === 0 ? (
          <div className={css.card}>
            <p className={css.empty}>当前账号暂无被下放的部门或项目组管理范围。</p>
          </div>
        ) : (
          <>
            <div className={css.scopeBar} role="tablist" aria-label="选择管理范围">
              {scopes.map(s => {
                const k = `${s.scope_type}:${s.scope_id}`
                const active = selectedScope && `${selectedScope.scope_type}:${selectedScope.scope_id}` === k
                return (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={Boolean(active)}
                    className={css.scopeChip}
                    data-active={active ? 'true' : undefined}
                    onClick={() => setSelectedKey(k)}
                  >
                    <span>{s.scope_type === 'department' ? '部门' : '项目组'} · {s.scope_name}</span>
                    {s.include_descendants && <span className={css.badge}>含子部门</span>}
                    {s.pending_requests > 0 && <span className={`${css.badge} ${css.badgeWarn}`}>{s.pending_requests} 待审</span>}
                  </button>
                )
              })}
            </div>

            <div className={css.tabs}>
              <button
                type="button"
                className={css.tabBtn}
                data-active={tab === 'members' ? 'true' : undefined}
                onClick={() => setTab('members')}
              >
                成员与授权 ({members.length})
              </button>
              <button
                type="button"
                className={css.tabBtn}
                data-active={tab === 'requests' ? 'true' : undefined}
                onClick={() => setTab('requests')}
              >
                权限申请审批
                {selectedPending > 0 && <span className={`${css.badge} ${css.badgeWarn}`}>{selectedPending}</span>}
              </button>
            </div>

            {tab === 'members' && selectedScope && (
              <>
                {canApproveSelected && selectedPending > 0 && (
                  <div className={css.pendingBanner} role="status" data-ent-team-pending-banner>
                    <span>
                      当前范围有 <strong>{selectedPending} 条</strong>待审批的功能权限申请等待处理。
                    </span>
                    <Button variant="primary" size="sm" onClick={() => setTab('requests')}>
                      去审批 →
                    </Button>
                  </div>
                )}
                <div className={css.card}>
                  <div className={css.cardHeader}>
                    <h2 className={css.cardTitle}>整{selectedScope.scope_type === 'department' ? '部门' : '项目组'}批量设置</h2>
                  </div>
                  <div className={css.formRow}>
                    <label className={css.field} style={{ minWidth: 200 }}>
                      <span className={css.fieldLabel}>功能权限</span>
                      <select className={css.select} value={bulkFeature} onChange={e => setBulkFeature(e.target.value)}>
                        {features.map(code => (
                          <option key={code} value={code}>{featureLabelOf(code)}</option>
                        ))}
                      </select>
                    </label>
                    <label className={css.field} style={{ minWidth: 110 }}>
                      <span className={css.fieldLabel}>效果</span>
                      <select className={css.select} value={bulkEffect} onChange={e => setBulkEffect(e.target.value as 'allow' | 'deny')}>
                        <option value="allow">允许开通</option>
                        <option value="deny">显式禁用</option>
                      </select>
                    </label>
                    <label className={css.field} style={{ minWidth: 110 }}>
                      <span className={css.fieldLabel}>有效期</span>
                      <select className={css.select} value={bulkDays} onChange={e => setBulkDays(Number(e.target.value))}>
                        <option value={0}>长期有效</option>
                        <option value={30}>30 天</option>
                        <option value={90}>90 天</option>
                      </select>
                    </label>
                    <label className={css.field} style={{ flex: 1, minWidth: 160 }}>
                      <span className={css.fieldLabel}>说明（可选）</span>
                      <input className={css.input} value={bulkReason} onChange={e => setBulkReason(e.target.value)} placeholder="例如：试点小组全员开启创造模式" />
                    </label>
                    <Button variant="primary" size="sm" disabled={busyKey === 'bulk'} onClick={() => { void handleBulkGrant() }}>
                      {busyKey === 'bulk' ? '保存中…' : '应用到全组'}
                    </Button>
                  </div>
                </div>

                <div className={css.card}>
                  <div className={css.cardHeader}>
                    <h2 className={css.cardTitle}>成员权限明细</h2>
                    <input
                      className={css.input}
                      style={{ maxWidth: 240 }}
                      placeholder="搜索成员姓名、用户名或岗位"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                    />
                  </div>
                  {filteredMembers.length === 0 ? (
                    <p className={css.empty}>当前范围内没有匹配的在职成员。</p>
                  ) : (
                    <div className={css.tableWrap}>
                      <table className={css.table}>
                        <thead>
                          <tr>
                            <th>成员</th>
                            {features.map(code => (
                              <th key={code}>{featureLabelOf(code)}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {filteredMembers.map(member => {
                            const isSelf = currentUserId !== undefined && member.user_id === currentUserId
                            return (
                              <tr key={member.user_id}>
                                <td>
                                  <div className={css.memberName}>
                                    {member.display_name || member.username}
                                    {isSelf && <span className={css.badge} style={{ marginLeft: 6 }}>本人</span>}
                                    {member.is_lead && <span className={css.badge} style={{ marginLeft: 6 }}>负责人</span>}
                                  </div>
                                  <div className={css.memberSub}>
                                    {member.username}{member.title ? ` · ${member.title}` : ''}
                                  </div>
                                </td>
                                {features.map(code => {
                                  const tr = member.features?.[code]
                                  const boundGrant = findBoundUserGrant(member.user_id, code)
                                  const allowed = Boolean(tr?.allowed)
                                  return (
                                    <td key={code}>
                                      <div className={css.featureCell}>
                                        <span className={`${css.badge} ${allowed ? css.badgeAllow : css.badgeDeny}`}>
                                          {allowed ? '已开通' : '未开通'} · {SOURCE_TEXT[tr?.source_type ?? 'denied'] ?? tr?.source_type}
                                        </span>
                                        {!isSelf && (
                                          <>
                                            {!allowed && (
                                              <button
                                                type="button"
                                                className={css.smallBtn}
                                                disabled={busyKey === `m:${member.user_id}:${code}:allow`}
                                                onClick={() => { void handleMemberGrant(member.user_id, code, 'allow') }}
                                              >
                                                开通
                                              </button>
                                            )}
                                            {boundGrant && (
                                              <button
                                                type="button"
                                                className={css.smallBtn}
                                                disabled={busyKey === `revoke:${boundGrant.id}`}
                                                onClick={() => { void handleRevokeGrant(boundGrant.id) }}
                                              >
                                                收回
                                              </button>
                                            )}
                                            {allowed && !boundGrant && (
                                              <button
                                                type="button"
                                                className={css.smallBtn}
                                                disabled={busyKey === `m:${member.user_id}:${code}:deny`}
                                                onClick={() => { void handleMemberGrant(member.user_id, code, 'deny') }}
                                              >
                                                禁用
                                              </button>
                                            )}
                                          </>
                                        )}
                                      </div>
                                    </td>
                                  )
                                })}
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {grants.length > 0 && (
                  <div className={css.card}>
                    <h2 className={css.cardTitle}>当前生效的团队与成员授权规则（{grants.length}）</h2>
                    <ul className={css.list}>
                      {grants.map(g => (
                        <li key={g.id} className={css.listItem}>
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong>{featureLabelOf(g.feature)}</strong>
                              <span className={`${css.badge} ${g.effect === 'allow' ? css.badgeAllow : css.badgeDeny}`}>
                                {g.effect === 'allow' ? '允许' : '禁用'}
                              </span>
                              <span className={css.badge}>
                                {g.target_type === 'user' ? '成员个人' : g.target_type === 'department' ? '部门' : '项目组'} · {g.target_name || `#${g.target_id}`}
                              </span>
                              {g.expires_at && <span className={css.badge}>到期 {new Date(g.expires_at).toLocaleDateString('zh-CN')}</span>}
                            </div>
                            {g.reason && <div className={css.memberSub} style={{ marginTop: 3 }}>{g.reason}</div>}
                          </div>
                          <button
                            type="button"
                            className={css.smallBtn}
                            disabled={busyKey === `revoke:${g.id}`}
                            onClick={() => { void handleRevokeGrant(g.id) }}
                          >
                            收回授权
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

            {tab === 'requests' && (
              <div className={css.card}>
                <div className={css.cardHeader}>
                  <h2 className={css.cardTitle}>功能权限申请队列</h2>
                  {canApproveSelected && (
                    <select className={css.select} style={{ width: 'auto' }} value={reqFilter} onChange={e => setReqFilter(e.target.value as 'pending' | '')}>
                      <option value="pending">仅看待审批</option>
                      <option value="">查看全部记录</option>
                    </select>
                  )}
                </div>
                {!canApproveSelected ? (
                  <p className={css.empty}>当前管理范围未委派权限申请审批资格（仅支持成员直接授权，功能申请由总部统一审批）。</p>
                ) : requests.length === 0 ? (
                  <p className={css.empty}>当前没有符合条件的权限申请。</p>
                ) : (
                  <ul className={css.list}>
                    {requests.map(item => {
                      const isSelf = currentUserId !== undefined && item.user_id === currentUserId
                      const isPending = item.status === 'pending'
                      return (
                        <li key={item.id} className={css.listItem}>
                          <div style={{ flex: 1, minWidth: 220 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong>{item.display_name || item.username || `用户 #${item.user_id}`}</strong>
                              <span>申请</span>
                              <strong>{featureLabelOf(item.feature)}</strong>
                              <span className={`${css.badge} ${item.status === 'approved' ? css.badgeAllow : item.status === 'rejected' ? css.badgeDeny : css.badgeWarn}`}>
                                {item.status === 'pending' ? '待审批' : item.status === 'approved' ? '已批准' : item.status === 'rejected' ? '已驳回' : item.status}
                              </span>
                              {item.scope_name && <span className={css.badge}>{item.scope_name}</span>}
                            </div>
                            <div className={css.memberSub} style={{ marginTop: 4 }}>
                              理由：{item.reason} · 申请时长：{item.requested_days > 0 ? `${item.requested_days} 天` : '长期'}
                              {item.review_note ? ` · 审批备注：${item.review_note}` : ''}
                            </div>
                          </div>
                          {isPending && (
                            <div className={css.formRow}>
                              <input
                                type="number"
                                min={0}
                                max={365}
                                className={css.input}
                                style={{ width: 84 }}
                                title="批准天数（0 表示长期）"
                                value={reviewDays[item.id] ?? item.requested_days}
                                onChange={e => setReviewDays(prev => ({ ...prev, [item.id]: Number(e.target.value) }))}
                              />
                              <input
                                className={css.input}
                                style={{ width: 160 }}
                                placeholder="审批意见（可选）"
                                value={reviewNotes[item.id] ?? ''}
                                onChange={e => setReviewNotes(prev => ({ ...prev, [item.id]: e.target.value }))}
                              />
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={isSelf || busyKey === `req:${item.id}:approve`}
                                title={isSelf ? '不能审批本人提交的申请' : undefined}
                                onClick={() => { void handleDecide(item, 'approve') }}
                              >
                                批准开通
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={isSelf || busyKey === `req:${item.id}:reject`}
                                onClick={() => { void handleDecide(item, 'reject') }}
                              >
                                驳回
                              </Button>
                            </div>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
