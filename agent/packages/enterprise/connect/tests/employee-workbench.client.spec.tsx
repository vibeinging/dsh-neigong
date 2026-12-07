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

  // Edit mode removes top-right S/M/L/arrow toolbar and enables direct drag-to-resize and drag-to-move
  fireEvent.click(page.getByRole('button', { name: '编辑布局' }))
  const metricSection = page.getByRole('region', { name: '本月成单额' })
  expect(metricSection.getAttribute('data-size')).toBe('sm')
  expect(metricSection.getAttribute('data-cols')).toBe('3')
  expect(within(metricSection).queryByRole('button', { name: 'M' })).toBeNull()
  expect(within(metricSection).queryByRole('button', { name: /前移|后移/ })).toBeNull()

  const gridEl = metricSection.parentElement!
  vi.spyOn(gridEl, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON: () => ({}),
  })
  const appsSection = page.getByRole('region', { name: '企业应用样板间' })
  vi.spyOn(metricSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 289, bottom: 140, width: 289, height: 140, toJSON: () => ({}),
  })
  vi.spyOn(appsSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 154, left: 0, top: 154, right: 1200, bottom: 354, width: 1200, height: 200, toJSON: () => ({}),
  })

  // Drag corner handle horizontally + vertically to resize cols and explicit height
  const cornerHandle = within(metricSection).getByRole('separator', { name: '拖动调整 本月成单额 大小' })
  fireEvent.pointerDown(cornerHandle, { button: 0, clientX: 289, clientY: 140 })
  fireEvent.pointerMove(window, { clientX: 590, clientY: 220 })
  expect(metricSection.getAttribute('data-cols')).toBe('6')
  expect(metricSection.getAttribute('data-size')).toBe('md')
  expect(metricSection.style.height).toBe('224px')

  // Escape cancels in-flight resize without committing
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(metricSection.getAttribute('data-cols')).toBe('3')
  expect(metricSection.style.height).toBe('')

  // Drag corner handle and release to commit new cols and height
  fireEvent.pointerDown(cornerHandle, { button: 0, clientX: 289, clientY: 140 })
  fireEvent.pointerMove(window, { clientX: 590, clientY: 220 })
  fireEvent.pointerUp(window, { clientX: 590, clientY: 220 })
  expect(metricSection.getAttribute('data-cols')).toBe('6')
  expect(metricSection.getAttribute('data-size')).toBe('md')
  expect(metricSection.style.height).toBe('224px')
  const savedAfterResize = JSON.parse(localStorage.getItem('ent-dashboard-v2:alice') ?? '[]') as { id: string; cols?: number; height?: number }[]
  expect(savedAfterResize[0]?.cols).toBe(6)
  expect(savedAfterResize[0]?.height).toBe(224)

  // Double-click corner handle resets explicit height back to auto
  fireEvent.doubleClick(cornerHandle)
  expect(metricSection.style.height).toBe('')

  // Drag card over the next widget to reorder and persist
  vi.spyOn(metricSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 590, bottom: 140, width: 590, height: 140, toJSON: () => ({}),
  })
  fireEvent.pointerDown(metricSection, { button: 0, clientX: 120, clientY: 30 })
  fireEvent.pointerMove(window, { clientX: 150, clientY: 230 })
  fireEvent.pointerUp(window, { clientX: 150, clientY: 230 })

  const reorderedIds = [...gridEl.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
  expect(reorderedIds[0]).toBe('sys:apps')
  expect(reorderedIds[1]).toBe('app:crm:main:0')
  const savedAfterMove = JSON.parse(localStorage.getItem('ent-dashboard-v2:alice') ?? '[]') as { id: string }[]
  expect(savedAfterMove[0]?.id).toBe('sys:apps')
  expect(savedAfterMove[1]?.id).toBe('app:crm:main:0')

  // Escape during drag move cancels without committing
  vi.spyOn(appsSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 200, width: 1200, height: 200, toJSON: () => ({}),
  })
  vi.spyOn(metricSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 214, left: 0, top: 214, right: 590, bottom: 354, width: 590, height: 140, toJSON: () => ({}),
  })
  fireEvent.pointerDown(metricSection, { button: 0, clientX: 120, clientY: 240 })
  fireEvent.pointerMove(window, { clientX: 120, clientY: 60 })
  fireEvent.keyDown(window, { key: 'Escape' })
  const afterCancelIds = [...gridEl.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
  expect(afterCancelIds[0]).toBe('sys:apps')
  expect(afterCancelIds[1]).toBe('app:crm:main:0')

  // Top-left floating remove badge removes widget cleanly
  fireEvent.click(within(metricSection).getByRole('button', { name: '移除 本月成单额' }))
  expect(page.queryByRole('region', { name: '本月成单额' })).toBeNull()
})

