// 能力中心：管理员写技能 → 员工经 Agent 接入令牌启用 → 目录可读；员工经 /mcp 写提示词 → 审核通过；
// 编辑微应用图标/打开方式/工作台（校验未声明连接 + 预览）→ 接入 OpenAPI → /mcp 调用 → 系统设置发布接入应用
import { ADMIN_PW, BASE, api, assert, assertEq, employeeDeviceLogin, login, newPage, shot, step, tag } from "../lib.mjs";

/** 以 Agent 终端的身份（接入令牌）调接口。 */
async function ent(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null };
}

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  const skill = `e2e-skill-${tag}`;
  const prompt = `e2e-prompt-${tag}`;
  const app = `e2e-app-${tag}`;
  const conn = `e2e-health-${tag}`;

  // ---- 管理员写一个技能：有审核权限，直接上架 ----
  await admin.goto(`${BASE}/assets/new?kind=skill`);
  await admin.getByLabel("标识").fill(skill);
  await admin.getByLabel("标题").fill(`E2E 报销制度 ${tag}`);
  await admin.getByLabel("说明").fill("差旅住宿标准");
  await admin.locator("textarea").last().fill("住宿每晚 1300 元以内。");
  await shot(admin, "hub-editor");
  await admin.getByRole("button", { name: "提交", exact: true }).click();
  await admin.waitForURL(/\/assets\/\d+$/);
  await admin.getByText(`/${skill} 直接调用`).waitFor();
  step("管理员写的技能直接上架，详情页写明 Agent 终端里怎么用");
  await shot(admin, "hub-asset-detail");

  // ---- 员工：普通员工禁登管理后台，走设备授权拿接入令牌并启用技能 ----
  const emp = `hubemp-${tag}`;
  const empRes = await api(admin, "POST", "/api/admin/users", { username: emp, password: "hub-password-123", department: "研发效能部" });
  assertEq(empRes.status, 201, "建员工");
  const dept = await api(admin, "POST", "/api/admin/org/departments", { name: `研发效能部-${tag}` });
  assertEq(dept.status, 201, "建部门");
  const me = (await api(admin, "GET", "/api/auth/me")).data;
  assertEq((await api(admin, "PUT", `/api/admin/org/users/${me.id}/appointments`, {
    appointments: [{ department_id: dept.data.id, is_primary: true, can_review: true }],
  })).status, 200, "任命管理员为部门审核人");
  assertEq((await api(admin, "PUT", `/api/admin/org/users/${empRes.data.id}/appointments`, {
    appointments: [{ department_id: dept.data.id, is_primary: true }],
  })).status, 200, "任命员工主岗");
  const webDenied = await fetch(`${BASE}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: emp, password: "hub-password-123" }),
  });
  assertEq(webDenied.status, 403, "普通员工禁登网页管理后台");
  const { token } = await employeeDeviceLogin(emp, "hub-password-123", `hub-${tag}`);

  let cat = await ent(token, "GET", "/api/agent/catalog");
  assertEq(cat.status, 200, "读取 Agent 目录");
  assert(!cat.data.skills.some((s) => s.name === skill), "没启用的技能不应下发");
  const sub = await ent(token, "POST", `/api/agent/skills/${skill}/subscription`);
  assert(sub.status === 200 || sub.status === 204, `启用技能失败: ${sub.status}`);
  cat = await ent(token, "GET", "/api/agent/catalog");
  assert(cat.data.skills.some((s) => s.name === skill), "启用后应出现在 Agent 目录：" + JSON.stringify(cat.data));
  const body = await ent(token, "GET", `/api/agent/skills/${skill}`);
  assert(body.data.content.includes("1300"), "技能正文");
  step("员工经客户端令牌启用技能后，Agent 目录里有了这个技能且正文可读");

  // ---- 员工经 /mcp 提交全公司提示词 → 待审核 → 管理员在审核页通过 ----
  const mcpCreate = await ent(token, "POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "ent_hub",
      arguments: {
        action: "create",
        kind: "prompt",
        slug: prompt,
        spec: { title: `E2E 周报 ${tag}`, description: "把本周工作整理成周报", body: "按项目整理本周进展。" },
      },
    },
  });
  assertEq(mcpCreate.status, 200, "员工提交提示词");
  assert(!mcpCreate.data.result?.isError, "提交提示词不应报错：" + JSON.stringify(mcpCreate.data));
  step("员工提交的提示词进入审核");
  await admin.goto(`${BASE}/admin/review`);
  await admin.getByRole("button", { name: /技能、提示词与微应用/ }).click();
  await admin.getByRole("button", { name: new RegExp(`E2E 周报 ${tag}`) }).click();
  await shot(admin, "hub-review");
  await admin.getByRole("button", { name: "通过并上架" }).click();
  await admin.getByText(`已通过：E2E 周报 ${tag}`).waitFor();
  cat = await ent(token, "GET", "/api/agent/catalog");
  const p = cat.data.skills.find((s) => s.name === prompt);
  assert(p && p.user_invocable && !p.model_invocable, "作者的提示词通过后应在 Agent 目录里，只给人调用：" + JSON.stringify(cat.data));
  step("审核通过后，提示词出现在作者的 Agent 目录里（/命令）");

  // ---- 微应用：配置图标与打开方式，详情页和列表显示图标 ----
  const appDraft = await api(admin, "POST", "/api/hub", {
    kind: "app",
    slug: app,
    delivery: "auto",
    owner_department_id: dept.data.id,
    spec: { title: `E2E 报销助手 ${tag}`, description: "初始", persona: "你是助手。" },
  });
  assertEq(appDraft.status, 201, "预建应用草稿");
  const appId = appDraft.data.asset.id;
  await admin.goto(`${BASE}/assets/${appId}/edit`);
  await admin.getByLabel("说明").fill("帮你判断费用能不能报销");
  await admin.getByLabel("图标（可选）").fill("🧾");
  await admin.getByRole("button", { name: "回到上次会话", exact: true }).click();
  await admin.getByLabel("人设与工作方式").fill("你是企业报销助手，先询问费用类型，再给出报销建议。");
  await admin.getByLabel("示例问题（每行一个，最多 6 个）").fill("这张发票能报吗？");
  await admin.getByRole("button", { name: "保存应用草稿", exact: true }).click();
  await admin.waitForURL(new RegExp(`/assets/${appId}$`));
  assertEq((await api(admin, "POST", `/api/hub/${appId}/submit`, { version: 2 })).status, 200, "提交微应用审核");
  assertEq((await api(admin, "POST", `/api/org/app-reviews/${appId}`, {
    version: 2, approve: true, note: "e2e ok", department_rules: [{ department_id: dept.data.id }],
  })).status, 200, "批准微应用上架");
  await admin.goto(`${BASE}/assets/${appId}`);
  await admin.getByText("🧾", { exact: true }).first().waitFor();
  cat = await ent(token, "GET", "/api/agent/catalog");
  const catalogApp = cat.data.apps.find((a) => a.name === app);
  const legacyApp = cat.data.skills.find((s) => s.name === app);
  assert(catalogApp?.icon === "🧾" && catalogApp.launch === "resume" && catalogApp.starters[0] === "这张发票能报吗？", "Agent 微应用目录：" + JSON.stringify(cat.data));
  assert(legacyApp?.title === catalogApp.title && legacyApp.kind === "app" && legacyApp.user_invocable && !legacyApp.model_invocable, "旧 skills 条目保持兼容");
  step("微应用能编辑并保存图标与打开方式，详情页与 Agent 目录正确下发");
  await admin.goto(`${BASE}/admin/apps`);
  await admin.getByRole("row").filter({ hasText: `E2E 报销助手 ${tag}` }).waitFor();
  await shot(admin, "hub-app-icon");

  // ---- 微应用工作台：插入示例 → 服务端拒绝不在依赖里的连接 → 改成合法配置 → 预览 → 保存并下发 ----
  const wbApp = `e2e-wb-${tag}`;
  const wbDraft = await api(admin, "POST", "/api/hub", {
    kind: "app",
    slug: wbApp,
    delivery: "auto",
    owner_department_id: dept.data.id,
    spec: { title: `E2E 工作台 ${tag}`, description: "带业务面板的微应用", persona: "你是演示助手。" },
  });
  assertEq(wbDraft.status, 201, "预建工作台应用草稿");
  const wbId = wbDraft.data.asset.id;
  await admin.goto(`${BASE}/assets/${wbId}/edit`);
  await admin.locator("button", { hasText: "插入示例" }).last().click();
  const wbBox = admin.getByPlaceholder('{ "panes": [ … ] }');
  assert((await wbBox.inputValue()).includes("报销工作台"), "插入示例后编辑框里应有示例工作台");
  await admin.getByRole("button", { name: "保存应用草稿", exact: true }).click();
  await admin.getByText("不在这个微应用的依赖连接里").waitFor();
  step("工作台的数据源连接不在依赖里时，服务端拒绝并在页面上提示");
  await wbBox.fill(JSON.stringify({ panes: [
    { type: "panel", id: "main", title: `E2E 面板 ${tag}`, widgets: [{ type: "markdown", text: "演示说明" }, { type: "board", title: "AI 看板" }] },
    { type: "web", id: "hub", title: "能力中心", url: `${BASE}/hub` },
  ] }, null, 2));
  await admin.getByRole("button", { name: "预览", exact: true }).click();
  await admin.getByText(`E2E 面板 ${tag}`, { exact: true }).waitFor();
  await shot(admin, "hub-app-workbench");
  await admin.getByRole("button", { name: "保存应用草稿", exact: true }).click();
  await admin.waitForURL(new RegExp(`/assets/${wbId}$`));
  assertEq((await api(admin, "POST", `/api/hub/${wbId}/submit`, { version: 2 })).status, 200, "提交工作台应用审核");
  assertEq((await api(admin, "POST", `/api/org/app-reviews/${wbId}`, {
    version: 2, approve: true, note: "e2e ok", department_rules: [{ department_id: dept.data.id }],
  })).status, 200, "批准工作台应用上架");
  cat = await ent(token, "GET", "/api/agent/catalog");
  const wbEntry = cat.data.apps.find((a) => a.name === wbApp);
  assert(wbEntry?.workbench?.panes?.length === 2 && wbEntry.workbench.panes[1].url === `${BASE}/hub`, "Agent 目录应带上工作台：" + JSON.stringify(wbEntry));
  step("工作台配置能预览、保存，并随目录下发");

  // ---- 企业连接：OpenAPI，指向 dsh-neigong 自己的 /healthz ----
  const doc = JSON.stringify({ openapi: "3.0.0", info: { title: "Health" }, paths: { "/healthz": { get: { operationId: "health", summary: "服务健康状态" } }, "/healthz/x": { post: { operationId: "poke" } } } });
  await admin.goto(`${BASE}/assets/new?kind=connection`);
  await admin.getByLabel("标识").fill(conn);
  await admin.getByLabel("标题").fill(`E2E 健康检查 ${tag}`);
  await admin.getByRole("button", { name: "HTTP 接口（OpenAPI）", exact: true }).click();
  await admin.getByLabel("接口文档（OpenAPI 3，JSON 或 YAML）").fill(doc);
  await admin.getByLabel("接口根地址（可选）").fill(BASE);
  await admin.getByRole("button", { name: "范围内的人自动生效", exact: true }).click();
  await admin.getByRole("button", { name: "测试连接" }).click();
  await admin.getByText("连接成功，发现 2 个工具").waitFor();
  await shot(admin, "hub-connection-editor");
  await admin.getByRole("button", { name: "提交", exact: true }).click();
  await admin.waitForURL(/\/assets\/\d+$/);
  await admin.getByRole("button", { name: "重新同步工具" }).waitFor();
  await admin.getByText("会修改数据", { exact: true }).waitFor();
  step("接入 OpenAPI 系统：试连发现 2 个工具，保存后写操作默认关闭");
  await shot(admin, "hub-connection");

  const list = await ent(token, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = list.data.result.tools.map((x) => x.name);
  assert(names.includes(`${conn}__health`) && !names.includes(`${conn}__poke`), "员工只应看到只读工具：" + names);
  const call = await ent(token, "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: `${conn}__health`, arguments: {} } });
  assert(JSON.stringify(call.data.result).includes("status"), "工具调用结果：" + JSON.stringify(call.data));
  step("员工的 Agent 终端经 /mcp 调到企业系统");
  await admin.goto(`${BASE}/admin/connections`);
  await admin.getByText(`E2E 健康检查 ${tag}`).waitFor();
  await shot(admin, "hub-connections");

  // ---- 企业设置：发布 Agent 接入应用 ----
  await admin.goto(`${BASE}/admin/company#settings-connect`);
  await admin.getByText("生成并发布接入应用").waitFor();
  await admin.getByRole("button", { name: "立即发布" }).click();
  await admin.getByText(/\/dsh-enterprise-connect@1\.0\.\d+ ·/).waitFor();
  const info = await ent(token, "GET", "/api/connect");
  assertEq(info.status, 200, "查询 /api/connect");
  assert(info.data.ready && info.data.package.endsWith("/dsh-enterprise-connect"), "接入信息：" + JSON.stringify(info.data));
  step(`Agent 接入应用已发布：${info.data.package}@${info.data.version}`);
  await shot(admin, "hub-setup");

  // 收尾：下架连接，免得影响别的测试
  const assets = (await api(admin, "GET", "/api/hub")).data.assets;
  for (const a of assets.filter((x) => [skill, prompt, app, wbApp, conn].includes(x.slug))) {
    await api(admin, "DELETE", `/api/hub/${a.id}`);
  }
}
