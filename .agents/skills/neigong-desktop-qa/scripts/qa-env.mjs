#!/usr/bin/env node
/**
 * Zero-pollution isolated sandbox manager for Agent-driven DSH-Neigong Desktop GUI QA.
 *
 * Strictly manages environment lifecycle (ephemeral PostgreSQL + Go dsh-neigong server +
 * mock ERP upstream + isolated native Electron DSH-Neigong window + persona switching).
 * Contains ZERO hardcoded UI click logic — all GUI testing is driven by an AI Agent reading
 * `docs/testing/agent-desktop-qa.md` and operating the window via cua-driver / computer-use.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const PLATFORM_SERVER_DIR = path.join(REPO_ROOT, 'platform/server')
const AGENT_ROOT = path.join(REPO_ROOT, 'agent')
const DESKTOP_APP_ROOT = path.join(AGENT_ROOT, 'apps/desktop')
const CURRENT_LINK = path.join(os.tmpdir(), 'neigong-desktop-qa-current')
const QA_PASSWORD = 'NeigongQA-2026!'

function resolveBin(candidates) {
  for (const c of candidates) {
    if (c.includes('/') && existsSync(c)) return c
  }
  return candidates[candidates.length - 1]
}

const GO_BIN = resolveBin(['/usr/local/go/bin/go', '/opt/homebrew/bin/go', 'go'])
const INITDB_BIN = resolveBin(['/opt/homebrew/bin/initdb', '/usr/local/bin/initdb', 'initdb'])
const PG_CTL_BIN = resolveBin(['/opt/homebrew/bin/pg_ctl', '/usr/local/bin/pg_ctl', 'pg_ctl'])
const CUA_BIN = resolveBin([path.join(os.homedir(), '.local/bin/cua-driver'), '/usr/local/bin/cua-driver', 'cua-driver'])

function probeFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to probe free TCP port')))
        return
      }
      srv.close(() => resolve(addr.port))
    })
  })
}

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (!tok.startsWith('--')) continue
    const key = tok.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i++
    } else {
      flags[key] = 'true'
    }
  }
  return flags
}

function statSnapshot(targetPath) {
  if (!existsSync(targetPath)) return { exists: false }
  const st = statSync(targetPath)
  const entries = st.isDirectory() ? readdirSync(targetPath).sort() : []
  return { exists: true, mtimeMs: st.mtimeMs, entries }
}

function captureHostSafety() {
  return {
    dsh: statSnapshot(path.join(os.homedir(), '.dsh')),
    dshNeigong: statSnapshot(path.join(os.homedir(), '.dsh-neigong')),
  }
}

function checkHostSafety(before) {
  const after = captureHostSafety()
  const okDsh = JSON.stringify(before.dsh) === JSON.stringify(after.dsh)
  const okNeigong = JSON.stringify(before.dshNeigong) === JSON.stringify(after.dshNeigong)
  return { untouched: okDsh && okNeigong, dshUntouched: okDsh, dshNeigongUntouched: okNeigong }
}

function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killPidTree(pid) {
  if (!pidAlive(pid)) return
  try {
    // Kill process group if detached, then direct PID as fallback
    try { process.kill(-pid, 'SIGTERM') } catch {}
    try { process.kill(pid, 'SIGTERM') } catch {}
  } catch {}
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && pidAlive(pid)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  }
  if (pidAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL') } catch {}
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function currentRunDir(explicitDir) {
  if (explicitDir) return path.resolve(explicitDir)
  if (existsSync(CURRENT_LINK)) {
    const raw = lstatSync(CURRENT_LINK).isSymbolicLink() ? readlinkSync(CURRENT_LINK) : CURRENT_LINK
    return path.resolve(raw)
  }
  throw new Error('No active QA sandbox found. Run `node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs up` first.')
}

function loadState(runDir) {
  const statePath = path.join(runDir, 'state.json')
  if (!existsSync(statePath)) throw new Error(`Missing sandbox state file: ${statePath}`)
  return JSON.parse(readFileSync(statePath, 'utf8'))
}

function saveState(runDir, state) {
  writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(state, null, 2) + '\n', 'utf8')
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl
    this.cookie = ''
  }

  async json(method, reqPath, body) {
    const headers = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (this.cookie) headers['Cookie'] = this.cookie
    const init = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    const res = await fetch(`${this.baseUrl}${reqPath}`, init)
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []
    if (setCookies.length > 0) {
      const jar = new Map()
      for (const pair of this.cookie.split(/;\s*/).filter(Boolean)) {
        const eq = pair.indexOf('=')
        if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1))
      }
      for (const sc of setCookies) {
        const first = sc.split(';', 1)[0]?.trim()
        if (!first) continue
        const eq = first.indexOf('=')
        if (eq > 0) jar.set(first.slice(0, eq), first.slice(eq + 1))
      }
      this.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch {}
    return { status: res.status, data, text }
  }
}

