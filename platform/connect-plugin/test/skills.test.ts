import assert from "node:assert/strict";
import { test } from "node:test";
import { appWebUrl, registerSkills } from "../src/skills.js";
import { normalizeConfig } from "../src/config.js";

test("skills provider registers even when dsh-neigong is unreachable at startup", async () => {
  // 回归：启动时首次读目录抛错，整个技能来源与 MCP 桥都不会注册，要等重启 Agent 终端
  let provider: any;
  let stop: (() => void) | undefined;
  const ctx = {
    get: () => undefined,
    effect: (start: () => () => void) => { stop = start(); },
    skills: {
      registerProvider(factory: any) {
        const abort = new AbortController();
        provider = factory({ invalidate() {}, signal: abort.signal });
        provider.abort = () => abort.abort();
      },
    },
  };
  let online = false;
  const http = {
    async fetch(path: string) {
      if (!online) throw new TypeError("fetch failed");
      if (path === "/api/agent/catalog") {
        return new Response(JSON.stringify({ skills: [{ name: "expense", title: "报销", model_invocable: true }], required_plugins: [] }), { headers: { etag: "r1" } });
      }
      return new Response(JSON.stringify({ content: "正文" }));
    },
  };
  const skills = await registerSkills(ctx as any, normalizeConfig({ base: "http://localhost" }), http as any);
  assert.ok(provider, "离线启动也应注册技能来源");
  assert.deepEqual(await provider.list(), []);
  online = true;
  const listed = await provider.list();
  assert.equal(listed[0]?.name, "expense", "恢复联网后应能列出技能");
  assert.deepEqual(await skills.readApps(), [], "旧服务端没有 apps 字段时返回空数组");
  provider.abort();
  stop?.();
});

test("在网页查看：开了网页版的打开 /a/名字，其余打开能力详情", () => {
  const base = "https://ee.example.com";
  assert.equal(appWebUrl(base, { name: "team-outing", asset_id: 7, web: true }), `${base}/a/team-outing`);
  assert.equal(appWebUrl(base, { name: "travel", asset_id: 3 }), `${base}/assets/3`);
  assert.equal(appWebUrl(base, { name: "x" }), undefined);
});
