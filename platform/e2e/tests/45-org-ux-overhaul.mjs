import {
  ADMIN_PW,
  BASE,
  assert,
  assertEq,
  login,
  newPage,
  shot,
  step,
} from "../lib.mjs";

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  const consoleErrors = [];
  admin.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  // 1. 部门管理：抽屉建部门 + 折叠树（仅节点名+人数+搜索）+ 空部门直接归档
  await admin.goto(BASE + "/admin/departments");
  await admin.getByRole("button", { name: "新建部门" }).click();
  let dialog = admin.getByRole("dialog");
  await dialog.getByLabel("部门名称").fill("研发中心");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  await admin.getByRole("button", { name: "添加下级" }).click();
  dialog = admin.getByRole("dialog");
  await dialog.getByLabel("部门名称").fill("平台组");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  await admin.getByRole("button", { name: "新建部门" }).click();
  dialog = admin.getByRole("dialog");
  await dialog.getByLabel("部门名称").fill("错别字部");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  // 树节点只展示短名（不展示全路径），且带人数计数
  const platformTreeBtn = admin.locator('button[title="研发中心 / 平台组"]');
  await platformTreeBtn.waitFor();
  assertEq((await platformTreeBtn.locator("span").first().textContent())?.trim(), "平台组", "树节点应仅显示短名");
  assertEq((await platformTreeBtn.locator("span").nth(1).textContent())?.trim(), "0", "新部门人数应为 0");

  // 搜索过滤与折叠
  const search = admin.getByPlaceholder("搜索部门…");
  await search.fill("平台");
  await platformTreeBtn.waitFor();
  assertEq(await admin.locator('button[title="错别字部"]').count(), 0, "搜索应过滤掉不匹配的部门");
  await search.fill("");
  await admin.locator('button[title="错别字部"]').waitFor();

  await admin.getByRole("button", { name: "全部收起" }).click();
  assertEq(await platformTreeBtn.count(), 0, "全部收起后应隐藏子节点");
  await admin.getByRole("button", { name: "全部展开" }).click();
  await platformTreeBtn.waitFor();
  step("部门树支持抽屉建部门、短名展示、搜索过滤与展开收起");

  // 空部门直接撤销并归档（无需承接部门或审核人）
  await admin.locator('button[title="错别字部"]').click();
  await admin.getByRole("heading", { name: "错别字部", exact: true }).waitFor();
  const changeSection = admin.locator("#department-change");
  await changeSection.locator("summary").click();
  await changeSection.getByLabel("变更方式").selectOption("archive");
  assertEq(
    await changeSection.getByLabel("承接部门").inputValue(),
    "0",
    "空部门撤销应默认选中无承接部门",
  );
  await changeSection.getByRole("button", { name: "预览影响" }).click();
  await changeSection.getByText("直接撤销空部门，不产生人员或应用交接。").waitFor();
  await changeSection.getByRole("button", { name: "确认执行本次变更" }).click();
  await admin.locator('button[title="错别字部"]').waitFor({ state: "hidden" });

  // 变更历史 + 仅看当前部门切换
  const historySection = admin.locator("#department-history");
  await historySection.locator("summary").first().click();
  await historySection.getByText("错别字部").first().waitFor();
  await historySection.getByRole("button", { name: "仅看当前部门" }).click();
  await historySection.getByRole("button", { name: "全部部门" }).click();
  step("空部门可直接归档并在变更历史中留痕");

  // 2. 员工管理：新建员工选初始部门 + 按部门筛选（支持父部门子树匹配）
  await admin.goto(BASE + "/admin/users");
  await admin.getByRole("button", { name: "新建用户" }).click();
  const createForm = admin.locator("form");
  await createForm.getByLabel("用户名").fill("wang.test");
  await createForm.getByLabel("初始密码").fill("wangtest12345");
  await createForm.getByLabel("显示名").fill("王测");
  const deptSelect = createForm.getByLabel("初始部门");
  const platformOption = await deptSelect.locator("option", { hasText: "研发中心 / 平台组" }).getAttribute("value");
  assert(platformOption && platformOption !== "0", "新建员工应列出研发中心 / 平台组");
  await deptSelect.selectOption(platformOption);
  await createForm.getByRole("button", { name: "创建用户" }).click();
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  assertEq(await admin.getByRole("dialog").count(), 0, "已选初始部门时建人后不强弹抽屉");

  const deptFilter = admin.getByLabel("按部门筛选");
  const rdOption = await deptFilter.locator("option", { hasText: /^研发中心$/ }).getAttribute("value");
  await deptFilter.selectOption(platformOption);
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  assertEq(await admin.getByRole("button", { name: "管理员", exact: true }).count(), 0, "按平台组筛选不应包含未分配部门的管理员");

  await deptFilter.selectOption(rdOption);
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();

  await deptFilter.selectOption("__none__");
  await admin.getByRole("button", { name: "管理员", exact: true }).waitFor();
  assertEq(await admin.getByRole("button", { name: "王测", exact: true }).count(), 0, "按未分配筛选不应包含王测");

  await deptFilter.selectOption("");
  step("员工管理支持建人选初始部门与按部门/子树筛选");

  // 3. 部门管理：树人数同步 + 直接添加成员 + 负责人/审核人不串子部门 + 含未生效开关
  await admin.goto(BASE + "/admin/departments");
  const platformCount = await admin.locator('button[title="研发中心 / 平台组"] span').nth(1).textContent();
  assertEq(platformCount?.trim(), "1", "建人后平台组树人数应为 1");

  await admin.locator('button[title="研发中心"]').click();
  await admin.getByRole("button", { name: "添加成员" }).click();
  const addDialog = admin.getByRole("dialog");
  const adminOpt = await addDialog.getByLabel("选择员工").locator("option", { hasText: "admin" }).getAttribute("value");
  assert(adminOpt, "添加成员弹窗应列出 admin");
  await addDialog.getByLabel("选择员工").selectOption(adminOpt);
  await addDialog.getByLabel("部门负责人").check();
  await addDialog.getByLabel("可审核本部门应用").check();
  await addDialog.getByRole("button", { name: "保存", exact: true }).click();
  await addDialog.waitFor({ state: "hidden" });

  await admin.locator('button[title="研发中心"] span').nth(1).getByText("1").waitFor();
  // 勾选包含下级部门后应看到王测
  await admin.getByLabel("包含下级部门").check();
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  // 勾选含未生效/已到期
  await admin.getByLabel("含未生效/已到期").check();
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  await shot(admin, "45-departments-light");
  step("部门内直接添加成员后人数即时刷新，负责人/审核人及下级切换正常");

  // 4. 角色与权限：更新后的权限文案 + 角色成员视图 + 管理约束与审批 + 深色主题截图
  await admin.goto(BASE + "/admin/roles?tab=roles");
  await admin.getByText("角色成员（1）").waitFor();
  await admin.getByRole("link", { name: "前往员工管理调整" }).waitFor();

  // 切到员工角色确认权限点文案已更新且能看到成员王测
  await admin.getByRole("button", { name: /员工/ }).first().click();
  await admin.getByText("管理员工与部门").waitFor();
  await admin.getByText("管理应用商城与审核").waitFor();
  await admin.getByText("王测").first().waitFor();

  // 展开管理约束与审批
  await admin.locator("#role-governance summary").click();
  await admin.getByText("配置变更与双人审批").waitFor();

  // 切换到深色主题并分别截图三页做视觉核查
  await admin.evaluate(() => {
    localStorage.setItem("dsh-neigong:theme", "dark");
    document.documentElement.classList.add("dark");
  });
  await admin.waitForTimeout(200);
  await shot(admin, "45-roles-dark");

  await admin.goto(BASE + "/admin/departments");
  await admin.locator('button[title="研发中心"]').click();
  await admin.getByLabel("包含下级部门").check();
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  await admin.waitForTimeout(200);
  await shot(admin, "45-departments-dark");

  await admin.goto(BASE + "/admin/users");
  await admin.getByRole("button", { name: "王测", exact: true }).waitFor();
  await admin.waitForTimeout(200);
  await shot(admin, "45-users-dark");
  step("角色权限新文案、角色成员视图、治理区及明暗双主题验证通过");

  assertEq(consoleErrors.length, 0, "浏览器不应有 console.error：" + consoleErrors.join("; "));
}
