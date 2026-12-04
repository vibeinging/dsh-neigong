import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TokenManager } from '../src/token.js'
import { HttpClient } from '../src/http.js'
import { normalizeConfig } from '../src/config.js'
import { ServerSettingsService } from '../src/server-settings.js'

/** 造一个测试用的假令牌：形状和服务端签的一样（访问令牌 ent_at_、刷新令牌 ent_rt_），值是随便起的名字。 */
const fakeToken = (kind: 'at' | 'rt', name: string) => `ent_${kind}_${name}`
const ACCESS = credentialRef('ENT_TOKEN')
const REFRESH = credentialRef(`${ACCESS}_REFRESH`)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** 服务端续期成功的响应。 */
const grantBody = (accessName: string, refreshName: string, expiresIn = 3600) => ({
  access_token: fakeToken('at', accessName), token_type: 'Bearer', expires_in: expiresIn,
  refresh_token: fakeToken('rt', refreshName), refresh_expires_in: 604_800, scopes: [], client_kind: 'dsh',
})
const refreshCalls = (seen: { url: string }[]) => seen.filter(r => r.url.endsWith('/api/auth/refresh')).length

/** 按凭据名存取的假凭据库。 */
function fakeStore() {
  const values = new Map<string, string>()
  const credentials = {
    resolve: async (ref: string) => (values.has(ref) ? { value: values.get(ref)!, source: 'store' } : undefined),
    set: async (ref: string, value: string) => { values.set(ref, value) },
    unset: async (ref: string) => { values.delete(ref) },
  }
  return { values, credentials }
}
type Store = ReturnType<typeof fakeStore>

/**
 * 一次自动续期的登录：临时 DSH_HOME（令牌来源登记、.npmrc 都写在里面，不碰开发者自己的文件），
 * 一对访问令牌 + 刷新令牌，以及一个按脚本回应的 fetch。
 */
async function renewableLogin() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-refresh-'))
  vi.stubEnv('DSH_HOME', home)
  const npmrc = path.join(home, '.npmrc')
  vi.stubEnv('NPM_CONFIG_USERCONFIG', npmrc)
  const store = fakeStore()
  const config = normalizeConfig({ base: 'http://a.local', version: '1.2.3' })
  const host = { current: store }
  const ctx = { get: () => host.current.credentials } as unknown as ConstructorParameters<typeof TokenManager>[0]
  const tokens = new TokenManager(ctx, config)
  await tokens.set(fakeToken('at', 'one'), config.base)
  await tokens.setRefresh(fakeToken('rt', 'one'), config.base, 3600)
  const seen: { url: string; authorization: string | null; body: Record<string, unknown> | undefined }[] = []
  let respond: (url: string, authorization: string | null, body: Record<string, unknown> | undefined) => Response = () => {
    throw new Error('脚本里没有安排这个请求')
  }
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const authorization = new Headers(init?.headers).get('authorization')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    seen.push({ url, authorization, body })
    return respond(url, authorization, body)
  }))
  /** 进程重启：凭据库里的东西都还在，但内存里记的访问令牌到期时间没了。 */
  const restart = () => new TokenManager(ctx, config)
  /** 来源登记目录里的文件数：每枚见过的令牌一个。 */
  const origins = () => (fs.existsSync(path.join(home, 'dsh-ent', 'credential-origins')) ? fs.readdirSync(path.join(home, 'dsh-ent', 'credential-origins')).length : 0)
  return {
    config, tokens, store, host, seen, npmrc, home, origins, http: new HttpClient(tokens), restart,
    on: (fn: typeof respond) => { respond = fn },
  }
}

/** 只接管 Date 和定时器：时间可以拨快，到期前那次自动续期的定时器也能拨出来。 */
const fakeClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

