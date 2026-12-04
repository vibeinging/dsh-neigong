// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ExpertTask } from '../src/client/expert-task.js'
import type { capabilityActions } from '../src/capability-actions.js'
import type { ExpertDependency } from '../src/capabilities.js'

it('checks only the linked provider and keeps plain notes usable without a meeting login', async () => {
  let authorized = false
  const actions = {
    catalog: async () => ({ applications: [{ name: 'review', title: '复盘专家', enabled: true, starters: [], meeting_sources: ['tencent','feishu'] }] }),
    meetingConnection: vi.fn(async () => ({ state: authorized ? 'ready' : 'authorize' })),
    openExpert: vi.fn(async () => {}),
  }
  const page = render(<ExpertTask name="review" owner="local-meeting-user" actions={actions as unknown as ReturnType<typeof capabilityActions>}
    openWeb={vi.fn()} onClose={() => {}} />)
  const task = await screen.findByLabelText('会议或任务内容')
  fireEvent.change(task, { target: { value: '粘贴会议笔记' } })
  expect((screen.getByText('继续任务') as HTMLButtonElement).disabled).toBe(false)
  expect(actions.meetingConnection).not.toHaveBeenCalled()
  const text = '请复盘 https://meeting.tencent.com/crm/demo'
  fireEvent.change(task, { target: { value: text } })
  await screen.findByText('连接我的腾讯会议')
  expect((screen.getByText('继续任务') as HTMLButtonElement).disabled).toBe(true)
  expect(actions.meetingConnection.mock.calls.every(args => (args as unknown[])[2] === 'tencent')).toBe(true)
  authorized = true
  fireEvent.focus(window)
  await screen.findByText('腾讯会议已连接')
  fireEvent.click(screen.getByText('继续任务'))
  await waitFor(() => expect(actions.openExpert).toHaveBeenCalledWith(expect.objectContaining({ name: 'review' }), text))
  page.unmount()
})

it('connects both document sources while preserving the unsent draft', async () => {
  const ready = new Set<string>(['feishu-docs'])
  const actions = {
    catalog: async () => ({ applications: [{ name: 'review', title: '需求评审', enabled: true, starters: [], document_sources: ['feishu-docs','tencent-docs'] }] }),
    documentConnection: vi.fn(async ({ source, connect }: { source: string; connect?: boolean }) => {
      if (connect) { ready.add(source); return { state: 'waiting', flow: 'abc', url: 'https://docs.qq.com/scenario/open-claw.html' } }
      return { state: ready.has(source) ? 'ready' : 'authorize', flow: 'abc' }
    }), openExpert: vi.fn(async () => {}),
  }
  const owner = 'mixed-reviewer'
  const page = render(<ExpertTask name="review" owner={owner} actions={actions as unknown as ReturnType<typeof capabilityActions>}
    openWeb={vi.fn()} onClose={() => {}} />)
  const task = '对照 https://team.feishu.cn/docx/Abc 与 https://docs.qq.com/aio/Dxyz。'
  fireEvent.change(await screen.findByLabelText('任务内容'), { target: { value: task } })
  await screen.findByText('飞书文档已连接')
  expect((screen.getByText('继续任务') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '腾讯文档' }))
  fireEvent.click(await screen.findByText('去腾讯授权'))
  await screen.findByText('腾讯文档已连接')
  expect(actions.openExpert).not.toHaveBeenCalled()
  expect(localStorage.getItem('ent-expert-task/' + owner + '/review')).toBe(task)
  fireEvent.click(screen.getByText('继续任务'))
  await waitFor(() => expect(actions.openExpert).toHaveBeenCalledWith(expect.objectContaining({ name: 'review' }), task))
  page.unmount()
})

it('resumes the original expert session exactly once after its own Tencent consent succeeds', async () => {
  let status: { state: string; flow?: string; url?: string } = { state: 'authorize' }
  const actions = {
    catalog: async () => ({ applications: [{ name: 'review', title: '需求评审', enabled: true, starters: [], document_sources: ['tencent-docs'] }] }),
    documentConnection: vi.fn(async ({ connect }: { connect?: boolean }) => {
      if (connect) status = { state: 'waiting', flow: 'started-here', url: 'https://docs.qq.com/scenario/open-claw.html' }
      return status
    }), resumeMeeting: vi.fn(async () => {}),
  }
  const view = render(<ExpertTask name="review" owner="resume-owner" inSession sessionId="original-session" sessionSources={['tencent-docs']}
    actions={actions as unknown as ReturnType<typeof capabilityActions>} openWeb={vi.fn()} onClose={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: '腾讯文档' }))
  fireEvent.click(await screen.findByRole('button', { name: '去腾讯授权并继续任务' }))
  await screen.findByText('打开腾讯文档授权页')
  status = { state: 'ready', flow: 'unrelated-grant' }
  fireEvent.focus(window)
  await screen.findByText('腾讯文档已连接')
  expect(actions.resumeMeeting).not.toHaveBeenCalled()
  status = { state: 'ready', flow: 'started-here' }
  fireEvent.focus(window)
  await waitFor(() => expect(actions.resumeMeeting).toHaveBeenCalledWith('original-session', true))
  fireEvent.focus(window)
  expect(actions.resumeMeeting).toHaveBeenCalledTimes(1)
  view.unmount()
})

it('restores the employee’s draft after approval and waits for a click before continuing', async () => {
  let state: ExpertDependency['state'] = 'request'
  const actions = {
    catalog: async () => ({ applications: [{
      name: 'review', title: '复盘专家', enabled: true, starters: [],
      dependencies: [{ kind: 'connection', name: 'records', title: '会议记录', state, detail_url: '/assets/1' }],
      missing: state === 'authorized' ? [] : ['records'],
    }] }),
    requestDependency: vi.fn(async () => { state = 'pending' }),
    openExpert: vi.fn(async () => {}),
  }
  const openWeb = vi.fn(async () => {})
  const show = (owner: string) => render(<ExpertTask name="review" owner={owner} actions={actions as unknown as ReturnType<typeof capabilityActions>}
    openWeb={openWeb} onClose={() => {}} />)
  const draft = '请整理周会里的行动项'
  const first = show('employee-a')
  fireEvent.change(await screen.findByLabelText('会议或任务内容'), { target: { value: draft } })
  fireEvent.click(screen.getByRole('button', { name: '申请权限' }))
  fireEvent.change(screen.getByLabelText('申请用途'), { target: { value: '复盘周会' } })
  fireEvent.click(screen.getByRole('button', { name: '提交申请' }))
  await screen.findByText('连接器 · 审批中')
  expect(actions.requestDependency).toHaveBeenCalledWith('connection', 'records', 'review', '复盘周会')
  first.unmount()
  const other = show('employee-b')
  expect((await screen.findByLabelText('会议或任务内容') as HTMLTextAreaElement).value).toBe('')
  other.unmount()
  state = 'authorize'
  const resumed = show('employee-a')
  expect((await screen.findByLabelText('会议或任务内容') as HTMLTextAreaElement).value).toBe(draft)
  fireEvent.click(screen.getByRole('button', { name: '去授权' }))
  await waitFor(() => expect(openWeb).toHaveBeenCalledWith('/assets/1'))
  state = 'authorized'
  fireEvent.focus(window)
  await screen.findByText('连接器 · 已授权')
  expect(actions.openExpert).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '继续任务' }))
  await waitFor(() => expect(actions.openExpert).toHaveBeenCalledWith(expect.objectContaining({ name: 'review' }), draft))
  expect(localStorage.getItem('ent-expert-task/employee-a/review')).toBeNull()
  resumed.unmount()
})