function buildMockErpOpenApi(erpUrl) {
  return `openapi: 3.0.3
info:
  title: QA 传统 ERP 库存采购系统
  version: "1.0.0"
servers:
  - url: ${erpUrl}
paths:
  /erp/low-stock:
    get:
      operationId: erp_low_stock
      summary: 查询低于安全库存的物料明细与汇总
      responses:
        "200":
          description: ok
  /erp/pr-draft:
    post:
      operationId: erp_pr_draft
      summary: 起草采购补货请购单（写操作，需人工确认）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                sku:
                  type: string
                qty:
                  type: integer
                supplier:
                  type: string
      responses:
        "200":
          description: ok
`
}

function startMockErpDetached(runDir, port) {
  const scriptPath = path.join(runDir, 'mock-erp.mjs')
  const logPath = path.join(runDir, 'logs', 'mock-erp.log')
  const code = `
import http from 'node:http'
const drafts = []
const items = [
  { sku: 'MTR-204', name: '伺服电机 M204', stock: 12, safety_stock: 40, avg_price: 1820, supplier: '华东精密电机', status: '缺料预警' },
  { sku: 'BRG-6205', name: '精密轴承 SKF-6205', stock: 38, safety_stock: 80, avg_price: 215, supplier: '苏州精工轴承', status: '缺料预警' },
  { sku: 'SNS-100', name: '温控传感模块 PT100', stock: 26, safety_stock: 50, avg_price: 340, supplier: '杭州传感科技', status: '待补货' },
]
const srv = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'GET' && req.url?.startsWith('/erp/low-stock')) {
    res.writeHead(200)
    res.end(JSON.stringify({
      low_stock_count: items.length,
      in_transit_po: 18,
      monthly_spend_wan: 286,
      pending_pr: drafts.length + 3,
      items,
      drafts,
    }))
    return
  }
  if (req.method === 'POST' && req.url?.startsWith('/erp/pr-draft')) {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch {}
      const pr = { id: 'PR-QA-' + (100 + drafts.length + 1), ...body, created_at: new Date().toISOString() }
      drafts.push(pr)
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true, pr }))
    })
    return
  }
  res.writeHead(404)
  res.end(JSON.stringify({ error: 'not found' }))
})
srv.listen(${port}, '127.0.0.1', () => console.log('mock-erp ready on 127.0.0.1:${port}'))
`
  writeFileSync(scriptPath, code, 'utf8')
  const outFd = openSync(logPath, 'a')
  const child = spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
  })
  child.unref()
  return child.pid
}

function resolveDesktopTargetDir() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
  return `${platform}-${arch}`
}

function resolveElectronBinary() {
  const req = createRequire(path.join(DESKTOP_APP_ROOT, 'package.json'))
  const bin = req('electron')
  if (typeof bin !== 'string' || !existsSync(bin)) {
    throw new Error(`Electron binary not found in ${DESKTOP_APP_ROOT}. Run pnpm --dir agent install first.`)
  }
  return bin
}

