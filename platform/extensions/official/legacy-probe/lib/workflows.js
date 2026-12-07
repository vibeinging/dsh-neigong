/**
 * 内功台专属的 4 个老系统勘测向导模板（通过输入框 `/` 菜单与胶囊浮层触发）。
 *
 * 每个模板均按内功台闭环设计：
 * 脱敏勘测 → 证据链报告 → 5 种保权范式决策 → 生成扩展产物 → `dsh-neigong extension check` 硬门禁。
 */

export const PROBE_WORKFLOWS = Object.freeze([
  {
    id: 'screen-scout',
    slashKey: 'probe:screen-scout',
    title: '看屏勘测当前系统 → 出对接方案与微应用',
    description: '客户在浏览器或桌面打开了老系统时，串联 Computer Use 看屏、浏览器 DevTools 与 HAR 脱敏勘测，输出接入方案并一键建连接器与微应用',
    recommendedProfile: 'web',
    fields: [
      { name: 'systemName', label: '客户系统名称', required: true, placeholder: '例如：现网 ERP / 老 OA / 报销系统', hint: '客户当前屏幕上打开的系统名称' },
      { name: 'businessGoal', label: '核心要跑通的业务场景', required: true, placeholder: '例如：让采购人员查询待审订单、核对异常金额并回填备注', hint: '优先聚焦最高频的 1-2 个查询与审批动作' },
      { name: 'preferredAccess', label: '现场可用条件（可选）', required: false, placeholder: 'auto / api / sql / extension / gui', defaultValue: 'auto', hint: '默认 auto：优先带用户态权限 API，其次扩展、只读 SQL 或受控 GUI' },
    ],
  },
  {
    id: 'har-to-extension',
    slashKey: 'probe:har-to-extension',
    title: 'HAR 抓包 → 生成内功台扩展',
    description: '对无文档老 Web 系统抓包，自动脱敏凭据、测绘接口与保权字段，生成声明式扩展或 legacy-local 端侧扩展',
    recommendedProfile: 'web',
    fields: [
      { name: 'harPath', label: 'HAR 文件路径', required: true, placeholder: '例如：./captures/old-oa.har', hint: '浏览器 DevTools → Network → 导出 HAR（含内容）' },
      { name: 'systemName', label: '老系统名称', required: true, placeholder: '例如：老 ERP 采购系统 / 用友 OA', hint: '用于命名扩展与交付说明' },
      { name: 'businessScope', label: '本次要开放的业务场景', required: true, placeholder: '例如：查询待审批单据、按单号查详情、提交审批意见', hint: '按最小权限原则，只开放本次需要的接口' },
      { name: 'targetKind', label: '目标扩展形态', required: false, placeholder: 'auto / declarative / legacy-local / service', defaultValue: 'auto', hint: '默认 auto：由 Agent 按鉴权与内网可达性自动推荐' },
    ],
  },
  {
    id: 'cdp-auth-trace',
    slashKey: 'probe:cdp-auth-trace',
    title: '浏览器 CDP → 扒认证与前端签名',
    description: '连接本地浏览器调试端口，追踪老系统登录态、Cookie 刷新、国密 SM3 / HMAC 签名与隐藏租户参数',
    recommendedProfile: 'web',
    fields: [
      { name: 'targetOrigin', label: '老系统地址或域名', required: true, placeholder: '例如：http://oa.corp.internal:8080', hint: '请确保目标页面已在带 --remote-debugging-port 的浏览器中打开' },
      { name: 'actionDesc', label: '要追踪的接口或交互动作', required: true, placeholder: '例如：点击“提交报销单”时请求头 X-Sign 与 body.deptCode 的生成方式', hint: '越具体，定位前端脚本越快' },
      { name: 'cdpEndpoint', label: 'CDP 调试地址（可选）', required: false, placeholder: '默认 http://127.0.0.1:9222', defaultValue: 'http://127.0.0.1:9222', hint: '仅允许本机 loopback 地址' },
    ],
  },
  {
    id: 'sandbox-from-har',
    slashKey: 'probe:sandbox-from-har',
    title: 'HAR → 构建离线仿真沙箱（AgentEnv）',
    description: '把老系统脱敏 HAR 编译为本地可离线回放的仿真环境，在不碰生产库的前提下联调扩展与微应用工作台',
    recommendedProfile: 'web',
    fields: [
      { name: 'harPath', label: 'HAR 文件路径', required: true, placeholder: '例如：./captures/erp-flow.har', hint: '先自动脱敏凭据后再构建沙箱' },
      { name: 'sandboxDir', label: '沙箱输出目录', required: true, placeholder: '例如：./sandbox/erp-mock', hint: '生成的离线仿真包目录' },
      { name: 'envName', label: '沙箱名称', required: false, placeholder: '例如：erp-procurement-mock', hint: '留空则按目录名自动命名' },
    ],
  },
  {
    id: 'client-inspect',
    slashKey: 'probe:client-inspect',
    title: 'C/S 客户端（Electron / .NET）协议摸底',
    description: '静态分析老旧 Electron / .NET / Java 桌面客户端，定位其底层 HTTP/RPC 协议、模块路由与数据结构',
    recommendedProfile: 'desktop',
    fields: [
      { name: 'artifactPath', label: '客户端安装目录或包路径', required: true, placeholder: '例如：/Applications/OldClient.app 或 ./dist/client.asar 或 ./MesClient.dll', hint: '仅分析企业自有或已获明确授权的系统' },
      { name: 'focusArea', label: '重点摸底目标', required: true, placeholder: '例如：定位入库单查询的后端 HTTP 地址、认证头与入参结构', hint: '避免全盘分析，聚焦待接入的业务模块' },
    ],
  },
])

