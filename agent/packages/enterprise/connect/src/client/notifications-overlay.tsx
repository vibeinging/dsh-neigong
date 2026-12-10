import { useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserNotificationView } from '../overview.js'
import css from './notifications-overlay.module.css'

export interface NotificationsOverlayProps {
  notifications: readonly UserNotificationView[]
  onDismiss: (ids: number[]) => Promise<void> | void
  onOpenAction: (item: UserNotificationView) => Promise<void> | void
}

function metaOf(item: UserNotificationView): { tag: string; actionLabel: string; tone: 'warn' | 'success' | 'info' } {
  switch (item.kind) {
    case 'feature_request.pending':
      return { tag: '待审批提醒', actionLabel: '前往审批', tone: 'warn' }
    case 'feature_request.approved':
      return { tag: '审批通过', actionLabel: item.action_target === 'creative' ? '去使用' : '查看', tone: 'success' }
    case 'feature_request.rejected':
      return { tag: '审批结果', actionLabel: '查看工作台', tone: 'warn' }
    case 'feature_grant.assigned':
      return { tag: '权限已开通', actionLabel: item.action_target === 'creative' ? '去使用' : '查看', tone: 'success' }
    default:
      return { tag: '系统提醒', actionLabel: '查看', tone: 'info' }
  }
}

export function NotificationsOverlay({
  notifications,
  onDismiss,
  onOpenAction,
}: NotificationsOverlayProps) {
  const [hiddenIds, setHiddenIds] = useState<number[]>([])
  const [busyId, setBusyId] = useState<number | null>(null)

  const visible = useMemo(
    () => notifications.filter(item => !item.read_at && !hiddenIds.includes(item.id)),
    [notifications, hiddenIds],
  )

  if (visible.length === 0) return null

  const top = visible[0]!
  const restCount = visible.length - 1
  const meta = metaOf(top)
  const cardToneClass = meta.tone === 'success' ? css.cardSuccess : meta.tone === 'info' ? css.cardInfo : css.cardWarn
  const badgeToneClass = meta.tone === 'success' ? css.badgeSuccess : meta.tone === 'info' ? css.badgeInfo : ''

  const handleDismiss = async (item: UserNotificationView) => {
    setBusyId(item.id)
    setHiddenIds(prev => (prev.includes(item.id) ? prev : [...prev, item.id]))
    try {
      await onDismiss([item.id])
    } finally {
      setBusyId(null)
    }
  }

  const handleAction = async (item: UserNotificationView) => {
    setBusyId(item.id)
    setHiddenIds(prev => (prev.includes(item.id) ? prev : [...prev, item.id]))
    try {
      await onOpenAction(item)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <aside className={css.stack} aria-label="站内实时提醒" role="region">
      <div className={`${css.card} ${cardToneClass}`} role="status" data-ent-notification={top.kind}>
        <div className={css.head}>
          <span className={`${css.badge} ${badgeToneClass}`}>
            <span className={css.dot} aria-hidden="true" />
            {meta.tag}
          </span>
        </div>
        <p className={css.title}>{top.title}</p>
        {top.body && <p className={css.body}>{top.body}</p>}
        <div className={css.actions}>
          {restCount > 0 && <span className={css.more}>另有 {restCount} 条未读提醒</span>}
          <Button
            variant="ghost"
            size="sm"
            disabled={busyId === top.id}
            onClick={() => { void handleDismiss(top) }}
          >
            知道了
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busyId === top.id}
            onClick={() => { void handleAction(top) }}
          >
            {meta.actionLabel}
          </Button>
        </div>
      </div>
    </aside>
  )
}