it('auto-pins up to 2 home:true widgets from ent-app-design contract and supports dragging them', async () => {
  localStorage.clear()
  const oaApp: StoreApp = {
    enabled: true,
    app: {
      name: 'legacy-oa-hub',
      title: '老 OA 审批助手',
      description: '汇总待审批单据并高亮高风险事项',
      starters: ['看看我有哪些待审批单据'],
      launch: 'resume',
      version: 1,
      workbench: {
        panes: [{
          id: 'main',
          type: 'panel',
          title: '审批看板',
          widgets: [
            {
              type: 'metric',
              title: '待审单据',
              home: true,
              width: 'half',
              field: 'pending',
              format: 'number',
              source: { connection: 'legacy-oa', tool: 'get_summary' },
            },
            {
              type: 'table',
              title: '待审批列表',
              home: true,
              width: 'full',
              rows: 'items',
              columns: [
                { field: 'id', title: '单号' },
                { field: 'title', title: '标题' },
                { field: 'status', title: '状态', format: 'status' },
              ],
              source: { connection: 'legacy-oa', tool: 'list_pending' },
            },
            {
              type: 'chart',
              title: '本周审批趋势',
              chart: 'bar',
              rows: 'items',
              x: 'day',
              y: [{ field: 'count', title: '单数', format: 'number' }],
              source: { connection: 'legacy-oa', tool: 'weekly_trend' },
            },
            {
              type: 'checklist',
              title: '审批前核对',
              items: [{ id: 'budget', text: '预算已核销' }],
            },
          ],
        }],
      },
    },
  }
  const read = vi.fn(async (): Promise<WorkbenchData> => ({
    me: { owner: 'bob' },
    authored: { total: 0, assets: [] },
    activity: { installed: [], contributions: [], picks_scope: 'department', picks: [] },
  }))
  const readWidgetData = vi.fn(async (req: { widget: number }) => {
    if (req.widget === 0) return { value: { pending: 4 } }
    if (req.widget === 1) return { value: { items: [{ id: 'OA-101', title: '采购合同审批', status: '待审批' }] } }
    return { value: { items: [] } }
  })

  const page = render(<EmployeeWorkbench
    owner="bob"
    department="财务共享中心"
    username="李华"
    apps={[oaApp]}
    appsLoading={false}
    appsFailed={false}
    read={read}
    refreshApps={vi.fn(async () => {})}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
    readWidgetData={readWidgetData}
  />)

  expect(await page.findByText('4')).toBeTruthy()
  expect(await page.findByText('采购合同审批')).toBeTruthy()
  expect(readWidgetData).toHaveBeenCalledWith({ app: 'legacy-oa-hub', pane: 'main', widget: 0 })
  expect(readWidgetData).toHaveBeenCalledWith({ app: 'legacy-oa-hub', pane: 'main', widget: 1 })
  expect(page.queryByRole('region', { name: '本周审批趋势' })).toBeNull()

  fireEvent.click(page.getByRole('button', { name: /添加小组件/ }))
  expect(await page.findByText('本周审批趋势')).toBeTruthy()
  expect(await page.findByText('审批前核对')).toBeTruthy()
  fireEvent.click(page.getByRole('button', { name: '完成' }))

  fireEvent.click(page.getByRole('button', { name: '编辑布局' }))
  const tableSection = page.getByRole('region', { name: '待审批列表' })
  const metricSection = page.getByRole('region', { name: '待审单据' })
  const appsSection = page.getByRole('region', { name: '企业应用样板间' })
  const gridEl = tableSection.parentElement!

  vi.spyOn(gridEl, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON: () => ({}),
  })
  vi.spyOn(metricSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 289, bottom: 140, width: 289, height: 140, toJSON: () => ({}),
  })
  vi.spyOn(appsSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 154, left: 0, top: 154, right: 1200, bottom: 320, width: 1200, height: 166, toJSON: () => ({}),
  })
  vi.spyOn(tableSection, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 334, left: 0, top: 334, right: 1200, bottom: 534, width: 1200, height: 200, toJSON: () => ({}),
  })

  // Resize pinned table from 12 cols down to 6 cols
  const rightHandle = tableSection.querySelector('[data-resize-handle="right"]') as HTMLElement
  fireEvent.pointerDown(rightHandle, { button: 0, clientX: 1200, clientY: 420 })
  fireEvent.pointerMove(window, { clientX: 590, clientY: 420 })
  fireEvent.pointerUp(window, { clientX: 590, clientY: 420 })
  expect(tableSection.getAttribute('data-cols')).toBe('6')
  expect(tableSection.getAttribute('data-size')).toBe('md')

  // Drag pinned table up before metric card
  fireEvent.pointerDown(tableSection, { button: 0, clientX: 200, clientY: 360 })
  fireEvent.pointerMove(window, { clientX: 80, clientY: 50 })
  fireEvent.pointerUp(window, { clientX: 80, clientY: 50 })

  const reordered = [...gridEl.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
  expect(reordered[0]).toBe('app:legacy-oa-hub:main:1')
})

