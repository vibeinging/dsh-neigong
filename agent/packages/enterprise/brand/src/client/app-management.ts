/** Product styling for the app manager's native controls and list. */
export const APP_MANAGEMENT_CSS = `
[class*='panelEntry']:has(> button[aria-current='page']) {
  background: var(--dsw-specific-sidebar-nav-item-active);
}

[data-plugin-panel] [data-plugin-bar] > header,
[data-plugin-panel] [data-plugin-body] > :is([data-plugin-installed], [role='tabpanel']) {
  max-width: 1120px;
}

[data-plugin-panel] [data-plugin-body] {
  gap: 24px;
}

[data-plugin-panel] [data-plugin-header-part='title'] {
  font-size: 25px;
  line-height: 32px;
}

[data-plugin-panel] [data-plugin-bar]:not([data-compact]) [data-plugin-header-part='tabs'] {
  border-bottom: 1px solid var(--dsw-alias-border-l3);
}

[data-plugin-panel] [data-plugin-header-part='tabs'] [role='tablist'] {
  background: transparent;
  padding: 0;
  min-width: 0;
}

[data-plugin-panel] [data-plugin-header-part='tabs'] [role='tablist'] > [aria-hidden='true'] {
  display: none;
}

[data-plugin-panel] [data-plugin-header-part='tabs'] [role='tab'] {
  padding: 0 14px;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  margin-bottom: -1px;
}

[data-plugin-panel] [data-plugin-header-part='tabs'] [role='tab'][aria-selected='true'] {
  border-bottom-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-text);
}

[data-plugin-panel] [data-plugin-installed] {
  container: ent-app-management / inline-size;
  gap: 26px;
}

[data-plugin-panel] [data-plugin-group] > ul {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}

@container ent-app-management (min-width: 608px) {
  [data-plugin-panel] [data-plugin-group] > ul {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

[data-plugin-panel] [data-plugin-group-heading] > h3 {
  font-size: 16px;
  line-height: 24px;
}

[data-plugin-panel] [data-plugin-group] > ul > li {
  --card-head-inset: 12px;
  --card-head-gap: 12px;
  --card-icon-size: 42px;

  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-xl);
  margin: 0;
}

[data-plugin-panel] [data-plugin-group='basic'] [data-plugin-card-head]::after {
  content: '';
  inline-size: 6px;
  block-size: 6px;
  margin-inline: 3px 5px;
  flex: none;
  border-block-start: 1px solid var(--dsw-alias-label-tertiary);
  border-inline-end: 1px solid var(--dsw-alias-label-tertiary);
  rotate: 45deg;
}

[data-plugin-panel] [data-plugin-card-head] { min-height: 68px; box-sizing: border-box; }
[data-plugin-panel] [data-plugin-card-icon] {
  background: var(--dsw-alias-bg-layer-2);
  border-color: transparent;
}
[data-plugin-panel] [data-plugin-card-description] { -webkit-line-clamp: 2; }

[data-plugin-panel] [data-plugin-group] > ul > li:active {
  background: var(--dsw-alias-interactive-bg-active);
}

@media (hover: hover) {
  [data-plugin-panel] [data-plugin-group] > ul > li:hover {
    background: var(--dsw-alias-card-fill-hover);
  }
}
`
