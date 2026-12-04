/** Layout, elevation, and interaction details for independently crafted Light and Dark themes. */
const SKIN_VARS = `
body {
  --ent-r-el: 10px;
  --ent-t-fast: 0.15s;
  --ent-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --ent-new-session-pressed: #000000;
  --ent-composer-shadow: 0 2px 10px -2px rgb(0 0 0 / 5%), 0 1px 3px rgb(0 0 0 / 4%);
}
body[data-ds-dark-theme] {
  --ent-new-session-pressed: #d4d4d4;
  --ent-composer-shadow: inset 0 1px 0 rgb(255 255 255 / 5%), 0 8px 24px -10px rgb(0 0 0 / 45%);
}
`

// Quiet, tactile micro-interactions: crisp color & subtle press feedback
const INTERACTIONS = `
button, [role=button], a, [class*=panelRow], [class*=sessionRow], [class*=projectRow] {
  transition-property: background-color, color, border-color, box-shadow, opacity, transform;
  transition-duration: var(--ent-t-fast, 0.15s);
  transition-timing-function: var(--ent-ease, cubic-bezier(0.2, 0.8, 0.2, 1));
}
button:not(:disabled):active,
[role=button]:not([aria-disabled='true']):active {
  transform: scale(0.985);
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  button:active, [role=button]:active { transform: none; }
}
`

// Navigation: pure transparent vector mark (no white sticker box), clean row geometry
const NAVIGATION = `
[data-ent-mark] {
  display: block;
  flex: none;
}
/* macOS puts its toggle in the title strip. Other hosts share the logo row with it. */
[class*='_logoRow']:not(:has([data-sidebar-toggle])) {
  display: none;
}
[class*='_logoRow'] > :has(> [class*='_brandIdentity']) {
  display: none;
}
[data-sidebar-toggle] [class*='_railMark'] {
  display: none;
}
[data-sidebar-toggle]:has([class*='_railMark']) [class*='_panelIcon'] {
  display: inline;
}

[role='tablist'] [role='tab'][aria-selected='true'] {
  color: var(--dsw-alias-label-primary);
}

[class*=panelRow], [class*=panelEntry] {
  border-radius: var(--ent-r-el, 10px);
}
`

// Settings icon tiles: restrained tint in Light, softer luminous tint in Dark
const SETTINGS_ICONS = `
[data-slot='settings.section.icon'] svg[data-icon] {
  display: block;
  box-sizing: content-box;
  padding: 4px;
  border-radius: 7px;
  background-color: color-mix(in srgb, currentColor 11%, var(--dsw-alias-bg-layer-1));
}
[data-slot='settings.section.icon'] [data-icon='dsw-icon-settings-outline-medium'] {
  color: light-dark(#3b5ea8, #93b4f8);
}
[data-slot='settings.section.icon'] [data-icon='dsw-icon-data-outline-medium'] {
  color: light-dark(#0f766e, #5eead4);
}
[data-slot='settings.section.icon'] [data-icon='dsw-icon-personalization-outline-medium'] {
  color: light-dark(#a16207, #fcd34d);
}
[data-slot='settings.section.icon'] [data-icon='dsw-icon-agent-preset-outline-medium'] {
  color: light-dark(#9d3a5c, #f9a8c4);
}
[data-slot='settings.section.icon'] [data-icon='dsw-icon-link-outline-medium'] {
  color: light-dark(#0d8a6a, #6ee7b7);
}
`

// Conversation history: ChatGPT-style calm rounded rows on recessed sidebar
const SESSIONS = `
[class*=projectRow], [class*=sessionRow] {
  margin-left: 3px;
  margin-right: 2px;
  border-radius: var(--ent-r-el, 10px) !important;
}
[class*=groupSection] > span + span {
  margin-top: 4px !important;
}
[class*=sessionRow]:hover:not([class*=selected]) {
  background: var(--dsw-alias-interactive-bg-hover);
}
[class*=sessionRow][class*=selected] {
  background: var(--dsw-specific-sidebar-nav-item-active-accent) !important;
}
[class*=sessionRow][class*=selected] [class*=title] {
  color: var(--dsw-alias-label-primary);
  font-weight: 550;
}
[class*=sectionLabel] {
  font-size: 12px !important;
  font-weight: 500;
  letter-spacing: 0.02em;
}
`

const FOOTER = `
[class*=footArea]:has([data-account-controls]) {
  padding-block: 6px;
}
`

// Composer: floating crisp card in Light, elevated charcoal card with specular lip in Dark
const COMPOSER = `
[data-composer-card] {
  --dsw-alias-button-info-fill: var(--dsw-alias-button-primary-fill);
  --dsw-alias-button-info-hover: var(--dsw-alias-button-primary-hover);
  --dsw-alias-label-on-color: var(--dsw-alias-label-primary-foreground);
  box-shadow: var(--ent-composer-shadow);
  border-radius: 16px !important;
}
[data-composer-card] button[aria-busy]:disabled:not([data-sending]) {
  --dsw-alias-button-info-fill: var(--dsw-alias-label-secondary);
}
textarea, [class*=composer] {
  border-radius: 14px !important;
}
`

// Primary CTA: Jet Black in Light, Crisp White in Dark
const BUTTONS = `
button[class*=newSession] {
  border-radius: var(--ent-r-el, 10px) !important;
  background: var(--dsw-alias-button-primary-fill) !important;
  color: var(--dsw-alias-label-primary-foreground) !important;
  font-weight: 550;
}
button[class*=newSession]:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover) !important;
}
button[class*=newSession]:active:not(:disabled) {
  background: var(--ent-new-session-pressed) !important;
}
button[class*=newSession] kbd {
  background: rgba(255, 255, 255, 0.2);
}
body[data-ds-dark-theme] button[class*=newSession] kbd {
  background: rgb(0 0 0 / 12%);
}
`

const SCROLLBARS = `
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: rgb(0 0 0 / 12%);
  border-radius: 3px;
}
::-webkit-scrollbar-thumb:hover { background: rgb(0 0 0 / 22%); }
body[data-ds-dark-theme] ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); }
body[data-ds-dark-theme] ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.24); }
`

export const ENT_SKIN_CSS
  = [SKIN_VARS, INTERACTIONS, NAVIGATION, SETTINGS_ICONS, SESSIONS, FOOTER, COMPOSER, BUTTONS, SCROLLBARS].join('\n')
