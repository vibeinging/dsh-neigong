import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { compareVersions } from './doctor.js'
import type { PluginConfig } from './dsh.js'
import type { HttpClient } from './http.js'

const execFileAsync = promisify(execFile)

export type DesktopTarget = 'mac-arm64' | 'mac-x64' | 'win-x64'
export type DesktopPushMode = 'off' | 'notify' | 'auto_download'
export type DesktopHostKind = 'neigong_desktop' | 'upstream_dsh' | 'cli'

export interface DesktopReleaseInfo {
  id: number
  target: DesktopTarget
  kind: 'zip' | 'dmg' | 'exe'
  version: string
  file: string
  size: number
  sha512: string
  verified: boolean
  source?: 'official' | 'import'
  released_at: string
  download_url: string
}

export interface DesktopUpdateCatalog {
  mode: DesktopPushMode
  note?: string
  releases?: Partial<Record<DesktopTarget, DesktopReleaseInfo>>
}

export interface DesktopDownloadState {
  state: 'idle' | 'downloading' | 'ready' | 'error'
  releaseId?: number
  version?: string
  filePath?: string
  bytesDownloaded?: number
  totalBytes?: number
  verified?: boolean
  error?: string
}

export interface DesktopUpdateStatus {
  mode: DesktopPushMode
  note: string
  hostKind: DesktopHostKind
  managedHost: boolean
  currentVersion: string
  target?: DesktopTarget
  available?: DesktopReleaseInfo
  updateAvailable: boolean
  download: DesktopDownloadState
}

export interface DesktopUpdateOptions {
  platform?: NodeJS.Platform
  arch?: string
  versions?: Record<string, string | undefined>
  env?: Record<string, string | undefined>
  downloadDir?: string
  openPath?: (filePath: string) => Promise<void>
}

export function detectDesktopTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): DesktopTarget | undefined {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'mac-arm64'
    if (arch === 'x64') return 'mac-x64'
    return undefined
  }
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return 'win-x64'
  }
  return undefined
}

export function isNeigongDesktop(
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!versions.electron) return false
  return env.DSH_NEIGONG_DESKTOP === '1' || Boolean((env.DSH_DESKTOP_VERSION || '').trim())
}

export function detectDesktopHostKind(
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): DesktopHostKind {
  if (!versions.electron) return 'cli'
  return isNeigongDesktop(versions, env) ? 'neigong_desktop' : 'upstream_dsh'
}

export function detectDesktopVersion(
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = (env.DSH_DESKTOP_VERSION || '').trim()
  if (explicit) return explicit
  if (!versions.electron) return ''
  return (env.DSH_CLIENT_VERSION || env.DSH_VERSION || '').trim()
}

function sanitizeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'release'
  return cleaned
}

function digestMatches(expected: string, actualBytes: Buffer): boolean {
  const want = expected.trim()
  if (!want) return true
  if (actualBytes.toString('base64') === want) return true
  if (actualBytes.toString('hex').toLowerCase() === want.toLowerCase()) return true
  return false
}

async function defaultOpenPath(filePath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'darwin') {
    await execFileAsync('open', [filePath])
    return
  }
  if (platform === 'win32') {
    await execFileAsync('explorer.exe', [filePath])
    return
  }
  await execFileAsync('xdg-open', [filePath])
}

async function fileDigestMatches(filePath: string, expectedSha512: string): Promise<boolean> {
  const { createReadStream } = await import('node:fs')
  return new Promise((resolve) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', () => resolve(false))
    stream.on('end', () => resolve(digestMatches(expectedSha512, hash.digest())))
  })
}

export class DesktopUpdateManager {
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly versions: Record<string, string | undefined>
  private readonly env: Record<string, string | undefined>
  private readonly downloadRoot: string
  private readonly openPathImpl: (filePath: string) => Promise<void>

  private mode: DesktopPushMode = 'off'
  private note = ''
  private available?: DesktopReleaseInfo
  private downloadState: DesktopDownloadState = { state: 'idle' }
  private inflight?: Promise<DesktopUpdateStatus>
  private epoch = 0
  private abortController?: AbortController

