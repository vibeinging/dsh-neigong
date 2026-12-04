import http from "node:http";
import { ADMIN_PW, BASE, api, assert, assertEq, login, newPage, shot, step, tag } from "../lib.mjs";

export default async function (t) {
  const upstream = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 24, completion_tokens: 16, total_tokens: 40,
          prompt_cache_hit_tokens: 9, completion_tokens_details: { reasoning_tokens: 5 } },
      }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const page = await newPage(t);
  let providerId;
  const name = `model-capability-${tag}`;
  try {
    await login(page, "admin", ADMIN_PW);
    const provider = await api(page, "POST", "/api/admin/providers", {
      name, base_url: `http://127.0.0.1:${upstream.address().port}`, api_key: "fixture-upstream",
      models: [name],
    });
    assertEq(provider.status, 201, "创建模型线路");
    providerId = provider.data.id;
    const models = (await api(page, "GET", "/api/admin/models")).data.models;
    const model = models.find((entry) => entry.name === name);
    const path = `/api/admin/models/${model.id}`;
    assertEq((await api(page, "PATCH", path, { capabilities: { reasoning: { off: null } } })).status, 400, "拒绝没有实际思考级别的配置");
    const configured = await api(page, "PATCH", path, {
      display_name: "模型能力验收",
      capabilities: { input_modalities: ["text", "image"], reasoning: { off: null, high: "high" },
        context_window: 128000, max_output_tokens: 4096 },
    });
    assertEq(configured.status, 200, "保存模型能力");
    const patch = (await api(page, "GET", "/api/admin/connect")).data.patch;
    for (const field of ['"off":null', 'input: ["text","image"]', "contextWindow: 128000", "maxTokens: 4096"]) {
      assert(patch.includes(field), "接入应用配置缺少 " + field);
    }
    await page.goto(`${BASE}/admin/providers`);
    await page.getByRole("cell", { name: /^模型能力验收 图片 思考级别/ }).waitFor();
    await shot(page, "40-model-capabilities");
    step("已保存的模型能力同时出现在管理台和接入应用配置");

    const admin = (await api(page, "GET", "/api/auth/me")).data;
    const issued = await api(page, "POST", "/api/admin/tokens", {
      user_id: admin.user?.id ?? admin.id, name: `usage-${tag}`, scopes: ["models"],
    });
    assertEq(issued.status, 201, "签发模型调用测试令牌");
    const headers = { Authorization: `Bearer ${issued.data.token}`, "Content-Type": "application/json" };
    const listed = await fetch(`${BASE}/v1/models`, { headers });
    assertEq(listed.status, 200, "模型列表可用");
    const listedModel = (await listed.json()).data.find((entry) => entry.id === name);
    assertEq(listedModel.capabilities.context_window, 128000, "模型列表返回上下文");
    assertEq(listedModel.display_name, "模型能力验收", "模型列表返回显示名称");
    const chat = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST", headers, body: JSON.stringify({ model: name, messages: [{ role: "user", content: "test" }] }),
    });
    assertEq(chat.status, 200, "网关访问测试上游");
    await chat.text();
    const records = (await api(page, "GET", "/api/me/calls/model")).data.calls;
    const call = records.find((entry) => entry.model === name);
    assertEq(call.reasoning_tokens, 5, "思考 token 入库");
    assertEq(call.cached_tokens, 9, "缓存命中别名入库");
    const stats = (await api(page, "GET", "/api/admin/stats")).data.totals;
    assert(stats.tokens >= 40 && stats.reasoning_tokens >= 5 && stats.cached_tokens >= 9, "运营统计包含调用");
    const month = new Date().toISOString().slice(0, 7);
    const report = (await api(page, "GET", `/api/admin/report/monthly?month=${month}`)).data.report;
    assert(report.reasoning_tokens >= 5 && report.cached_tokens >= 9, "月报包含思考和缓存命中用量");
    step("网关采集思考与缓存命中，原有总用量继续计账");
  } finally {
    if (providerId) await api(page, "DELETE", `/api/admin/providers/${providerId}`);
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
}
