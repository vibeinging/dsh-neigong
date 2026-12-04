import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCommands } from "../src/commands.js";
import { normalizeConfig } from "../src/config.js";

test("并发 /ee-login 只申请一个设备码", async () => {
  const original = globalThis.fetch;
  let codes = 0;
  let tokens = 0;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/api/device/code")) {
      codes++;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response(JSON.stringify({
        device_code: "device-1",
        user_code: "ABCD-EFGH",
        verification_uri: "http://ee/device",
        verification_uri_complete: "http://ee/device?code=ABCD-EFGH",
        interval: 1,
      }), { headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/api/device/token")) {
      tokens++;
      return new Response(JSON.stringify({ access_token: "ent_at_test", scopes: [], user: { username: "u", department: "d" }, expires_at: "" }), { headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const ctx = { get: () => undefined } as any;
    // 没有凭据库：不声明会刷新，服务端照旧签长期令牌
    const tm = { hasCredentialStore: () => false, set: async () => undefined, unset: async () => undefined, syncNpmrc: async () => undefined } as any;
    const handle = registerCommands(ctx, normalizeConfig({ base: "http://ee" }), tm);
    const [first, second] = await Promise.all([handle.login("ABCD-EFGH"), handle.login("ABCD-EFGH")]);
    assert.equal(first.kind, "success");
    assert.equal(second.kind, "success");
    assert.match(second.text, /正在发起/);
    assert.equal(codes, 1, "并发登录只申请一个设备码");
    assert.equal(tokens, 1);
  } finally {
    globalThis.fetch = original;
  }
});


test("/ee-status 5xx 不误报登录失效", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  try {
    const handlers: Record<string, any> = {};
    const ctx = {
      effect: () => undefined,
      get: (name: string) => name === "commands" ? { register: (def: any) => { handlers[def.name] = def; return () => undefined; } } : undefined,
    } as any;
    const tm = {
      resolve: async () => ({ value: "T", source: "store" }),
      ensureFresh: async () => ({ value: "T", source: "store" }),
      resolveRefresh: async () => undefined,
      npmrcMatches: async () => true,
    } as any;
    registerCommands(ctx, normalizeConfig({ base: "http://ee" }), tm);
    const result = await handlers["ee-status"].handler({});
    assert.equal(result.kind, "error");
    assert.match(result.text, /HTTP 500/);
    assert.doesNotMatch(result.text, /登录已失效/);
  } finally {
    globalThis.fetch = original;
  }
});

/** 造一个测试用的假令牌：形状和服务端签的一样（访问令牌 ent_at_、刷新令牌 ent_rt_），值是随便起的名字。 */
const fakeToken = (kind: "at" | "rt", name: string) => `ent_${kind}_${name}`;

const deviceStart = {
  device_code: "device-1", user_code: "ABCD-EFGH", verification_uri: "http://ee/device",
  verification_uri_complete: "http://ee/device?code=ABCD-EFGH", interval: 1,
};
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** 服务端开了自动续期时的设备登录响应。 */
function renewableGrant(refreshName: string) {
  return {
    access_token: fakeToken("at", "short"), scopes: [], user: { username: "u", department: "d" }, expires_at: "",
    token_type: "Bearer", expires_in: 3600, refresh_token: fakeToken("rt", refreshName), refresh_expires_in: 604800,
  };
}

/** 接住 /api/device/code 与 /api/device/token，记下登录请求的请求体。 */
function stubDeviceEndpoints(grant: () => Record<string, unknown>) {
  let requested: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith("/api/device/code")) {
      requested = JSON.parse(String(init?.body));
      return json(deviceStart);
    }
    if (url.endsWith("/api/device/token")) return json(grant());
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  return () => requested;
}

test("有凭据库时登录声明会刷新，并把刷新令牌和它的有效时长存进凭据库", async () => {
  const original = globalThis.fetch;
  const requested = stubDeviceEndpoints(() => renewableGrant("first"));
  try {
    const calls: string[] = [];
    const tm = {
      hasCredentialStore: () => true,
      set: async (value: string) => { calls.push("set:" + value); },
      setRefresh: async (value: string, expiresIn?: number) => { calls.push(`refresh:${value}:${expiresIn}`); },
      unset: async () => { calls.push("unset"); },
      syncNpmrc: async () => undefined,
    } as any;
    const handle = registerCommands({ get: () => undefined } as any, normalizeConfig({ base: "http://ee" }), tm);
    await handle.login("ABCD-EFGH");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requested()?.refresh, true, "登录请求要声明自己会刷新");
    assert.deepEqual(calls, [`set:${fakeToken("at", "short")}`, `refresh:${fakeToken("rt", "first")}:3600`]);
  } finally {
    globalThis.fetch = original;
  }
});

