import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { RequiredPlugins } from '../src/plugins.js'
import type { DshContext, PluginConfig } from '../src/dsh.js'

test('installs the directory version, passes the signed digest to the Host, and preserves an earlier version after a bad signature', async () => {
  const name = '@acme/required'
  const version = '2.1.0'
  const registry = 'https://ent.example/npm/'
  const integrity = 'sha512-' + createHash('sha512').update('approved bytes').digest('base64')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const bytes = Buffer.from(['dsh-ent-package-v1', name, version, integrity].join('\n'))
  let sig = sign(null, bytes, privateKey).toString('base64url')
  const keys = [{ key_id: 'example', public_key: publicKey.export({ format: 'jwk' }).x! }]
  let available: { name: string; version: string; installed: boolean }[] = []
  const started: unknown[][] = []
  const manager = {
    supportsPackageIntegrity: true,
    listBundles: async () => available,
    installBundle: async (...args: unknown[]) => { started.push(args); return { application: 'applied' } },
    updateBundle: async (...args: unknown[]) => { started.push(args); return { result: { application: 'applied' } } },
  }
  const ctx = { get: () => manager } as unknown as DshContext
  const config = { autoInstall: true, base: 'https://ent.example' } as PluginConfig
  const required = new RequiredPlugins()
  const catalog = {
    required_plugins: [{ name, version }],
    signing_keys: keys,
    plugin_policy: { require_signed: true, auto_upgrade: true },
  }
  const read = async (url: string) => {
    assert.equal(url, '/npm/' + encodeURIComponent(name))
    return Response.json({
      versions: { [version]: { dist: { integrity, 'dsh-ent-signature': { key_id: 'example', sig } } } },
    })
  }

  await required.install(ctx, config, catalog, read)
  assert.deepEqual(started.pop(), [name + '@' + version, { registry, saveExact: true, expected: { name, version, integrity } }])
  available = [{ name, version: '2.0.0', installed: true }]
  await required.install(ctx, config, catalog, read)
  assert.deepEqual(started.pop(), [name, version, { registry, integrity }])
  sig = Buffer.alloc(64).toString('base64url')
  await required.install(ctx, config, catalog, read)
  assert.equal(started.length, 0)
  assert.match(required.warnings().join(), /校验失败/)
  catalog.plugin_policy.auto_upgrade = false
  await required.install(ctx, config, catalog, read)
  assert.equal(started.length, 0)
  assert.equal(required.warnings().length, 0)
  catalog.plugin_policy = { require_signed: false, auto_upgrade: true }
  await required.install(ctx, config, catalog, read)
  assert.deepEqual(started.pop(), [name, version, { registry }])
  assert.match(required.warnings().join(), /校验失败/)
})
