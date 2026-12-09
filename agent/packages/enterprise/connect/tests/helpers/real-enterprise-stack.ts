import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const GO_SERVER_DIR = path.join(REPO_ROOT, 'platform/server')

function resolveBin(candidates: string[]): string {
  for (const c of candidates) {
    if (c.includes('/') && existsSync(c)) return c
  }
  return candidates[candidates.length - 1] ?? 'go'
}

const GO_BIN = resolveBin(['/usr/local/go/bin/go', '/opt/homebrew/bin/go', 'go'])
const INITDB_BIN = resolveBin(['/opt/homebrew/bin/initdb', '/usr/local/bin/initdb', 'initdb'])
const PG_CTL_BIN = resolveBin(['/opt/homebrew/bin/pg_ctl', '/usr/local/bin/pg_ctl', 'pg_ctl'])

function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to probe free port')))
        return
      }
      srv.close(() => resolve(addr.port))
    })
  })
}

export interface LegacyUpstreamState {
  injectFault: boolean
  summaryCalls: number
  listCalls: number
  contractCalls: number
  approveCalls: number
  lastSeenToken?: string
}

export function startLegacySystemsServer() {
  const state: LegacyUpstreamState = {
    injectFault: false,
    summaryCalls: 0,
    listCalls: 0,
    contractCalls: 0,
    approveCalls: 0,
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    const token = req.headers['x-e9-token']
    if (typeof token === 'string') state.lastSeenToken = token

    res.setHeader('Content-Type', 'application/json')

    // Simulated approval endpoint — MUST NEVER be hit during scout, qa-reviewer, replay, validate, or preview!
    if (req.method === 'POST' && /^\/e9\/api\/v1\/expenses\/[^/]+\/approve$/.test(u.pathname)) {
      state.approveCalls++
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true, id: u.pathname.split('/')[5], approved: true }))
      return
    }

    if (token !== 'e9-live-secret-2026') {
      res.writeHead(401)
      res.end(JSON.stringify({ error: 'unauthorized: invalid X-E9-Token' }))
      return
    }

    if (state.injectFault) {
      res.writeHead(500)
      res.end(JSON.stringify({ error: 'upstream temporary maintenance 500' }))
      return
    }

    const dept = u.searchParams.get('deptCode') || ''

    if (req.method === 'GET' && u.pathname === '/e9/api/v1/expenses/summary') {
      state.summaryCalls++
      if (dept !== 'FIN') {
        res.writeHead(200)
        res.end(JSON.stringify({ pending_count: 1, total_amount_cny: 500, urgent_count: 0, internal_secret_field: 'SECRET_DO_NOT_LEAK' }))
        return
      }
      res.writeHead(200)
      res.end(JSON.stringify({
        dept: 'FIN',
        pending_count: 14,
        total_amount_cny: 48250,
        urgent_count: 2,
        internal_secret_field: 'SECRET_DO_NOT_LEAK',
      }))
      return
    }

    if (req.method === 'GET' && u.pathname === '/e9/api/v1/expenses/list') {
      state.listCalls++
      if (dept !== 'FIN') {
        res.writeHead(200)
        res.end(JSON.stringify({
          items: [{ id: 'BX-MKT-1', applicant: '营销测试', amount: 500, status: '待审批', internal_secret_field: 'SECRET_DO_NOT_LEAK' }],
        }))
        return
      }
      res.writeHead(200)
      res.end(JSON.stringify({
        items: [
          { id: 'BX-2026-018', applicant: '张敏', title: '苏州供应商巡检差旅', amount: 4820, status: '待审批', internal_secret_field: 'SECRET_DO_NOT_LEAK' },
          { id: 'BX-2026-019', applicant: '赵磊', title: '展厅设备采购首付款', amount: 12900, status: '高额预警', internal_secret_field: 'SECRET_DO_NOT_LEAK' },
          { id: 'BX-2026-020', applicant: '陈晓', title: '样品快递月结对账', amount: 960, status: '待审批', internal_secret_field: 'SECRET_DO_NOT_LEAK' },
        ],
      }))
      return
    }

    if (req.method === 'GET' && u.pathname === '/k3/api/v1/contracts/list') {
      state.contractCalls++
      res.writeHead(200)
      res.end(JSON.stringify({
        contracts: [
          { code: 'CG-2026-101', vendor: '华东精密仪器', amount: 120000, status: '履约中', internal_secret_field: 'SECRET_DO_NOT_LEAK' },
          { code: 'CG-2026-102', vendor: '苏州云智物流', amount: 45000, status: '待验收', internal_secret_field: 'SECRET_DO_NOT_LEAK' },
        ],
      }))
      return
    }

    res.writeHead(404)
    res.end(JSON.stringify({ error: `unknown route ${req.method} ${u.pathname}` }))
  })

  return new Promise<{
    baseUrl: string
    state: LegacyUpstreamState
    close: () => Promise<void>
  }>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => new Promise<void>(done => { server.close(() => done()) }),
      })
    })
  })
}

