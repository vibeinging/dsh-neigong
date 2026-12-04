import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dshHost, HttpClient } from "../src/http.js";
import { TokenManager } from "../src/token.js";
import { normalizeConfig } from "../src/config.js";

test("http resolves credentials per request and invalidates revoked token", async () => {
  const values = new Map<string, string>([["ENT_TOKEN", "old"]]);
  // 按凭据名存取：真实的凭据库也靠名字区分访问令牌和刷新令牌
  const credentials = {
    async resolve(ref: string) { return values.has(ref) ? { value: values.get(ref)!, source: "store" } : undefined; },
    async set(ref: string, value: string) { values.set(ref, value); },
    async unset(ref: string) { values.delete(ref); },
  };
  const ctx = { get: () => credentials };
  const tokens = new TokenManager(ctx as any, normalizeConfig({ base: "http://localhost", version: "1.2.3" }));
  const http = new HttpClient(tokens);
  let headers: Headers | undefined;
  globalThis.fetch = async (_url, init) => {
    headers = new Headers(init?.headers);
    return new Response(JSON.stringify({ code: "token_revoked" }), { status: 401 });
  };
  await http.fetch("/api/test");
  assert.equal(headers?.get("authorization"), "Bearer old");
  assert.equal(headers?.get("x-ent-client"), "dsh-enterprise-connect/1.2.3");
  assert.equal(headers?.get("x-ent-host"), "cli");
  assert.equal(values.has("ENT_TOKEN"), false);
});

test("Desktop 宿主上报版本，CLI 上报 cli", () => {
  assert.equal(dshHost({}), "cli");
  assert.equal(dshHost({ electron: "44.7.0" }), "desktop/44.7.0");
  const previous = process.env.DSH_DESKTOP_VERSION;
  process.env.DSH_DESKTOP_VERSION = "0.2.1-rc.5";
  try {
    assert.equal(dshHost({ electron: "44.7.0" }), "desktop/0.2.1-rc.5");
  } finally {
    if (previous === undefined) delete process.env.DSH_DESKTOP_VERSION;
    else process.env.DSH_DESKTOP_VERSION = previous;
  }
});

/** 造一个测试用的假令牌：形状和服务端签的一样（访问令牌 ent_at_、刷新令牌 ent_rt_），值是随便起的名字。 */
const fakeToken = (kind: "at" | "rt", name: string) => `ent_${kind}_${name}`;
const ACCESS = "ENT_TOKEN";
const REFRESH = "ENT_TOKEN_REFRESH";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** 服务端续期成功的响应。 */
const grantBody = (accessName: string, refreshName: string, expiresIn = 3600) => ({
  access_token: fakeToken("at", accessName), token_type: "Bearer", expires_in: expiresIn,
  refresh_token: fakeToken("rt", refreshName), refresh_expires_in: 604_800, scopes: [], client_kind: "dsh",
});

/** 按凭据名存取的假凭据库。 */
function fakeStore() {
  const values = new Map<string, string>();
  const credentials = {
    async resolve(ref: string) { return values.has(ref) ? { value: values.get(ref)!, source: "store" } : undefined; },
    async set(ref: string, value: string) { values.set(ref, value); },
    async unset(ref: string) { values.delete(ref); },
  };
  return { values, credentials };
}

/** 把 .npmrc 指到临时文件：续期会把新令牌同步进去，不能碰开发者自己的 ~/.npmrc。 */
async function withTempNpmrc(fn: () => Promise<void>) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ee-refresh-")), ".npmrc");
  const old = process.env.NPM_CONFIG_USERCONFIG;
  process.env.NPM_CONFIG_USERCONFIG = file;
  try {
    await fn();
  } finally {
    if (old === undefined) delete process.env.NPM_CONFIG_USERCONFIG;
    else process.env.NPM_CONFIG_USERCONFIG = old;
  }
}

/** 建一对「访问令牌 + 刷新令牌」都在凭据库里的令牌管理器。 */
function renewableTokens(store: ReturnType<typeof fakeStore>, accessName: string, refreshName: string) {
  store.values.set(ACCESS, fakeToken("at", accessName));
  store.values.set(REFRESH, fakeToken("rt", refreshName));
  return new TokenManager({ get: () => store.credentials } as any, normalizeConfig({ base: "http://localhost", version: "1.2.3" }));
}

