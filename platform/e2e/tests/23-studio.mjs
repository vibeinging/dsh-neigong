// 应用编辑器（M5）：从连接一键生成草稿，右边实时预览（以员工身份取数，改配置预览跟着变），
// 保存后原料详情显示「被谁用」；应用导出成文件（不带凭据）、在「我的应用」里导入。
import { ADMIN_PW, BASE, api, assert, assertEq, login, newPage, shot, step, tag } from "../lib.mjs";

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  const conn = `cat-${tag}`;
  const doc = JSON.stringify({ openapi: "3.0.0", info: { title: "目录" }, paths: { "/index/dsh-index.json": { get: { operationId: "list_plugins", summary: "企业应用目录" } } } });
  assertEq((await api(admin, "POST", "/api/hub", { kind: "connection", slug: conn, delivery: "auto", scope: { all: true }, secret: "sk-e2e-should-never-leak",
    spec: { title: `应用目录 ${tag}`, description: "dsh-neigong 公开的应用索引", type: "openapi", url: BASE, openapi: doc, auth: { type: "bearer" } } })).status, 201, "接入连接");

  const user = `studio-${tag}`;
  assertEq((await api(admin, "POST", "/api/admin/users", { username: user, password: "employee-password-1", display_name: "小周", department: "销售部" })).status, 201, "建员工");
  const page = await newPage(t);
  await login(page, user, "employee-password-1");

  // ---- 连接 → 按工具建议面板，实时预览 ----
  const hub = await api(page, "GET", "/api/hub");
  const connAsset = hub.data.assets.find((a) => a.slug === conn);
  await page.goto(`${BASE}/assets/${connAsset.id}`);
  await page.getByRole("button", { name: "用这个连接做应用" }).click();
  await page.waitForURL(/connection=/);
  // 实时预览收在右侧抽屉里（编辑器单栏），先打开
  await page.getByRole("button", { name: "实时预览" }).click();
  const preview = page.locator("[data-studio-preview]");
  // 应用索引里没有应用时只有 format 一个数字 → 指标卡；有应用时是应用列表 → 表格（取决于前面的测试发布过什么）
  await preview.locator("[data-value], tbody td").first().waitFor();
  const wb = page.locator("textarea.font-mono").last();
  const text = await wb.inputValue();
  if (text.includes('"type": "metric"')) {
    assertEq((await preview.locator("[data-value]").first().innerText()).trim(), "1", "预览以员工身份调只读工具（应用索引的 format）");
  } else {
    assert(text.includes('"type": "table"') && text.includes('"rows": "plugins"'), "草稿里应有指标卡或应用表格：" + text.slice(0, 300));
  }
  // 改配置：预览里的标题跟着变（只改标题不重新取数）
  await wb.fill(text.replace('"title": "企业应用目录"', '"title": "目录格式版本"'));
  await preview.getByText("目录格式版本").waitFor();
  await shot(page, "studio-conn-preview");
  // 抽屉是模态的，提交前先关掉（Escape）
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "提交" }).click();
  await page.waitForURL(/\/assets\/\d+$/);
  const appId = Number(page.url().split("/").pop());
  step("连接详情「用这个连接做应用」：按工具建议指标卡，预览取到真实数据；改 JSON 预览立刻变化");

  // ---- 原料被谁用 ----
  await page.goto(`${BASE}/assets/${connAsset.id}`);
  await page.locator("[data-used-by]").getByText(`应用目录 ${tag}助手`).waitFor();
  step("连接的详情显示「被这些应用用到」");

  // ---- 导出：文件里没有凭据 ----
  await page.goto(`${BASE}/assets/${appId}`);
  await page.getByRole("button", { name: "导出" }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "导出应用文件" }).click()]);
  const file = await (await import("node:fs/promises")).readFile(await download.path(), "utf8");
  assert(!file.includes("sk-e2e-should-never-leak"), "导出的文件里不能有凭据");
  const parsed = JSON.parse(file);
  assertEq(parsed.format, "dsh-ent-app", "文件格式");
  assert(!JSON.stringify(parsed.connections).includes(BASE), "员工导出不带连接地址");
  step("导出应用文件：带应用定义和依赖清单，没有凭据，员工导出不带连接地址");

  // ---- 导入：在「我的应用」里 ----
  await page.goto(`${BASE}/build`);
  const tmp = (await import("node:path")).join((await import("node:os")).tmpdir(), `studio-${tag}.json`);
  await (await import("node:fs/promises")).writeFile(tmp, file);
  await page.locator("input[type=file][aria-label='导入应用']").setInputFiles(tmp);
  const report = page.locator("[data-import-report]");
  await report.getByText(/已导入为 \//).waitFor();
  await report.getByText("沿用").first().waitFor();
  await shot(page, "studio-import");
  await report.getByRole("button", { name: "去看看" }).click();
  await page.waitForURL(/\/assets\/\d+$/);
  assert(Number(page.url().split("/").pop()) !== appId, "导入成一个新应用");
  step("「我的应用 → 导入应用」：同一环境里依赖都沿用，导入成新的自己用应用");

  // 清理
  for (const a of (await api(admin, "GET", "/api/hub")).data.assets.filter((a) => a.slug.includes(tag) && a.slug.startsWith(conn))) {
    await api(admin, "DELETE", `/api/hub/${a.id}`);
  }
  await api(admin, "DELETE", `/api/hub/${connAsset.id}`);
}