  constructor(
    private readonly config: PluginConfig,
    private readonly http: Pick<HttpClient, 'fetch'>,
    opts: DesktopUpdateOptions = {},
  ) {
    this.platform = opts.platform ?? process.platform
    this.arch = opts.arch ?? process.arch
    this.versions = opts.versions ?? (process.versions as unknown as Record<string, string | undefined>)
    this.env = opts.env ?? process.env
    this.downloadRoot = opts.downloadDir ?? path.join(os.homedir(), 'Downloads', 'dsh-neigong-updates')
    this.openPathImpl = opts.openPath ?? (filePath => defaultOpenPath(filePath, this.platform))
  }

  private cancelInflight(): void {
    this.epoch++
    this.abortController?.abort()
    this.abortController = undefined
    this.inflight = undefined
  }

  clear(): void {
    this.cancelInflight()
    this.mode = 'off'
    this.note = ''
    this.available = undefined
    this.downloadState = { state: 'idle' }
  }

  applyCatalog(catalog?: DesktopUpdateCatalog): void {
    if (!catalog || catalog.mode === 'off') {
      this.cancelInflight()
      this.mode = 'off'
      this.note = ''
      this.available = undefined
      this.downloadState = { state: 'idle' }
      return
    }
    const target = detectDesktopTarget(this.platform, this.arch)
    this.mode = catalog.mode === 'auto_download' ? 'auto_download' : 'notify'
    this.note = (catalog.note ?? '').trim()
    const nextRelease = target ? catalog.releases?.[target] : undefined
    const prev = this.available
    this.available = nextRelease
    if (!nextRelease) {
      this.cancelInflight()
      this.downloadState = { state: 'idle' }
      return
    }
    if (prev && (prev.id !== nextRelease.id || prev.version !== nextRelease.version || prev.sha512 !== nextRelease.sha512)) {
      this.cancelInflight()
      this.downloadState = { state: 'idle' }
    }
    const current = this.status()
    if (
      this.mode === 'auto_download'
      && current.updateAvailable
      && this.downloadState.state !== 'downloading'
      && !(this.downloadState.state === 'ready' && this.downloadState.releaseId === nextRelease.id)
    ) {
      void this.download().catch(() => undefined)
    }
  }

  status(): DesktopUpdateStatus {
    const hostKind = detectDesktopHostKind(this.versions, this.env)
    const managedHost = hostKind === 'neigong_desktop'
    const target = detectDesktopTarget(this.platform, this.arch)
    const currentVersion = detectDesktopVersion(this.versions, this.env)
    const available = this.available
    const updateAvailable = Boolean(
      managedHost
      && this.mode !== 'off'
      && target
      && currentVersion
      && available
      && compareVersions(available.version, currentVersion) > 0,
    )
    return {
      mode: this.mode,
      note: this.note,
      hostKind,
      managedHost,
      currentVersion,
      target,
      available,
      updateAvailable,
      download: { ...this.downloadState },
    }
  }

