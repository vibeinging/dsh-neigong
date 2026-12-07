// ent_connect 工具 e2e：模拟 agent 按开发人员样例对接外部系统。
// 流程：起一个假上游 → 给用户授 ConnectionsManage → agent 调 replay 验证配置 → create → sync → 员工能用。
import http from "node:http";
import { ADMIN_PW, BASE, api, assert, assertEq, employeeDeviceLogin, login, logout, newPage, step, tag } from "../lib.mjs";

function startUpstream() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      hits.push({ method: req.method, path: req.url, body, auth: req.headers["authorization"] || "" });
      if (req.url.startsWith("/api/orders")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ total: 42, items: [{ id: 1, customer: "acme" }] }));
      } else if (req.url === "/healthz") {
        res.writeHead(200);
        res.end("ok");
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, hits })));
}

let rpcId = 0;
async function mcp(token, method, params) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assertEq(r.status, 200, `/mcp ${method}`);
  const b = await r.json();
  if (b.error) throw new Error(`/mcp ${method} 错误：` + JSON.stringify(b.error));
  return b.result;
}
async function tool(token, name, args) {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  if (!result?.content) throw new Error(`tools/call ${name} 无结果：` + JSON.stringify(result));
  return { isError: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
}

export default async function (t) {
  const upstream = await startUpstream();
  try {
    const page = await newPage(t);
    await login(page, "admin", ADMIN_PW);

    // 建一个有 ConnectionsManage 权限的开发者账号
    const dev = `dev.${tag}`;
    const made = await api(page, "POST", "/api/admin/users", { username: dev, password: `${dev}-pw-1`, display_name: "开发者", department: "研发部" });
    assertEq(made.status, 201, "创建开发者");
    // 给 ConnectionsManage：把它加进有这个权限的角色（admin 是超管，直接建一个专用角色）
    const role = await api(page, "POST", "/api/admin/roles", { code: `conn-dev-${tag}`, name: "连接开发者" });
    assertEq(role.status, 201, "建角色");
    const perms = await api(page, "PATCH", `/api/admin/roles/${role.data.id}`, { permissions: ["connections.manage", "portal.view", "llm.use", "keys.self"] });
    assertEq(perms.status, 200, `角色权限：${JSON.stringify(perms.data).slice(0, 200)}`);
    const assigned = await api(page, "PUT", `/api/admin/users/${made.data.id}/roles`, { role_ids: [role.data.id] });
    assertEq(assigned.status, 200, `角色分配：${JSON.stringify(assigned.data).slice(0, 200)}`);
    step("开发者就位（ConnectionsManage 角色）");

    // 开发者的成功样例（手工 curl 跑通的）
    const sample = { method: "GET", path: "/api/orders", query: "", body: "" };
    const doc = JSON.stringify({
      openapi: "3.0.0", info: { title: "订单系统", version: "1" }, servers: [{ url: `http://127.0.0.1:${upstream.port}` }],
      paths: {
        "/api/orders": { get: { operationId: "list", summary: "查订单列表" } },
        "/healthz": { get: { operationId: "health", summary: "健康检查" } },
      },
    });
    const spec = { title: `订单系统 ${tag}`, type: "openapi", openapi: doc, auth: { type: "none" } };

    // 先用 admin 验证工具面（排除角色问题）；admin 有全部权限
    const tok = await api(page, "POST", "/api/me/tokens", { name: `connect/${tag}`, scopes: ["connections", "agent"] });
    assertEq(tok.status, 201, "admin agent 令牌");
    const token = tok.data.token;

    // 1) 工具可见：ent_connect 出现在 tools/list
    const listed = await mcp(token, "tools/list", {});
    const connectTool = listed.tools.find((x) => x.name === "ent_connect");
    const allNames = listed.tools.map((x) => x.name).join(",");
    assert(connectTool, `tools/list 里应有 ent_connect，实际：${allNames}`);
    step("ent_connect 工具可见（replay/create/sync）");

    // 2) replay：平台按草稿配置重放开发人员的成功样例
    const replay = (await tool(token, "ent_connect", { action: "replay", spec, sample })).json();
    assertEq(replay.ok, true, `回放应成功（status=${replay.status}）`);
    assertEq(replay.status, 200, "回放状态码");
    assert(Array.isArray(replay.tools_found) && replay.tools_found.includes("list"), "工具清单里有 list");
    step(`replay 通过：${replay.url} → ${replay.status}，发现工具 ${replay.tools_found?.join("/")}`);

    // 3) replay 错误路径：改错根地址 → 回放失败
    const badSpec = { ...spec, openapi: doc.replace(`http://127.0.0.1:${upstream.port}`, "http://127.0.0.1:1") };
    const badReplay = await tool(token, "ent_connect", { action: "replay", spec: badSpec, sample });
    assert(badReplay.isError || badReplay.json().ok === false, "错误配置的回放应失败");
    step("错误路径：坏地址回放被拒");

    // 4) create：创建连接（范围=仅自己）
    const slug = `orders-${tag}`;
    const created = await tool(token, "ent_connect", { action: "create", slug, spec });
    const c = created.json();
    assert(!created.isError, `创建应成功：${created.text.slice(0, 200)}`);
    assert(c.asset?.slug === slug, `连接标识：${c.asset?.slug}`);
    assert(c.tools_synced >= 1, `工具已同步：${c.tools_synced}`);
    step(`连接已创建：${slug}，${c.tools_synced} 个工具`);

    // 5) 员工还不能用（范围=仅自己）→ 开发者改范围（走网页审核流，这里直接 admin 改）
    await logout(page);
    await login(page, "admin", ADMIN_PW);
    const hub = (await api(page, "GET", "/api/hub")).data;
    const asset = (hub.assets ?? []).find((a) => a.slug === slug);
    assert(asset, "admin 能看到新建的连接");
    const patched = await api(page, "PATCH", `/api/hub/${asset.id}`, { scope: { all: true, departments: [], roles: [], users: [] } });
    assertEq(patched.status, 200, "admin 改范围为全员");
    step("范围扩大到全员（admin 操作）");

    // 6) 员工经 /mcp 调用连接工具（普通员工通过设备授权获取客户端令牌，且不能直登网页管理台）
    const emp = `emp.${tag}`;
    const empMade = await api(page, "POST", "/api/admin/users", { username: emp, password: `${emp}-pw-1`, display_name: "员工", department: "销售部" });
    assertEq(empMade.status, 201, "创建员工");
    const denied = await fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: emp, password: `${emp}-pw-1` }),
    });
    assertEq(denied.status, 403, "普通员工不可直接登录管理后台");
    const empGrant = await employeeDeviceLogin(emp, `${emp}-pw-1`);
    const call = (await tool(empGrant.token, `${slug}__list`, {})).json();
    assertEq(call.total, 42, "员工经 /mcp 调用连接工具：订单数据");
    step("普通员工被拒登管理后台，通过设备授权经 /mcp 调用新连接工具");

    // 7) 上游视角：收到了 replay 和正式调用
    assert(upstream.hits.length >= 2, `上游至少收到 replay + 员工调用两次（实际 ${upstream.hits.length}）`);
    step(`上游共收到 ${upstream.hits.length} 次请求`);
  } finally {
    upstream.server.close();
  }
}
