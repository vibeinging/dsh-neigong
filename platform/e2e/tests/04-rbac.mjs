// RBAC：改菜单名称与路由 → 建角色 → 建用户分配角色 → 该用户只看到对应菜单、接口按权限拒绝
import { ADMIN_PW, BASE, api, assert, assertEq, login, logout, newPage, shot, step, tag, nav } from "../lib.mjs";

export default async function (t) {
  const page = await newPage(t);
  const side = () => page.locator("aside").innerText();
  await login(page, "admin", ADMIN_PW);
  try {
    await nav(page, { name: "菜单与页面" });
    await page.getByRole("button", { name: /企业应用/ }).click();
    await page.getByLabel("标题").fill("应用广场");
    await page.getByLabel("路由").fill("/applications");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    step("菜单「企业应用」改名为「应用广场」");
    await nav(page, { name: "应用广场" });
    await page.waitForURL(`${BASE}/applications`);
    await page.getByRole("heading", { name: /企业应用|应用市场/ }).waitFor();
    step("新路由 /applications 打开的是企业应用（应用市场）页面");
    await page.goto(`${BASE}/apps`);
    await page.getByText("页面不存在，或你没有访问权限").waitFor();
    step("旧路由 /apps 已失效");
    await page.goto(`${BASE}/hub`);
    await page.waitForURL(`${BASE}/applications`);
    await page.goto(`${BASE}/market`);
    await page.waitForURL(`${BASE}/applications`);
    step("旧的能力中心链接 /hub、/market 跳到企业应用的新路由");
    await page.goto(`${BASE}/hub?tab=skill`);
    await page.waitForURL(/\/(apps|applications)\?tab=skill$/);
    step("/hub?tab=skill 跳到企业应用的技能页签");

    await nav(page, { name: "角色与权限" });
    await page.getByRole("button", { name: "新建角色" }).click();
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "创建角色" }) });
    await form.getByPlaceholder("额度管理员").fill(`额度管理员${tag}`);
    await form.getByPlaceholder("quota-admin").fill(`quota-${tag}`);
    await form.locator("label", { hasText: "users.view" }).getByRole("checkbox").check();
    await form.locator("label", { hasText: "quotas.manage" }).getByRole("checkbox").check();
    await page.getByRole("button", { name: "创建角色" }).click();
    await page.getByRole("heading", { name: `额度管理员${tag}` }).waitFor();
    step("创建角色：查看用户 + 分配额度");
    await shot(page, "rbac-roles");

    const uname = `qa.${tag}`;
    await nav(page, { name: "用户", exact: true });
    await page.getByRole("button", { name: "新建用户" }).click();
    await page.getByPlaceholder("zhang.wei").fill(uname);
    await page.getByLabel("初始密码").fill("qa-password-12");
    await page.getByRole("checkbox", { name: "员工" }).uncheck();
    await page.getByRole("checkbox", { name: `额度管理员${tag}` }).check();
    await page.getByRole("button", { name: "创建用户" }).click();
    await page.getByPlaceholder("搜索用户名、显示名、部门或角色").fill(uname);
    await page.getByText(uname, { exact: true }).first().waitFor();
    step(`创建用户 ${uname}，只给额度管理员角色`);

    await page.getByRole("button", { name: "退出登录" }).click();
    await page.waitForURL(/\/login/);
    await login(page, uname, "qa-password-12");
    const sideText = await side();
    assert(sideText.includes("额度分配") && sideText.includes("用户"), "侧边栏缺少额度分配 / 用户：" + sideText);
    assert(!sideText.includes("角色与权限") && !sideText.includes("我的工作台"), "侧边栏出现了无权页面：" + sideText);
    step("新用户侧边栏只有用户、额度分配");
    await shot(page, "rbac-limited");
    await page.goto(`${BASE}/admin/roles`);
    await page.getByText("页面不存在，或你没有访问权限").waitFor();
    assertEq((await api(page, "GET", "/api/admin/roles")).status, 403, "无权用户调 /api/admin/roles");
    step("/admin/roles 页面与接口都拒绝");

    const admin = await newPage(t);
    await login(admin, "admin", ADMIN_PW);
    const roles = await api(admin, "GET", "/api/admin/roles");
    const pendingRole = roles.data.roles.find((role) => role.code === `quota-${tag}`);
    assert(pendingRole, "缺少测试角色");
    const target = await api(admin, "POST", "/api/admin/users", { username: `pending.${tag}`, password: "pending-password-12" });
    assertEq(target.status, 201, "创建待授权员工");
    assertEq((await api(admin, "PUT", "/api/admin/policy", { dual_approval: ["roles.assign"] })).status, 200, "开启双人审批");
    await admin.goto(`${BASE}/admin/users`);
    await admin.getByPlaceholder("搜索用户名、显示名、部门或角色").fill(target.data.username);
    const row = admin.getByRole("row").filter({ hasText: target.data.username });
    await row.getByRole("button", { name: "更多操作" }).click();
    await admin.getByRole("menuitem", { name: "角色", exact: true }).click();
    await admin.getByRole("checkbox", { name: pendingRole.name }).check();
    await admin.getByRole("button", { name: "保存角色" }).click();
    await admin.getByText(/角色变更已提交，等待审批（变更单 #\d+）/).waitFor();
    const unchanged = (await api(admin, "GET", "/api/admin/users")).data.users.find((user) => user.id === target.data.id);
    assert(!unchanged.roles.some((role) => role.id === pendingRole.id), "待审批角色不应提前生效");
    step("管理角色待审批时显示变更单，账号权限尚未改变");
  } finally {
    await logout(page);
    await login(page, "admin", ADMIN_PW);
    await api(page, "POST", "/api/admin/menus/reset", {});
  }
}
