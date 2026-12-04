import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { DeviceFlow } from "../src/device.js";
import { normalizeConfig } from "../src/config.js";
import { parseSetupCode } from "../src/commands.js";

const config = normalizeConfig({ base: "http://localhost" });

test("device login handles pending, slow_down and success", async () => {
  const statuses = ["authorization_pending", "slow_down", "success"];
  const calls: string[] = [];
  const fake: typeof fetch = async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/device/code")) {
      return new Response(JSON.stringify({ device_code: "d", user_code: "ABCD-EFGH", verification_uri_complete: "http://localhost/device", interval: 1 }));
    }
    const status = statuses.shift();
    if (status === "success") return new Response(JSON.stringify({ access_token: "ent_at_new", scopes: ["models"], user: { username: "u", department: "d" }, expires_at: "2030-01-01" }));
    return new Response(JSON.stringify({ error: status }));
  };
  const flow = new DeviceFlow(config, fake);
  const started = await flow.start();
  const result = await flow.wait(started.device_code, started.interval, 10_000);
  assert.equal(result.access_token, "ent_at_new");
  assert.equal(calls.length, 4);
  assert.ok(!calls.some((url) => url.includes("undefined")));
});

test("device login keeps waiting through rate_limited instead of failing", async () => {
  // 回归：轮询撞上服务端限流时曾直接判定登录失败
  const statuses = ["authorization_pending", "rate_limited", "authorization_pending", "success"];
  const fake: typeof fetch = async () => {
    const status = statuses.shift();
    if (status === "success") return new Response(JSON.stringify({ access_token: "ent_at_ok", scopes: [], user: { username: "u", department: "d" }, expires_at: "2030-01-01" }));
    return new Response(JSON.stringify({ error: status }), { status: status === "rate_limited" ? 429 : 400 });
  };
  const flow = new DeviceFlow(config, fake);
  const result = await flow.wait("d", 0.01, 60_000);
  assert.equal(result.access_token, "ent_at_ok");
  assert.equal(statuses.length, 0);
});

test("setup code from the start page rides along with the device request", async () => {
  let sent: any;
  const fake: typeof fetch = async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ error: "接入码不存在或已过期" }), { status: 400 });
  };
  await assert.rejects(new DeviceFlow(config, fake).start("ABCD-EFGH"), /接入码不存在或已过期/);
  assert.equal(sent.setup_code, "ABCD-EFGH");
  await new DeviceFlow(config, async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ device_code: "d", user_code: "X", verification_uri_complete: "u", interval: 1 }));
  }).start();
  assert.equal("setup_code" in sent, false);
});

/** 造一个测试用的假令牌：形状和服务端签的一样（访问令牌 ent_at_、刷新令牌 ent_rt_），值是随便起的名字。 */
const fakeToken = (kind: "at" | "rt", name: string) => `ent_${kind}_${name}`;

const deviceStarted = { device_code: "d", user_code: "X", verification_uri_complete: "u", interval: 1 };

test("声明会刷新：设备请求带上 refresh，并把续期要用的字段原样交回", async () => {
  const sent: Record<string, unknown>[] = [];
  const grant = {
    access_token: fakeToken("at", "short"), scopes: ["models"], user: { username: "u", department: "d" }, expires_at: "2030-01-01",
    token_type: "Bearer", expires_in: 3600, refresh_token: fakeToken("rt", "first"), refresh_expires_in: 604_800,
  };
  const fake: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/api/device/code")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(deviceStarted));
    }
    return new Response(JSON.stringify(grant));
  };
  const flow = new DeviceFlow(config, fake);
  const started = await flow.start("", { refresh: true });
  const result = await flow.wait(started.device_code, started.interval, 10_000);
  assert.equal(sent[0].refresh, true);
  assert.equal(result.refresh_token, fakeToken("rt", "first"));
  assert.equal(result.expires_in, 3600);
  // 不声明就不带这个字段
  await flow.start();
  assert.equal("refresh" in sent[1], false);
});

test("旧服务端不认识 refresh 字段：去掉它重发一次，登录照常进行", async () => {
  // 旧服务端的 JSON 解析是严格的，多一个字段就 400。新插件对旧服务端登录时必须能退回去
  const sent: Record<string, unknown>[] = [];
  const fake: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    if ("refresh" in body) return new Response(JSON.stringify({ error: '请求体格式错误：json: unknown field "refresh"' }), { status: 400 });
    return new Response(JSON.stringify(deviceStarted));
  };
  const started = await new DeviceFlow(config, fake).start("", { refresh: true });
  assert.equal(started.device_code, "d");
  assert.deepEqual(sent.map((body) => "refresh" in body), [true, false]);
});

test("别的 400 原样报错，不会去重发", async () => {
  let calls = 0;
  const fake: typeof fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: "接入码不存在或已过期" }), { status: 400 });
  };
  await assert.rejects(new DeviceFlow(config, fake).start("ABCD-EFGH", { refresh: true }), /接入码不存在或已过期/);
  assert.equal(calls, 1);
});

test("/ee-login accepts a setup code with or without the dash", () => {
  assert.equal(parseSetupCode(" abcd-efgh "), "ABCD-EFGH");
  assert.equal(parseSetupCode("ABCDEFGH"), "ABCDEFGH");
  assert.equal(parseSetupCode(""), "");
  assert.equal(parseSetupCode("hello world"), "");
});


test("wait 不会随轮询累积 abort 监听器", async () => {
  const controller = new AbortController();
  const flow = new DeviceFlow(config, async () => new Response(JSON.stringify({ error: "authorization_pending" })));
  const pending = flow.wait("d", 0.01, 60_000, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort();
  await assert.rejects(pending, /取消/);
  assert.ok(getEventListeners(controller.signal, "abort").length <= 1, `abort 监听器应被摘掉，实际 ${getEventListeners(controller.signal, "abort").length}`);
});