test("刷新令牌存不进去时不留下半截登录", async () => {
  const original = globalThis.fetch;
  stubDeviceEndpoints(() => renewableGrant("first"));
  try {
    // 凭据库声称可用，写刷新令牌时却失败：一小时就过期的访问令牌留着也没用，应该撤掉
    const calls: string[] = [];
    const tm = {
      hasCredentialStore: () => true,
      set: async (value: string) => { calls.push("set:" + value); },
      setRefresh: async () => { throw new Error("quota exceeded"); },
      unset: async (value: string) => { calls.push("unset:" + value); },
      syncNpmrc: async () => { calls.push("npmrc"); },
    } as any;
    const handle = registerCommands({ get: () => undefined } as any, normalizeConfig({ base: "http://ee" }), tm);
    await handle.login("ABCD-EFGH");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, [`set:${fakeToken("at", "short")}`, `unset:${fakeToken("at", "short")}`]);
  } finally {
    globalThis.fetch = original;
  }
});

test("服务端没开自动续期：登录照旧，不会去动刷新令牌", async () => {
  const original = globalThis.fetch;
  // 旧服务端或者管理员没开：响应里没有刷新令牌
  stubDeviceEndpoints(() => ({ access_token: fakeToken("at", "long"), scopes: [], user: { username: "u", department: "d" }, expires_at: "" }));
  try {
    const calls: string[] = [];
    const tm = {
      hasCredentialStore: () => true,
      set: async (value: string) => { calls.push("set:" + value); },
      setRefresh: async () => { calls.push("refresh"); },
      syncNpmrc: async () => undefined,
    } as any;
    const handle = registerCommands({ get: () => undefined } as any, normalizeConfig({ base: "http://ee" }), tm);
    await handle.login("ABCD-EFGH");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, [`set:${fakeToken("at", "long")}`]);
  } finally {
    globalThis.fetch = original;
  }
});

test("/ee-status：自动续期的登录显示最晚能续到什么时候", async () => {
  const original = globalThis.fetch;
  const until = new Date("2026-12-20T08:00:00Z");
  globalThis.fetch = (async () => json({
    username: "alice", department: "研发", token_prefix: "ent_at_abcd",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), refresh_expires_at: until.toISOString(),
  })) as typeof fetch;
  try {
    const handlers: Record<string, any> = {};
    const ctx = {
      effect: () => undefined,
      get: (name: string) => name === "commands" ? { register: (def: any) => { handlers[def.name] = def; return () => undefined; } } : undefined,
    } as any;
    const tm = {
      resolve: async () => ({ value: "T", source: "store" }),
      ensureFresh: async () => ({ value: "T", source: "store" }),
      resolveRefresh: async () => fakeToken("rt", "x"),
      npmrcMatches: async () => true,
    } as any;
    registerCommands(ctx, normalizeConfig({ base: "http://ee" }), tm);
    const result = await handlers["ee-status"].handler({});
    assert.equal(result.kind, "success");
    // 访问令牌一小时后就到期，但那不是「登录到期」
    assert.match(result.text, /自动续期至/);
    assert.match(result.text, /2026/);
    assert.doesNotMatch(result.text, /1 小时|到期\n/);
  } finally {
    globalThis.fetch = original;
  }
});
