// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { EnterpriseAppsPage } from '../src/client/enterprise-apps-page.js'
import { EmployeeWorkbench, type WorkbenchData } from '../src/client/employee-workbench.js'
import type { StoreApp } from '../src/client/app-store.js'
import { panelView } from '../src/workbench-view.js'
import type { PanelHandlers, WorkbenchPane } from '../src/workbench.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const showroomApps: StoreApp[] = [
  {
    enabled: true,
    app: {
      name: 'nocodb-erp-workbench',
      title: 'ERP 采购寻源台',
      description: '直连真实 NocoDB 采购数据库，自动比价并写入请购单',
      category: '真实开源系统',
      connections: ['nocodb-erp'],
      highlights: ['直连 NocoDB 实时表', 'AI 自动比价与异常高亮'],
      starters: ['拉取当前缺货和溢价物料并生成请购建议'],
      launch: 'resume',
      version: 1,
      workbench: {
        panes: [
          { id: 'erp', type: 'panel', title: '采购看板', widgets: [
            { type: 'metric', title: '监控物料', home: true, field: 'total', source: { connection: 'nocodb-erp', tool: 'list' } },
          ] },
          { id: 'web', type: 'web', title: 'NocoDB 原库', url: 'https://example.com/nocodb/' },
        ],
      },
    },
  },
  {
    enabled: true,
    app: {
      name: 'gitea-ops',
      title: '研发运维巡检台',
      description: '直连 Gitea 仓库，巡检 PR、Issue 与变更风险',
      category: '研发效能',
      connections: ['gitea-rd'],
      highlights: ['实时接入 Gitea 1.22', '高危 PR 自动标注'],
      starters: ['巡检当前阻塞发布的 PR 和 P0 Issue'],
      launch: 'resume',
      version: 1,
    },
  },
]

it('EnterpriseAppsPage filters by category, shows live system badges, and runs 1-click starters', async () => {
  const open = vi.fn(async () => '')
  const runStarter = vi.fn(async () => '')
  const setEnabled = vi.fn(async () => '')
  const openMarket = vi.fn()
  const page = render(
    <EnterpriseAppsPage
      apps={showroomApps}
      loading={false}
      failed={false}
      refresh={vi.fn()}
      open={open}
      runStarter={runStarter}
      setEnabled={setEnabled}
      openMarket={openMarket}
    />,
  )

  expect(page.getByText('ERP 采购寻源台')).toBeTruthy()
  expect(page.getByText('研发运维巡检台')).toBeTruthy()
  expect(page.getByText('NocoDB 实时库')).toBeTruthy()
  expect(page.getByText('Gitea 1.22')).toBeTruthy()
  expect(page.getByText('内嵌实时原库')).toBeTruthy()

  // Category filter narrows down cleanly
  fireEvent.click(page.getByRole('button', { name: /研发效能/ }))
  expect(page.queryByText('ERP 采购寻源台')).toBeNull()
  expect(page.getByText('研发运维巡检台')).toBeTruthy()

  // Trigger 1-click starter prompt
  fireEvent.click(page.getByRole('button', { name: /巡检当前阻塞发布的 PR/ }))
  await waitFor(() => expect(runStarter).toHaveBeenCalledWith(showroomApps[1], '巡检当前阻塞发布的 PR 和 P0 Issue'))
})

