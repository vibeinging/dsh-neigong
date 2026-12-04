import { createPublicKey, verify } from 'node:crypto'
import type { DshContext, PluginConfig } from './dsh.js'

interface PluginCatalog {
  required_plugins?: { name: string; version: string }[]
  signing_keys?: { key_id: string; public_key: string }[]
  plugin_policy?: { auto_upgrade: boolean; require_signed: boolean }
}

type RegistryRead = (path: string, init: RequestInit) => Promise<Response>

async function signedIntegrity(read: RegistryRead, name: string, version: string, keys: PluginCatalog['signing_keys']): Promise<string> {
  const response = await read('/npm/' + encodeURIComponent(name), {
    redirect: 'error', headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error('无法取得插件版本信息')
  const doc = await response.json()
  const dist = doc.versions?.[version]?.dist
  const signature = dist?.['dsh-ent-signature']
  const integrity = dist?.integrity
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) || !signature) {
    throw new Error('此版本缺少企业签名')
  }
  const key = keys?.find(row => row.key_id === signature.key_id)
  if (!key || typeof signature.sig !== 'string') throw new Error('企业签名密钥不可用')
  const raw = Buffer.from(key.public_key, 'base64url')
  const bytes = Buffer.from(signature.sig, 'base64url')
  if (raw.length !== 32 || bytes.length !== 64) throw new Error('企业签名格式无效')
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]),
    format: 'der', type: 'spki',
  })
  const message = Buffer.from(['dsh-ent-package-v1', name, version, integrity].join('\n'))
  if (!verify(null, message, publicKey, bytes)) throw new Error('企业签名校验失败')
  return integrity
}

export class RequiredPlugins {
  private pending = false
  private notices: string[] = []

  warnings(): readonly string[] { return this.notices }

  async install(ctx: DshContext, config: PluginConfig, catalog: PluginCatalog, read: RegistryRead, isCurrent: () => Promise<boolean> = async () => true): Promise<void> {
    if (this.pending) return
    this.notices = []
    const manager = ctx.get('pluginManager')
    if (!config.autoInstall || !manager || !catalog.required_plugins?.length) return
    this.pending = true
    try {
      const installed = new Map<string, { name: string; version?: string; installed: boolean; enabled: boolean }>(
        (await manager.listBundles()).filter((row: { installed: boolean; enabled: boolean }) => row.installed || row.enabled)
          .map((row: { name: string }) => [row.name, row]),
      )
      for (const { name, version } of catalog.required_plugins) {
        if (!await isCurrent()) return
        const current = installed.get(name)
        if (current && (!catalog.plugin_policy?.auto_upgrade || current.version === version)) continue
        if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)
          || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) continue
        let integrity: string | undefined
        const registry = `${config.base}/npm/`
        if (catalog.signing_keys !== undefined || catalog.plugin_policy?.require_signed) {
          try {
            if (!manager.supportsPackageIntegrity) throw new Error('当前终端版本无法核对插件下载内容')
            integrity = await signedIntegrity(read, name, version, catalog.signing_keys)
          } catch (error) {
            const reason = error instanceof Error ? error.message : '无法校验企业签名'
            this.notices.push(`${name}@${version} · ${reason}`)
            if (catalog.plugin_policy?.require_signed) continue
          }
        }
        if (!await isCurrent()) return
        try {
          const pin = integrity === undefined ? {} : { integrity }
          const result = current && typeof manager.updateBundle === 'function'
            ? (await manager.updateBundle(name, version, { registry, ...pin })).result
            : await manager.installBundle(`${name}@${version}`, {
              registry, saveExact: true, expected: { name, version, ...pin },
            })
          if (result?.application === 'failed') this.notices.push(`${name}@${version} · 安装失败，请检查插件来源和终端版本`)
        } catch {
          this.notices.push(`${name}@${version} · 安装失败，请检查插件来源和终端版本`)
        }
      }
    } finally {
      this.pending = false
    }
  }
}
