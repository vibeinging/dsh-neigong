import { useEffect, useState } from 'react'
import type { CatalogExpert } from './capabilities.js'
import { createSession, currentSessionOf, fillInput, openSession, resolveWorkspaceId } from './host-session.js'

export function capabilityActions(ctx: any, remote: any, unwrap: (value: any) => any) {
  return {
    catalog: async () => unwrap(await remote.capabilities()),
    connections: async () => unwrap(await remote.connections()),
    request: async (slug: string, reason: string) => {
      unwrap(await remote.requestConnection({ slug, reason }))
    },
    setSkill: async (name: string, enabled: boolean) => {
      const result = unwrap(await remote.setSkillSubscription({ name, enabled }))
      if (!result?.ok) throw new Error(result?.error ?? '无法更新技能')
    },
    enableExpert: async (name: string) => {
      const result = unwrap(await remote.enableApp({ name }))
      if (!result?.ok) throw new Error(result?.error ?? '无法启用专家')
    },
    openExpert: async (expert: CatalogExpert, starter?: string) => {
      const workspaceId = await resolveWorkspaceId(ctx)
      const sessionId = unwrap(await remote.startExpert({ name: expert.name, workspaceId }))
      if (typeof sessionId !== 'string') throw new Error('宿主没有返回专家会话')
      await openSession(ctx, sessionId)
      if (starter && !fillInput(ctx, starter, sessionId)) throw new Error('专家已打开，请在输入框填写任务')
    },
    useSkill: async (name: string) => {
      const id = currentSessionOf(ctx.sessions?.list?.getSnapshot?.()) || await createSession(ctx)
      await openSession(ctx, id)
      if (!fillInput(ctx, `/${name} `, id)) throw new Error(`请在输入框输入 /${name}`)
    },
  }
}

export function useExpertLabel(ctx: any, remote: any, unwrap: (value: any) => any) {
  const [label, setLabel] = useState<{ title: string; version: number } | null>(null)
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
      if (id) void Promise.resolve(remote.expertLabel({ sessionId: id })).then(result => {
        if (!disposed && current === id) setLabel(unwrap(result))
      }).catch(() => {})
    }
    const stop = sessions.subscribe(refresh)
    refresh()
    return () => { disposed = true; stop() }
  }, [])
  return label
}