it('EmployeeWorkbench shows live yuan budget gauge and compact KPI footer in 4-up strip', async () => {
  const apps: StoreApp[] = ['监控物料', '差旅异常单据', '待办 IT 工单', '高危续约客户'].map((title, idx) => ({
    enabled: true,
    app: {
      name: `app-${idx}`,
      title: `应用 ${idx + 1}`,
      description: '演示应用',
      starters: [`帮我处理 ${title}`],
      launch: 'resume',
      version: 1,
      workbench: {
        panes: [{
          id: 'main',
          type: 'panel',
          title: '主看板',
          widgets: [{ type: 'metric', title, home: true, field: 'n', source: { connection: 'db', tool: 'q' } }],
        }],
      },
    },
  }))
  const read = vi.fn(async (): Promise<WorkbenchData> => ({
    me: { owner: 'trial-user' },
    authored: { total: 0, assets: [] },
    activity: { installed: [], contributions: [], picks_scope: 'department', picks: [] },
  }))
  const readWidgetData = vi.fn(async () => ({ value: { n: 5 } }))
  const page = render(
    <EmployeeWorkbench
      owner="trial_xha4rp7wg7"
      username="trial_xha4rp7wg7"
      monthlyCostLimitFen={500}
      monthCostFen={125}
      apps={apps}
      appsLoading={false}
      appsFailed={false}
      read={read}
      refreshApps={vi.fn(async () => {})}
      launch={vi.fn(async () => '')}
      browse={vi.fn()}
      readWidgetData={readWidgetData}
    />,
  )

  expect(await page.findByText('¥1.25')).toBeTruthy()
  expect(page.getByText('剩余 ¥3.75')).toBeTruthy()
  expect(page.getByRole('heading', { name: /星河体验官/ })).toBeTruthy()
  expect(page.queryByText(/trial_xha4rp7wg7/)).toBeNull()
  const kpi = page.getByRole('region', { name: '监控物料' })
  expect(kpi.getAttribute('data-size')).toBe('sm')
  expect(within(kpi).getByText('应用 1')).toBeTruthy()
})

it('workbench table supports inline search filtering and row detail drawer with actions', () => {
  let currentFilter = ''
  const send = vi.fn()
  const rows = [
    { sku: 'MAT-101', name: '精密轴承', status: '溢价 18%', supplier: '华东精密' },
    { sku: 'MAT-102', name: '伺服电机', status: '低于安全线', supplier: '苏南电机' },
    { sku: 'MAT-103', name: '工业继电器', status: '正常', supplier: '杭州控电' },
    { sku: 'MAT-104', name: '光纤传感器', status: '推荐', supplier: '深圳光感' },
    { sku: 'MAT-105', name: '气动阀门', status: '正常', supplier: '宁波气动' },
  ]
  const pane: WorkbenchPane = {
    id: 'erp',
    type: 'panel',
    title: '采购比价',
    widgets: [{
      type: 'table',
      title: '物料比价台账',
      columns: [
        { field: 'sku', title: '编码' },
        { field: 'name', title: '物料' },
        { field: 'status', title: '状态', format: 'status' },
        { field: 'supplier', title: '供应商' },
      ],
      row_actions: [{ label: '发起请购', prompt: '请购 {{name}}' }],
    }],
  }
  const renderOnce = (expandedRowIdx?: number) => {
    const handlers: PanelHandlers = {
      refresh: vi.fn(),
      send,
      sending: new Set<string>(),
      formValues: () => ({}),
      setFormValue: vi.fn(),
      formError: () => '',
      setFormError: vi.fn(),
      expandedRow: () => expandedRowIdx,
      toggleRow: vi.fn(),
      tableFilter: () => currentFilter,
      setTableFilter: (_k, v) => { currentFilter = v },
    }
    return render(panelView(createElement, pane, { data: { 0: { status: 'ready', value: rows } } }, handlers))
  }

  // > 4 rows renders search box & shows all 5 rows
  const first = renderOnce()
  expect(first.container.querySelector('input[type="search"]')).toBeTruthy()
  expect(first.container.querySelectorAll('tbody tr.ent-row')).toHaveLength(5)
  first.unmount()

  // Filtering narrows rows and opens inline row detail drawer with action button
  currentFilter = '轴承'
  const filtered = renderOnce(0)
  expect(filtered.container.querySelectorAll('tbody tr.ent-row')).toHaveLength(1)
  expect(filtered.container.textContent).toContain('精密轴承')
  // Detail drawer renders dl[data-detail="0"] AND action buttons inside drawer
  const detailDl = filtered.container.querySelector('dl[data-detail="0"]')
  expect(detailDl).toBeTruthy()
  expect(detailDl?.textContent).toContain('华东精密')
  const buttons = filtered.getAllByRole('button', { name: '发起请购' })
  expect(buttons.length).toBe(2) // row cell button + expanded detail drawer button
  fireEvent.click(buttons[1]!)
  expect(send).toHaveBeenCalledTimes(1)
})
