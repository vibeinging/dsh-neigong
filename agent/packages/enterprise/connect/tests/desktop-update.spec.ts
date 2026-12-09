import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopUpdateManager, detectDesktopTarget, detectDesktopVersion, isNeigongDesktop, type DesktopUpdateCatalog } from '../src/desktop-update.js'
import { compareVersions } from '../src/doctor.js'
import { dshHost } from '../src/http.js'
import type { PluginConfig } from '../src/dsh.js'

const config: PluginConfig = {
  base: 'https://neigong.example.com',
  org: '测试企业',
  serverName: 'dsh',
  tokenRef: 'ENT_TOKEN',
  autoInstall: false,
  scopes: ['@company'],
  version: '0.2.0',
  pollSeconds: 60,
}

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-desktop-update-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeReleaseCatalog(payload: Buffer, opts?: { mode?: 'off' | 'notify' | 'auto_download'; sha512?: string; version?: string; downloadUrl?: string }): DesktopUpdateCatalog {
  const sha512 = opts?.sha512 ?? createHash('sha512').update(payload).digest('base64')
  const version = opts?.version ?? '0.4.0'
  return {
    mode: opts?.mode ?? 'notify',
    note: '安全更新，请本周升级',
    releases: {
      'mac-arm64': {
        id: 101,
        target: 'mac-arm64',
        kind: 'zip',
        version,
        file: `DSH-Neigong-${version}-arm64-mac.zip`,
        size: payload.length,
        sha512,
        verified: true,
        source: 'import',
        released_at: '2026-12-09T00:00:00Z',
        download_url: opts?.downloadUrl ?? `https://neigong.example.com/dl/mac-arm64/DSH-Neigong-${version}-arm64-mac.zip`,
      },
    },
  }
}

describe('detectDesktopTarget & dshHost', () => {
  it('detects supported mac and windows targets', () => {
    expect(detectDesktopTarget('darwin', 'arm64')).toBe('mac-arm64')
    expect(detectDesktopTarget('darwin', 'x64')).toBe('mac-x64')
    expect(detectDesktopTarget('win32', 'x64')).toBe('win-x64')
    expect(detectDesktopTarget('linux', 'x64')).toBeUndefined()
  })

  it('distinguishes neigong-desktop from upstream dsh-desktop and never falls back to Electron runtime version', () => {
    expect(detectDesktopVersion({ electron: '35.1.2' }, { DSH_CLIENT_VERSION: '0.2.0' })).toBe('0.2.0')
    expect(detectDesktopVersion({ electron: '35.1.2' }, {})).toBe('')
    expect(detectDesktopVersion({}, { DSH_CLIENT_VERSION: '0.2.0' })).toBe('')

    expect(isNeigongDesktop({ electron: '35.1.2' }, { DSH_NEIGONG_DESKTOP: '1', DSH_CLIENT_VERSION: '0.2.0' })).toBe(true)
    expect(isNeigongDesktop({ electron: '35.1.2' }, { DSH_CLIENT_VERSION: '0.2.0' })).toBe(false)
    expect(isNeigongDesktop({}, { DSH_NEIGONG_DESKTOP: '1' })).toBe(false)

    expect(dshHost({ electron: '35.1.2' }, 'darwin', 'arm64', { DSH_NEIGONG_DESKTOP: '1', DSH_CLIENT_VERSION: '0.2.0' })).toBe('neigong-desktop/0.2.0/mac-arm64')
    expect(dshHost({ electron: '35.1.2' }, 'win32', 'x64', { DSH_NEIGONG_DESKTOP: '1', DSH_CLIENT_VERSION: '0.2.0' })).toBe('neigong-desktop/0.2.0/win-x64')
    expect(dshHost({ electron: '35.1.2' }, 'linux', 'x64', { DSH_NEIGONG_DESKTOP: '1', DSH_CLIENT_VERSION: '0.2.0' })).toBe('neigong-desktop/0.2.0')
    expect(dshHost({ electron: '35.1.2' }, 'darwin', 'arm64', { DSH_CLIENT_VERSION: '0.2.0' })).toBe('dsh-desktop/0.2.0/mac-arm64')
    expect(dshHost({ electron: '35.1.2' }, 'darwin', 'arm64', {})).toBe('dsh-desktop/unknown/mac-arm64')
    expect(dshHost({}, 'darwin', 'arm64', { DSH_CLIENT_VERSION: '0.2.0' })).toBe('cli')
  })

  it('compares SemVer prereleases numerically and ignores +build metadata', () => {
    expect(compareVersions('0.1.6-alpha.1.20260916.10', '0.1.6-alpha.1.20260916.2')).toBeGreaterThan(0)
    expect(compareVersions('0.4.2-preview.10', '0.4.2-preview.2')).toBeGreaterThan(0)
    expect(compareVersions('0.4.9+20261209', '0.4.2')).toBeGreaterThan(0)
    expect(compareVersions('0.4.0', '0.4.0-rc.1')).toBeGreaterThan(0)
  })
})