it('uses transform-free layout geometry during drag-reorder so mid-FLIP sibling animations never bounce cards back', async () => {
  const read = vi.fn(async (): Promise<WorkbenchData> => ({
    me: { owner: 'bob' },
    authored: { total: 0, assets: [] },
    activity: { installed: [], contributions: [], picks_scope: 'department', picks: [] },
  }))
  const page = render(<EmployeeWorkbench
    owner="bob"
    apps={[]}
    appsLoading={false}
    appsFailed={false}
    read={read}
    refreshApps={vi.fn(async () => {})}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
  />)

  await page.findByRole('region', { name: '企业应用样板间' })
  fireEvent.click(page.getByRole('button', { name: '编辑布局' }))

  const card0 = page.getByRole('region', { name: '企业应用样板间' })
  const card1 = page.getByRole('region', { name: '用量与能力概况' })
  const gridEl = card0.parentElement as HTMLElement
  const originalIds = [...gridEl.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
  expect(originalIds.slice(0, 2)).toEqual(['sys:apps', 'sys:quota'])

  let swapped = false
  Object.defineProperty(gridEl, 'offsetWidth', { configurable: true, get: () => 1200 })
  vi.spyOn(gridEl, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON: () => ({}),
  })
  const attachLayout = (el: HTMLElement, getBox: () => { left: number; top: number; width: number; height: number }, midFlipRect?: { left: number; top: number; width: number; height: number }) => {
    Object.defineProperty(el, 'offsetParent', { configurable: true, get: () => gridEl })
    Object.defineProperty(el, 'offsetLeft', { configurable: true, get: () => getBox().left })
    Object.defineProperty(el, 'offsetTop', { configurable: true, get: () => getBox().top })
    Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => getBox().width })
    Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => getBox().height })
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
      const b = swapped && midFlipRect ? midFlipRect : getBox()
      return { x: b.left, y: b.top, left: b.left, top: b.top, right: b.left + b.width, bottom: b.top + b.height, width: b.width, height: b.height, toJSON: () => ({}) }
    })
  }
  attachLayout(card0, () => swapped
    ? { left: 0, top: 170, width: 1200, height: 150 }
    : { left: 0, top: 0, width: 1200, height: 150 })
  // After swap, card1's layout offsetTop moves to row 0 (top: 0), even while getBoundingClientRect() still simulates an in-flight FLIP transform at top: 170.
  attachLayout(card1, () => swapped
    ? { left: 0, top: 0, width: 1200, height: 156 }
    : { left: 0, top: 170, width: 1200, height: 156 }, { left: 0, top: 170, width: 1200, height: 156 })

  fireEvent.pointerDown(card0, { button: 0, clientX: 200, clientY: 20 })
  fireEvent.pointerMove(window, { clientX: 200, clientY: 220 })
  swapped = true
  // Advance >= 24px downward inside card0's new row while card1's visual rect still overlaps at 170..326
  fireEvent.pointerMove(window, { clientX: 200, clientY: 255 })
  fireEvent.pointerUp(window, { clientX: 200, clientY: 255 })

  const afterOrder = [...gridEl.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
  expect(afterOrder.slice(0, 2)).toEqual(['sys:quota', 'sys:apps'])
})