export function findWorkflow(idOrSlashKey) {
  const key = String(idOrSlashKey ?? '').trim()
  return PROBE_WORKFLOWS.find((w) => w.id === key || w.slashKey === key)
}

/** 校验必填项并渲染面向内功台闭环的中文工程指令。 */
export function renderWorkflowPrompt(workflowId, values = {}) {
  const wf = findWorkflow(workflowId)
  if (!wf) {
    throw new Error(`未知勘测向导：${workflowId}`)
  }
  const missing = wf.fields
    .filter((f) => f.required && !String(values[f.name] ?? '').trim())
    .map((f) => f.label)
  if (missing.length > 0) {
    throw new Error(`请填写必填项：${missing.join('、')}`)
  }
  const v = (name, fallback = '') => String(values[name] ?? fallback).trim() || fallback

  switch (wf.id) {
    case 'screen-scout':
      return [
        `请启动内功台「内置 AI 实施开发团队（\`ent-field-engineer\`）」，针对客户当前打开的系统「${v('systemName')}」完成看屏勘测、方案决策与对接落地：`,
        '',
        `- 目标业务场景：${v('businessGoal')}`,
        `- 现场接入偏好：\`${v('preferredAccess', 'auto')}\``,
        '',
        '请按 4 个岗位协作步骤推进（每一步先输出观察到的真实证据，遇到写操作或高敏操作停下来等我确认）：',
        '1. **现场勘测工程师（System Scout）**：使用本机已启用的 Computer Use（`cua` / `cua_run_code` 只读截屏观察窗口，严禁点击提交/删除/付款等按钮）、Browser DevTools（`list_browser_targets` / 网络请求观察）或要求我拖入 `.har`（先调 `legacy_probe_sanitize_har` 脱敏），摸清系统技术形态、接口路径、认证方式与部门/员工隔离字段。',
        '2. **接入路径决策**：优先选择带用户态权限的应用层 API（OpenAPI + `ee_jwt`/`user_secret` + `body_lock`）；无标准接口的签名/Cookie 老网页转 `ent-legacy-probe` + `ent-extension-dev`；仅有数据库时走受控只读 SQL；彻底无接口老 C/S 说明受控 GUI 兜底方案。',
        '3. **连接与安全工程师（Integration）**：拼好脱敏配置后，调用 `ent_connect` 先做 `replay` 验证连通与只读结果，通过后 `create` 创建连接器。',
        '4. **微应用产品工程师（App Builder）**：参考 `ent-app-design`，基于该连接的真实工具签名组装部门微应用（含只读看板与人工确认卡），经 `ent_hub` `validate` 校验后创建草稿并输出交付核对单。',
      ].join('\n')

    case 'har-to-extension':
      return [
        `请按内功台技能 \`ent-legacy-probe\` 与 \`ent-extension-dev\` 的规范，对老系统「${v('systemName')}」完成黑盒接口勘测并产出可验收的扩展草案：`,
        '',
        `- 原始 HAR 文件：\`${v('harPath')}\``,
        `- 需开放的业务场景：${v('businessScope')}`,
        `- 目标扩展形态：\`${v('targetKind', 'auto')}\``,
        '',
        '请严格按以下 4 步推进（每步给出证据，不要猜造字段）：',
        '1. **先本地脱敏**：立即调用 `legacy_probe_sanitize_har` 对原始 HAR 做本地凭据脱敏，生成 `*.sanitized.har` 与接口摘要；后续分析一律只读脱敏后的文件，绝不把真实 Cookie/Token 写入产物或对话。',
        '2. **带证据测绘**：结合 REA Web 工具解析脱敏 HAR，整理出接口清单、入参/出参结构、认证与签名特征、租户/部门/用户隔离字段，明确区分只读查询与写操作。',
        '3. **对接范式决策与生成**：对照内功台 5 种对接范式给出推荐方案，经我确认后生成完整扩展目录（声明式 `openapi.yaml` + `dsh-extension.json` 含 `readOnly`/`fill`/`keep`，或端侧 `legacy-local` 扩展代码与假系统单测）。',
        '4. **硬门禁校验**：运行 `dsh-neigong extension check <目录> --json`（以及单测）直到全部通过，并输出含「待人工确认项」的交付说明。',
      ].join('\n')

    case 'cdp-auth-trace':
      return [
        `请按 \`ent-legacy-probe\` 规范，通过本机浏览器 CDP 对「${v('targetOrigin')}」执行认证与签名逻辑勘测：`,
        '',
        `- 目标地址：\`${v('targetOrigin')}\``,
        `- CDP 调试端口：\`${v('cdpEndpoint', 'http://127.0.0.1:9222')}\``,
        `- 关注业务动作：${v('actionDesc')}`,
        '',
        '请按以下要求输出带证据链的分析结果（严禁记录或打印真实凭据明文）：',
        '1. 用 `list_browser_targets` 确认目标页面（只读观测，不修改页面生产数据），结合 `inspect_web_page` / `observe_web_execution` 与脚本定位追踪请求头、签名/加密参数及隐藏组织字段的生成函数。',
        '2. 明确区分「观测事实」「合理推断」与「未证实边界」，列出精确的文件/脚本坐标与字段名。',
        '3. 直接给出内功台落地方案建议：是否可配置网关原生签名模板（SM3 / HMAC-SHA256）+ `body_lock`，还是需要端侧 `legacy-local` Cookie 复用，并列出对应配置草稿。',
      ].join('\n')

    case 'sandbox-from-har':
      return [
        `请按 \`ent-legacy-probe\` 规范，将老系统抓包构建为本地离线仿真沙箱（AgentEnv），用于无生产风险联调：`,
        '',
        `- 原始 HAR 文件：\`${v('harPath')}\``,
        `- 沙箱输出目录：\`${v('sandboxDir')}\``,
        ...(v('envName') ? [`- 沙箱名称：\`${v('envName')}\``] : []),
        '',
        '请严格按以下顺序执行：',
        '1. 先调用 `legacy_probe_sanitize_har` 生成脱敏副本 `*.sanitized.har`，确认所有 Cookie/Authorization/敏感个人字段已打码。',
        '2. 基于脱敏 HAR 调用 REA 环境构建能力生成离线沙箱包到目标目录，检查支持的只读工具与写操作计划边界。',
        '3. 汇报沙箱覆盖的接口列表、缺失的分支状态，以及如何配合 `dsh-neigong extension dev` 和微应用工作台完成离线联调。',
      ].join('\n')

    case 'client-inspect':
      return [
        `请按 \`ent-legacy-probe\` 规范，对已获授权的企业 C/S 客户端执行静态协议摸底（仅使用安全静态分析，不做动态注入）：`,
        '',
        `- 客户端路径：\`${v('artifactPath')}\``,
        `- 重点摸底目标：${v('focusArea')}`,
        '',
        '请严格按以下步骤交付带证据的接入评估：',
        '1. 识别客户端技术栈（Electron/ASAR、.NET 程序集或 Java 包），提取与目标功能相关的接口地址、通信协议、鉴权机制及本地配置/数据结构。',
        '2. 给出优先接入路线判断：能否直接通过内功台企业连接网关/Go 服务扩展走稳定接口级接入（避免退化为脆弱的纯 GUI 点击），以及需要哪些身份对齐/保权措施。',
        '3. 整理待确认的边界与风险项，准备进入 `ent-extension-dev` 扩展实现阶段。',
      ].join('\n')

    default:
      throw new Error(`未实现的向导：${wf.id}`)
  }
}