describe('DesktopUpdateManager', () => {
  it('stays idle in notify mode until user initiates download, then verifies SHA-512 and opens installer', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('fake-dsh-desktop-zip-installer-content')
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(payload), {
      status: 200,
      headers: { 'content-length': String(payload.length) },
    }))
    const openMock = vi.fn(async () => undefined)
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: { electron: '35.0.0' },
      env: { DSH_DESKTOP_VERSION: '0.3.0' },
      downloadDir: dir,
      openPath: openMock,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, { mode: 'notify', version: '0.4.0' }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(manager.status().hostKind).toBe('neigong_desktop')
    expect(manager.status().updateAvailable).toBe(true)
    expect(manager.status().download.state).toBe('idle')

    const done = await manager.download()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/dl/mac-arm64/DSH-Neigong-0.4.0-arm64-mac.zip')
    expect(done.download.state).toBe('ready')
    expect(done.download.verified).toBe(true)
    expect(done.download.filePath).toBe(path.join(dir, '0.4.0', 'DSH-Neigong-0.4.0-arm64-mac.zip'))
    expect(await readFile(done.download.filePath!)).toEqual(payload)

    const opened = await manager.openInstaller()
    expect(opened.ok).toBe(true)
    expect(openMock).toHaveBeenCalledWith(done.download.filePath)
  })

  it('auto-downloads in auto_download mode and rejects SHA-512 mismatches', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('tampered-binary-bytes')
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(payload), { status: 200 }))
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: { electron: '35.0.0' },
      env: { DSH_DESKTOP_VERSION: '0.3.0' },
      downloadDir: dir,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, {
      mode: 'auto_download',
      sha512: createHash('sha512').update('expected-different-bytes').digest('base64'),
    }))

    await vi.waitFor(() => {
      expect(manager.status().download.state).toBe('error')
    })
    expect(manager.status().download.error).toContain('SHA-512')
  })

  it('rejects cross-origin download URLs', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('payload')
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(payload), { status: 200 }))
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: { electron: '35.0.0' },
      env: { DSH_DESKTOP_VERSION: '0.3.0' },
      downloadDir: dir,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, {
      mode: 'notify',
      downloadUrl: 'https://evil.example.org/dl/mac-arm64/installer.zip',
    }))
    const res = await manager.download()
    expect(res.download.state).toBe('error')
    expect(res.download.error).toContain('非企业服务器')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('aborts in-flight auto_download on clear() without resurrecting ready state', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('slow-installer-bytes')
    let releaseResponse!: () => void
    let aborted = false
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true })
      await new Promise<void>(resolve => { releaseResponse = resolve })
      return new Response(new Uint8Array(payload), { status: 200 })
    })
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: { electron: '35.1.2' },
      env: { DSH_NEIGONG_DESKTOP: '1', DSH_CLIENT_VERSION: '0.3.0' },
      downloadDir: dir,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, { mode: 'auto_download', version: '0.4.0' }))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    manager.clear()
    expect(aborted).toBe(true)
    releaseResponse()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(manager.status().mode).toBe('off')
    expect(manager.status().download.state).toBe('idle')
  })

  it('never pushes or auto-downloads DSH-Neigong installers inside original upstream DSH Desktop', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('neigong-installer-bytes')
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(payload), { status: 200 }))
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: { electron: '35.1.2' },
      env: { DSH_CLIENT_VERSION: '0.2.2-rc.3' },
      downloadDir: dir,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, { mode: 'auto_download', version: '0.4.0' }))
    await new Promise(resolve => setTimeout(resolve, 20))

    const status = manager.status()
    expect(status.hostKind).toBe('upstream_dsh')
    expect(status.managedHost).toBe(false)
    expect(status.updateAvailable).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    const manual = await manager.download()
    expect(manual.download.state).toBe('error')
    expect(manual.download.error).toContain('原版 DSH')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports hostKind=cli and skips updates when running outside Electron', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('neigong-installer-bytes')
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(payload), { status: 200 }))
    const manager = new DesktopUpdateManager(config, { fetch: fetchMock }, {
      platform: 'darwin',
      arch: 'arm64',
      versions: {},
      env: {},
      downloadDir: dir,
    })

    manager.applyCatalog(makeReleaseCatalog(payload, { mode: 'auto_download', version: '0.4.0' }))
    const status = manager.status()
    expect(status.hostKind).toBe('cli')
    expect(status.managedHost).toBe(false)
    expect(status.updateAvailable).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
