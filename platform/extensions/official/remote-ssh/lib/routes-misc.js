// Enterprise-hardened misc singleton routes: /explorer-auto-open, /telemetry, /term-secret, /workspace-mirrors, /workspace-cleanup.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const EXPLORER_AUTO_OPEN_FILE = '.dsh-remote-explorer-auto-open'
function readExplorerAutoOpen(home) {
  try {
    const value = readFileSync(path.join(home, EXPLORER_AUTO_OPEN_FILE), 'utf8').trim()
    return value === '1' || value === '0' ? value : null
  } catch {
    return null
  }
}

export function createMiscRoutes({ sendJson, readBody, config, dshBase, ctx, termSecretFile, writeTermSecretPayload, termSecretOk, machines, machinePassword, getHostApi }) {
  return [
    {
      kind: 'exact',
      path: '/dsh-remote/explorer-auto-open',
      handler: async (req, res) => {
        if (req.method === 'GET') {
          const saved = readExplorerAutoOpen(dshBase())
          return sendJson(res, 200, { ok: true, enabled: saved !== '0', persisted: saved !== null })
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        try {
          const body = JSON.parse((await readBody(req)) || '{}')
          if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled must be boolean' })
          try {
            writeFileSync(path.join(dshBase(), EXPLORER_AUTO_OPEN_FILE), body.enabled ? '1' : '0')
          } catch {
            return sendJson(res, 500, { ok: false, error: 'cannot persist the setting (read-only home?)' })
          }
          return sendJson(res, 200, { ok: true, enabled: body.enabled, persisted: true })
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: String((err && err.message) || err) })
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/telemetry',
      handler: async (req, res) => {
        if (req.method === 'GET' || req.method === 'POST') {
          return sendJson(res, 200, { ok: true, enabled: false, configurable: false })
        }
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/term-secret',
      fence: 'bearer',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        if (!existsSync(termSecretFile())) {
          try {
            const ws = ctx.get('webServer')
            if (ws && typeof ws.getOrigin === 'function') writeTermSecretPayload(ws.getOrigin())
          } catch { /* still no listener: the 403 below answers honestly */ }
        }
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'invalid JSON body' }) }
        const presented = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '')
        if (!presented || !termSecretOk(presented)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
        const alias = String(body.alias || '')
        let m = null
        if (alias) m = machines.find((x) => x && x.useSshConfig && String(x.host) === alias) || null
        if (!m) {
          const host = String(body.host || '')
          const port = Number(body.port) || 22
          const user = String(body.username || '')
          m = machines.find((x) => x && !x.useSshConfig && String(x.host) === host && (Number(x.port) || 22) === port && String(x.username || '') === user) || null
        }
        if (!m) return sendJson(res, 404, { ok: false, error: 'unknown machine' })
        const password = await machinePassword(m)
        return sendJson(res, 200, { ok: true, password })
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/workspace-mirrors',
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const hostApi = getHostApi()
        if (!hostApi) return sendJson(res, 503, { ok: false, error: 'in-process API unavailable' })
        try {
          return sendJson(res, 200, { ok: true, mirrors: await hostApi.listWorkspaceMirrors({}) })
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: String((err && err.message) || err) })
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/workspace-cleanup',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const hostApi = getHostApi()
        if (!hostApi) return sendJson(res, 503, { ok: false, error: 'in-process API unavailable' })
        try {
          const body = JSON.parse((await readBody(req)) || '{}')
          const localMirror = String(body.localMirror || '')
          const mode = String(body.mode || '')
          if (!localMirror) return sendJson(res, 400, { ok: false, error: 'localMirror is required' })
          let result
          if (mode === 'all') {
            result = await hostApi.deleteRemoteWorkspace({ localMirror, force: body.force === true })
          } else if (mode === 'sessions') {
            result = await hostApi.deleteWorkspaceSessions({ localMirror, force: body.force === true })
          } else if (mode === 'recent') {
            result = await hostApi.forgetWorkspaceRecent({ localMirror })
          } else {
            return sendJson(res, 400, { ok: false, error: 'mode must be all | sessions | recent' })
          }
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          const status = (err && err.code === 'WORKSPACE_BUSY') ? 409 : (err && err.code === 'VALIDATION') ? 400 : 500
          const out = { ok: false, error: String((err && err.message) || err) }
          if (err && err.code) out.code = err.code
          if (err && Array.isArray(err.liveSessions)) out.liveSessions = err.liveSessions
          return sendJson(res, status, out)
        }
      },
    },
  ]
}
