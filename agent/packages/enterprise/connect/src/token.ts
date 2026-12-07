import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { dshHome, npmrcEntries, npmrcPath } from './config.js'
import { dshHost } from './http.js'
import type { DshContext, PluginConfig } from './dsh.js'

/** 距过期还有这么久就提前续期：请求在路上也要花时间，别卡着到期那一秒。 */
const REFRESH_SKEW_MS = 2 * 60_000
/** 跨进程续期锁的最长等待时间与僵尸锁超时清理阈值。 */
const REFRESH_LOCK_WAIT_MS = 15_000
const REFRESH_LOCK_STALE_MS = 35_000

interface TokenMeta {
  tokenHash: string
  expiresAt: number
  ttlMs: number
}

/** 一个不存在的凭据名。往它上面读一下，只为确认「读之前先续期」那层包装还挂在凭据服务上。 */
const PROBE_REF = '__dsh_ent_connect_probe__'
/** 包装应答探针时带回的值：不会和任何真凭据相同。 */
const PROBE_ACK = '__dsh_ent_connect_freshened__'

type StoredCredential = { value: string; source: string }
type ReadCredential = (ref: string) => Promise<StoredCredential | undefined>

/** 续期被服务端明确拒绝：这次登录已经作废（刷新令牌被用过第二次、被吊销，或服务端关了自动续期）。 */
export class RefreshRejectedError extends Error {}

/** 一次续期换回来的东西。 */
export interface RefreshGrant {
  accessToken: string
  refreshToken: string
  expiresInSeconds: number
}

