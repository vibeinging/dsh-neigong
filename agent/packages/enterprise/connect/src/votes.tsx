import { useState } from 'react'
import {
  Button, IconCheckOutlineRegular, IconDislikeOutlineRegular, IconLikeOutlineRegular,
  IconListPenOutlineRegular, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import css from './client/conversation.module.css'
import type { DshContext } from './dsh.js'
import { currentSessionOf } from './host-session.js'

type VoteRemote = { vote: (request: { app: string; session: string; message: string; vote: 1 | -1; note: string }) => Promise<unknown> }
type VoteBindings = { appBindings: () => Promise<unknown> }

/** 企业应用评价使用自己的后端，入口位于宿主消息工具栏。 */
export function registerVotes(ctx: DshContext, remote: VoteRemote & VoteBindings, unwrapRemote: (value: unknown) => any): void {
  if (!ctx?.slots?.inject) return
  function VoteButtons(props: any) {
    const messageId = String(props?.messageId ?? props?.message_id ?? props?.node?.id ?? props?.id ?? '')
    const [voted, setVoted] = useState(false)
    const [open, setOpen] = useState(false)
    const [note, setNote] = useState('')
    const [pending, setPending] = useState(false)
    const [failed, setFailed] = useState(false)

    const mark = async (value: 1 | -1) => {
      if (voted || pending) return
      setPending(true)
      setFailed(false)
      const sessionId = currentSessionOf(ctx.sessions?.list?.getSnapshot?.())
      let app = ''
      try {
        const bindings = unwrapRemote(await remote.appBindings()) as Record<string, { sessionId?: string }> | undefined
        app = Object.entries(bindings ?? {}).find(([, binding]) => binding?.sessionId === sessionId)?.[0] ?? ''
      } catch { /* 取不到绑定就只记消息 */ }
      try {
        unwrapRemote(await remote.vote({ app, session: sessionId, message: messageId, vote: value, note: note.trim() }))
        setVoted(true)
        setOpen(false)
      } catch {
        setFailed(true)
      } finally {
        setPending(false)
      }
    }

    const label = voted ? '已评价企业应用' : '评价企业应用'
    return <span data-ent-ui="votes">
      <Tooltip label={label} side="top" portal>
        <Button size="sm" className={css.feedbackButton} aria-label={label} aria-haspopup="dialog"
          icon={voted ? <IconCheckOutlineRegular size={16} aria-hidden="true" /> : <IconListPenOutlineRegular size={16} aria-hidden="true" />}
          disabled={voted} onClick={() => setOpen(true)} />
      </Tooltip>
      <Modal open={open} title="评价企业应用" description="评价将发送给企业应用的维护者。" closeLabel="关闭"
        onClose={() => { if (!pending) setOpen(false) }}
        footer={<>
          <Button variant="outline" disabled={pending} onClick={() => void mark(-1)}
            icon={<IconDislikeOutlineRegular size={16} aria-hidden="true" />}>没帮上忙</Button>
          <Button variant="primary" disabled={pending} onClick={() => void mark(1)}
            icon={<IconLikeOutlineRegular size={16} aria-hidden="true" />}>有帮助</Button>
        </>}>
        <textarea className={css.feedbackNote} placeholder="补充说明（选填）" aria-label="补充说明（选填）"
          data-modal-autofocus value={note} onChange={event => setNote(event.currentTarget.value)} disabled={pending} />
        {failed && <p className={css.feedbackError} role="alert">评价未发送，请重试。</p>}
      </Modal>
    </span>
  }
  try {
    ctx.slots.inject('conversation.chat.assistant-actions', () =>
      ctx.slots.register({ name: 'conversation.chat.assistant-actions', id: 'ent-vote', order: 100, label: '评价企业应用' }, VoteButtons))
  } catch {
    // 旧版宿主没有这个槽位：先不上按钮（计划里的降级方案是看板上的文字反馈，见 docs）
  }
}
