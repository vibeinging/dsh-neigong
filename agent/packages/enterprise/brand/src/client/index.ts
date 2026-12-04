/**
 * ent, browser half. The whole ent product identity rides three official
 * extension seams, so upstream UI components stay untouched:
 *
 * - the brand seat slots (`sidebar.brand.mark`, `sidebar.brand.name`,
 *   `conversation.hero.brand.mark`) taken with a dominating priority — the
 *   hero seat renders the logo and task question and hides the upstream
 *   headline beside it; and
 * - the theme runtime's token overrides plus an injected stylesheet, which
 *   give ent neutral surfaces and graphite controls in both color schemes.
 */

// Type-only: pulls the slots Context merge and the slot catalog (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the sidebar slot declarations (the brand seat names).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// Type-only: pulls the conversation hero slot declarations (the hero brand seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the theme runtime Context merge (ctx.theme).
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { APP_MANAGEMENT_CSS } from './app-management.ts'
import { HERO_TITLE_CSS, EntHero } from './hero.tsx'
import { ENT_SKIN_CSS } from './skin.ts'

/** Required services: the UI slot registry, the theme runtime, and the
 * shared settings forms (the agent-mode gate below rides them). */
export const inject = ['slots', 'theme', 'configForms']

/** Slot-seat priority that dominates the official brand package's marks. */
const BRAND_PRIORITY = -1000

/** Override the host branding on the sidebar and conversation surfaces. */
const BRAND_SLOTS = ['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark'] as const

/** Occupy the sidebar slots so the host does not render its fallback branding. */
function EmptySidebarBrand() {
  return null
}

/** One token override: value per color scheme; '' leaves that scheme's default. */
interface TokenModes {
  readonly light: string
  readonly dark: string
}

const primaryInk = { light: '#0d0d0d', dark: '#ececec' }
const primaryAction = { light: '#0d0d0d', dark: '#ffffff' }
const activeNavFill = { light: '#ebebeb', dark: '#2a2a2a' }

