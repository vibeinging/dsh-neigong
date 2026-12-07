/**
 * @dsh-neigong/legacy-probe 宿主入口。
 *
 * 结合内功台传统老系统接入场景：
 * - 真·按会话（per-session）工具门禁：默认关闭，零工具 Schema 注入、零后台进程。
 * - 真·懒启动 REA 守护进程：首次启用时仅加载安全工具族（browser/electron/javascript-runtime/managed/application/session），
 *   关闭 outputSchema 编译，全部会话关闭后空闲自动回收。
 * - 内置本地 HAR 脱敏工具（legacy_probe_sanitize_har）与大输出落盘分段读取（legacy_probe_read_spill），
 *   确保真实生产 Cookie/Authorization/个人敏感字段绝不进入模型上下文。
 * - 提供带 `auth: 'required'` 的同源 JSON 通道支撑输入框状态胶囊与 4 大内功台对接向导。
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import { LazyReaDaemon } from './lib/daemon.js'
import { SessionProbeGate } from './lib/gate.js'
import { normalizeProfile, PROBE_PROFILES } from './lib/profiles.js'
import { buildDoctorReport } from './lib/runtime.js'
import { sanitizeHarFile, spillLargeText } from './lib/sanitize.js'
import { PROBE_WORKFLOWS, renderWorkflowPrompt } from './lib/workflows.js'
import {
  COMMAND_NAME,
  createUserFollowupMessage,
  formatDoctorText,
  formatStatusText,
  parseProbeInput,
} from './lib/command.js'

export const name = '@dsh-neigong/legacy-probe'

const MAX_HTTP_BODY = 32 * 1024

function headerOf(req, key) {
  const value = req.headers?.[key]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function mediaType(req) {
  return headerOf(req, 'content-type').split(';')[0].trim().toLowerCase()
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function readJsonBody(req, limit = MAX_HTTP_BODY) {
  return new Promise((resolve) => {
    let raw = ''
    let overflow = false
    req.on('data', (chunk) => {
      if (overflow) return
      raw += chunk
      if (raw.length > limit) {
        overflow = true
        raw = ''
      }
    })
    req.on('end', () => {
      if (overflow) return resolve({ invalid: '请求体过大' })
      try {
        resolve(JSON.parse(raw === '' ? '{}' : raw))
      } catch {
        resolve({ invalid: 'JSON 格式错误' })
      }
    })
    req.on('error', () => resolve({ invalid: '读取请求流失败' }))
  })
}

function resolveSpillDir(config) {
  return typeof config.spillDir === 'string' && config.spillDir.trim() !== ''
    ? resolvePath(config.spillDir.trim())
    : resolvePath(tmpdir(), 'ent-legacy-probe-spill')
}

export function apply(ctx, config = {}) {
  const serverName = typeof config.serverName === 'string' && config.serverName.trim() !== ''
    ? config.serverName.trim()
    : 'legacy_probe'
  const defaultProfile = normalizeProfile(config.defaultProfile) ?? 'web'
  const log = ctx.logger ?? console
  const spillDir = resolveSpillDir(config)
  const maxBytes = Number.isFinite(config.maxBytes) && config.maxBytes > 0 ? config.maxBytes : 20000

  let registerMcp
  let queryMcpStatus = () => undefined

  const daemon = new LazyReaDaemon({
    config,
    serverName,
    log,
    registerMcp: (entry) => {
      if (typeof registerMcp !== 'function') {
        throw new Error('DSH mcpManager 服务尚未就绪，请稍后重试')
      }
      return registerMcp(entry)
    },
    queryMcpStatus: () => queryMcpStatus(),
  })

  const gate = new SessionProbeGate({
    serverName,
    log,
    cwdAllow: config.cwdAllow,
    onStateChange: ({ current, activeSessions }) => {
      if (current !== 'off') {
        daemon.cancelIdleShutdown()
      } else if (activeSessions === 0) {
        daemon.scheduleIdleShutdown(() => gate.activeSessionCount > 0)
      }
    },
  })

  async function switchSessionProfile(sessionId, targetProfile, cwd) {
    if (targetProfile !== 'off') {
      const check = gate.checkWorkingDir(cwd)
      if (!check.allowed) {
        return { ok: false, error: check.reason }
      }
    }
    const metrics = gate.setProfile(sessionId, targetProfile)
    if (targetProfile !== 'off') {
      const started = await daemon.ensureStarted()
      gate.resyncAll()
      if (!started.ok) {
        // 启动失败时回退当前会话状态，避免界面假亮
        gate.setProfile(sessionId, 'off')
        return { ok: false, error: started.error || '老系统勘测后端启动失败', daemon: daemon.snapshot(gate.activeSessionCount) }
      }
      if (gate.activeSessionCount === 0) {
        daemon.scheduleIdleShutdown(() => gate.activeSessionCount > 0)
      }
    }
    return {
      ok: true,
      session: gate.measureSession(sessionId),
      daemon: daemon.snapshot(gate.activeSessionCount),
    }
  }

  // 1. 绑定 mcpManager（不预热、不自启，保持默认零进程）
  ctx.inject(['mcpManager'], (scope) => {
    registerMcp = (entry) => scope.mcpManager.register(serverName, entry)
    queryMcpStatus = () => {
      try {
        return scope.mcpManager.list().find((item) => item.name === serverName)
      } catch {
        return undefined
      }
    }
    return () => {
      registerMcp = undefined
      queryMcpStatus = () => undefined
    }
  })

  // 2. 跟踪 Agent 生命周期与工具目录变更，维护按会话隔离掩码
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (event) => {
      gate.trackAgent(event?.agent ?? event)
    })
    ctx.on('agent/disposed', (event) => {
      gate.untrackAgent(event?.agent ?? event)
    })
    ctx.on('tools/change', () => {
      gate.resyncAll()
    })
  }

  // 3. 注册两个内置本地安全工具（默认同样被门禁隐藏，仅开启勘测的会话可见）
  ctx.inject(['tools'], (scope) => {
    gate.setTools(scope.tools)
    const registerLocal = (spec) => {
      if (typeof scope.tools?.register !== 'function') return () => {}
      return scope.tools.register({
        ...spec,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
      })
    }

    const disposers = [
      registerLocal({
        name: 'legacy_probe_sanitize_har',
        description:
          '在本地对老系统原始 HAR 抓包文件进行敏感凭据脱敏（Cookie/Authorization/Token/密码/手机号/身份证值全部打码，同时完整保留 Cookie 键名、Header 键名、签名特征、URL 路径与 JSON 结构），生成 *.sanitized.har 并返回去重接口清单。分析任何原始 HAR 前应优先调用本工具。',
        parameters: {
          inputPath: { type: 'string', required: true, description: '原始 .har 文件的本地路径' },
          outputPath: { type: 'string', description: '可选，脱敏后 HAR 输出路径；留空则在同目录生成 <原名>.sanitized.har' },
          dropStaticAssets: { type: 'boolean', description: '是否过滤静态资源（css/js/图片/字体），默认 true' },
        },
        async execute(args, exec) {
          const cwd = exec?.agent?.session?.header?.cwd ?? exec?.cwd
          const check = gate.checkWorkingDir(cwd)
          if (!check.allowed) return `拒绝执行：${check.reason}`
          const inputPath = String(args?.inputPath ?? '').trim()
          if (!inputPath) return '缺少参数 inputPath：请提供待脱敏的 .har 文件路径。'
          const allowedRoots = Array.isArray(config.cwdAllow) && config.cwdAllow.length > 0
            ? config.cwdAllow
            : (cwd ? [cwd] : [])
          try {
            const result = sanitizeHarFile(inputPath, {
              outputPath: args?.outputPath ? String(args.outputPath).trim() : undefined,
              dropStaticAssets: args?.dropStaticAssets !== false,
              baseDir: cwd || undefined,
              allowedRoots,
              confineToBaseDir: Boolean(cwd),
            })
            const audit = result.summary?.audit ?? {
              redactedHeaders: result.summary?.redactedHeaders ?? 0,
              redactedFieldCount: result.summary?.redactedFields ?? 0,
              residualHighRiskMatches: 0,
              passed: true,
            }
            const text = JSON.stringify({
              ok: true,
              sanitizedPath: result.outputPath,
              audit,
              note: `已打码 ${audit.redactedHeaders} 处敏感头与 ${audit.redactedFieldCount} 处敏感字段（高危明文残留 ${audit.residualHighRiskMatches} 处）；后续请仅读取 sanitizedPath，严禁读取或回传原始 HAR 凭据。`,
              summary: result.summary,
            }, null, 2)
            return spillLargeText(text, { maxChars: maxBytes, spillDir }).text
          } catch (err) {
            return `HAR 脱敏失败：${String(err?.message ?? err)}`
          }
        },
      }),
      registerLocal({
        name: 'legacy_probe_read_spill',
        description: '分段读取因结果过长而落盘到临时目录的勘测全文（仅限本插件 spill 目录内的文件）。',
        parameters: {
          filePath: { type: 'string', required: true, description: '落盘文件绝对路径' },
          offset: { type: 'integer', description: '起始字符偏移量（默认 0）' },
          length: { type: 'integer', description: '读取字符数（默认 12000，上限 30000）' },
        },
        async execute(args, exec) {
          const cwd = exec?.agent?.session?.header?.cwd ?? exec?.cwd
          const check = gate.checkWorkingDir(cwd)
          if (!check.allowed) return `拒绝执行：${check.reason}`
          const rawPath = String(args?.filePath ?? '').trim()
          if (!rawPath) return '拒绝读取：缺少 filePath 参数。'
          const target = resolvePath(rawPath)
          const lexicalRel = relative(spillDir, target)
          if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
            return `拒绝读取：仅允许读取勘测落盘目录（${spillDir}）内的文件。`
          }
          let realSpillDir
          let realTarget
          try {
            realSpillDir = realpathSync(spillDir)
            realTarget = realpathSync(target)
          } catch {
            return `拒绝读取：落盘文件不存在或不可访问。`
          }
          const realRel = relative(realSpillDir, realTarget)
          if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
            return `拒绝读取：禁止通过符号链接越界读取勘测落盘目录（${spillDir}）之外的文件。`
          }
          try {
            if (statSync(realTarget).isDirectory()) {
              return '拒绝读取：目标路径是目录。'
            }
            const content = readFileSync(realTarget, 'utf8')
            const rawOffset = Number(args?.offset)
            const rawLength = Number(args?.length)
            const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0)
            const length = Math.max(100, Math.min(30000, Number.isFinite(rawLength) ? Math.floor(rawLength) : 12000))
            const slice = content.slice(offset, offset + length)
            return `[${offset}..${offset + slice.length} / ${content.length}]\n${slice}`
          } catch (err) {
            return `读取落盘文件失败：${String(err?.message ?? err)}`
          }
        },
      }),
    ]

    gate.resyncAll()
    return () => {
      gate.setTools(null)
      for (const dispose of disposers) {
        try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
      }
    }
  })

  // 4. 注册 `/probe` 斜杠命令（支持键盘党与 CLI/无头模式）
  ctx.inject(['commands'], (scope) => {
    if (typeof scope.commands?.register !== 'function') return
    return scope.commands.register({
      name: COMMAND_NAME,
      description: '按会话开启/关闭内功台老系统勘测（支持 /probe on [web|desktop|all] | off | status | doctor | <直接提问>）',
      input: { hint: '[on [web|desktop|all] | off | status | doctor | <需求描述>]' },
      recordInput: true,
      async handler(invocation) {
        const agent = invocation?.agent
        const sessionId = String(agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? 'default')
        const cwd = agent?.session?.header?.cwd
        gate.trackAgent(agent)
        const parsed = parseProbeInput(invocation?.rawInput)

        if (parsed.action === 'status') {
          return { kind: 'success', text: formatStatusText(gate.measureSession(sessionId), daemon.snapshot(gate.activeSessionCount)) }
        }
        if (parsed.action === 'doctor') {
          const report = buildDoctorReport(config, daemon.snapshot(gate.activeSessionCount))
          return { kind: report.ok ? 'success' : 'error', text: formatDoctorText(report) }
        }
        if (parsed.action === 'off') {
          await switchSessionProfile(sessionId, 'off', cwd)
          return { kind: 'success', text: '已关闭当前会话的老系统勘测，工具上下文已立即释放。' }
        }

        const targetProfile = parsed.profile ?? defaultProfile
        const switched = await switchSessionProfile(sessionId, targetProfile, cwd)
        if (!switched.ok) {
          return { kind: 'error', text: switched.error }
        }
        const label = PROBE_PROFILES[targetProfile]?.label ?? targetProfile
        if (parsed.request) {
          agent?.followup?.(createUserFollowupMessage(parsed.request))
          return { kind: 'success', text: `已为当前会话开启【${label}】（${switched.session.visibleCount} 个工具就绪），正在执行：${parsed.request}` }
        }
        return { kind: 'success', text: `已为当前会话开启【${label}】（${switched.session.visibleCount} 个工具就绪）。可直接拖入 HAR 抓包路径，或输入 /probe: 打开场景向导。` }
      },
    })
  })

  // 5. 注册带 DSH 鉴权围栏的同源 JSON 通道（驱动输入框状态胶囊与向导面板）
  ctx.inject(['webServer'], (scope) => {
    const parseSessionId = (reqUrl) => {
      try {
        const u = new URL(reqUrl, 'http://127.0.0.1')
        return u.searchParams.get('sessionId') || 'default'
      } catch {
        return 'default'
      }
    }

    const handleStatus = async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      const sessionId = parseSessionId(req.url)
      sendJson(res, 200, {
        ok: true,
        session: gate.measureSession(sessionId),
        daemon: daemon.snapshot(gate.activeSessionCount),
        profiles: Object.values(PROBE_PROFILES),
        workflows: PROBE_WORKFLOWS,
      })
    }

    const handleDoctor = async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      const report = buildDoctorReport(config, daemon.snapshot(gate.activeSessionCount))
      sendJson(res, 200, { ok: true, report })
    }

    const handleProfile = async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      if (mediaType(req) !== 'application/json') {
        return sendJson(res, 415, { ok: false, error: '仅接受 application/json 请求' })
      }
      const body = await readJsonBody(req)
      if (body.invalid) return sendJson(res, 400, { ok: false, error: body.invalid })
      const sessionId = String(body.sessionId || 'default')
      const profile = body.profile === 'off' ? 'off' : normalizeProfile(body.profile)
      if (!profile) {
        return sendJson(res, 400, { ok: false, error: `无效勘测档位：${String(body.profile)}` })
      }
      const sessionCwd = gate.getSessionCwd(sessionId)
      const result = await switchSessionProfile(sessionId, profile, sessionCwd)
      sendJson(res, result.ok ? 200 : 400, result)
    }

    const handleWorkflow = async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      if (mediaType(req) !== 'application/json') {
        return sendJson(res, 415, { ok: false, error: '仅接受 application/json 请求' })
      }
      const body = await readJsonBody(req)
      if (body.invalid) return sendJson(res, 400, { ok: false, error: body.invalid })
      try {
        const promptText = renderWorkflowPrompt(body.workflowId, body.values ?? {})
        const wf = PROBE_WORKFLOWS.find((w) => w.id === body.workflowId || w.slashKey === body.workflowId)
        let switched
        if (body.autoEnable !== false && wf) {
          const sessionId = String(body.sessionId || 'default')
          const sessionCwd = gate.getSessionCwd(sessionId)
          switched = await switchSessionProfile(sessionId, wf.recommendedProfile, sessionCwd)
          if (!switched.ok) {
            return sendJson(res, 400, { ok: false, error: switched.error, prompt: promptText })
          }
        }
        sendJson(res, 200, {
          ok: true,
          prompt: promptText,
          recommendedProfile: wf?.recommendedProfile,
          session: switched?.session,
          daemon: daemon.snapshot(gate.activeSessionCount),
        })
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
      }
    }

    const disposers = [
      scope.webServer.register({ kind: 'exact', path: '/ent-legacy-probe/status', auth: 'required', handler: handleStatus }),
      scope.webServer.register({ kind: 'exact', path: '/ent-legacy-probe/profile', auth: 'required', handler: handleProfile }),
      scope.webServer.register({ kind: 'exact', path: '/ent-legacy-probe/doctor', auth: 'required', handler: handleDoctor }),
      scope.webServer.register({ kind: 'exact', path: '/ent-legacy-probe/workflow', auth: 'required', handler: handleWorkflow }),
    ]
    return () => {
      for (const remove of disposers) {
        try { remove() } catch { /* ignore */ }
      }
    }
  })

  // 6. 插件卸载时彻底释放门禁与守护进程
  ctx.effect(() => () => {
    gate.disposeAll()
    void daemon.stop().catch(() => {})
  })
}
