// 打开业务工作台：不依赖 React，方便单测。
import type { CatalogApp } from './skills.js'
import { workbenchAddress } from './workbench.js'

/** 等右侧栏切到这个会话（openSession 返回时界面不一定已经切过去）；超时返回 false。 */
export function waitMounted(sidebarRight: any, sessionId: string, timeoutMs = 5000): Promise<boolean> {
  const mounted = sidebarRight?.mounted
  if (typeof mounted?.getSnapshot !== 'function') return Promise.resolve(false)
  if (mounted.getSnapshot() === sessionId) return Promise.resolve(true)
  return new Promise((resolve) => {
    const dispose: { fn?: () => void } = {}
    const done = (ok: boolean) => {
      clearTimeout(timer)
      dispose.fn?.()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    dispose.fn = mounted.subscribe?.(() => { if (mounted.getSnapshot() === sessionId) done(true) })
    if (mounted.getSnapshot() === sessionId) done(true)
  })
}

/** 这个会话的右侧栏里是否已经有这个应用的工作台标签页（或仅网页面板时的浏览器标签页）。 */
export function workbenchOpenIn(sidebarRight: any, sessionId: string, app: string, panes?: readonly { type: string; url?: string }[]): boolean {
  const tabs = sidebarRight?.openTabs?.getSnapshot?.()
  if (!Array.isArray(tabs)) return false
  const prefix = workbenchAddress(app, '')
  if (tabs.some((tab: any) => tab?.sessionId === sessionId && typeof tab?.contentId === 'string' && tab.contentId.startsWith(prefix))) {
    return true
  }
  const webUrls = (panes ?? []).filter(p => p.type === 'web' && p.url).map(p => p.url)
  if (webUrls.length > 0 && (panes ?? []).every(p => p.type === 'web')) {
    return tabs.some((tab: any) => tab?.sessionId === sessionId && (
      webUrls.includes(tab?.params?.url) || webUrls.includes(tab?.navigation?.address)
    ))
  }
  return false
}

async function openWithMountRetry(fn: () => void): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fn()
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/no session surface is mounted/i.test(msg) || attempt === 9) {
        return false
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
  return false
}

/**
 * 在会话的右侧栏打开应用的工作台：第一个窗格占主区；第二个窗格是内部系统网页时另开一栏，
 * 其余业务面板都作为同一栏里的标签页（右侧栏不分两栏挤着看），最后切回第一个窗格。
 * 已经打开过（员工也可能自己关掉了部分窗格）就不动，除非 force（「⋯ → 打开工作台」）。
 */
export async function openWorkbench(ctx: any, app: CatalogApp, sessionId: string, force = false): Promise<boolean> {
  const panes = app.workbench?.panes ?? []
  const sidebarRight = ctx.sidebarRight
  if (!panes.length || typeof sidebarRight?.openResource !== 'function') return false
  if (!(await waitMounted(sidebarRight, sessionId))) return false
  if (!force && workbenchOpenIn(sidebarRight, sessionId, app.name, panes)) return false
  let opened = 0
  const panelPanes = panes.filter(p => p.type !== 'web')
  const webPanes = panes.filter(p => p.type === 'web')
  for (const pane of panelPanes) {
    const ok = await openWithMountRetry(() => {
      sidebarRight.openResource(workbenchAddress(app.name, pane.id), {})
    })
    if (ok) opened++
  }
  // 同一栏里又开了多个面板标签页时，先切回第一个面板，再开旁边的网页分栏
  if (panelPanes.length > 1) {
    await openWithMountRetry(() => {
      sidebarRight.openResource(workbenchAddress(app.name, panelPanes[0].id), {})
    })
  }
  for (let wi = 0; wi < webPanes.length; wi++) {
    const pane = webPanes[wi]
    const placement = panelPanes.length > 0 && wi === 0 ? { preferNewPane: true } : {}
    const ok = await openWithMountRetry(() => {
      sidebarRight.openTab('browser', { ...placement, params: { url: pane.url } })
    })
    if (ok) opened++
  }
  return opened > 0
}