/** 用一枚刷新令牌换一对新的令牌。网络问题原样抛出，由调用方决定要不要保留令牌。 */
export async function requestRefresh(config: PluginConfig, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<RefreshGrant> {
  let response: Response
  try {
    response = await fetchImpl(`${config.base}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Ent-Client': `dsh-enterprise-connect/${config.version || 'dev'}`,
        'X-Ent-Host': dshHost(),
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`连不上 dsh-neigong，没能续期：${error instanceof Error ? error.message : String(error)}`)
  }
  const body = await response.json().catch(() => null) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  } | null
  // 4xx 是服务端想清楚了才回的：换多少次都一样，只能重新登录（429 例外，那是限流）
  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      throw new RefreshRejectedError(body?.error_description || body?.error || `HTTP ${response.status}`)
    }
    throw new Error(`dsh-neigong 回了 HTTP ${response.status}，稍后再续期`)
  }
  if (!body?.access_token || !body?.refresh_token || !body.expires_in) throw new Error('dsh-neigong 的续期响应里没有令牌')
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresInSeconds: body.expires_in }
}

/** profile .npmrc 里 dsh-neigong 管的几行：missing 缺令牌或作用域，mismatch 令牌与当前登录不一致。 */
export function npmrcState(ctx: DshContext, config: PluginConfig, token: string): 'ok' | 'missing' | 'mismatch' {
  const file = npmrcPath(ctx)
  if (!fs.existsSync(file)) return 'missing'
  const lines = new Map(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  let state: 'ok' | 'missing' | 'mismatch' = 'ok'
  for (const [key, value] of npmrcEntries(config, token)) {
    const have = lines.get(key)
    if (have === undefined) return 'missing'
    if (have !== value) state = 'mismatch'
  }
  return state
}

export class TokenManager {
  // 访问令牌的过期时间和寿命只记在内存里：进程重启后视为未知，第一次用到时续一次期就知道了
  private accessExpiresAt: number | undefined
  private accessTtlMs: number | undefined
  private rotating: { base: string; promise: Promise<string | undefined> } | undefined
  private lastRefreshError: string | undefined
  /** 到「该续期」那一刻触发的定时器；令牌的有效期每变一次就重新排。 */
  private freshTimer: NodeJS.Timeout | undefined
  /** 正在给凭据服务的读入口挂包装；同时到来的调用共用一次。 */
  private guarding: Promise<void> | undefined
  /**
   * 凭据服务原来的读法。给它包上「读之前先续期」之后，本插件自己读令牌必须走原来那个：
   * 续期流程要先读刷新令牌，走包装的话又把续期流程拉起来。
   */
  private rawResolve: ReadCredential | undefined
  private restoreReads: (() => void) | undefined
  private disposed = false
  /** 续期用的 fetch。包一层是为了每次调用时才去看全局的 fetch，测试替换 globalThis.fetch 才生效。 */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)

  constructor(private ctx: DshContext, readonly config: PluginConfig) {}

  /** 刷新令牌存在哪个凭据里：与访问令牌在同一个凭据库，名字多一个后缀。 */
  refreshRef(): string {
    return `${this.config.tokenRef}_REFRESH`
  }

  /** 同一次登录的标识存在哪个凭据里。 */
  loginRef(): string {
    return `${this.config.tokenRef}_LOGIN`
  }

  /** 凭据库能不能用。只有能进凭据库，续期换出来的新令牌才拿得到——退回 .env 的环境每次读到的都是启动时的那一个。 */
  hasCredentialStore(): boolean {
    return typeof this.ctx.get('credentials')?.set === 'function'
  }

  /**
   * 同一次登录的标识：登录时生成，续期不变，重新登录才换。账号指纹用它算，所以同一次登录里换了访问令牌
   * 不会被当成换了账号。不是经登录得到的令牌（命令行导入、环境变量）没有它。
   */
  async resolveLoginId(): Promise<string | undefined> {
    return (await this.read(this.loginRef()))?.value || undefined
  }

  /** 读一个凭据，不经过「读之前先续期」那层包装。凭据库读不了按没有处理。 */
  private async read(ref: string): Promise<{ value: string; source: string } | undefined> {
    try {
      if (this.rawResolve) return await this.rawResolve(ref)
      return await this.ctx.get('credentials')?.resolve?.(ref)
    } catch {
      return undefined
    }
  }

  /** 手里的刷新令牌。它也记着自己属于哪个企业：换了服务器地址后不能拿它去续。 */
  async resolveRefresh(forBase = this.config.base): Promise<string | undefined> {
    if (!forBase || !this.config.base) return undefined
    const initialBase = this.config.base
    try {
      const value = (await this.read(this.refreshRef()))?.value
      // 来源在存入时就登记好了（见 setRefresh 与 rotate），这里只是核对
      if (value && this.tokenBase(value, initialBase) === new URL(forBase).href) return value
    } catch {
      /* 没有刷新令牌 */
    }
    return undefined
  }

  tokenPath(): string {
    return path.join(dshHome(), 'dsh-ent', 'token')
  }

  tokenMetaPath(): string {
    return path.join(dshHome(), 'dsh-ent', 'token-meta.json')
  }

  refreshLockPath(): string {
    return path.join(dshHome(), 'dsh-ent', 'refresh.lock')
  }

  envPath(): string {
    return path.join(dshHome(), '.env')
  }

  private tokenHash(value: string): string {
    return createHash('sha256').update(value).digest('hex')
  }

  private writeTokenMeta(accessToken: string, expiresAt: number, ttlMs: number): void {
    try {
      const file = this.tokenMetaPath()
      const dir = path.dirname(file)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      const payload: TokenMeta = { tokenHash: this.tokenHash(accessToken), expiresAt, ttlMs }
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch {
      // 元数据落盘失败不影响主流程；重启后会自动回退到按需续期
    }
  }

  private clearTokenMeta(): void {
    try {
      fs.rmSync(this.tokenMetaPath(), { force: true })
    } catch {
      // ignore
    }
  }

  private hydrateMeta(accessToken: string): void {
    if (this.accessExpiresAt !== undefined) return
    try {
      const raw = fs.readFileSync(this.tokenMetaPath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<TokenMeta>
      if (
        parsed.tokenHash === this.tokenHash(accessToken) &&
        typeof parsed.expiresAt === 'number' &&
        Number.isFinite(parsed.expiresAt) &&
        typeof parsed.ttlMs === 'number' &&
        Number.isFinite(parsed.ttlMs) &&
        parsed.ttlMs > 0
      ) {
        this.accessExpiresAt = parsed.expiresAt
        this.accessTtlMs = parsed.ttlMs
        this.scheduleFresh()
      }
    } catch {
      // 文件不存在或损坏时按未知处理，自动续期一次
    }
  }

  /** 跨进程互斥锁：防止 Desktop 与 CLI 同时拿同一枚一次性刷新令牌去续期，触发服务端复用检测。 */
  private async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = this.refreshLockPath()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const deadline = Date.now() + REFRESH_LOCK_WAIT_MS
    for (;;) {
      let fd: number
      try {
        fd = fs.openSync(file, 'wx', 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        this.recoverRefreshLock(file)
        if (Date.now() >= deadline) throw new Error('另一个进程正在续期，请稍后重试')
        await new Promise(resolve => setTimeout(resolve, 60 + Math.floor(Math.random() * 60)))
        continue
      }
      try {
        try {
          fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`)
        } finally {
          fs.closeSync(fd)
        }
        return await fn()
      } finally {
        fs.rmSync(file, { force: true })
      }
    }
  }

  private recoverRefreshLock(file: string): void {
    try {
      const stat = fs.statSync(file)
      if (Date.now() - stat.mtimeMs <= REFRESH_LOCK_STALE_MS) return
      const record = fs.readFileSync(file, 'utf8')
      const pid = Number(record.split('\n', 1)[0])
      if (record.trim().length === 0 || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) {
        if (fs.statSync(file).mtimeMs === stat.mtimeMs) {
          fs.rmSync(file, { force: true })
        }
        return
      }
      try {
        process.kill(pid, 0)
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return
      }

      // 多个等待者可能同时发现旧进程消失。一次仅一人回收，并确认锁仍属于同一次续期。
      const claim = file + '.reap-' + createHash('sha256').update(record).digest('hex').slice(0, 16)
      const fd = fs.openSync(claim, 'wx', 0o600)
      try {
        if (fs.readFileSync(file, 'utf8') === record) fs.unlinkSync(file)
      } finally {
        fs.closeSync(fd)
        fs.rmSync(claim, { force: true })
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'EEXIST') throw error
    }
  }

  private originFile(value: string): string {
    return path.join(dshHome(), 'dsh-ent', 'credential-origins', createHash('sha256').update(value).digest('hex'))
  }

  private tokenBase(value: string, initialBase: string): string {
    const dir = path.dirname(this.originFile(value))
    const file = this.originFile(value)
    try { return fs.readFileSync(file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { fs.writeFileSync(file, new URL(initialBase).href, { mode: 0o600, flag: 'wx' }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return fs.readFileSync(file, 'utf8')
  }

  /**
   * 清掉令牌的来源登记。被换掉或者被清掉的令牌不会再被读到；登记要是一直留着，
   * 每小时续一次期的登录一年能在这个目录里堆上万个文件。删不删得掉都不影响登录：真被再读到时会重新登记。
   */
  private forgetOrigins(...values: Array<string | undefined>): void {
    for (const value of values) {
      if (value) fs.rmSync(this.originFile(value), { force: true })
    }
  }

  /**
   * 手里现在能用的访问令牌。先尽量续期；续期没成（断网、dsh-neigong 暂时不通）不打扰，照常把手里的那枚交出去，
   * 由服务端裁决。只想知道「凭据库里现在存的是什么」用 stored()。
   */
  async resolve(forBase = this.config.base): Promise<StoredCredential | undefined> {
    if (forBase === this.config.base) await this.ensureFresh().catch(() => undefined)
    return this.stored(forBase)
  }

  /** 凭据库里现在存的令牌，不续期。判断令牌属于哪个企业时用（这时还不该动它）。 */
  async stored(forBase = this.config.base): Promise<StoredCredential | undefined> {
    if (!forBase || !this.config.base) return undefined
    const initialBase = this.config.base
    let stored = await this.read(this.config.tokenRef)
    if (!stored?.value) {
      try {
        const value = fs.readFileSync(this.tokenPath(), 'utf8').trim()
        if (value) stored = { value, source: 'file' }
      } catch { /* No file-backed credential. */ }
    }
    if (stored?.value && this.tokenBase(stored.value, initialBase) === new URL(forBase).href) return stored
    return undefined
  }

  /** set 记的是一次新登录的令牌；同一次登录里续期换出来的令牌走 rotate，不经过这里。 */
  async set(value: string, base = this.config.base): Promise<void> {
    if (this.tokenBase(value, base) !== new URL(base).href) throw new Error('令牌属于其他企业')
    const credentials = this.ctx.get('credentials')
    if (typeof credentials?.set === 'function') {
      try {
        const replaced = (await this.read(this.config.tokenRef))?.value
        await credentials.set(this.config.tokenRef, value)
        // 进了凭据库就不留明文副本；以前兜底写下的旧令牌文件一并删掉
        fs.rmSync(this.tokenPath(), { force: true })
        await this.restartIdentity(credentials)
        this.forgetOrigins(replaced)
        return
      } catch {
        // 凭据库写不进去时才落到本地文件与 .env
      }
    }
    const file = this.tokenPath()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, `${value}\n`, { mode: 0o600 })
    this.writeEnvToken(value)
  }

  /** 新登录是一个新身份：换一个登录标识，上一次登录的刷新令牌不再属于这次登录。写不进去不影响登录本身。 */
  private async restartIdentity(credentials: { set(ref: string, value: string): Promise<unknown>; unset(ref: string): Promise<unknown> }): Promise<void> {
    this.accessExpiresAt = undefined
    this.accessTtlMs = undefined
    this.lastRefreshError = undefined
    this.clearTokenMeta()
    this.scheduleFresh()
    try {
      const replaced = (await this.read(this.refreshRef()))?.value
      await credentials.unset(this.refreshRef())
      this.forgetOrigins(replaced)
      await credentials.set(this.loginRef(), randomBytes(16).toString('hex'))
    } catch {
      // 没有登录标识时账号指纹退回到用令牌算
    }
  }

  /** 退出登录、令牌被吊销或续期被拒时调用：访问令牌和刷新令牌一起清掉，只留一个等于这次登录还没结束。 */
  async unset(expected?: string): Promise<void> {
    fs.rmSync(this.tokenPath(), { force: true })
    const access = (await this.read(this.config.tokenRef))?.value
    const refresh = (await this.read(this.refreshRef()))?.value
    try {
      const credentials = this.ctx.get('credentials')
      await credentials?.unset(this.config.tokenRef)
      await credentials?.unset(this.refreshRef())
      await credentials?.unset(this.loginRef())
    } catch {
      // 同上
    }
    this.forgetOrigins(access, refresh)
    this.stripEnvToken(expected)
    this.accessExpiresAt = undefined
    this.accessTtlMs = undefined
    this.lastRefreshError = undefined
    this.clearTokenMeta()
    this.scheduleFresh()
  }

  /** 登录时记下刷新令牌和访问令牌的有效时长。要凭据库；调用方先用 hasCredentialStore 判断。 */
  async setRefresh(value: string, base = this.config.base, expiresInSeconds?: number): Promise<void> {
    const credentials = this.ctx.get('credentials')
    if (typeof credentials?.set !== 'function') throw new RefreshRejectedError('没有可用的凭据库，存不了续期用的令牌')
    // 刷新令牌也记着它属于哪个企业
    if (this.tokenBase(value, base) !== new URL(base).href) throw new Error('刷新令牌属于其他企业')
    const replaced = (await this.read(this.refreshRef()))?.value
    await credentials.set(this.refreshRef(), value)
    this.forgetOrigins(replaced)
    this.accessExpiresAt = expiresInSeconds ? Date.now() + expiresInSeconds * 1000 : undefined
    this.accessTtlMs = expiresInSeconds ? expiresInSeconds * 1000 : undefined
    this.lastRefreshError = undefined
    if (this.accessExpiresAt !== undefined && this.accessTtlMs !== undefined) {
      const access = (await this.stored(base))?.value
      if (access) this.writeTokenMeta(access, this.accessExpiresAt, this.accessTtlMs)
    } else {
      this.clearTokenMeta()
    }
    this.scheduleFresh()
  }

  /**
   * 提前多久续期：令牌寿命的十分之一，夹在 5 秒到 2 分钟之间。
   * 寿命配得很短时（管理员可以配成 1 分钟）不能还按 2 分钟算——那样每一次请求都在续期。
   */
  private refreshSkew(): number {
    if (!this.accessTtlMs) return REFRESH_SKEW_MS
    return Math.min(REFRESH_SKEW_MS, Math.max(5_000, this.accessTtlMs / 10))
  }

  /** 现在的续期状态，给诊断和登录状态用。 */
  refreshState(): { lastError?: string; accessExpiresAt?: Date } {
    return {
      ...(this.accessExpiresAt !== undefined ? { accessExpiresAt: new Date(this.accessExpiresAt) } : {}),
      ...(this.lastRefreshError ? { lastError: this.lastRefreshError } : {}),
    }
  }

  /**
   * 让手里的访问令牌保持新鲜，尽量不触发服务端的「过期」：
   *   - 没有刷新令牌：什么都不做（长期令牌，过期由调用方按 401 处理）；
   *   - 距过期还早：什么都不做；
   *   - 快过期、已经过期、或者进程启动后还不知道过期时间：续一次期，新令牌写回凭据库和 .npmrc。
   * 同时到来的调用共用同一次续期。续期失败时抛错，调用方可以退回手里的令牌再试。
   */
  async ensureFresh(): Promise<void> {
    const access = (await this.stored())?.value
    if (!access || (await this.resolveRefresh()) === undefined) return
    this.hydrateMeta(access)
    if (this.accessExpiresAt !== undefined && this.accessExpiresAt - this.refreshSkew() > Date.now()) return
    await this.rotate()
  }

  /**
   * 让每一处「读这枚访问令牌」都在读之前先续期，包括不走本插件 HTTP 客户端的模型路由——
   * 它每次请求直接向凭据库要令牌。只靠定时续期的话，两次检查之间凭据库里的令牌可能已经过期
   * （访问令牌寿命配得短时能到几十秒），模型调用会失败，还提示员工去重新登录，而手里的刷新令牌其实还有效。
   * 做法是给凭据服务的 resolve 包一层。凭据服务重新加载后包装会掉，所以定时器里还会再调用本方法：
   * 先探一下，包装还在就什么都不做。同时到来的调用共用一次。
   */
  keepReadsFresh(): Promise<void> {
    this.guarding ??= this.guardReads().finally(() => {
      this.guarding = undefined
    })
    return this.guarding
  }

  private async guardReads(): Promise<void> {
    const credentials = this.ctx.get('credentials')
    if (typeof credentials?.resolve !== 'function') return
    if ((await credentials.resolve(PROBE_REF))?.value === PROBE_ACK) return
    if (this.disposed) return
    this.restoreReads?.()
    const descriptor = Object.getOwnPropertyDescriptor(credentials, 'resolve')
    const readOriginal: ReadCredential = credentials.resolve.bind(credentials)
    this.rawResolve = readOriginal
    const guarded = async (ref: string): Promise<StoredCredential | undefined> => {
      if (ref === PROBE_REF) return { value: PROBE_ACK, source: 'dsh-enterprise-connect' }
      if (!this.disposed && ref === this.config.tokenRef) await this.ensureFresh().catch(() => undefined)
      return readOriginal(ref)
    }
    credentials.resolve = guarded
    this.restoreReads = () => {
      if (Object.getOwnPropertyDescriptor(credentials, 'resolve')?.value !== guarded) return
      if (descriptor) Object.defineProperty(credentials, 'resolve', descriptor)
      else delete credentials.resolve
    }
  }

  /**
   * 到「该续期」的那一刻自动续一次，凭据库和 .npmrc 里的令牌不会等到过期之后才换。
   * 定时器只是提前量：电脑休眠醒来后它可能晚触发，真正保证不断的是每次读令牌之前的续期。
   */
  private scheduleFresh(): void {
    clearTimeout(this.freshTimer)
    this.freshTimer = undefined
    if (this.disposed || this.accessExpiresAt === undefined) return
    const wait = Math.max(this.accessExpiresAt - this.refreshSkew() - Date.now(), 1_000)
    this.freshTimer = setTimeout(() => {
      this.freshTimer = undefined
      void this.ensureFresh().catch(() => undefined)
    }, wait)
    this.freshTimer.unref()
  }

  /** 切换企业服务器时清理内存中的续期状态与定时器，避免旧企业的过期时间与调度串到新企业。 */
  clearRefreshState(): void {
    this.accessExpiresAt = undefined
    this.accessTtlMs = undefined
    this.lastRefreshError = undefined
    clearTimeout(this.freshTimer)
    this.freshTimer = undefined
  }

  /** 插件停用时调用：不再自动续期。 */
  dispose(): void {
    this.disposed = true
    this.restoreReads?.()
    this.restoreReads = undefined
    clearTimeout(this.freshTimer)
    this.freshTimer = undefined
  }

  /**
   * 立刻续一次期，返回新的访问令牌。服务端明确拒绝（这次登录已作废，或服务端关了自动续期）时
   * 清掉两个令牌并返回 undefined；网络问题抛错，令牌保留，下次再试。
   */
  forceRefresh(): Promise<string | undefined> {
    return this.rotate()
  }

  private rotate(): Promise<string | undefined> {
    const targetBase = this.config.base
    if (!targetBase) return Promise.resolve(undefined)
    if (this.rotating?.base === targetBase) return this.rotating.promise
    let entry: { base: string; promise: Promise<string | undefined> }
    const promise = (async () => {
      const initialRefresh = await this.resolveRefresh(targetBase)
      if (!initialRefresh || this.disposed || this.config.base !== targetBase) return undefined
      return this.withRefreshLock(async () => {
        if (this.disposed || this.config.base !== targetBase) return undefined
        const refreshToken = await this.resolveRefresh(targetBase)
        if (!refreshToken) return undefined
        const accessToken = (await this.stored(targetBase))?.value
        // 另一个进程（如 Desktop 与 CLI 并行）在我们等锁期间已经完成了轮换：直接复用它换出的新令牌，绝不重复提交旧刷新令牌
        if (refreshToken !== initialRefresh && accessToken) {
          if (this.disposed || this.config.base !== targetBase) return undefined
          this.accessExpiresAt = undefined
          this.accessTtlMs = undefined
          this.hydrateMeta(accessToken)
          this.lastRefreshError = undefined
          await this.syncNpmrc(accessToken, targetBase).catch(() => false)
          return accessToken
        }
        try {
          const grant = await requestRefresh({ ...this.config, base: targetBase }, refreshToken, this.fetchImpl)
          const currentRefresh = (await this.read(this.refreshRef()))?.value
          // 续期请求在途期间若员工切换了服务器或重新登录/退出，不再用旧企业的响应覆写凭据与来源登记。
          if (this.disposed || this.config.base !== targetBase || currentRefresh !== refreshToken) {
            return undefined
          }
          const credentials = this.ctx.get('credentials')
          if (typeof credentials?.set !== 'function') throw new RefreshRejectedError('没有可用的凭据库，续期换出来的令牌无处存放')
          // 先存刷新令牌再存访问令牌：两步之间进程挂掉的话，下一次续期还能接上；反过来会让旧刷新令牌被用第二次。
          // 两枚都当场登记属于发起本次续期的企业地址，绝不重读已可能变更的 this.config.base。
          this.tokenBase(grant.refreshToken, targetBase)
          await credentials.set(this.refreshRef(), grant.refreshToken)
          if (this.disposed || this.config.base !== targetBase) return undefined
          this.tokenBase(grant.accessToken, targetBase)
          // 沿用登录时的标识：账号指纹不变
          await credentials.set(this.config.tokenRef, grant.accessToken)
          this.forgetOrigins(refreshToken, accessToken)
          if (this.disposed || this.config.base !== targetBase) return undefined
          this.accessExpiresAt = Date.now() + grant.expiresInSeconds * 1000
          this.accessTtlMs = grant.expiresInSeconds * 1000
          this.lastRefreshError = undefined
          this.writeTokenMeta(grant.accessToken, this.accessExpiresAt, this.accessTtlMs)
          this.scheduleFresh()
          await this.syncNpmrc(grant.accessToken, targetBase).catch(() => false)
          return grant.accessToken
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (error instanceof RefreshRejectedError) {
            // 仅在仍处于同一企业且凭据库里仍是本次提交的刷新令牌时才清理，避免误清切换后的新企业登录
            const currentRefresh = (await this.read(this.refreshRef()))?.value
            if (this.config.base === targetBase && currentRefresh === refreshToken) {
              await this.unset().catch(() => undefined)
              this.lastRefreshError = message
            }
            return undefined
          }
          if (this.config.base === targetBase) this.lastRefreshError = message
          throw error
        }
      })
    })().finally(() => {
      if (this.rotating === entry) this.rotating = undefined
    })
    entry = { base: targetBase, promise }
    this.rotating = entry
    return promise
  }

  private writeEnvToken(value: string): void {
    const file = this.envPath()
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    const kept = before.split(/\r?\n/).filter(line => line.trim() && !line.startsWith(`${this.config.tokenRef}=`))
    const after = `${[...kept, `${this.config.tokenRef}=${value}`].join('\n')}\n`
    if (after === before) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, after, { mode: 0o600 })
  }

  private stripEnvToken(expected?: string): void {
    const file = this.envPath()
    if (!fs.existsSync(file)) return
    const prefix = `${this.config.tokenRef}=`
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    const hit = lines.find(line => line.startsWith(prefix))
    if (!hit) return
    if (expected !== undefined && hit.slice(prefix.length) !== expected) return
    fs.writeFileSync(file, lines.filter(line => line !== hit).join('\n'), { mode: 0o600 })
  }

  pendingPath(): string {
    return path.join(dshHome(), 'dsh-ent', 'token.pending')
  }

  async importPending(): Promise<boolean> {
    const file = this.pendingPath()
    if (!fs.existsSync(file)) return false
    const token = fs.readFileSync(file, 'utf8').trim()
    if (!token) {
      fs.unlinkSync(file)
      return false
    }
    await this.set(token)
    fs.unlinkSync(file)
    return true
  }

  /** 服务端说这枚令牌已经不能用（被吊销、被停用）：它还是手里那一枚的话，把这次登录清掉。 */
  async invalidate(failedToken: string): Promise<boolean> {
    const current = await this.stored()
    if (current?.value !== failedToken) return false
    await this.unset(failedToken)
    return true
  }

  /** 把企业作用域与令牌写进 profile 的 .npmrc，其它行原样保留；内容没变就不写。返回是否改动了文件。 */
  async syncNpmrc(token: string, forBase = this.config.base): Promise<boolean> {
    if (!forBase || forBase !== this.config.base) return false
    const file = npmrcPath(this.ctx)
    const entries = npmrcEntries({ ...this.config, base: forBase }, token)
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    const kept = before.split(/\r?\n/).filter(line => line && !entries.has(line.split('=', 1)[0]))
    const after = [...kept, ...[...entries].map(([key, value]) => `${key}=${value}`)].join('\n') + '\n'
    if (after === before) return false
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, after, { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    return true
  }

  async npmrcMatches(token: string): Promise<boolean> {
    return npmrcState(this.ctx, this.config, token) === 'ok'
  }
}