/** 接管 fetch：每个请求交给脚本安排响应，并记下它带的是哪枚令牌。用完要把 globalThis.fetch 还回去。 */
function scriptedFetch() {
  const original = globalThis.fetch;
  const seen: { url: string; authorization: string | null }[] = [];
  let respond: (url: string, authorization: string | null, body: any) => Response = () => { throw new Error("脚本里没有安排这个请求"); };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ url, authorization });
    return respond(url, authorization, init?.body ? JSON.parse(String(init.body)) : undefined);
  }) as typeof fetch;
  return { seen, on: (fn: typeof respond) => { respond = fn; }, restore: () => { globalThis.fetch = original; } };
}

test("自动续期：启动后第一次请求先续期，新令牌写回凭据库与 .npmrc；之后一小时内不再续", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  let renewals = 0;
  s.on((url, _authorization, body) => {
    if (url.endsWith("/api/auth/refresh")) {
      renewals++;
      // 续期请求不带 Bearer：凭据在请求体里，交的是上一枚刷新令牌
      assert.equal(body.refresh_token, fakeToken("rt", "one"));
      return json(grantBody("two", "two"));
    }
    return json({ ok: true });
  });
  try {
    await http.fetch("/api/first");
    await http.fetch("/api/second");
    assert.equal(renewals, 1, "第二次请求距过期还早，不该再续");
    assert.deepEqual(s.seen.map((r) => r.authorization), [null, `Bearer ${fakeToken("at", "two")}`, `Bearer ${fakeToken("at", "two")}`]);
    assert.equal(store.values.get(ACCESS), fakeToken("at", "two"));
    assert.equal(store.values.get(REFRESH), fakeToken("rt", "two"));
    assert.match(fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG!, "utf8"), new RegExp(`_authToken=${fakeToken("at", "two")}`));
  } finally {
    s.restore();
  }
}));

test("访问令牌寿命很短时，提前续期的时间跟着缩短，不会每一次请求都在续期", async (t) => withTempNpmrc(async () => {
  // 只接管 Date：让时间可以拨快
  t.mock.timers.enable({ apis: ["Date"] });
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  // 登录时服务端给的访问令牌只活 60 秒（管理员可以把有效时长配到这么短）
  await tokens.setRefresh(fakeToken("rt", "one"), 60);
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  let renewals = 0;
  s.on((url) => (url.endsWith("/api/auth/refresh") ? (renewals++, json(grantBody("two", "two", 60))) : json({ ok: true })));
  try {
    await http.fetch("/api/first");
    await http.fetch("/api/second");
    // 固定按提前 2 分钟算的话，60 秒的令牌每次请求都会续期
    assert.equal(renewals, 0, "刚续出来的令牌还有五十多秒，不该续期");
    t.mock.timers.tick(55_000);
    await http.fetch("/api/third");
    assert.equal(renewals, 1, "只剩 5 秒了，发请求前先续期");
  } finally {
    s.restore();
  }
}));

test("同时发来的请求共用一次续期", async () => withTempNpmrc(async () => {
  const tokens = renewableTokens(fakeStore(), "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  let renewals = 0;
  s.on((url) => (url.endsWith("/api/auth/refresh") ? (renewals++, json(grantBody("two", "two"))) : json({ ok: true })));
  try {
    await Promise.all([http.fetch("/a"), http.fetch("/b"), http.fetch("/c")]);
    assert.equal(renewals, 1);
    assert.equal(s.seen.filter((r) => r.url.endsWith("/api/auth/refresh")).length, 1);
    assert.ok(s.seen.filter((r) => !r.url.endsWith("/api/auth/refresh")).every((r) => r.authorization === `Bearer ${fakeToken("at", "two")}`));
  } finally {
    s.restore();
  }
}));

test("服务端说访问令牌过期（本地记的时间有偏差）：强制续一次期再重试", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on((url, authorization, body) => {
    if (url.endsWith("/api/auth/refresh")) return json(grantBody(body.refresh_token === fakeToken("rt", "one") ? "two" : "three", "next"));
    // 电脑睡醒后本地以为还有效、服务端已经判过期
    if (authorization === `Bearer ${fakeToken("at", "two")}`) return json({ code: "token_expired" }, 401);
    return json({ ok: true });
  });
  try {
    const response = await http.fetch("/api/test");
    assert.equal(response.status, 200);
    assert.equal(s.seen.at(-1)?.authorization, `Bearer ${fakeToken("at", "three")}`);
    assert.equal(store.values.get(ACCESS), fakeToken("at", "three"), "重试用的新令牌也要写回凭据库");
  } finally {
    s.restore();
  }
}));

