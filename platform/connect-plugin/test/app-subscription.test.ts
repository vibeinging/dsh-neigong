import assert from "node:assert/strict";
import { test } from "node:test";
import { setAppSubscription } from "../src/app-subscription.js";

function fakeHttp(status: number, body: any) {
  const calls: string[] = [];
  return {
    calls,
    http: {
      fetch: async (path: string, init: any) => {
        calls.push(`${init?.method} ${path}`);
        return { ok: status < 300, status, json: async () => body } as any;
      },
    } as any,
  };
}

test("启用、停用调对应接口，失败时带上服务端的错误", async () => {
  const ok = fakeHttp(200, { revision: "r" });
  assert.deepEqual(await setAppSubscription(ok.http, "expense-pick", true), { ok: true });
  assert.deepEqual(await setAppSubscription(ok.http, "expense-pick", false), { ok: true });
  assert.deepEqual(ok.calls, ["POST /api/agent/apps/expense-pick/subscription", "DELETE /api/agent/apps/expense-pick/subscription"]);
  const bad = fakeHttp(400, { error: "这个微应用对你默认生效，不需要启用，也不能停用" });
  assert.deepEqual(await setAppSubscription(bad.http, "always-on", false), { ok: false, error: "这个微应用对你默认生效，不需要启用，也不能停用" });
  const invalid = fakeHttp(200, {});
  assert.deepEqual(await setAppSubscription(invalid.http, "../x", true), { ok: false, error: "微应用名不合法" });
  assert.deepEqual(invalid.calls, []);
});