it('preserves empty dashboard, avoids gap ping-pong, and keeps pinned app widgets across appsLoading', async () => {
  const { findDropTargetIndex, loadDashboardLayout, saveDashboardLayout } = await import('../src/client/dashboard-layout.js')
  localStorage.clear()

  // 1. Gap between card 0 (0..300) and card 1 (314..900): dragging card 0 into gap x=307 returns targetIndex 0 (no move) instead of jumping to 1
  const rects = [
    { id: 'a', index: 0, left: 0, right: 300, top: 0, bottom: 180, width: 300, height: 180 },
    { id: 'b', index: 1, left: 314, right: 900, top: 0, bottom: 180, width: 586, height: 180 },
  ]
  expect(findDropTargetIndex(rects, 'a', 307, 90, null)).toBeNull()

  // 2. Empty array persists across reload instead of restoring default layout
  saveDashboardLayout('emp1', [])
  expect(loadDashboardLayout('emp1')).toEqual([])

  // 3. Duplicate IDs in storage are deduplicated
  localStorage.setItem('ent-dashboard-v2:emp1', JSON.stringify([{ id: 'sys:apps', size: 'lg' }, { id: 'sys:apps', size: 'md' }]))
  expect(loadDashboardLayout('emp1')).toEqual([{ id: 'sys:apps', size: 'lg' }])

  // 4. Editing sys:quota while appsLoading=true does NOT wipe previously saved app:* slots
  saveDashboardLayout('emp1', [
    { id: 'app:oa:main:0', size: 'sm', cols: 3 },
    { id: 'sys:apps', size: 'lg', cols: 12 },
    { id: 'sys:quota', size: 'md', cols: 6 },
  ])
  const page = render(<EmployeeWorkbench
    owner="emp1"
    username="李四"
    apps={[]}
    appsLoading={true}
    appsFailed={false}
    read={async () => ({ me: { owner: 'emp1' }, activity: null, authored: null })}
    refreshApps={vi.fn()}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
  />)
  await page.findByRole('region', { name: '用量与能力概况' })
  fireEvent.click(page.getByRole('button', { name: '编辑布局' }))
  fireEvent.click(page.getByRole('button', { name: '移除 用量与能力概况' }))
  const persisted = loadDashboardLayout('emp1')
  expect(persisted?.some(s => s.id === 'app:oa:main:0')).toBe(true)
})