test("续期被服务端拒绝：两个令牌一起清掉，请求原样拿到 401", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on((url) => (url.endsWith("/api/auth/refresh") ? json({ error: "invalid_grant", error_description: "这枚刷新令牌已经被用过" }, 401) : json({ code: "token_invalid" }, 401)));
  try {
    const response = await http.fetch("/api/test");
    assert.equal(response.status, 401);
    assert.equal(store.values.size, 0, "这次登录已经作废，访问令牌和刷新令牌都不能留");
    assert.match(tokens.refreshState().lastError ?? "", /已经被用过/);
  } finally {
    s.restore();
  }
}));

test("续期遇到网络问题：令牌保留，用手里的那枚照常发请求", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on((url) => {
    if (url.endsWith("/api/auth/refresh")) throw new TypeError("fetch failed");
    return json({ ok: true });
  });
  try {
    const response = await http.fetch("/api/test");
    assert.equal(response.status, 200);
    assert.equal(s.seen.at(-1)?.authorization, `Bearer ${fakeToken("at", "one")}`);
    assert.equal(store.values.get(REFRESH), fakeToken("rt", "one"), "断网不是登录作废，刷新令牌要留着下次再试");
    assert.match(tokens.refreshState().lastError ?? "", /没能续期/);
  } finally {
    s.restore();
  }
}));

test("服务端说过期、续期又遇到网络问题：令牌保留，401 原样交回", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on((url) => {
    if (url.endsWith("/api/auth/refresh")) throw new TypeError("fetch failed");
    return json({ code: "token_expired" }, 401);
  });
  try {
    const response = await http.fetch("/api/test");
    assert.equal(response.status, 401);
    // 断网不是登录作废：刷新令牌要留着，网络恢复后再续
    assert.equal(store.values.get(ACCESS), fakeToken("at", "one"));
    assert.equal(store.values.get(REFRESH), fakeToken("rt", "one"));
  } finally {
    s.restore();
  }
}));

test("服务端说令牌被吊销：清掉这次登录，不去续期", async () => withTempNpmrc(async () => {
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  // 刚登录完就知道令牌什么时候到期，读之前不必先续一次
  await tokens.setRefresh(fakeToken("rt", "one"), 3600);
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on(() => json({ code: "token_revoked" }, 401));
  try {
    const response = await http.fetch("/api/test");
    assert.equal(response.status, 401);
    assert.equal(store.values.size, 0, "被吊销的登录什么都不该留");
    assert.equal(s.seen.filter((r) => r.url.endsWith("/api/auth/refresh")).length, 0, "被吊销的令牌续期也只会被拒");
  } finally {
    s.restore();
  }
}));

/** 定时器拨到点之后，等它拉起的续期流程跑完（读响应体要几个事件循环）。 */
async function settle(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("模型路由直接向凭据库要令牌：令牌过期后、定时器还没到点，读之前先续期", async (t) => withTempNpmrc(async () => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  // 访问令牌只有 60 秒；定时器在 54 秒处
  await tokens.setRefresh(fakeToken("rt", "one"), 60);
  await tokens.keepReadsFresh();
  const s = scriptedFetch();
  let renewals = 0;
  s.on((url) => (url.endsWith("/api/auth/refresh") ? (renewals++, json(grantBody("two", "two", 60))) : json({ ok: true })));
  try {
    // 此时已经过去 61 秒（比如电脑刚休眠醒来）。模型路由不认识本插件，它只认识凭据服务
    t.mock.timers.tick(61_000);
    assert.equal((await store.credentials.resolve(ACCESS))?.value, fakeToken("at", "two"));
    assert.equal(renewals, 1);
    // 刚换的令牌还早：再读不续期；别的凭据名原样放行
    await store.credentials.resolve(ACCESS);
    assert.equal(await store.credentials.resolve("SOMETHING_ELSE"), undefined);
    assert.equal(renewals, 1);
    // 本插件自己读凭据走的是没包装的那个：没有绕回自己
    assert.equal((await tokens.stored())?.value, fakeToken("at", "two"));
  } finally {
    tokens.dispose();
    s.restore();
  }
}));