class CookieHttpClient {
  private cookieHeader = ''

  constructor(private readonly baseUrl: string) {}

  async json(method: string, reqPath: string, body?: unknown, bearerToken?: string) {
    const headers: Record<string, string> = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (this.cookieHeader && !bearerToken) headers['Cookie'] = this.cookieHeader
    if (bearerToken) headers['Authorization'] = `Bearer ${bearerToken}`

    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    const res = await fetch(`${this.baseUrl}${reqPath}`, init)

    const setCookies = typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie() as string[]
      : res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []
    if (setCookies.length > 0 && !bearerToken) {
      const jar = new Map<string, string>()
      for (const pair of this.cookieHeader.split(/;\s*/).filter(Boolean)) {
        const eq = pair.indexOf('=')
        if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1))
      }
      for (const sc of setCookies) {
        const first = sc.split(';', 1)[0]?.trim()
        if (!first) continue
        const eq = first.indexOf('=')
        if (eq > 0) jar.set(first.slice(0, eq), first.slice(eq + 1))
      }
      this.cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    }

    const text = await res.text()
    let data: any
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return { status: res.status, data, text }
  }
}

export interface RealEnterpriseStack {
  serverUrl: string
  pgDsn: string
  legacyUrl: string
  legacyState: LegacyUpstreamState
  deptId: number
  tokens: {
    alice: string
    bob: string
    reviewer: string
    normal: string
  }
  users: {
    aliceId: number
    bobId: number
    reviewerId: number
    normalId: number
  }
  adminPost: (method: string, reqPath: string, body?: unknown) => Promise<{ status: number; data: any; text: string }>
  mcpCall: (token: string, name: string, args: Record<string, unknown>) => Promise<any>
  close: () => Promise<void>
}