/** Independently crafted Light (crisp paper) and Dark (warm charcoal elevation) workbench tokens. */
const ENT_TOKENS: Readonly<Record<string, TokenModes>> = Object.freeze({
  // Light: pure #FFFFFF canvas + whisper #F9F9F9 sidebar.
  // Dark: recessed #171717 sidebar -> #212121 canvas -> #2A2A2A cards -> #2F2F2F popovers (not inverted).
  '--dsw-alias-bg-base': { light: '#ffffff', dark: '#212121' },
  '--dsw-alias-bg-layer-1': { light: '#ffffff', dark: '#2a2a2a' },
  '--dsw-alias-bg-layer-2': { light: '#f4f4f4', dark: '#2f2f2f' },
  '--dsw-alias-bg-layer-3': { light: '#ececec', dark: '#383838' },
  '--dsw-alias-bg-overlay': { light: '#ebebeb', dark: '#303030' },
  '--dsw-alias-bg-skeleton': { light: '#efefef', dark: '#323232' },
  '--dsw-alias-bg-module-platform': { light: '#f9f9f9', dark: '#262626' },
  '--dsw-alias-bg-mask-1': { light: 'rgb(0 0 0 / 24%)', dark: 'rgb(0 0 0 / 56%)' },
  '--dsw-alias-bg-mask-drop': { light: 'rgb(255 255 255 / 76%)', dark: 'rgb(33 33 33 / 78%)' },
  '--dsw-alias-bg-mask-photo': { light: 'rgb(255 255 255 / 92%)', dark: 'rgb(23 23 23 / 92%)' },
  '--dsw-alias-bg-multi-select': { light: '#ebebeb', dark: '#363636' },
  '--dsw-specific-input-major': { light: '#ffffff', dark: '#2f2f2f' },
  '--dsw-specific-login-input': { light: '#ffffff', dark: '#2a2a2a' },
  '--dsw-specific-selector': { light: '#f4f4f4', dark: '#2f2f2f' },
  '--dsw-specific-tip': { light: '#171717', dark: '#303030' },
  '--dsw-specific-sidebar-fill': { light: '#f9f9f9', dark: '#171717' },
  '--dsw-specific-sidebar-tint': { light: 'rgb(249 249 249 / 72%)', dark: 'rgb(23 23 23 / 72%)' },
  '--dsw-specific-sidebar-wash-top': { light: 'rgb(0 0 0 / 1.5%)', dark: 'rgb(255 255 255 / 2.5%)' },
  '--dsw-specific-sidebar-wash-bottom': { light: 'rgb(0 0 0 / 1.5%)', dark: 'rgb(255 255 255 / 2.5%)' },
  '--dsw-specific-sidebar-wash-top-clear': { light: 'transparent', dark: 'transparent' },
  '--dsw-specific-sidebar-wash-bottom-clear': { light: 'transparent', dark: 'transparent' },
  '--dsw-specific-sidebar-nav-item-active': activeNavFill,
  '--dsw-specific-sidebar-nav-item-active-accent': activeNavFill,
  '--dsw-specific-bubble': { light: '#f4f4f4', dark: '#2f2f2f' },
  '--dsw-specific-bubble-highlight': { light: '#eaeaea', dark: '#3a3a3a' },

  // Calibrated ink hierarchy: #0D0D0D in Light, anti-halation #ECECEC in Dark.
  '--dsw-alias-label-primary': primaryInk,
  '--dsw-alias-label-secondary': { light: '#525252', dark: '#b4b4b4' },
  '--dsw-alias-label-tertiary': { light: '#737373', dark: '#8e8e8e' },
  '--dsw-alias-label-quaternary': { light: '#9a9a9a', dark: '#6e6e6e' },
  '--dsw-alias-label-primary-foreground': { light: '#ffffff', dark: '#0d0d0d' },
  '--dsw-alias-label-primary-inverted': { light: '#ffffff', dark: '#0d0d0d' },
  '--dsw-alias-border-l3': { light: 'rgb(0 0 0 / 9%)', dark: 'rgb(255 255 255 / 9%)' },
  '--dsw-alias-border-l4': { light: 'rgb(0 0 0 / 15%)', dark: 'rgb(255 255 255 / 15%)' },
  '--dsw-alias-border-selected': primaryInk,
  '--dsw-alias-card-fill': { light: '#f9f9f9', dark: '#2a2a2a' },
  '--dsw-alias-card-fill-hover': { light: '#f2f2f2', dark: '#323232' },
  '--dsw-alias-settings-card-fill': { light: '#ffffff', dark: '#2a2a2a' },
  '--dsw-alias-interactive-bg-hover': { light: 'rgb(0 0 0 / 4.5%)', dark: 'rgb(255 255 255 / 6%)' },
  '--dsw-alias-interactive-bg-active': { light: 'rgb(0 0 0 / 8%)', dark: 'rgb(255 255 255 / 11%)' },
  '--dsw-alias-interactive-bg-hover-accent': { light: 'rgb(0 0 0 / 9%)', dark: 'rgb(255 255 255 / 13%)' },
  '--dsw-alias-interactive-bg-hover-solid': { light: '#efefef', dark: '#323232' },
  '--dsw-menu-surface-fill': { light: 'rgb(255 255 255 / 95%)', dark: 'rgb(47 47 47 / 96%)' },
  '--dsw-specific-menu': { light: 'rgb(255 255 255 / 98%)', dark: 'rgb(47 47 47 / 98%)' },
  '--dsw-alias-menu-group-header-fill': { light: 'rgb(249 249 249 / 96%)', dark: 'rgb(42 42 42 / 96%)' },

  '--dsw-alias-brand-primary': primaryAction,
  '--dsw-alias-brand-primary-invert': primaryAction,
  '--dsw-alias-brand-text': primaryInk,
  '--dsw-alias-brand-primary-new-colorprimary-new-color': primaryAction,
  '--dsw-alias-button-primary-fill': primaryAction,
  '--dsw-alias-button-primary-hover': { light: '#262626', dark: '#e5e5e5' },
  '--dsw-alias-state-business-primary': primaryInk,
  '--dsw-alias-state-business-tertiary': activeNavFill,
  '--dsw-alias-switch-thumb': { light: '#ffffff', dark: '#ececec' },
  '--dsw-focus-ring-color': { light: 'rgb(13 13 13 / 28%)', dark: 'rgb(255 255 255 / 32%)' },

  // Semantic colors: independently balanced for Light paper vs Dark charcoal.
  '--dsw-alias-state-success-primary': { light: '#0d8a6a', dark: '#4ade80' },
  '--dsw-alias-state-done-primary': { light: '#0d8a6a', dark: '#4ade80' },
  '--dsw-alias-hovercard-state-done': { light: '#10a37f', dark: '#4ade80' },
  '--dsw-alias-state-warn-primary': { light: '#b45309', dark: '#fbbf24' },
  '--dsw-alias-state-error-primary': { light: '#dc2626', dark: '#f87171' },
  '--dsw-alias-chart-tools': { light: '#525252', dark: '#b4b4b4' },
})