/** 续期的响应脚本：访问令牌 60 秒，每次续期换一对新令牌。 */
const renewable = (on: Awaited<ReturnType<typeof renewableLogin>>['on'], started: () => number) => {
  let renewals = 0
  on(url => (url.endsWith('/api/auth/refresh') ? (renewals++, json(grantBody(`n${renewals}`, `n${renewals}`, 60))) : json({ ok: true })))
  return { renewals: () => renewals, started }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('设备登录的自动续期', () => {
  it('续期换了访问令牌之后账号指纹不变；重新登录才换', async () => {
    const { tokens, http, on } = await renewableLogin()
    on(url => (url.endsWith('/api/auth/refresh') ? json(grantBody('two', 'two')) : json({ ok: true })))
    const before = await http.scope()
    expect(await tokens.forceRefresh()).toBe(fakeToken('at', 'two'))
    const after = await http.scope()
    // 多账号隔离靠这个指纹认「是不是同一个账号」。它要是跟着令牌变，员工睡一觉醒来就被当成换了人
    expect(after.key).toBe(before.key)
    expect(after.token).toBe(fakeToken('at', 'two'))
    await tokens.set(fakeToken('at', 'relogin'))
    expect((await http.scope()).key).not.toBe(before.key)
  })

  it('进程重启后命中持久化的过期元数据时不重复续期；元数据缺失时安全续一次期且不报账号切换', async () => {
    const { tokens, restart, seen, npmrc, on } = await renewableLogin()
    let renewals = 0
    on(url => (url.endsWith('/api/auth/refresh') ? (renewals++, json(grantBody('two', 'two'))) : json({ ok: true })))
    // 重启后 token-meta.json 仍在且距离过期还有近一小时：跳过无谓的续期
    const warmRestarted = restart()
    const warmHttp = new HttpClient(warmRestarted)
    const warmScope = await warmHttp.scope()
    expect((await warmHttp.fetch('/api/test', {}, 30_000, warmScope)).status).toBe(200)
    expect(renewals, '持久化元数据表明当前访问令牌仍新鲜，重启不触发多余续期').toBe(0)

    // 删掉元数据文件模拟旧版本升级或元数据丢失：首次读取先续一次期且账号指纹不变
    fs.rmSync(tokens.tokenMetaPath(), { force: true })
    const coldRestarted = restart()
    const before = await new HttpClient(coldRestarted).scope()
    const http = new HttpClient(coldRestarted)
    expect((await http.fetch('/api/test', {}, 30_000, before)).status).toBe(200)
    expect(renewals, '没有元数据时第一次读先续一次期').toBe(1)
    expect(seen.filter(r => r.url.endsWith('/api/test')).at(-1)?.authorization).toBe(`Bearer ${fakeToken('at', 'two')}`)
    // 一小时之内再发：不再续期
    await http.fetch('/api/test', {}, 30_000, before)
    expect(renewals).toBe(1)
    // 新令牌也同步进了 profile 的 .npmrc：pnpm 装插件用的是它
    expect(fs.readFileSync(npmrc, 'utf8')).toContain(`_authToken=${fakeToken('at', 'two')}`)
  })

  it('跨进程并发续期时通过文件锁串行，只发一次 /api/auth/refresh 并复用新令牌', async () => {
    const { restart, store, on } = await renewableLogin()
    let renewals = 0
    on((url) => {
      if (url.endsWith('/api/auth/refresh')) {
        renewals++
        return json(grantBody(`p${renewals}`, `p${renewals}`))
      }
      return json({ ok: true })
    })
    // 模拟 Desktop 与 CLI 两个独立 TokenManager 实例同时触发续期
    const procA = restart()
    const procB = restart()
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/api/auth/refresh')) {
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      return originalFetch(input as any, init)
    }))
    const [tokenA, tokenB] = await Promise.all([procA.forceRefresh(), procB.forceRefresh()])
    expect(renewals, '第二个进程拿锁后发现刷新令牌已轮换，绝不重复提交旧刷新令牌').toBe(1)
    expect(tokenA).toBe(fakeToken('at', 'p1'))
    expect(tokenB).toBe(fakeToken('at', 'p1'))
    expect(store.values.get(ACCESS)).toBe(fakeToken('at', 'p1'))
    expect(store.values.get(REFRESH)).toBe(fakeToken('rt', 'p1'))
  })

  it('访问令牌寿命很短时，提前续期的时间跟着缩短，不会每一次请求都在续期', async () => {
    // 只接管 Date：让时间可以拨快
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { tokens, http, on } = await renewableLogin()
      // 登录时服务端给的访问令牌只活 60 秒（管理员可以把有效时长配到这么短）
      await tokens.setRefresh(fakeToken('rt', 'one'), tokens.config.base, 60)
      let renewals = 0
      on(url => (url.endsWith('/api/auth/refresh') ? (renewals++, json(grantBody('two', 'two', 60))) : json({ ok: true })))
      await http.fetch('/api/first')
      await http.fetch('/api/second')
      // 固定按提前 2 分钟算的话，60 秒的令牌每次请求都会续期
      expect(renewals, '刚续出来的令牌还有五十多秒，不该续期').toBe(0)
      vi.setSystemTime(Date.now() + 55_000)
      await http.fetch('/api/third')
      expect(renewals, '只剩 5 秒了，发请求前先续期').toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('到期前自动续期一次，不用等到有人来读', async () => {
    fakeClock()
    const opened = await renewableLogin()
    const script = renewable(opened.on, () => 0)
    try {
      // 60 秒的访问令牌提前 6 秒续期：凭据库和 .npmrc 里的令牌不会等到过期之后才换
      await opened.tokens.setRefresh(fakeToken('rt', 'one'), opened.config.base, 60)
      await vi.advanceTimersByTimeAsync(53_000)
      expect(script.renewals()).toBe(0)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(script.renewals(), '到了该续期的那一刻').toBe(1)
      expect(opened.store.values.get(ACCESS)).toBe(fakeToken('at', 'n1'))
      expect(fs.readFileSync(opened.npmrc, 'utf8')).toContain(`_authToken=${fakeToken('at', 'n1')}`)
      // 上一枚是 54 秒前换的，再过 54 秒又该续了
      await vi.advanceTimersByTimeAsync(53_000)
      expect(script.renewals()).toBe(2)
      // 退出登录之后不再自动续期
      await opened.tokens.unset()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(script.renewals()).toBe(2)
    } finally {
      opened.tokens.dispose()
    }
  })

  it('作用域属于另一个账号时拒绝发请求', async () => {
    const { tokens, http, seen } = await renewableLogin()
    const scope = await http.scope()
    await tokens.set(fakeToken('at', 'someone-else'))
    await expect(http.fetch('/api/test', {}, 30_000, scope)).rejects.toThrow('企业账号已切换')
    expect(seen).toEqual([])
  })

  it('服务端说访问令牌过期：强制续一次期再重试', async () => {
    const { tokens, http, seen, on } = await renewableLogin()
    on((url, authorization, body) => {
      if (url.endsWith('/api/auth/refresh')) return json(grantBody(body?.refresh_token === fakeToken('rt', 'one') ? 'two' : 'three', 'next'))
      // 电脑睡醒后本地以为还有效、服务端已经判过期
      if (authorization === `Bearer ${fakeToken('at', 'two')}`) return json({ code: 'token_expired' }, 401)
      return json({ ok: true })
    })
    await tokens.forceRefresh()
    expect((await http.fetch('/api/test')).status).toBe(200)
    expect(seen.at(-1)?.authorization).toBe(`Bearer ${fakeToken('at', 'three')}`)
    expect((await tokens.stored())?.value, '重试用的新令牌也要写回凭据库').toBe(fakeToken('at', 'three'))
  })

  it('服务端说过期、续期又遇到网络问题：令牌保留，401 原样交回', async () => {
    const { http, store, on } = await renewableLogin()
    on((url) => {
      if (url.endsWith('/api/auth/refresh')) throw new TypeError('fetch failed')
      return json({ code: 'token_expired' }, 401)
    })
    expect((await http.fetch('/api/test')).status).toBe(401)
    // 断网不是登录作废：刷新令牌要留着，网络恢复后再续
    expect(store.values.get(ACCESS)).toBe(fakeToken('at', 'one'))
    expect(store.values.get(REFRESH)).toBe(fakeToken('rt', 'one'))
  })

  it('服务端说令牌被吊销：清掉这次登录，不去续期', async () => {
    const { http, store, seen, on } = await renewableLogin()
    on(() => json({ code: 'token_revoked' }, 401))
    expect((await http.fetch('/api/test')).status).toBe(401)
    expect(store.values.size, '被吊销的登录什么都不该留').toBe(0)
    expect(refreshCalls(seen), '被吊销的令牌续期也只会被拒').toBe(0)
  })

  it('续期被拒：两个令牌和登录标识一起清掉', async () => {
    const { tokens, http, store } = await renewableLogin()
    expect(await http.scope().then(scope => scope.key)).toMatch(/^[0-9a-f]{64}$/)
    // 把这次登录直接判成作废：服务端对这枚刷新令牌回 invalid_grant
    await tokens.setRefresh(fakeToken('rt', 'reused'), tokens.config.base)
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'invalid_grant', error_description: '这枚刷新令牌已经被用过' }, 401)))
    expect(await tokens.forceRefresh()).toBeUndefined()
    expect(store.values.size, '这次登录已经作废，什么都不该留').toBe(0)
    expect(await tokens.stored()).toBeUndefined()
    expect(await tokens.resolveLoginId()).toBeUndefined()
    expect(tokens.refreshState().lastError).toMatch(/已经被用过/)
  })

  it('续期遇到网络问题：令牌保留', async () => {
    const { tokens, store } = await renewableLogin()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(tokens.forceRefresh()).rejects.toThrow(/没能续期/)
    expect(store.values.get(ACCESS)).toBe(fakeToken('at', 'one'))
    expect(await tokens.resolveRefresh()).toBe(fakeToken('rt', 'one'))
  })

  it('换了企业服务器地址后，不拿原来的刷新令牌去续', async () => {
    const { config, tokens, seen } = await renewableLogin()
    config.base = 'http://b.local'
    expect(await tokens.resolveRefresh()).toBeUndefined()
    await tokens.ensureFresh()
    expect(seen, '旧企业的刷新令牌不能发给新企业').toEqual([])
  })

  it('被换掉、被清掉的令牌不再占着来源登记：目录不随续期次数增长', async () => {
    const { tokens, origins, on } = await renewableLogin()
    let serial = 0
    on(url => (url.endsWith('/api/auth/refresh') ? json(grantBody(`r${++serial}`, `s${serial}`)) : json({ ok: true })))
    expect(origins(), '访问令牌、刷新令牌各一条').toBe(2)
    for (let i = 0; i < 3; i += 1) await tokens.forceRefresh()
    // 每小时续一次期的登录，不清理的话一年能在这里堆上万个文件
    expect(origins(), '续期换掉旧令牌之后还是两条').toBe(2)
    await tokens.set(fakeToken('at', 'relogin'), tokens.config.base)
    await tokens.setRefresh(fakeToken('rt', 'relogin'), tokens.config.base)
    expect(origins(), '重新登录之后还是两条').toBe(2)
    await tokens.unset()
    expect(origins(), '退出登录之后一条不剩').toBe(0)
  })

  it('不是经登录得到的令牌没有登录标识：账号指纹仍按令牌算，和以前一样', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-legacy-'))
    vi.stubEnv('DSH_HOME', home)
    const config = normalizeConfig({ base: 'http://a.local' })
    const tokens = new TokenManager({ get: () => undefined } as unknown as ConstructorParameters<typeof TokenManager>[0], config)
    await tokens.set('legacy-value')
    const scope = await new HttpClient(tokens).scope()
    expect(scope.key).toBe(createHash('sha256').update(JSON.stringify(['http://a.local', 'legacy-value'])).digest('hex'))
    // 没有刷新令牌：ensureFresh 什么都不做
    await tokens.ensureFresh()
  })
})