function discoverWindowForPid(pid) {
  if (!existsSync(CUA_BIN)) return null
  try {
    const raw = execFileSync(CUA_BIN, ['list_windows', JSON.stringify({ pid })], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    const parsed = JSON.parse(raw)
    const windows = parsed.windows || parsed.result?.windows || []
    if (!Array.isArray(windows) || windows.length === 0) return null
    const best = windows.find(w => (w.bounds?.width ?? w.width ?? 0) >= 600) || windows[0]
    return {
      windowId: best.window_id ?? best.id ?? null,
      title: best.title ?? '',
      bounds: best.bounds ?? null,
    }
  } catch {
    return null
  }
}

async function launchDesktopForPersona(state, persona) {
  const { runDir, serverUrl, tokens } = state
  const safePersona = persona || 'none'
  const personaHome = path.join(runDir, `home-${safePersona}`)
  const personaUserData = path.join(runDir, `user-data-${safePersona}`)
  mkdirSync(personaHome, { recursive: true })
  mkdirSync(personaUserData, { recursive: true })

  // Ensure built desktop artifacts exist
  const mainJs = path.join(DESKTOP_APP_ROOT, 'lib/main.js')
  const hostJs = path.join(AGENT_ROOT, 'apps/desktop-host/lib/index.js')
  if (!existsSync(mainJs) || !existsSync(hostJs)) {
    throw new Error(`Missing built desktop artifacts (${mainJs} or ${hostJs}). Run \`pnpm --dir agent run build:artifacts && pnpm --dir agent run build:desktop\` first.`)
  }

  const targetName = resolveDesktopTargetDir()
  const primaryRuntimeDir = path.join(DESKTOP_APP_ROOT, '.desktop-build/targets', targetName, 'runtime/primary-runtime')
  if (!existsSync(primaryRuntimeDir)) {
    throw new Error(`Missing primary runtime at ${primaryRuntimeDir}. Run \`pnpm --dir agent --filter @deepseek-ai/dsh-desktop run prepare:primary-runtime\` first.`)
  }

  const mainPort = await probeFreePort()
  const rendererPort = await probeFreePort()
  const hostPort = await probeFreePort()

  const env = {
    ...process.env,
    DSH_HOME: personaHome,
    DSH_NEIGONG_HOME: personaHome,
    NPM_CONFIG_USERCONFIG: path.join(personaHome, '.npmrc'),
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: primaryRuntimeDir,
    DSH_DESKTOP_HOST_INSPECT_PORT: String(hostPort),
    DSH_DESKTOP_OPEN_DEVTOOLS: '0',
    DSH_TELEMETRY_DISABLED: '1',
    ELECTRON_ENABLE_LOGGING: '1',
  }
  delete env.ENT_SERVER_URL
  delete env.ENT_DEMO_AUTO_LOGIN
  delete env.DSH_DESKTOP_DEV_APP

  if (safePersona !== 'none') {
    const token = tokens?.[safePersona]
    if (!token) throw new Error(`Unknown persona "${safePersona}". Expected one of: none, ${Object.keys(tokens || {}).join(', ')}`)
    const entDir = path.join(personaHome, 'dsh-ent')
    mkdirSync(entDir, { recursive: true })
    writeFileSync(path.join(entDir, 'token'), token, { mode: 0o600 })
    writeFileSync(path.join(entDir, 'server.json'), JSON.stringify({ base: serverUrl }) + '\n', { mode: 0o600 })
    env.ENT_SERVER_URL = serverUrl
  }

  const electronBin = resolveElectronBinary()
  const logPath = path.join(runDir, 'logs', `desktop-${safePersona}.log`)
  const outFd = openSync(logPath, 'a')

  const child = spawn(
    electronBin,
    [
      '--force-renderer-accessibility',
      `--inspect=127.0.0.1:${mainPort}`,
      `--remote-debugging-port=${rendererPort}`,
      `--user-data-dir=${personaUserData}`,
      DESKTOP_APP_ROOT,
    ],
    {
      cwd: DESKTOP_APP_ROOT,
      env,
      detached: true,
      stdio: ['ignore', outFd, outFd],
    },
  )
  child.unref()

  // Wait up to 25s for the Electron window to appear via cua-driver (or CDP port)
  let winInfo = null
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (!pidAlive(child.pid)) {
      const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-1500) : ''
      throw new Error(`Desktop Electron process exited early (pid=${child.pid}). Log:\n${tail}`)
    }
    winInfo = discoverWindowForPid(child.pid)
    if (winInfo && winInfo.windowId) break
    await new Promise(r => setTimeout(r, 600))
  }

  return {
    desktopPid: child.pid,
    persona: safePersona,
    windowId: winInfo?.windowId ?? null,
    windowTitle: winInfo?.title ?? '',
    rendererDebugPort: rendererPort,
    desktopLog: logPath,
  }
}

