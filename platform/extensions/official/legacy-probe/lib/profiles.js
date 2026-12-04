/**
 * 内功台老系统勘测模式与安全工具族裁剪规则。
 *
 * 两层安全裁剪：
 * 1. 进程级（REA_MCP_TOOL_FAMILIES）：只允许上游 rea-agents 加载面向传统企业
 *    Web / Electron / .NET / Java 系统摸底的安全工具族，从进程源头根除
 *    Frida / Ghidra / ADB / 固件 / 抓包注入等高敏能力。
 * 2. 会话级（tools.restrict）：在进程加载的安全子集内，按会话选择的业务档位
 *    （web / desktop / all）精确控制暴露给当前大模型的工具，同时硬封禁与
 *    老系统接口接入无关的桌面重建工具（*_build_*）。
 */

/** 进程级允许加载的上游 REA 工具族（与 rea-agents@7.0.0 TOOL_FAMILY_IDS 严格对齐）。 */
export const SAFE_PROCESS_FAMILIES = Object.freeze([
  'browser',
  'electron',
  'javascript-runtime',
  'managed',
  'application',
  'session',
])

/** 进程级明确禁用的高敏 / 无关上游 REA 工具族（仅作审计与体检展示）。 */
export const BLOCKED_PROCESS_FAMILIES = Object.freeze([
  'direct',
  'enhanced',
  'native',
  'artifact',
  'firmware',
  'uefi',
  'android',
  'pcap',
  'flutter',
  'frida',
  'apktool',
  'jeb',
  'adb',
])

/** 会话级永远对大模型隐藏的工具名规则（即使用户切到 all 模式也不开放）。 */
export const ALWAYS_DENY_TOOL_PATTERNS = Object.freeze([
  /^(?:start|act_on|stop|close|mark|record|measure|check|export)_build_/i,
  /frida|ghidra|gdb|rizin|radare|\br2_|objdump|ida_?pro|ida64|mitmproxy|cutter|jeb|apktool|adb_|firmware|uefi|nvram|devicetree/i,
])

/** 三个面向内功台实施场景的勘测档位。 */
export const PROBE_PROFILES = Object.freeze({
  web: Object.freeze({
    id: 'web',
    label: 'Web 抓包与前端',
    shortLabel: 'Web',
    description: 'HAR/.saz 抓包协议还原、浏览器 CDP 页面观测、前端签名/加密追踪与离线沙箱（推荐）',
    categories: Object.freeze(['web', 'session']),
  }),
  desktop: Object.freeze({
    id: 'desktop',
    label: 'C/S 桌面客户端',
    shortLabel: 'C/S',
    description: 'Electron/ASAR 应用边界、.NET / Java 托管程序集元数据与底层协议定位',
    categories: Object.freeze(['desktop', 'managed', 'session']),
  }),
  all: Object.freeze({
    id: 'all',
    label: '全开（安全子集）',
    shortLabel: '全开',
    description: '同时启用 Web、Electron、.NET/Java 与跨模块应用图谱（高危原生/注入族仍保持隔离）',
    categories: Object.freeze(['web', 'desktop', 'managed', 'graph', 'session']),
  }),
})

export const PROFILE_IDS = Object.freeze(['web', 'desktop', 'all'])

/** 本地内置辅助工具名（不带 mcp__ 前缀，同样受会话门禁统一控制）。 */
export const LOCAL_TOOL_NAMES = Object.freeze([
  'legacy_probe_sanitize_har',
  'legacy_probe_read_spill',
])

/**
 * 将上游 REA 的裸工具名（已去掉 mcp__<server>__ 前缀）归类到内功台勘测类目。
 * 返回 'blocked' 表示触发硬封禁，永远不得暴露。
 */
export function classifyToolName(baseName) {
  const name = String(baseName ?? '').trim()
  if (name === '') return 'blocked'
  for (const re of ALWAYS_DENY_TOOL_PATTERNS) {
    if (re.test(name)) return 'blocked'
  }
  if (/^(?:inspect_web_network_capture|list_browser_targets|inspect_web_page|observe_web_execution|capture_browser_scenario|inspect_playwright_trace|inspect_api_contract|inspect_graphql|inspect_web_|web_|browser_|javascript_runtime|observe_javascript|trace_web_|search_web_scripts|read_web_script|resolve_web_source|recover_javascript|environment_)/.test(name)) {
    return 'web'
  }
  if (/electron|javascript_application|asar|bundle/.test(name)) {
    return 'desktop'
  }
  if (/managed|nuget|maven_gradle|il2cpp|dotnet|clr|jvm|bytecode/.test(name)) {
    return 'managed'
  }
  if (/session|evidence|status|doctor|settings|guidance|unknown|reset_investigation/.test(name)) {
    return 'session'
  }
  if (/application_graph|trace_application_feature|trace_feature|compare_application|correlate_|call_path|workflow/.test(name)) {
    return 'graph'
  }
  // 兜底归入 web 还是 graph：任何带 web/http/har/cdp/script/js 的进 web，其余归入 graph（仅 all 模式可见）
  if (/web|http|har|cdp|script|js|dom|storage|cookie|websocket/.test(name)) {
    return 'web'
  }
  return 'graph'
}

/** 校验并规范化档位名称。返回 undefined 表示不合法。 */
export function normalizeProfile(raw) {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  if (key === 'web' || key === 'browser' || key === 'har') return 'web'
  if (key === 'desktop' || key === 'cs' || key === 'c/s' || key === 'client' || key === 'managed' || key === 'electron') return 'desktop'
  if (key === 'all' || key === 'full' || key === 'all-safe') return 'all'
  return undefined
}

/**
 * 结合管理员配置解析最终进程级 REA_MCP_TOOL_FAMILIES。
 * 默认只用 SAFE_PROCESS_FAMILIES；仅当配置显式设置 allowUnsafeFamilies: true 时才允许扩展。
 */
export function resolveProcessFamilies(config = {}) {
  const safeSet = new Set(SAFE_PROCESS_FAMILIES)
  const allowUnsafe = config.allowUnsafeFamilies === true
  const custom = Array.isArray(config.extraFamilies)
    ? config.extraFamilies.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : []
  const result = [...SAFE_PROCESS_FAMILIES]
  if (allowUnsafe) {
    for (const fam of custom) {
      if (!safeSet.has(fam) && !result.includes(fam)) result.push(fam)
    }
  }
  return result
}

/** 判断某工具在指定会话档位下是否可见。 */
export function isToolAllowedInProfile(fullName, serverName, profileId) {
  if (LOCAL_TOOL_NAMES.includes(fullName)) {
    return profileId !== 'off' && profileId !== undefined
  }
  const prefix = `mcp__${serverName}__`
  if (!fullName.startsWith(prefix)) return true // 非本插件工具一律不干涉
  if (!profileId || profileId === 'off') return false
  const profile = PROBE_PROFILES[profileId]
  if (!profile) return false
  const category = classifyToolName(fullName.slice(prefix.length))
  if (category === 'blocked') return false
  return profile.categories.includes(category)
}
