// @vitest-environment jsdom
import { fireEvent, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AppStore } from '../src/client/app-store.js'
import type { CatalogExpert } from '../src/capabilities.js'

it('finds both app types in one search and dispatches the configured launch action', async () => {
  const expert: CatalogExpert = {
    name: 'review', title: '会议复盘', description: '整理行动项', version: 2,
    starters: [], launch: 'dedicated', enabled: true,
  }
  const chat = { app: expert, enabled: true }
  const board = { app: { ...expert, name: 'board', title: '会议跟踪' }, enabled: false }
  const open = vi.fn(async () => '')
  const enable = vi.fn(async () => '')
  const page = render(<AppStore loggedIn loading={false} failed={false} apps={[chat, board]}
    packageIndex={null} connectionControls={null} refresh={() => {}} details={() => {}} open={open} setEnabled={enable} />)
  try {
    fireEvent.change(page.getByLabelText('搜索应用'), { target: { value: '会议' } })
    fireEvent.click(page.getByRole('button', { name: '启用 会议跟踪' }))
    expect(enable).toHaveBeenCalledWith(board.app, true)
    expect(page.queryByRole('button', { name: '专家对话' })).toBeNull()
    fireEvent.change(page.getByLabelText('搜索应用'), { target: { value: '复盘' } })
    expect(page.queryByText('会议跟踪')).toBeNull()
    const start = page.getByRole('button', { name: '开始对话 会议复盘' }) as HTMLButtonElement
    await waitFor(() => expect(start.disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(open).toHaveBeenCalledWith(chat))
  } finally {
    page.unmount()
  }
})