it('shows merged pie slice hint and table row_actions/truncation hint on Home Bento', async () => {
  localStorage.clear()
  const appWithChartsAndTable: StoreApp = {
    enabled: true,
    app: {
      name: 'erp-hint-app',
      title: '采购看板',
      description: '采购分类与明细',
      starters: [],
      launch: 'resume',
      version: 1,
      workbench: {
        panes: [{
          type: 'panel',
          id: 'main',
          title: '概览',
          widgets: [
            {
              type: 'chart',
              title: '分类占比',
              chart: 'pie',
              home: true,
              source: { connection: 'erp', tool: 'cats' },
              rows: 'items',
              x: 'name',
              y: [{ field: 'share', title: '占比', format: 'percent' }],
            },
            {
              type: 'table',
              title: '采购明细',
              home: true,
              source: { connection: 'erp', tool: 'list' },
              rows: 'items',
              columns: [{ field: 'title', title: '物料' }],
              row_actions: [{ label: '跟进', prompt: '跟进 {{row.title}}' }],
            },
          ],
        }],
      },
    },
  }

  const readWidgetData = vi.fn(async (req: { widget: number }) => {
    if (req.widget === 0) {
      return {
        value: {
          items: [
            { name: 'A', share: 0.4 },
            { name: 'B', share: 0.2 },
            { name: 'C', share: 0.15 },
            { name: 'D', share: 0.1 },
            { name: 'E', share: 0.1 },
            { name: 'F', share: 0.05 },
          ],
        },
      }
    }
    return {
      value: {
        items: Array.from({ length: 7 }, (_, i) => ({ title: `Row-${i + 1}` })),
      },
    }
  })

  const page = render(<EmployeeWorkbench
    owner="emp-hints"
    username="张三"
    apps={[appWithChartsAndTable]}
    appsLoading={false}
    appsFailed={false}
    read={async () => ({ me: { owner: 'emp-hints' }, activity: null, authored: null })}
    readWidgetData={readWidgetData}
    refreshApps={vi.fn()}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
  />)

  await page.findByText('已合并其余 3 项，点开应用查看完整分布')
  await page.findByText('已显示前 5/7 条 · 含 1 项行操作，点开应用执行')
})

it('shows zero-blank onboarding cards when apps are empty and routes actions cleanly', async () => {
  localStorage.clear()
  const browse = vi.fn()
  const page = render(<EmployeeWorkbench
    owner="emp-empty"
    username="王新人"
    apps={[]}
    appsLoading={false}
    appsFailed={false}
    read={async () => ({ me: { owner: 'emp-empty' }, activity: null, authored: null })}
    refreshApps={vi.fn()}
    launch={vi.fn(async () => '')}
    browse={browse}
  />)

  expect(await page.findByText('本机文件就地分析')).toBeTruthy()
  expect(page.getByText('授权云文档与能力中心')).toBeTruthy()
  expect(page.getByText('发现与申请岗位应用')).toBeTruthy()

  fireEvent.click(page.getByText('授权云文档与能力中心'))
  fireEvent.click(page.getByText('发现与申请岗位应用'))
  expect(browse).toHaveBeenCalledTimes(2)
})

it('shows Built-in AI Field Engineering Team panel only for authorized implementers and launches missions', async () => {
  localStorage.clear()
  const launchFieldEngineer = vi.fn(async () => {})

  const normal = render(<EmployeeWorkbench
    owner="emp-normal"
    username="李员工"
    apps={[]}
    appsLoading={false}
    appsFailed={false}
    isFieldEngineer={false}
    launchFieldEngineer={launchFieldEngineer}
    read={async () => ({ me: { owner: 'emp-normal' }, activity: null, authored: null })}
    refreshApps={vi.fn()}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
  />)
  await normal.findByText('本机文件就地分析')
  expect(normal.queryByText('内功工坊 · 内置 AI 实施开发团队')).toBeNull()
  expect(normal.queryByRole('button', { name: /AI 实施团队/ })).toBeNull()
  normal.unmount()

  const eng = render(<EmployeeWorkbench
    owner="emp-eng"
    username="陈实施"
    apps={[]}
    appsLoading={false}
    appsFailed={false}
    isFieldEngineer
    launchFieldEngineer={launchFieldEngineer}
    read={async () => ({ me: { owner: 'emp-eng' }, activity: null, authored: null })}
    refreshApps={vi.fn()}
    launch={vi.fn(async () => '')}
    browse={vi.fn()}
  />)
  expect(await eng.findByText('内功工坊 · 内置 AI 实施开发团队')).toBeTruthy()
  fireEvent.click(eng.getByText('看屏对接当前系统'))
  fireEvent.click(eng.getByText('接入接口 / 只读库'))
  fireEvent.click(eng.getByText('一句话装岗位微应用'))
  expect(launchFieldEngineer).toHaveBeenCalledTimes(3)
  expect(launchFieldEngineer.mock.calls.map(c => c[0])).toEqual(['screen-scout', 'connect-system', 'build-app'])
})