/**
 * Mount the ent identity: take the brand seats (the hero seat carries the
 * task question), apply the graphite action palette and the
 * layout / navigation / animation stylesheet, and hide the upstream hero
 * headline the task question replaces.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  // Agent modes: the product offers exactly two — 标准模式 and 创造模式.
  // Upstream gates the extra built-ins (PTC / 极简) behind the shared
  // developer-tools preference, so this seat keeps that preference off: the
  // mode picker (and the settings section's preset rows) never grow beyond
  // the two, whatever the General-settings toggle says.
  const gate = ctx.configForms.developerTools
  const pinOff = (): void => {
    if (gate.enabled.getSnapshot()) void gate.setEnabled(false)
  }
  pinOff()
  ctx.effect(() => gate.enabled.subscribe(() => { pinOff() }), 'ent: two-mode product gate')

  for (const slot of BRAND_SLOTS) {
    ctx.slots.inject(slot, () => ctx.slots.register(
      { name: slot, priority: BRAND_PRIORITY },
      slot === 'conversation.hero.brand.mark' ? EntHero : EmptySidebarBrand,
    ))
  }
  ctx.theme.overrideTokens('ent', ENT_TOKENS)

  const style = document.createElement('style')
  style.textContent = `${HERO_TITLE_CSS}\n${ENT_SKIN_CSS}\n${APP_MANAGEMENT_CSS}`
  document.head.append(style)
  ctx.effect(() => () => { style.remove() }, 'ent: hero and graphite skin')

  // The window/tab title: the runtime sets it from its own locale dictionary
  // ("DSH 本地构建"), which no plugin can override through a slot — pin it to
  // the localized product name and re-assert on title or language changes.
  const expectedTitle = (): string =>
    document.documentElement.lang.toLowerCase().startsWith('zh') ? '内功台' : 'DSH Neigong'
  const pinTitle = (): void => {
    const title = expectedTitle()
    if (document.title !== title) document.title = title
  }
  pinTitle()
  const titleNode = document.querySelector('title')
  const Observer = (document.defaultView as unknown as { MutationObserver?: typeof MutationObserver } | null)?.MutationObserver
  let titleObserver: MutationObserver | undefined
  let langObserver: MutationObserver | undefined
  if (Observer !== undefined) {
    if (titleNode !== null) {
      titleObserver = new Observer(pinTitle)
      titleObserver.observe(titleNode, { childList: true, characterData: true, subtree: true })
    }
    langObserver = new Observer(pinTitle)
    langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  }
  ctx.effect(() => () => {
    titleObserver?.disconnect()
    langObserver?.disconnect()
  }, 'ent: window title pin')
}
