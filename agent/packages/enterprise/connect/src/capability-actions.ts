import { useEffect, useState } from 'react'
import type { CatalogApp } from './skills.js'
import type { ExpertDependency } from './capabilities.js'
import type { MeetingSource, MeetingState } from './meeting-source.js'
import type { DocumentConnectionRequest } from './types.js'
import type { DocumentSource } from './document-source.js'
import { createSession, currentSessionOf, fillInput, openSession, resolveWorkspaceId, sendToSession } from './host-session.js'

export function capabilityActions(ctx: any, remote: any, unwrap: (value: any) => any, onOpen: (app: CatalogApp, id: string) => Promise<void>) {
  return {
    catalog: async () => unwrap(await remote.capabilities()),
    meetingConnection: async (name: string, owner: string, source: MeetingSource, connect = false): Promise<{ state: MeetingState; url?: string }> =>
      unwrap(await remote.meetingConnection({ name, owner, source, connect })),
    documentConnection: async (request: DocumentConnectionRequest): Promise<{ state: MeetingState; url?: string; flow?: string; message?: string }> =>
      unwrap(await remote.documentConnection(request)),
    resumeMeeting: async (sessionId: string, document = false) => {
      if (currentSessionOf(ctx.sessions?.list?.getSnapshot?.()) !== sessionId) throw new Error('请返回原来的应用会话')
      await sendToSession(ctx, sessionId, document ? '请继续使用刚才的文档链接，完成本会话中的原任务。' : '请继续处理这段会话里刚才的会议复盘任务。')
    },
    connections: async () => unwrap(await remote.connections()),
    request: async (slug: string, reason: string) => {
      unwrap(await remote.requestConnection({ slug, reason }))
    },
    requestDependency: async (kind: ExpertDependency['kind'], slug: string, app: string, reason: string) => {
      unwrap(await remote.requestDependency({ kind, slug, app, reason }))
    },
    setSkill: async (name: string, enabled: boolean) => {
      const result = unwrap(await remote.setSkillSubscription({ name, enabled }))
      if (!result?.ok) throw new Error(result?.error ?? '无法更新技能')
    },
    enableExpert: async (name: string) => {
      const result = unwrap(await remote.enableApp({ name }))
      if (!result?.ok) throw new Error(result?.error ?? '无法启用应用')
    },
    openExpert: async (expert: CatalogApp, starter?: string) => {
      const workspaceId = await resolveWorkspaceId(ctx)
      const sessionId = unwrap(await remote.startExpert({ name: expert.name, workspaceId }))
      if (typeof sessionId !== 'string') throw new Error('宿主没有返回应用会话')
      await openSession(ctx, sessionId)
      await onOpen(expert, sessionId)
      if (starter && !fillInput(ctx, starter, sessionId)) throw new Error('应用已打开，请在输入框填写任务')
    },
    useSkill: async (name: string) => {
      const id = currentSessionOf(ctx.sessions?.list?.getSnapshot?.()) || await createSession(ctx)
      await openSession(ctx, id)
      if (!fillInput(ctx, `/${name} `, id)) throw new Error(`请在输入框输入 /${name}`)
    },
  }
}

export function useExpertLabel(ctx: any, remote: any, unwrap: (value: any) => any) {
  const [label, setLabel] = useState<{ sessionId: string; name: string; title: string; version: number; owner: string; meeting_sources?: MeetingSource[]; document_sources?: DocumentSource[] } | null>(null)
  useEffect(() => {
    const sessions = ctx.sessions?.list
    if (!sessions) return
    let current: string | undefined
    let disposed = false
    const refresh = () => {
      const id = currentSessionOf(sessions.getSnapshot())
      if (id === current) return
      current = id
      setLabel(null)
      if (id) void Promise.resolve(remote.expertLabel({ sessionId: id })).then((result) => {
        const info = unwrap(result)
        if (!disposed && current === id) setLabel(info ? { ...info, sessionId: id } : null)
      }).catch(() => {})
    }
    const stop = sessions.subscribe(refresh)
    refresh()
    return () => { disposed = true; stop() }
  }, [])
  return label
}