  private resolveDownloadPath(release: DesktopReleaseInfo): string {
    const raw = (release.download_url || '').trim()
    if (!raw) throw new Error('推荐版本缺少下载地址')
    if (raw.startsWith('/')) return raw
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      throw new Error('推荐版本下载地址格式无效')
    }
    if (!this.config.base) {
      throw new Error('企业服务器地址未配置')
    }
    const baseUrl = new URL(this.config.base)
    if (parsed.origin !== baseUrl.origin) {
      throw new Error('拒绝从非企业服务器地址下载安装包')
    }
    return `${parsed.pathname}${parsed.search}`
  }

  async download(): Promise<DesktopUpdateStatus> {
    if (this.inflight) return this.inflight
    if (!isNeigongDesktop(this.versions, this.env)) {
      this.downloadState = {
        state: 'error',
        error: '当前运行在原版 DSH 客户端，企业独立客户端安装包仅支持在 DSH-Neigong 客户端内升级',
      }
      return this.status()
    }
    const release = this.available
    if (!release) {
      this.downloadState = { state: 'error', error: '当前没有可下载的桌面端推荐版本' }
      return this.status()
    }
    const runEpoch = ++this.epoch
    const ac = new AbortController()
    this.abortController = ac
    const isStale = () => this.epoch !== runEpoch || ac.signal.aborted
    const run = (async (): Promise<DesktopUpdateStatus> => {
      const fileName = path.basename(release.file || `dsh-neigong-${release.version}.${release.kind}`)
      const targetDir = path.join(this.downloadRoot, sanitizeSegment(release.version))
      const finalPath = path.join(targetDir, fileName)
      const partPath = `${finalPath}.part`

      try {
        // 如果本机已经下载过且哈希一致，直接复用
        const existing = await stat(finalPath).catch(() => null)
        if (existing?.isFile() && release.sha512) {
          const valid = await fileDigestMatches(finalPath, release.sha512)
          if (isStale()) return this.status()
          if (valid) {
            this.downloadState = {
              state: 'ready',
              releaseId: release.id,
              version: release.version,
              filePath: finalPath,
              bytesDownloaded: existing.size,
              totalBytes: existing.size,
              verified: true,
            }
            return this.status()
          }
        }

        const relPath = this.resolveDownloadPath(release)
        await mkdir(targetDir, { recursive: true })
        if (isStale()) return this.status()
        this.downloadState = {
          state: 'downloading',
          releaseId: release.id,
          version: release.version,
          bytesDownloaded: 0,
          totalBytes: release.size > 0 ? release.size : undefined,
        }

        const response = await this.http.fetch(relPath, { method: 'GET', signal: ac.signal }, 0)
        if (isStale()) return this.status()
        if (!response.ok) {
          throw new Error(`下载安装包失败（HTTP ${response.status}）`)
        }
        const contentLen = Number.parseInt(response.headers.get('content-length') ?? '', 10)
        const totalBytes = Number.isFinite(contentLen) && contentLen > 0
          ? contentLen
          : (release.size > 0 ? release.size : undefined)

        const hash = createHash('sha512')
        let bytesDownloaded = 0
        const writer = createWriteStream(partPath)

        try {
          if (response.body) {
            const reader = response.body.getReader()
            while (true) {
              if (isStale()) {
                await reader.cancel().catch(() => undefined)
                throw new Error('aborted')
              }
              const { done, value } = await reader.read()
              if (done) break
              if (!value) continue
              if (isStale()) {
                await reader.cancel().catch(() => undefined)
                throw new Error('aborted')
              }
              const chunk = Buffer.from(value)
              hash.update(chunk)
              bytesDownloaded += chunk.length
              if (!writer.write(chunk)) {
                await new Promise<void>(resolve => writer.once('drain', resolve))
              }
              if (!isStale()) {
                this.downloadState = {
                  state: 'downloading',
                  releaseId: release.id,
                  version: release.version,
                  bytesDownloaded,
                  totalBytes,
                }
              }
            }
          } else {
            const buf = Buffer.from(await response.arrayBuffer())
            if (isStale()) throw new Error('aborted')
            hash.update(buf)
            bytesDownloaded = buf.length
            writer.write(buf)
          }
          await new Promise<void>((resolve, reject) => {
            writer.once('error', reject)
            writer.end(() => resolve())
          })
        } catch (err) {
          writer.destroy()
          await unlink(partPath).catch(() => undefined)
          throw err
        }

        if (isStale()) {
          await unlink(partPath).catch(() => undefined)
          return this.status()
        }

        const digest = hash.digest()
        if (release.sha512 && !digestMatches(release.sha512, digest)) {
          await unlink(partPath).catch(() => undefined)
          throw new Error('安装包 SHA-512 校验失败，已中止安装')
        }

        if (isStale()) {
          await unlink(partPath).catch(() => undefined)
          return this.status()
        }
        await rename(partPath, finalPath)
        if (!isStale()) {
          this.downloadState = {
            state: 'ready',
            releaseId: release.id,
            version: release.version,
            filePath: finalPath,
            bytesDownloaded,
            totalBytes: totalBytes ?? bytesDownloaded,
            verified: Boolean(release.sha512),
          }
        }
      } catch (err) {
        if (!isStale()) {
          this.downloadState = {
            state: 'error',
            releaseId: release.id,
            version: release.version,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }
      return this.status()
    })()

    this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) this.inflight = undefined
      if (this.abortController === ac) this.abortController = undefined
    }
  }

  async openInstaller(): Promise<{ ok: boolean; filePath?: string; error?: string }> {
    const filePath = this.downloadState.filePath
    if (this.downloadState.state !== 'ready' || !filePath) {
      return { ok: false, error: '安装包尚未下载完成' }
    }
    const info = await stat(filePath).catch(() => null)
    if (!info?.isFile()) {
      this.downloadState = { state: 'error', error: '本地安装包不存在，请重新下载' }
      return { ok: false, error: '本地安装包不存在，请重新下载' }
    }
    try {
      await this.openPathImpl(filePath)
      return { ok: true, filePath }
    } catch (err) {
      return { ok: false, filePath, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
