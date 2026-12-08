import { useEffect, useRef, useState } from 'react'
import { Button, IconRefreshOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BuilderCapabilitiesSnapshot } from '../builder-sessions.js'
import css from './builder-studio.module.css'

export interface BuilderCapabilityBadgeProps {
  snapshot?: BuilderCapabilitiesSnapshot
  loading?: boolean
  onRefresh: () => void
  onOpenCapabilities?: () => void
}

/**
 * 轻量本地能力体检胶囊：
 * - Hover 150ms 轻量预览，移出 120ms 自动收起
 * - Click 钉住 / 关闭，支持 Esc 或外部点击关闭
 */
export function BuilderCapabilityBadge({
  snapshot,
  loading,
  onRefresh,
  onOpenCapabilities,
}: BuilderCapabilityBadgeProps) {
  const [hoverOpen, setHoverOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const open = pinned || hoverOpen

  const clearTimers = () => {
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
  }

  useEffect(() => () => { clearTimers() }, [])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinned(false)
        setHoverOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false)
        setHoverOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const handleEnter = () => {
    clearTimeout(closeTimerRef.current)
    if (pinned || hoverOpen) return
    clearTimeout(openTimerRef.current)
    openTimerRef.current = setTimeout(() => { setHoverOpen(true) }, 150)
  }

  const handleLeave = () => {
    clearTimeout(openTimerRef.current)
    if (pinned) return
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = setTimeout(() => { setHoverOpen(false) }, 120)
  }

  const ready = snapshot?.readyCount ?? 0
  const total = snapshot?.totalCount ?? 4
  const gatewayMissing = snapshot ? !snapshot.items.find(i => i.id === 'team_gateway')?.ready : false
  const hasMissing = Boolean(snapshot && (gatewayMissing || ready < total))
  const summaryText = snapshot ? `本地能力 ${ready}/${total}` : (loading ? '体检中…' : '本地能力')

  return (
    <div
      ref={wrapRef}
      className={css.capWrap}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        className={`${css.capTrigger} ${gatewayMissing ? css.capTriggerWarn : ''}`}
        aria-expanded={open}
        aria-label={summaryText}
        title="本机 Host 武器库体检（悬停查看，点击固定）"
        onClick={() => {
          clearTimers()
          setPinned(prev => !prev)
          setHoverOpen(false)
        }}
      >
        <span className={`${css.capDot} ${gatewayMissing ? css.capDotWarn : ''}`} aria-hidden="true" />
        <span>{summaryText}</span>
      </button>

      {open && (
        <div className={css.capPopover} role="dialog" aria-label="本机 Host 武器库体检">
          <div className={css.capPopHead}>
            <span>本机 Host 能力状态</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="刷新本地能力状态"
              icon={<IconRefreshOutlineRegular size={13} aria-hidden="true" />}
              disabled={loading}
              onClick={onRefresh}
            >
              刷新
            </Button>
          </div>
          <ul className={css.capList}>
            {(snapshot?.items ?? []).map(item => (
              <li key={item.id} className={css.capItem}>
                <div className={css.capItemCopy}>
                  <strong>{item.label}</strong>
                  <span>{item.detail}</span>
                  {!item.ready && item.hint && <span>{item.hint}</span>}
                </div>
                <StateDot
                  appearance="step"
                  size={12}
                  state={item.ready ? 'done' : item.optional ? 'warning' : 'error'}
                />
              </li>
            ))}
            {!snapshot && (
              <li className={css.capItem}>
                <div className={css.capItemCopy}>
                  <strong>{loading ? '正在检查本机工具与企业网关…' : '暂未读取到本机体检信息'}</strong>
                </div>
              </li>
            )}
          </ul>
          <div className={css.capPopFoot}>
            <span>运行于本机桌面 Host · 内置 AI 开发团队与只读护栏</span>
            {hasMissing && onOpenCapabilities && (
              <Button size="sm" variant="outline" onClick={() => {
                setPinned(false)
                setHoverOpen(false)
                onOpenCapabilities()
              }}>
                插件 / 能力
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
