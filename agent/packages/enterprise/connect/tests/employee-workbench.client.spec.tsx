// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { EmployeeWorkbench, type WorkbenchData } from '../src/client/employee-workbench.js'
import type { StoreApp } from '../src/client/app-store.js'

afterEach(cleanup)

const app: StoreApp = { enabled: true, app: { name: 'reviews', title: '会议复盘', description: '', starters: [], launch: 'new', version: 1 } }
function setup(scope: 'department' | 'company', owner = 'employee') {
  const read = vi.fn(async (): Promise<WorkbenchData> => ({
    me: { owner }, authored: { total: 0, assets: [] }, activity: {
      installed: [], contributions: [], picks_scope: scope, picks: [{ name: 'notes', title: '笔记助手', users: 2 }],
    },
  }))
  const launch = vi.fn(async () => '')
  const page = render(<EmployeeWorkbench owner="employee" department="技术部" username="张明" apps={[app]}
    appsLoading={false} appsFailed={false} read={read} refreshApps={vi.fn()} launch={launch} browse={vi.fn()} />)
  return { page, launch }
}

it('shows personal apps and departmental usage without opening a conversation on entry', async () => {
  const { page, launch } = setup('department')
  expect(await page.findByText('笔记助手')).toBeTruthy()
  expect(page.queryByText('全公司在用')).toBeNull()
  expect(launch).not.toHaveBeenCalled()
  fireEvent.click(page.getByRole('button', { name: '打开' }))
  await waitFor(() => expect(launch).toHaveBeenCalledWith(app))
})

it('keeps company recommendations out of the department section', async () => {
  const { page } = setup('company')
  const company = await page.findByRole('heading', { name: '全公司在用' })
  expect(within(company.closest('section')!).getByText('笔记助手')).toBeTruthy()
  expect(page.getByText('暂无本部门同事在用的应用推荐。')).toBeTruthy()
})

it('discards activity returned for another account', async () => {
  const { page } = setup('department', 'previous-account')
  await page.findAllByText('暂时无法读取，请刷新重试。')
  expect(page.queryByText('笔记助手')).toBeNull()
})

it('renders home-pinned enterprise app widgets with live data and supports gallery/edit customization', async () => {
  localStorage.clear()
  const crmApp: StoreApp = {
    enabled: true,
    app: {
      name: 'crm',
      title: 'CRM 助手',
      description: '客户与商机管理',
      starters: ['今天要跟进哪些客户？'],
      launch: 'resume',
      version: 1,
      workbench: {
        panes: [{
          id: 'main',
          type: 'panel',
          title: '客户总览',
          widgets: [
            {
              type: 'metric',
              title: '本月成单额',
              home: true,
              field: 'amount',
              delta_field: 'growth',
              format: 'compact',
              source: { connection: 'crm', tool: 'summary' },
            },
            {
              type: 'checklist',
              title: '今日回访清单',
              items: [{ id: '1', text: '联系华东大客户确认续约' }],
            },
          ],
        }],
      },
    },
  }
  const read = vi.fn(async (): Promise<WorkbenchData> => ({
    me: { owner: 'alice' },
    authored: { total: 0, assets: [] },
    activity: { installed: [], contributions: [], picks_scope: 'department', picks: [] },
  }))
  const readWidgetData = vi.fn(async () => ({ value: { amount: 128000, growth: 0.125 } }))
  const page = render(<EmployeeWorkbench
    owner="alice"
    department="销售部"
    username="林安"
    apps={[crmApp]}
    appsLoading={false}
    appsFailed={false}
    read={read}
    refreshApps={vi.fn(async () => {})}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
    readWidgetData={readWidgetData}
  />)

  // Home-pinned metric widget loads live data automatically
  expect(await page.findByText('12.8 万')).toBeTruthy()
  expect(page.getByText('↑12.5%')).toBeTruthy()
  expect(readWidgetData).toHaveBeenCalledWith({ app: 'crm', pane: 'main', widget: 0 })

  // Unpinned widget is discoverable in Widget Gallery and can be added to the Bento dashboard
  fireEvent.click(page.getByRole('button', { name: /添加小组件/ }))
  const galleryItem = await page.findByText('今日回访清单')
  fireEvent.click(within(galleryItem.closest('li')!).getByRole('button', { name: '添加' }))
  fireEvent.click(page.getByRole('button', { name: '完成' }))
  expect(await page.findByText('联系华东大客户确认续约')).toBeTruthy()

  // Edit mode resizes and removes widgets cleanly
  fireEvent.click(page.getByRole('button', { name: '编辑布局' }))
  const metricSection = page.getByRole('region', { name: '本月成单额' })
  expect(metricSection.getAttribute('data-size')).toBe('sm')
  fireEvent.click(within(metricSection).getByRole('button', { name: 'M' }))
  expect(metricSection.getAttribute('data-size')).toBe('md')
  fireEvent.click(within(metricSection).getByRole('button', { name: '移除 本月成单额' }))
  expect(page.queryByRole('region', { name: '本月成单额' })).toBeNull()
})
