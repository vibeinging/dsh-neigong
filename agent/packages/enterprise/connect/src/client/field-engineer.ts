export type FieldEngineerMissionId = 'screen-scout' | 'connect-system' | 'build-app'

export interface FieldEngineerMission {
  id: FieldEngineerMissionId
  icon: string
  role: string
  title: string
  description: string
  featured?: boolean
}

export const FIELD_ENGINEER_MISSIONS: readonly FieldEngineerMission[] = [
  {
    id: 'screen-scout',
    icon: '🖥️',
    role: '现场勘测工程师',
    title: '看屏对接当前系统',
    description: '结合 Computer Use 看屏、浏览器 DevTools 与 HAR 脱敏，诊断接口协议与保权策略，出方案并落连接。',
    featured: true,
  },
  {
    id: 'connect-system',
    icon: '🔌',
    role: '连接与安全工程师',
    title: '接入接口 / 只读库',
    description: '优先引导 OpenAPI + 用户态权限 / body_lock，仅给库时接入受控只读 SQL，先验后建并自动同步工具。',
  },
  {
    id: 'build-app',
    icon: '🧱',
    role: '微应用产品工程师',
    title: '一句话装岗位微应用',
    description: '基于已有连接器的真实工具签名，装配含首页看板与写前确认卡的部门微应用，校验通过后保存草稿。',
  },
] as const

const MISSION_PROMPTS: Record<FieldEngineerMissionId, string> = {
  'screen-scout': [
    '启动内置 AI 实施开发团队（ent-field-engineer），帮我现场勘测当前屏幕上打开的老系统：',
    '1. 先说明我当前打开的系统名字和想开放给员工的 1-2 个高频场景（我确认或补充后再动手）：【请填写系统名与目标动作】',
    '2. 请只读使用本机 Computer Use（截屏看界面，不要点击任何提交/删除/付款按钮）、浏览器 DevTools（观察网络接口），或提示我直接拖入脱敏 HAR。',
    '3. 判断最优接入方案（带用户态权限 OpenAPI + body_lock 优先，其次 legacy-probe 扩展或受控只读 SQL），经我确认后完成 ent_connect replay + create 并装配测试微应用。',
  ].join('\n'),
  'connect-system': [
    '启动内置 AI 实施开发团队（ent-field-engineer），帮我接入一个新的企业系统连接：',
    '- 系统名称与接入方式（OpenAPI 接口 / MCP 服务 / 受控只读 PostgreSQL / HAR 抓包）：【请填写，可粘贴文档、样例请求或拖入 .har】',
    '请按「先脱敏 → 配身份与隔离（ee_jwt / body_lock / row_scope）→ 调用 ent_connect replay 实测通过 → create 创建并同步工具」推进，真实密钥由我单独提供且不写进 spec。',
  ].join('\n'),
  'build-app': [
    '启动内置 AI 实施开发团队（ent-field-engineer + ent-app-design），帮我基于已接好的企业连接装配一个部门岗位微应用：',
    '- 目标部门 / 岗位与核心场景（需查哪些指标或列表、哪些动作需要写前确认卡）：【请填写，例如：采购部，查看待审订单与历史比价，支持审批确认】',
    '请先查询可用连接器及真实工具签名，生成带首页关键小组件（home: true）的工作台结构并调用 ent_hub validate 干跑校验真实返回值，校验无误后提交 create 存为部门草稿。',
  ].join('\n'),
}

export function fieldEngineerPrompt(mission: FieldEngineerMissionId): string {
  return MISSION_PROMPTS[mission] ?? MISSION_PROMPTS['screen-scout']
}