async function seedSandboxServer(serverUrl, erpUrl) {
  const admin = new CookieClient(serverUrl)
  const login = await admin.json('POST', '/api/auth/login', { username: 'admin', password: QA_PASSWORD })
  if (login.status !== 200) throw new Error(`Admin login failed: ${login.status} ${login.text}`)

  const deptFin = await admin.json('POST', '/api/admin/org/departments', { name: '财务共享中心' })
  if (deptFin.status !== 201) throw new Error(`Create dept 财务共享中心 failed: ${deptFin.status} ${deptFin.text}`)
  const finId = Number(deptFin.data.id)

  const deptRnd = await admin.json('POST', '/api/admin/org/departments', { name: '研发平台部' })
  if (deptRnd.status !== 201) throw new Error(`Create dept 研发平台部 failed: ${deptRnd.status} ${deptRnd.text}`)
  const rndId = Number(deptRnd.data.id)

  const normRole = await admin.json('POST', '/api/admin/roles', {
    code: 'qa-employee',
    name: 'QA 普通员工',
    permissions: ['portal.view', 'llm.use', 'registry.use'],
  })
  if (normRole.status !== 201) throw new Error(`Create role failed: ${normRole.status} ${normRole.text}`)
  const normRoleId = Number(normRole.data.id)

  const createAccount = async (username, displayName, deptId, canReview) => {
    const u = await admin.json('POST', '/api/admin/users', {
      username,
      password: QA_PASSWORD,
      display_name: displayName,
      department_id: deptId,
      monthly_token_limit: null,
    })
    if (u.status !== 201) throw new Error(`Create user ${username} failed: ${u.status} ${u.text}`)
    const userId = Number(u.data.id)

    const rr = await admin.json('PUT', `/api/admin/users/${userId}/roles`, { role_ids: [normRoleId] })
    if (rr.status !== 200) throw new Error(`Assign role for ${username} failed: ${rr.status} ${rr.text}`)

    const ap = await admin.json('PUT', `/api/admin/org/users/${userId}/appointments`, {
      appointments: [{ department_id: deptId, is_primary: true, can_review: canReview }],
    })
    if (ap.status !== 200) throw new Error(`Set appointment for ${username} failed: ${ap.status} ${ap.text}`)

    const tok = await admin.json('POST', '/api/admin/tokens', {
      user_id: userId,
      name: `${username}-qa-desktop`,
      scopes: ['models', 'registry:read', 'hub', 'connections', 'agent'],
      client_kind: 'dsh',
    })
    if (tok.status !== 201 || !tok.data?.token) {
      throw new Error(`Issue token for ${username} failed: ${tok.status} ${tok.text}`)
    }
    return { id: userId, username, displayName, password: QA_PASSWORD, token: String(tok.data.token) }
  }

  const deptLead = await createAccount('dept_lead', '王审核', finId, true)
  const empAlice = await createAccount('emp_alice', '小张', finId, false)
  const empBob = await createAccount('emp_bob', '李研发', finId, false)

  // Also issue an admin desktop token
  const meAdmin = await admin.json('GET', '/api/me')
  const adminUserId = Number(meAdmin.data?.user?.id || meAdmin.data?.id || 1)
  const adminTok = await admin.json('POST', '/api/admin/tokens', {
    user_id: adminUserId,
    name: 'admin-qa-desktop',
    scopes: ['models', 'registry:read', 'registry:publish', 'hub', 'connections', 'agent'],
    client_kind: 'dsh',
  })

  // Configure controllable feature policies: whitelist + 1-level delegation to dept_lead on 财务共享中心
  for (const feat of ['creative.use', 'registry.publish']) {
    const p = await admin.json('PUT', `/api/admin/features/${feat}/policy`, { default_mode: 'whitelist' })
    if (p.status !== 200) throw new Error(`Set policy ${feat} failed: ${p.status} ${p.text}`)
  }

  const deleg = await admin.json('POST', '/api/admin/scoped-admins', {
    user_id: deptLead.id,
    scope_type: 'department',
    scope_id: finId,
    include_descendants: true,
    delegated_features: ['creative.use', 'registry.publish'],
    can_approve_requests: true,
  })
  if (deleg.status !== 201 && deleg.status !== 200) {
    throw new Error(`Create scoped delegation failed: ${deleg.status} ${deleg.text}`)
  }

  // Pre-grant creative.use to emp_bob so the team permission matrix shows both granted & ungranted members
  const bobGrant = await admin.json('POST', '/api/admin/features/grants', {
    feature: 'creative.use',
    target_type: 'user',
    target_id: empBob.id,
    effect: 'allow',
    reason: 'QA 预授权成员',
  })
  if (bobGrant.status !== 201 && bobGrant.status !== 200) {
    throw new Error(`Create emp_bob grant failed: ${bobGrant.status} ${bobGrant.text}`)
  }

  // Seed mock ERP connection & published micro-app via /api/hub so Workbench & Enterprise Apps have live clickable data
  const connRes = await admin.json('POST', '/api/hub', {
    kind: 'connection',
    slug: 'erp-qa',
    title: 'QA 传统 ERP 库存系统',
    description: '本地沙箱模拟传统 ERP（只读查库存 + 写前确认请购）',
    spec: {
      type: 'openapi',
      url: erpUrl,
      openapi: buildMockErpOpenApi(erpUrl),
    },
  })
  if (connRes.status >= 400) {
    console.error(`[qa-env] Warning: seed connection returned ${connRes.status}: ${connRes.text}`)
  }

  const appSpec = {
    schema_version: 1,
    slug: 'erp-stock-workbench',
    title: '采购库存与补货工作台',
    description: '直连 QA 传统 ERP 库存接口，支持表内检索、行详情抽屉与写前人工确认起草请购单。',
    category: '采购与供应链',
    icon: 'package',
    connections: ['erp-qa'],
    starter_prompts: [
      '帮我检查当前低于安全库存的物料并列出补货建议',
      '帮我为 MTR-204 起草一份 28 台的采购请购单（需人工确认）',
    ],
    workbench: {
      panes: [
        {
          id: 'home',
          title: '库存预警看板',
          widgets: [
            {
              type: 'kpi',
              title: '核心指标',
              tool: 'mcp__dsh__erp_qa_erp_low_stock',
              items: [
                { label: '缺料物料', path: 'low_stock_count', unit: '项' },
                { label: '在途采购单', path: 'in_transit_po', unit: '单' },
                { label: '本月采购额', path: 'monthly_spend_wan', unit: '万' },
                { label: '待处理请购', path: 'pending_pr', unit: '笔' },
              ],
            },
            {
              type: 'table',
              title: '低于安全库存物料表',
              tool: 'mcp__dsh__erp_qa_erp_low_stock',
              items_path: 'items',
              searchable: true,
              columns: [
                { key: 'sku', label: '编码' },
                { key: 'name', label: '物料名称' },
                { key: 'stock', label: '当前库存' },
                { key: 'safety_stock', label: '安全库存' },
                { key: 'avg_price', label: '历史均价(¥)' },
                { key: 'supplier', label: '主供应商' },
                { key: 'status', label: '状态' },
              ],
            },
          ],
        },
      ],
    },
  }

  // Publish micro-app via /api/hub (best-effort)
  const hubCreate = await admin.json('POST', '/api/hub', {
    kind: 'app',
    slug: 'erp-stock-workbench',
    title: '采购库存与补货工作台',
    description: appSpec.description,
    spec: appSpec,
  })
  if (hubCreate.status >= 400) {
    console.error(`[qa-env] Warning: seed micro-app returned ${hubCreate.status}: ${hubCreate.text}`)
  }

  return {
    departments: { 财务共享中心: finId, 研发平台部: rndId },
    users: {
      admin: { id: adminUserId, username: 'admin', displayName: '管理员', password: QA_PASSWORD },
      dept_lead: { id: deptLead.id, username: deptLead.username, displayName: deptLead.displayName, password: QA_PASSWORD },
      emp_alice: { id: empAlice.id, username: empAlice.username, displayName: empAlice.displayName, password: QA_PASSWORD },
      emp_bob: { id: empBob.id, username: empBob.username, displayName: empBob.displayName, password: QA_PASSWORD },
    },
    tokens: {
      admin: String(adminTok.data?.token || ''),
      dept_lead: deptLead.token,
      emp_alice: empAlice.token,
      emp_bob: empBob.token,
    },
  }
}

