// 应用自带数据（M13）：作者在应用编辑页插入示例数据表并提交 → 员工经设备令牌 /mcp 写一行、只看到自己的 →
// 作者在详情页看到全部并能导出 CSV；员工能删自己的行（两步确认）。
import { ADMIN_PW, BASE, api, assert, assertEq, employeeDeviceLogin, login, newPage, shot, step, tag } from "../lib.mjs";

let rpcId = 0;
async function mcpTool(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  assertEq(r.status, 200, `/mcp ${name}`);
  const b = await r.json();
  const text = b.result?.content?.[0]?.text || "";
  return { isError: !!b.result?.isError, text, json: () => JSON.parse(text) };
}

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  const slug = `outing-${tag}`;
  const dept = await api(admin, "POST", "/api/admin/org/departments", { name: `团建研发部-${tag}` });
  assertEq(dept.status, 201, "建部门");
  const me = (await api(admin, "GET", "/api/auth/me")).data;
  assertEq((await api(admin, "PUT", `/api/admin/org/users/${me.id}/appointments`, {
    appointments: [{ department_id: dept.data.id, is_primary: true, can_review: true }],
  })).status, 200, "任命管理员为部门审核人");

  // ---- 作者：新建占位应用并在编辑页插入示例数据表 ----
  const seeded = await api(admin, "POST", "/api/hub", {
    kind: "app",
    slug,
    delivery: "auto",
    owner_department_id: dept.data.id,
    spec: { title: `团建报名 ${tag}`, description: "e2e", persona: "你是报名助手。" },
  });
  assertEq(seeded.status, 201, "预建应用");
  const id = seeded.data.asset.id;

  await admin.goto(`${BASE}/assets/${id}/edit`);
  const sample = admin.locator("button", { hasText: "插入示例（团建报名）" });
  await sample.waitFor();
  await sample.click();
  const text = await admin.locator("textarea").filter({ hasText: '"signups"' }).inputValue();
  const tables = JSON.parse(text);
  assertEq(tables[0].name, "signups", "示例数据表");
  await shot(admin, "app-data-editor");
  step("编辑器的「数据表」一栏能插入示例（团建报名）");

  const updated = await api(admin, "POST", `/api/hub/${id}/versions`, {
    spec: {
      title: `团建报名 ${tag}`,
      description: "e2e",
      persona: "你是报名助手。",
      tables,
      workbench: { panes: [{ id: "main", type: "panel", title: "报名", widgets: [{ type: "form", title: "报名", submit: { label: "报名", table: "signups" } }] }] },
    },
  });
  assertEq(updated.status, 201, "保存带数据表的应用版本");
  assertEq((await api(admin, "POST", `/api/hub/${id}/submit`, { version: updated.data.version })).status, 200, "提交应用数据版本");
  assertEq((await api(admin, "POST", `/api/org/app-reviews/${id}`, {
    version: updated.data.version, approve: true, note: "e2e ok", department_rules: [{ department_id: dept.data.id }],
  })).status, 200, "批准应用上架");

  // ---- 员工：通过设备登录拿接入令牌，经 /mcp app__write 填一行（姓名自动填成本人）----
  const user = `appdata-${tag}`;
  const u = await api(admin, "POST", "/api/admin/users", { username: user, password: "employee-password-1", display_name: "小王", department: "研发部" });
  assertEq(u.status, 201, "建员工");
  assertEq((await api(admin, "PUT", `/api/admin/org/users/${u.data.id}/appointments`, {
    appointments: [{ department_id: dept.data.id, is_primary: true }],
  })).status, 200, "任命员工主岗");
  const { token } = await employeeDeviceLogin(user, "employee-password-1", `appdata-${tag}`);

  const ins = await mcpTool(token, "app__write", { action: "insert", app: slug, table: "signups", rows: [{ session: "周六下午" }] });
  assertEq(ins.isError, false, "员工插入一行：" + ins.text);
  const myRowsBefore = (await mcpTool(token, "app__rows", { app: slug, table: "signups" })).json();
  assertEq(myRowsBefore.total, 1, "员工看到自己新建的 1 行");
  assertEq(myRowsBefore.items[0].session, "周六下午", "场次匹配");
  assertEq(myRowsBefore.items[0].who, "小王", "姓名自动填成本人");
  const myRowId = myRowsBefore.items[0].id;
  step("员工经 /mcp 填一行：姓名自动填成本人");

  // 管理员也报一行；员工仍只看到自己的
  assertEq((await api(admin, "POST", `/api/apps/${slug}/data/signups`, { row: { session: "周六上午" } })).status, 201, "管理员报名");
  const myRowsAfter = (await mcpTool(token, "app__rows", { app: slug, table: "signups" })).json();
  assertEq(myRowsAfter.total, 1, "各自填写的表：员工只看到自己的行");
  assert(!myRowsAfter.items.some((r) => r.session === "周六上午"), "员工不应看到别人的报名");
  step("各自填写的表：员工只看到自己的行");

  // ---- 作者看全部、导出 CSV ----
  await admin.goto(`${BASE}/assets/${id}`);
  const adminCard = admin.locator("section", { hasText: "这个应用自带的数据表" });
  await adminCard.getByRole("cell", { name: "周六上午" }).waitFor();
  await adminCard.getByRole("cell", { name: "周六下午" }).waitFor();
  const [download] = await Promise.all([admin.waitForEvent("download"), adminCard.getByRole("link", { name: "导出 CSV" }).click()]);
  const csv = await (await download.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks).toString("utf8"));
  assert(csv.includes("场次") && csv.includes("周六下午") && csv.includes("小王"), "导出的 CSV：" + csv);
  await shot(admin, "app-data-admin");
  step("作者看到全部行，导出 CSV 带表头和填写人");

  // ---- 员工删自己的行（预览 + 确认）----
  const previewDel = await mcpTool(token, "app__write", { action: "delete", app: slug, table: "signups", ids: [myRowId] });
  const confirmCode = previewDel.json().confirm;
  assert(confirmCode, "删除应先返回确认码：" + previewDel.text);
  const execDel = await mcpTool(token, "app__write", { action: "delete", app: slug, table: "signups", ids: [myRowId], confirm: confirmCode });
  assertEq(execDel.isError, false, "确认删行：" + execDel.text);
  const emptyRows = (await mcpTool(token, "app__rows", { app: slug, table: "signups" })).json();
  assertEq(emptyRows.total, 0, "删除后员工不再看到该行");
  step("员工删掉自己的行（保留 30 天）");

  await api(admin, "DELETE", `/api/hub/${id}`);
}
