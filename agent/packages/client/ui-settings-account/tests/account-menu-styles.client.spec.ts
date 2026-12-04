/** Account-owned sidebar spacing and total control heights. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/AccountMenu.module.css', import.meta.url), 'utf8')

it('insets only the account root without resizing the settings carrier', () => {
  expect(css).toMatch(/\.root\[data-inset='true'\]\s*\{\s*margin-inline: 2px;\s*\}/)
  expect(css).toMatch(/\.root\s*\{[^}]*flex: 1;[^}]*min-width: 0;/)
})

it('keeps the Settings button reachable when the sidebar collapses', () => {
  const trigger = css.match(/\.trigger\s*\{([^}]+)\}/)?.[1]
  expect(trigger).toContain('height: 44px;')
  expect(css).toMatch(/\.controls\[data-collapsed='true'\]\s*\{[^}]*grid-template-columns: 36px;/)
  expect(css).toMatch(/\.settings\s*\{[^}]*width: 36px;[^}]*height: 36px;/)
})