describe('模型路由直接向凭据库要令牌', () => {
  it('插件停用后卸下读包装，重载后由新实例负责续期', async () => {
    const { tokens, store, restart } = await renewableLogin()
    const original = store.credentials.resolve
    const first = vi.spyOn(tokens, 'ensureFresh')
    await tokens.keepReadsFresh()
    tokens.dispose()
    expect(store.credentials.resolve).toBe(original)
    const reloaded = restart()
    const second = vi.spyOn(reloaded, 'ensureFresh')
    try {
      await reloaded.keepReadsFresh()
      await store.credentials.resolve(ACCESS)
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)
    } finally {
      reloaded.dispose()
    }
  })

  it('活进程持有刷新锁时，等待超时保留令牌，不再发起续期请求', async () => {
    const { tokens, seen, store } = await renewableLogin()
    fakeClock()
    try {
      const file = tokens.refreshLockPath()
      fs.writeFileSync(file, `${process.pid}\n${Date.now()}\n`)
      const old = new Date(Date.now() - 60_000)
      fs.utimesSync(file, old, old)
      const pending = expect(tokens.forceRefresh()).rejects.toThrow('正在续期')
      await vi.advanceTimersByTimeAsync(16_000)
      await pending
      expect(fs.existsSync(file)).toBe(true)
      expect(store.values.get(REFRESH)).toBe(fakeToken('rt', 'one'))
      expect(refreshCalls(seen)).toBe(0)
    } finally {
      tokens.dispose()
    }
  })

  it('令牌过期后、定时器还没到点：读之前先续期，读到的是新令牌', async () => {
    const { tokens, store, on } = await renewableLogin()
    const script = renewable(on, () => 0)
    await tokens.keepReadsFresh()
    fakeClock()
    try {
      // 访问令牌只有 60 秒；定时器在 54 秒处，而此时已经过去 61 秒（比如电脑刚休眠醒来）
      await tokens.setRefresh(fakeToken('rt', 'one'), tokens.config.base, 60)
      vi.setSystemTime(Date.now() + 61_000)
      // 模型路由不认识本插件，它只认识凭据服务
      expect((await store.credentials.resolve(ACCESS))?.value).toBe(fakeToken('at', 'n1'))
      expect(script.renewals()).toBe(1)
      // 刚换的令牌还早：再读不续期
      await store.credentials.resolve(ACCESS)
      expect(script.renewals()).toBe(1)
    } finally {
      tokens.dispose()
    }
  })

  it('resolve 先续期再读；stored 只看存的是什么；别的凭据名原样放行', async () => {
    const { tokens, store, on } = await renewableLogin()
    const script = renewable(on, () => 0)
    await tokens.keepReadsFresh()
    fakeClock()
    try {
      await tokens.setRefresh(fakeToken('rt', 'one'), tokens.config.base, 60)
      vi.setSystemTime(Date.now() + 61_000)
      expect((await tokens.stored())?.value, 'stored 不该动它').toBe(fakeToken('at', 'one'))
      expect((await store.credentials.resolve('SOMETHING_ELSE'))).toBeUndefined()
      expect(script.renewals()).toBe(0)
      expect((await tokens.resolve())?.value).toBe(fakeToken('at', 'n1'))
      expect(script.renewals()).toBe(1)
    } finally {
      tokens.dispose()
    }
  })

  it('包装只挂一层；凭据服务换了之后重新挂，本插件自己的读也跟过去', async () => {
    const { tokens, store, host, seen } = await renewableLogin()
    await tokens.keepReadsFresh()
    const wrapped = store.credentials.resolve
    await tokens.keepReadsFresh()
    expect(store.credentials.resolve, '第二次不该再包一层').toBe(wrapped)
    // 凭据服务重新加载：是一个新实例，上面没有包装
    const reloaded: Store = fakeStore()
    reloaded.values.set(ACCESS, fakeToken('at', 'moved'))
    reloaded.values.set(REFRESH, fakeToken('rt', 'moved'))
    const original = reloaded.credentials.resolve
    host.current = reloaded
    expect((await tokens.stored())?.value, '换实例之后、重新挂之前，本插件读到的还是旧实例里的').toBe(fakeToken('at', 'one'))
    await tokens.keepReadsFresh()
    expect(reloaded.credentials.resolve).not.toBe(original)
    expect((await tokens.stored())?.value).toBe(fakeToken('at', 'moved'))
    expect(seen).toEqual([])
  })
})

