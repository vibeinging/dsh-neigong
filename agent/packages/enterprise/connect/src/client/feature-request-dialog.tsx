import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './team-permissions.module.css'

const CONTROLLABLE_FEATURES: readonly { code: string; label: string; desc: string }[] = [
  { code: 'creative.use', label: '使用创造模式（AI 开发团队）', desc: '召唤 AI 开发团队开发或升级微应用（含看屏探针、老系统勘测、扩展开发与个人连接草稿）' },
  { code: 'registry.publish', label: '发布能力', desc: '将做好的微应用、连接、技能或插件包提交审核、发布到企业能力中心共享' },
]

export function featureLabelOf(code: string): string {
  return CONTROLLABLE_FEATURES.find(f => f.code === code)?.label ?? code
}

export interface MyFeatureRequestRecord {
  id: number
  feature: string
  scope_type?: string
  scope_id?: number
  scope_name?: string
  reason: string
  requested_days: number
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  reviewer_name?: string
  review_note?: string
  created_at: string
}

interface FeatureRequestDialogProps {
  open: boolean
  initialFeature?: string
  onClose: () => void
  listRequests: () => Promise<{ requests: MyFeatureRequestRecord[] }>
  submitRequest: (req: { feature: string; reason: string; requested_days: number }) => Promise<unknown>
  cancelRequest: (id: number) => Promise<unknown>
  onChanged?: () => void
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已驳回',
  cancelled: '已撤回',
}

export function FeatureRequestDialog({
  open,
  initialFeature = 'creative.use',
  onClose,
  listRequests,
  submitRequest,
  cancelRequest,
  onChanged,
}: FeatureRequestDialogProps) {
  const [feature, setFeature] = useState(initialFeature)
  const [days, setDays] = useState(30)
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [loadingList, setLoadingList] = useState(false)
  const [requests, setRequests] = useState<MyFeatureRequestRecord[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (open) {
      setFeature(initialFeature || 'creative.use')
      setError('')
      setNotice('')
    }
  }, [open, initialFeature])

  const load = useCallback(async () => {
    setLoadingList(true)
    try {
      const res = await listRequests()
      setRequests(Array.isArray(res?.requests) ? res.requests : [])
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载申请记录失败')
    } finally {
      setLoadingList(false)
    }
  }, [listRequests])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  if (!open) return null

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!reason.trim()) {
      setError('请填写使用场景与申请理由')
      return
    }
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      await submitRequest({ feature, reason: reason.trim(), requested_days: days })
      setReason('')
      setNotice('申请已提交，将自动路由至您的部门/项目组管理员或企业管理员审批。')
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交申请失败')
    } finally {
      setSubmitting(false)
    }
  }

  const onCancel = async (id: number) => {
    setError('')
    try {
      await cancelRequest(id)
      setNotice('已撤回该申请')
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤回失败')
    }
  }

  return (
    <div className={css.overlay} role="dialog" aria-modal="true" aria-label="申请功能权限">
      <div className={css.dialog}>
        <div className={css.dialogHeader}>
          <div style={{ minWidth: 0 }}>
            <h2 className={css.dialogTitle}>申请功能权限</h2>
            <p className={css.dialogDesc}>
              提交后会自动分配给您所在部门/项目组的权限受托人或总部管理员；审批通过后桌面端自动生效。
            </p>
          </div>
          <div style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
            <Button variant="ghost" size="sm" onClick={onClose}>关闭</Button>
          </div>
        </div>

        <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className={css.fieldGrid}>
            <label className={css.field}>
              <span className={css.fieldLabel}>功能权限</span>
              <select
                className={css.select}
                value={feature}
                onChange={e => setFeature(e.target.value)}
              >
                {CONTROLLABLE_FEATURES.map(item => (
                  <option key={item.code} value={item.code}>{item.label}</option>
                ))}
              </select>
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>申请有效期</span>
              <select
                className={css.select}
                value={days}
                onChange={e => setDays(Number(e.target.value))}
              >
                <option value={7}>7 天</option>
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
                <option value={0}>长期有效（随岗位/部门变动自动失效）</option>
              </select>
            </label>
          </div>
          <label className={css.field}>
            <span className={css.fieldLabel}>申请理由与业务场景</span>
            <textarea
              className={css.textarea}
              required
              placeholder="例如：需要为客服小组开发工单看板微应用并接入内部工单接口"
              value={reason}
              onChange={e => setReason(e.target.value)}
            />
          </label>
          {error && <div className={css.error} role="alert">{error}</div>}
          {notice && <div className={css.notice} role="status">{notice}</div>}
          <div className={css.actions}>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>取消</Button>
            <Button type="submit" variant="primary" size="sm" disabled={submitting || !reason.trim()}>
              {submitting ? '正在提交…' : '提交申请'}
            </Button>
          </div>
        </form>

        <div style={{ borderTop: '1px solid var(--border, rgba(148,163,184,0.25))', paddingTop: 12 }}>
          <h3 className={css.cardTitle} style={{ marginBottom: 8 }}>我的申请记录</h3>
          {loadingList && requests.length === 0 ? (
            <p className={css.empty}>正在加载…</p>
          ) : requests.length === 0 ? (
            <p className={css.empty}>暂无历史申请记录。</p>
          ) : (
            <ul className={css.list}>
              {requests.slice(0, 8).map(item => (
                <li key={item.id} className={css.listItem}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong>{featureLabelOf(item.feature)}</strong>
                      <span className={`${css.badge} ${item.status === 'approved' ? css.badgeAllow : item.status === 'rejected' ? css.badgeDeny : item.status === 'pending' ? css.badgeWarn : ''}`}>
                        {STATUS_LABEL[item.status] ?? item.status}
                      </span>
                      {item.scope_name && <span className={css.badge}>{item.scope_name}</span>}
                    </div>
                    <div className={css.memberSub} style={{ marginTop: 3 }}>
                      {item.reason}
                      {item.review_note ? ` · 审批意见：${item.review_note}` : ''}
                    </div>
                  </div>
                  {item.status === 'pending' && (
                    <button type="button" className={css.smallBtn} onClick={() => { void onCancel(item.id) }}>
                      撤回
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