test("到期前自动续期一次，不用等到有人来读", async (t) => withTempNpmrc(async () => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const store = fakeStore();
  const tokens = renewableTokens(store, "one", "one");
  // 60 秒的访问令牌提前 6 秒续期：凭据库和 .npmrc 里的令牌不会等到过期之后才换
  await tokens.setRefresh(fakeToken("rt", "one"), 60);
  const s = scriptedFetch();
  let renewals = 0;
  s.on((url) => (url.endsWith("/api/auth/refresh") ? (renewals++, json(grantBody(`n${renewals}`, "next", 60))) : json({ ok: true })));
  try {
    t.mock.timers.tick(53_000);
    await settle(() => renewals > 0);
    assert.equal(renewals, 0);
    t.mock.timers.tick(2_000);
    await settle(() => renewals === 1);
    assert.equal(renewals, 1, "到了该续期的那一刻");
    assert.equal(store.values.get(ACCESS), fakeToken("at", "n1"));
    assert.match(fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG!, "utf8"), new RegExp(`_authToken=${fakeToken("at", "n1")}`));
    // 上一枚是 54 秒处换的，到 108 秒又该续了
    t.mock.timers.tick(55_000);
    await settle(() => renewals === 2);
    assert.equal(renewals, 2);
    // 退出登录之后不再自动续期
    await tokens.unset();
    t.mock.timers.tick(120_000);
    await settle(() => renewals > 2);
    assert.equal(renewals, 2);
  } finally {
    tokens.dispose();
    s.restore();
  }
}));

/** 宿主交给各插件的凭据服务是一个代理：方法每次读出来都包一层，往上面赋值落到本尊。这里照着做一个最小的。 */
function traced<T extends object>(service: T): T {
  return new Proxy(service, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg === receiver ? target : thisArg, args) });
    },
  }) as T;
}

test("凭据服务是代理、而且是包装之前拿到的引用：读之前照样先续期；包装只挂一层", async () => withTempNpmrc(async () => {
  class Store {
    values = new Map<string, string>();
    async resolve(ref: string) { return this.values.has(ref) ? { value: this.values.get(ref)!, source: "store" } : undefined; }
    async set(ref: string, value: string) { this.values.set(ref, value); }
    async unset(ref: string) { this.values.delete(ref); }
  }
  const service = new Store();
  service.values.set(ACCESS, fakeToken("at", "one"));
  service.values.set(REFRESH, fakeToken("rt", "one"));
  // 本插件的上下文，和模型路由所在的插件：各拿到同一个服务的两个引用
  const own = traced(service);
  const held = traced(service);
  const tokens = new TokenManager({ get: () => own } as any, normalizeConfig({ base: "http://localhost", version: "1.2.3" }));
  const http = new HttpClient(tokens);
  const s = scriptedFetch();
  s.on((url) => (url.endsWith("/api/auth/refresh") ? json(grantBody("two", "two")) : json({ ok: true })));
  try {
    await tokens.keepReadsFresh();
    await tokens.keepReadsFresh();
    assert.equal(await held.resolve("SOMETHING_ELSE"), undefined);
    assert.equal(s.seen.length, 0, "读别的凭据名不该惊动任何人");
    // 模型路由只做一件事：向凭据服务要令牌
    assert.equal((await held.resolve(ACCESS))?.value, fakeToken("at", "two"), "进程启动后不知道令牌什么时候到期：读之前先续一次期");
    assert.equal(s.seen.filter((r) => r.url.endsWith("/api/auth/refresh")).length, 1, "包装只挂一层，只续一次");
    assert.equal((await service.resolve(ACCESS))?.value, fakeToken("at", "two"), "两层包装会让本插件读令牌时绕回自己");
    assert.equal((await http.fetch("/api/test")).status, 200);
  } finally {
    tokens.dispose();
    s.restore();
  }
}));