describe('接真实的凭据服务', () => {
  it('别的插件通过它读这枚令牌，同样先续期', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ent-credentials-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('NPM_CONFIG_USERCONFIG', path.join(home, '.npmrc'))
    const root = new Context()
    const fiber = root.plugin(LocalCredentialProvider, { path: path.join(home, '.credentials.yaml'), dshHome: home, watch: false })
    await fiber
    try {
      // 两个插件各在自己的上下文里，拿到的是同一个凭据服务的两个引用
      const plugin = root.extend()
      const consumer = root.extend()
      const config = normalizeConfig({ base: 'http://a.local', version: '1.2.3' })
      const tokens = new TokenManager(plugin as unknown as ConstructorParameters<typeof TokenManager>[0], config)
      await tokens.set(fakeToken('at', 'one'), config.base)
      await tokens.setRefresh(fakeToken('rt', 'one'), config.base, 60)
      // 模型路由那样的读者：包装之前就拿到的引用，每次用的时候现取也一样
      const held = consumer.get('credentials')
      if (!held) throw new Error('credential service was not mounted')
      const seen: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
        seen.push(String(input))
        return String(input).endsWith('/api/auth/refresh') ? json(grantBody('two', 'two', 60)) : json({ ok: true })
      }))
      await tokens.keepReadsFresh()
      fakeClock()
      vi.setSystemTime(Date.now() + 61_000)
      expect((await held.resolve(ACCESS))?.value).toBe(fakeToken('at', 'two'))
      expect((await consumer.credentials.resolve(ACCESS))?.value).toBe(fakeToken('at', 'two'))
      expect(await consumer.credentials.resolve(credentialRef('SOMETHING_ELSE'))).toBeUndefined()
      expect(seen.filter(url => url.endsWith('/api/auth/refresh'))).toHaveLength(1)
      // 本插件自己读凭据走的是没包装的那个：没有绕回自己
      expect((await tokens.stored())?.value).toBe(fakeToken('at', 'two'))
      tokens.dispose()
    } finally {
      vi.useRealTimers()
      await fiber.dispose()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('续期请求在途期间切换到另一台服务器，不会把旧服务器签发的令牌登记给新服务器', async () => {
    const { config, tokens, store, npmrc } = await renewableLogin()
    const settings = new ServerSettingsService(config, tokens, async () => {})
    let releaseRefresh!: (resp: Response) => void
    let startedRefresh!: () => void
    const refreshStarted = new Promise<void>(resolve => { startedRefresh = resolve })
    tokens.fetchImpl = (async (input: unknown) => {
      expect(String(input)).toBe('http://a.local/api/auth/refresh')
      startedRefresh()
      return new Promise<Response>(resolve => { releaseRefresh = resolve })
    }) as typeof fetch

    const inflight = tokens.forceRefresh()
    await refreshStarted
    // 员工在 A 的续期回包前切换到企业 B
    await settings.save('http://b.local')
    expect(config.base).toBe('http://b.local')

    releaseRefresh(json(grantBody('from-a', 'from-a', 3600)))
    expect(await inflight).toBeUndefined()
    // A 签发的令牌既没有写入 B 的凭据，也没有登记成 B 的来源或写入 B 的 .npmrc
    expect(await tokens.stored('http://b.local')).toBeUndefined()
    expect(await tokens.resolveRefresh('http://b.local')).toBeUndefined()
    expect(store.values.get(ACCESS)).toBe(fakeToken('at', 'one'))
    expect(store.values.get(REFRESH)).toBe(fakeToken('rt', 'one'))
    expect(fs.existsSync(npmrc)).toBe(false)

    // 再测一种：切到 B 后已登录 B，随后 A 的在途续期被拒，也不应误清 B 的登录
    await settings.save('http://a.local')
    await tokens.set(fakeToken('at', 'a2'), 'http://a.local')
    await tokens.setRefresh(fakeToken('rt', 'a2'), 'http://a.local', 3600)
    let releaseReject!: (resp: Response) => void
    let startedReject!: () => void
    const rejectStarted = new Promise<void>(resolve => { startedReject = resolve })
    tokens.fetchImpl = (async () => {
      startedReject()
      return new Promise<Response>(resolve => { releaseReject = resolve })
    }) as typeof fetch

    const inflightReject = tokens.forceRefresh()
    await rejectStarted
    await settings.save('http://b.local')
    await tokens.set(fakeToken('at', 'b1'), 'http://b.local')
    await tokens.setRefresh(fakeToken('rt', 'b1'), 'http://b.local', 3600)

    releaseReject(json({ error: 'invalid_grant' }, 401))
    expect(await inflightReject).toBeUndefined()
    expect((await tokens.stored('http://b.local'))?.value).toBe(fakeToken('at', 'b1'))
    expect(await tokens.resolveRefresh('http://b.local')).toBe(fakeToken('rt', 'b1'))
    tokens.dispose()
  })
})