async function cmdUp(flags) {
  const persona = flags.persona || 'none'
  const externalServer = flags.server || ''
  const runDir = flags['run-dir']
    ? path.resolve(flags['run-dir'])
    : path.join(os.tmpdir(), `neigong-desktop-qa-${Date.now()}`)

  mkdirSync(path.join(runDir, 'shots'), { recursive: true })
  mkdirSync(path.join(runDir, 'logs'), { recursive: true })

  const hostSafetyBefore = captureHostSafety()
  const state = {
    runDir,
    shotsDir: path.join(runDir, 'shots'),
    hostSafetyBefore,
    managedBackend: !externalServer,
    serverUrl: externalServer,
    pgData: null,
    serverPid: null,
    erpPid: null,
    desktopPid: null,
    persona,
    windowId: null,
    departments: {},
    users: {},
    tokens: {},
  }

  try {
    if (!externalServer) {
    // 1. Ephemeral PostgreSQL
    const pgPort = await probeFreePort()
    const pgData = path.join(runDir, 'pgdata')
    const pgSock = path.join(runDir, 'pgsock')
    const pgLog = path.join(runDir, 'logs', 'pg.log')
    mkdirSync(pgSock, { recursive: true })
    execFileSync(INITDB_BIN, ['-D', pgData, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
      stdio: 'pipe',
    })
    execFileSync(PG_CTL_BIN, ['-D', pgData, '-l', pgLog, '-o', `-p ${pgPort} -k ${pgSock} -h 127.0.0.1`, 'start'], {
      stdio: 'pipe',
    })
    state.pgData = pgData
    const pgDsn = `postgres://postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`

    // 2. Mock ERP upstream
    const erpPort = await probeFreePort()
    const erpUrl = `http://127.0.0.1:${erpPort}`
    state.erpPid = startMockErpDetached(runDir, erpPort)

    // 3. Build & start dsh-neigong server
    const srvPort = await probeFreePort()
    const serverUrl = `http://127.0.0.1:${srvPort}`
    const binaryPath = path.join(runDir, 'dsh-neigong')
    execFileSync(GO_BIN, ['build', '-o', binaryPath, './cmd/dsh-neigong'], {
      cwd: PLATFORM_SERVER_DIR,
      env: { ...process.env, CGO_ENABLED: '0', PATH: `/usr/local/go/bin:/opt/homebrew/bin:${process.env.PATH ?? ''}` },
      stdio: 'pipe',
    })
    const srvLogPath = path.join(runDir, 'logs', 'server.log')
    const srvFd = openSync(srvLogPath, 'a')
    const srvChild = spawn(binaryPath, [], {
      cwd: PLATFORM_SERVER_DIR,
      detached: true,
      env: {
        ...process.env,
        DSH_NEIGONG_ADDR: `127.0.0.1:${srvPort}`,
        DSH_NEIGONG_PUBLIC_URL: serverUrl,
        DSH_NEIGONG_DSN: pgDsn,
        DSH_NEIGONG_DATA_DIR: path.join(runDir, 'server-data'),
        DSH_NEIGONG_SECRET_KEY: randomBytes(32).toString('base64'),
        DSH_NEIGONG_BOOTSTRAP_ADMIN: 'admin',
        DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD: QA_PASSWORD,
        DSH_NEIGONG_COOKIE_SECURE: 'false',
      },
      stdio: ['ignore', srvFd, srvFd],
    })
    srvChild.unref()
    state.serverPid = srvChild.pid
    state.serverUrl = serverUrl

    const deadline = Date.now() + 20_000
    let ready = false
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${serverUrl}/api/auth/methods`)
        if (r.ok) { ready = true; break }
      } catch {}
      await new Promise(r => setTimeout(r, 150))
    }
    if (!ready) throw new Error(`dsh-neigong server did not become ready. See ${srvLogPath}`)

    // 4. Seed enterprise org, users, feature permissions & mock ERP app
    const seeded = await seedSandboxServer(serverUrl, erpUrl)
    state.departments = seeded.departments
    state.users = seeded.users
    state.tokens = seeded.tokens
  }

  const desk = await launchDesktopForPersona(state, persona)
  Object.assign(state, desk)
  saveState(runDir, state)

  try { if (existsSync(CURRENT_LINK) || lstatSync(CURRENT_LINK)) unlinkSync(CURRENT_LINK) } catch {}
  symlinkSync(runDir, CURRENT_LINK)

  console.log(JSON.stringify({
    ok: true,
    runDir: state.runDir,
    shotsDir: state.shotsDir,
    serverUrl: state.serverUrl,
    persona: state.persona,
    desktopPid: state.desktopPid,
    windowId: state.windowId,
    windowTitle: state.windowTitle,
    accounts: state.users,
  }, null, 2))
  } catch (err) {
    if (state.desktopPid) killPidTree(state.desktopPid)
    if (state.serverPid) killPidTree(state.serverPid)
    if (state.erpPid) killPidTree(state.erpPid)
    if (state.pgData && existsSync(state.pgData)) {
      try { execFileSync(PG_CTL_BIN, ['-D', state.pgData, '-m', 'immediate', 'stop'], { stdio: 'ignore' }) } catch {}
    }
    throw err
  }
}

async function cmdSwitch(flags) {
  const persona = flags.persona
  if (!persona) throw new Error('Usage: qa-env.mjs switch --persona <none|emp_alice|dept_lead|emp_bob|admin>')
  const runDir = currentRunDir(flags['run-dir'])
  const state = loadState(runDir)
  if (state.desktopPid) killPidTree(state.desktopPid)
  const desk = await launchDesktopForPersona(state, persona)
  Object.assign(state, desk)
  saveState(runDir, state)
  console.log(JSON.stringify({
    ok: true,
    persona: state.persona,
    desktopPid: state.desktopPid,
    windowId: state.windowId,
    windowTitle: state.windowTitle,
    serverUrl: state.serverUrl,
  }, null, 2))
}

async function cmdTransferUser(flags) {
  const username = flags.username || 'emp_alice'
  const deptName = flags.dept || '研发平台部'
  const runDir = currentRunDir(flags['run-dir'])
  const state = loadState(runDir)
  const user = state.users?.[username]
  const deptId = state.departments?.[deptName]
  if (!user) throw new Error(`Unknown QA user: ${username}`)
  if (!deptId) throw new Error(`Unknown QA dept: ${deptName}`)

  const admin = new CookieClient(state.serverUrl)
  const login = await admin.json('POST', '/api/auth/login', { username: 'admin', password: QA_PASSWORD })
  if (login.status !== 200) throw new Error(`Admin login failed: ${login.status}`)

  const res = await admin.json('PUT', `/api/admin/org/users/${user.id}/appointments`, {
    appointments: [{ department_id: deptId, is_primary: true, can_review: false }],
  })
  if (res.status !== 200) throw new Error(`Transfer user failed: ${res.status} ${res.text}`)
  console.log(JSON.stringify({ ok: true, username, transferredTo: deptName, departmentId: deptId }))
}

async function cmdPushRelease(flags) {
  const version = flags.version || '9.9.0'
  const runDir = currentRunDir(flags['run-dir'])
  const state = loadState(runDir)
  const target = resolveDesktopTargetDir()

  const admin = new CookieClient(state.serverUrl)
  const login = await admin.json('POST', '/api/auth/login', { username: 'admin', password: QA_PASSWORD })
  if (login.status !== 200) throw new Error(`Admin login failed: ${login.status}`)

  // Build a minimal valid zip artifact to push via admin import API
  const payload = Buffer.from(`PK\x05\x06${'\0'.repeat(18)}DSH-Neigong-QA-${version}`)
  const sha512 = createHash('sha512').update(payload).digest('base64')
  const fileName = target.startsWith('win')
    ? `dsh-neigong-${version}-win-x64-setup.exe`
    : `dsh-neigong-${version}-${target.replace('mac-', '')}-mac.zip`

  const qs = new URLSearchParams({
    target,
    version,
    file: fileName,
    sha512,
    recommend: '1',
  })
  const imp = await fetch(`${state.serverUrl}/api/admin/agent-releases/import?${qs.toString()}`, {
    method: 'POST',
    headers: {
      Cookie: admin.cookie,
      'Content-Type': 'application/octet-stream',
    },
    body: payload,
  })
  const impText = await imp.text()
  if (!imp.ok) throw new Error(`Import release failed: ${imp.status} ${impText}`)

  const pushRes = await admin.json('PUT', '/api/admin/agent-releases/push', {
    enabled: true,
    push_mode: 'notify',
    push_note: `QA 验证版本 ${version}：请点击下载更新`,
  })
  if (pushRes.status !== 200) throw new Error(`Set push policy failed: ${pushRes.status} ${pushRes.text}`)
  console.log(JSON.stringify({ ok: true, target, version, fileName, pushMode: 'notify' }))
}

async function cmdStatus(flags) {
  const runDir = currentRunDir(flags['run-dir'])
  const state = loadState(runDir)
  console.log(JSON.stringify({
    runDir: state.runDir,
    shotsDir: state.shotsDir,
    serverUrl: state.serverUrl,
    persona: state.persona,
    desktopPid: state.desktopPid,
    desktopAlive: pidAlive(state.desktopPid),
    serverPid: state.serverPid,
    serverAlive: pidAlive(state.serverPid),
    window: state.desktopPid ? discoverWindowForPid(state.desktopPid) : null,
  }, null, 2))
}

async function cmdDown(flags) {
  let runDir
  try {
    runDir = currentRunDir(flags['run-dir'])
  } catch {
    console.log(JSON.stringify({ ok: true, note: 'No active sandbox to stop.' }))
    return
  }
  const state = loadState(runDir)
  if (state.desktopPid) killPidTree(state.desktopPid)
  if (state.serverPid) killPidTree(state.serverPid)
  if (state.erpPid) killPidTree(state.erpPid)
  if (state.pgData && existsSync(state.pgData)) {
    try {
      execFileSync(PG_CTL_BIN, ['-D', state.pgData, '-m', 'immediate', 'stop'], { stdio: 'ignore' })
    } catch {}
  }
  try { unlinkSync(CURRENT_LINK) } catch {}
  const safety = checkHostSafety(state.hostSafetyBefore)
  if (flags.purge === 'true') {
    rmSync(runDir, { recursive: true, force: true })
  }
  console.log(JSON.stringify({
    ok: true,
    stopped: true,
    runDir,
    shotsPreserved: flags.purge !== 'true',
    hostSafety: safety,
  }, null, 2))
}

const [cmd, ...rest] = process.argv.slice(2)
const flags = parseFlags(rest)

try {
  switch (cmd) {
    case 'up': await cmdUp(flags); break
    case 'switch': await cmdSwitch(flags); break
    case 'transfer-user': await cmdTransferUser(flags); break
    case 'push-release': await cmdPushRelease(flags); break
    case 'status': await cmdStatus(flags); break
    case 'down': await cmdDown(flags); break
    default:
      console.error('Usage: qa-env.mjs <up|switch|transfer-user|push-release|status|down> [options]')
      process.exit(1)
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