export async function startRealEnterpriseStack(): Promise<RealEnterpriseStack> {
  const workDir = mkdtempSync(path.join(tmpdir(), 'dsh-real-stack-'))
  const pgData = path.join(workDir, 'pgdata')
  const pgSock = path.join(workDir, 'pgsock')
  const pgLog = path.join(workDir, 'pg.log')
  const serverData = path.join(workDir, 'server-data')
  const binaryPath = path.join(workDir, 'dsh-neigong-bin')

  let serverProc: ChildProcess | undefined
  let legacy: Awaited<ReturnType<typeof startLegacySystemsServer>> | undefined
  let pgStarted = false

  const cleanup = async () => {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM')
      await Promise.race([
        new Promise<void>(resolve => { serverProc!.once('exit', () => resolve()) }),
        new Promise<void>(resolve => { setTimeout(() => { serverProc?.kill('SIGKILL'); resolve() }, 3000) }),
      ])
    }
    if (pgStarted) {
      try {
        execFileSync(PG_CTL_BIN, ['-D', pgData, '-m', 'immediate', 'stop'], { stdio: 'ignore' })
      } catch {
        // ignore stop failure
      }
    }
    if (legacy) await legacy.close().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }

  try {
    // 1. Start Legacy OA / ERP systems server
    legacy = await startLegacySystemsServer()

    // 2. Start ephemeral PostgreSQL via Homebrew binaries
    const pgPort = await probeFreePort()
    mkdirSync(pgSock, { recursive: true })
    execFileSync(INITDB_BIN, ['-D', pgData, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
      stdio: 'pipe',
    })
    execFileSync(PG_CTL_BIN, [
      '-D', pgData,
      '-l', pgLog,
      '-o', `-p ${pgPort} -k ${pgSock} -h 127.0.0.1`,
      'start',
    ], { stdio: 'pipe' })
    pgStarted = true

    const pgDsn = `postgres://postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`

    // 3. Build real Go dsh-neigong binary & start it
    const srvPort = await probeFreePort()
    const serverUrl = `http://127.0.0.1:${srvPort}`
    execFileSync(GO_BIN, ['build', '-o', binaryPath, './cmd/dsh-neigong'], {
      cwd: GO_SERVER_DIR,
      env: { ...process.env, PATH: `/usr/local/go/bin:/opt/homebrew/bin:${process.env.PATH ?? ''}` },
      stdio: 'pipe',
    })

    const secretKeyB64 = randomBytes(32).toString('base64')
    const serverLogs: string[] = []
    serverProc = spawn(binaryPath, [], {
      cwd: GO_SERVER_DIR,
      env: {
        ...process.env,
        DSH_NEIGONG_ADDR: `127.0.0.1:${srvPort}`,
        DSH_NEIGONG_PUBLIC_URL: serverUrl,
        DSH_NEIGONG_DSN: pgDsn,
        DSH_NEIGONG_DATA_DIR: serverData,
        DSH_NEIGONG_SECRET_KEY: secretKeyB64,
        DSH_NEIGONG_BOOTSTRAP_ADMIN: 'admin',
        DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD: 'TestAdminPass!2026',
        DSH_NEIGONG_COOKIE_SECURE: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    serverProc.stdout?.on('data', chunk => serverLogs.push(String(chunk)))
    serverProc.stderr?.on('data', chunk => serverLogs.push(String(chunk)))

    // Poll until server is listening on /api/auth/methods
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (serverProc.exitCode !== null) {
        throw new Error(`dsh-neigong exited prematurely (${serverProc.exitCode}):\n${serverLogs.join('')}`)
      }
      try {
        const res = await fetch(`${serverUrl}/api/auth/methods`)
        if (res.ok) break
      } catch {
        // retry
      }
      await new Promise(r => setTimeout(r, 150))
    }

    // 4. Seed Department, RBAC Roles, Engineers, Department Reviewer, Normal Employee, and Agent Tokens via Real API
    const adminClient = new CookieHttpClient(serverUrl)
    const login = await adminClient.json('POST', '/api/auth/login', {
      username: 'admin',
      password: 'TestAdminPass!2026',
    })
    if (login.status !== 200) throw new Error(`admin login failed: ${login.status} ${login.text}`)

    const deptRes = await adminClient.json('POST', '/api/admin/org/departments', { name: '财务共享中心' })
    if (deptRes.status !== 201) throw new Error(`create dept failed: ${deptRes.status} ${deptRes.text}`)
    const deptId = Number(deptRes.data.id)

    const engRoleRes = await adminClient.json('POST', '/api/admin/roles', {
      code: 'field-implementer',
      name: 'IT 实施交付工程师',
      permissions: ['portal.view', 'llm.use', 'registry.use', 'connections.manage', 'registry.publish', 'creative.use'],
    })
    if (engRoleRes.status !== 201) throw new Error(`create eng role failed: ${engRoleRes.status} ${engRoleRes.text}`)
    const engRoleId = Number(engRoleRes.data.id)

    const normRoleRes = await adminClient.json('POST', '/api/admin/roles', {
      code: 'normal-biz-emp',
      name: '普通业务员工',
      permissions: ['portal.view', 'llm.use', 'registry.use'],
    })
    if (normRoleRes.status !== 201) throw new Error(`create normal role failed: ${normRoleRes.status} ${normRoleRes.text}`)
    const normRoleId = Number(normRoleRes.data.id)

    const engScopes = ['models', 'registry:read', 'registry:publish', 'hub', 'connections', 'agent']
    const normScopes = ['models', 'registry:read', 'hub', 'connections', 'agent']

    const createUser = async (username: string, displayName: string, roleId: number, canReview: boolean, scopes: string[]) => {
      const uRes = await adminClient.json('POST', '/api/admin/users', {
        username,
        password: 'EmployeePass!2026',
        display_name: displayName,
        department: '财务共享中心',
      })
      if (uRes.status !== 201) throw new Error(`create user ${username} failed: ${uRes.status} ${uRes.text}`)
      const userId = Number(uRes.data.id)

      const rRes = await adminClient.json('PUT', `/api/admin/users/${userId}/roles`, { role_ids: [roleId] })
      if (rRes.status !== 200) throw new Error(`set roles for ${username} failed: ${rRes.status} ${rRes.text}`)

      const aRes = await adminClient.json('PUT', `/api/admin/org/users/${userId}/appointments`, {
        appointments: [{ department_id: deptId, is_primary: true, can_review: canReview }],
      })
      if (aRes.status !== 200) throw new Error(`set appointment for ${username} failed: ${aRes.status} ${aRes.text}`)

      const tRes = await adminClient.json('POST', '/api/admin/tokens', {
        user_id: userId,
        name: `${username}-agent`,
        scopes,
        client_kind: 'dsh',
      })
      if (tRes.status !== 201 || !tRes.data?.token) {
        throw new Error(`issue token for ${username} failed: ${tRes.status} ${tRes.text}`)
      }
      return { userId, token: String(tRes.data.token) }
    }

    const alice = await createUser('eng-alice', '陈实施', engRoleId, false, engScopes)
    const bob = await createUser('eng-bob', '李研发', engRoleId, false, engScopes)
    const reviewer = await createUser('dept-reviewer', '王审核', engRoleId, true, engScopes)
    const normal = await createUser('emp-normal', '普通员工小张', normRoleId, false, normScopes)

    const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${serverUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
      const body = await res.json() as any
      if (body.error) throw new Error(`MCP error: ${body.error.message}`)
      return body.result
    }

    return {
      serverUrl,
      pgDsn,
      legacyUrl: legacy.baseUrl,
      legacyState: legacy.state,
      deptId,
      tokens: {
        alice: alice.token,
        bob: bob.token,
        reviewer: reviewer.token,
        normal: normal.token,
      },
      users: {
        aliceId: alice.userId,
        bobId: bob.userId,
        reviewerId: reviewer.userId,
        normalId: normal.userId,
      },
      adminPost: (method, reqPath, body) => adminClient.json(method, reqPath, body),
      mcpCall,
      close: cleanup,
    }
  } catch (err) {
    await cleanup()
    throw err
  }
}
