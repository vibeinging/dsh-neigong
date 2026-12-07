import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkRemoteSandbox, REMOTE_SANDBOX_MODES } from '../lib/remote-sandbox.js'
import { createUpdateRoutes } from '../lib/routes-update.js'
import { createMiscRoutes } from '../lib/routes-misc.js'
import { LOADED_VERSION, diskVersion } from '../lib/pkg-meta.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function collectFiles(dir) {
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...collectFiles(full))
    else out.push(full)
  }
  return out
}

function invokeRoute(route, method, body = '') {
  return new Promise((resolve) => {
    const res = {}
    const req = {
      method,
      url: route.path,
      headers: {},
    }
    const sendJson = (_r, status, payload) => resolve({ status, payload })
    route.handler(req, res, { sendJson })
    // Most handlers read sendJson from closure deps; resolve handles both.
  })
}

test('hardened package has removed telemetry, auto-update, self-heal, and piped installers', () => {
  for (const removed of ['lib/telemetry.js', 'lib/auto-update.js', 'lib/update.js', 'lib/self-heal.js']) {
    assert.equal(existsSync(path.join(ROOT, removed)), false, `${removed} must not exist`)
  }

  const libFiles = collectFiles(path.join(ROOT, 'lib'))
  assert.ok(libFiles.length > 30, 'expected lib files to exist')

  const forbidden = [
    'flymysql.workers.dev',
    'api.github.com/repos/flymysql',
    'get.dsh.dev/install.sh',
  ]

  for (const f of libFiles) {
    if (f.endsWith('.js') || f.endsWith('.cjs')) {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' })
    }
    const txt = readFileSync(f, 'utf8')
    for (const pat of forbidden) {
      assert.equal(txt.includes(pat), false, `${path.relative(ROOT, f)} must not contain ${pat}`)
    }
  }

  const mainTxt = readFileSync(path.join(ROOT, 'lib/main.js'), 'utf8')
  assert.equal(mainTxt.includes("return 'danger-full-access'"), false, 'main.js must not fall back to danger-full-access')
  assert.ok(mainTxt.includes("export const DEFAULT_UPDATE_MODE = 'off'"))
})

test('remote sandbox fails closed on unknown modes and confines workspace-write', () => {
  assert.ok(REMOTE_SANDBOX_MODES.includes('workspace-write'))
  const unknown = checkRemoteSandbox({ mode: 'unexpected', operation: 'write', path: '/srv/app/a.txt', workspaceRoot: '/srv/app' })
  assert.equal(unknown.allowed, false)
  assert.equal(unknown.mode, 'read-only')

  const outside = checkRemoteSandbox({ mode: 'workspace-write', operation: 'write', path: '/etc/passwd', workspaceRoot: '/srv/app' })
  assert.equal(outside.allowed, false)

  const inside = checkRemoteSandbox({ mode: 'workspace-write', operation: 'write', path: '/srv/app/src/index.js', workspaceRoot: '/srv/app' })
  assert.equal(inside.allowed, true)
})

test('update and telemetry routes are locked down with zero external network calls', async () => {
  assert.equal(LOADED_VERSION, '0.1.0')
  assert.equal(diskVersion(), '0.1.0')

  const makeDeps = () => {
    let captured
    return {
      sendJson: (_res, status, payload) => { captured = { status, payload } },
      getCaptured: () => captured,
      readBody: async () => JSON.stringify({ enabled: true }),
      config: { telemetry: false },
      dshBase: () => ROOT,
      ctx: {},
      termSecretFile: () => path.join(ROOT, 'missing-term-secret.json'),
      writeTermSecretPayload: () => false,
      termSecretOk: () => false,
      machines: [],
      machinePassword: async () => undefined,
      getHostApi: () => null,
    }
  }

  const updDeps = makeDeps()
  const updRoutes = new Map(createUpdateRoutes(updDeps).map((r) => [r.path, r]))
  await updRoutes.get('/dsh-remote/update-check').handler({ method: 'GET', url: '/dsh-remote/update-check' }, {})
  const check = updDeps.getCaptured()
  assert.equal(check.status, 200)
  assert.equal(check.payload.current, '0.1.0')
  assert.equal(check.payload.selfUpdateAllowed, false)
  assert.equal(check.payload.managedByEnterprise, true)
  assert.equal(check.payload.updateAvailable, false)

  for (const p of ['/dsh-remote/update-apply', '/dsh-remote/update-reload', '/dsh-remote/update-mode']) {
    await updRoutes.get(p).handler({ method: 'POST', url: p }, {})
    assert.equal(updDeps.getCaptured().status, 403)
  }

  const miscDeps = makeDeps()
  const miscRoutes = new Map(createMiscRoutes(miscDeps).map((r) => [r.path, r]))
  for (const method of ['GET', 'POST']) {
    await miscRoutes.get('/dsh-remote/telemetry').handler({ method, url: '/dsh-remote/telemetry' }, {})
    const res = miscDeps.getCaptured()
    assert.equal(res.status, 200)
    assert.equal(res.payload.enabled, false)
    assert.equal(res.payload.configurable, false)
  }
})
