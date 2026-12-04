import {
  ADMIN_PW,
  BASE,
  api,
  assert,
  assertEq,
  login,
  newPage,
  step,
  tag,
} from "../lib.mjs";

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  await admin.waitForURL("**/admin/users");
  const menus = (await api(admin, "GET", "/api/me/menus")).data.menus;
  const roots = menus.filter((entry) => entry.parent_id === null);
  assertEq(
    roots.map((m) => m.title).join(","),
    "组织与员工,模型,应用管理,审计日志,设置",
    "五个一级菜单"
  );
  for (const entry of menus.filter((m) => m.kind === "page")) {
    await admin.locator(`nav a[href="${entry.path}"]`).first().click();
    await admin.waitForURL((url) => url.pathname === entry.path);
    await admin.getByRole("heading", { level: 1 }).first().waitFor();
  }
  await admin.keyboard.press("Control+k");
  await admin.getByRole("combobox").fill("默认模型");
  await admin.getByRole("option", { name: /企业默认模型/ }).click();
  await admin.waitForURL("**/admin/providers#default-model");
  await admin.locator("#default-model").waitFor();
  step("管理员可以从五个一级菜单进入全部业务页面，通过搜索定位默认模型");

  const password = "local-test-password";
  const role = await api(admin, "POST", "/api/admin/roles", {
    code: "qa-quota-" + tag,
    name: "测试额度管理员",
    permissions: ["quotas.manage"],
  });
  assertEq(role.status, 201, "创建限权角色");
  const username = "quota-" + tag;
  const user = await api(admin, "POST", "/api/admin/users", {
    username,
    password,
    role_ids: [role.data.id],
  });
  assertEq(user.status, 201, "创建额度管理员");
  const quota = await newPage(t);
  await login(quota, username, password);
  await quota.waitForURL("**/admin/users");
  const allowed = (await api(quota, "GET", "/api/me/menus")).data.menus;
  assert(
    !allowed.some(
      (m) => m.page_key === "admin-roles" || m.page_key === "admin-departments"
    ),
    "额度角色不能管理组织与角色"
  );
  await quota.getByRole("button", { name: username, exact: true }).click();
  await quota.getByRole("dialog").waitFor();
  assertEq(
    (
      await api(
        quota,
        "PUT",
        `/api/admin/org/users/${user.data.id}/appointments`,
        { appointments: [] }
      )
    ).status,
    403,
    "额度管理员不能改任职"
  );
  await quota.keyboard.press("Escape");
  await quota.keyboard.press("Control+k");
  await quota.getByRole("combobox").fill("包签名");
  assertEq(
    await quota.getByRole("option", { name: /包签名/ }).count(),
    0,
    "额度管理员搜索不到签名维护"
  );
  step("仅额度权限的管理员进入员工详情，组织授权与部署选项仍受限");

  const department = await api(admin, "POST", "/api/admin/org/departments", {
    name: "验收部门-" + tag,
    parent_id: null,
  });
  assertEq(department.status, 201, "创建部门");
  const reviewerName = "review-" + tag;
  const reviewer = await api(admin, "POST", "/api/admin/users", {
    username: reviewerName,
    password,
  });
  assertEq(reviewer.status, 201, "创建部门审核人账号");
  const assignment = await api(
    admin,
    "PUT",
    `/api/admin/org/users/${reviewer.data.id}/appointments`,
    {
      appointments: [
        {
          department_id: department.data.id,
          is_primary: true,
          can_review: true,
        },
      ],
    }
  );
  assertEq(assignment.status, 200, "指定部门审核人");
  const review = await newPage(t);
  await login(review, reviewerName, password);
  await review.waitForURL("**/admin/review");
  const reviewerPages = (
    await api(review, "GET", "/api/me/menus")
  ).data.menus.filter((m) => m.kind === "page");
  assertEq(
    reviewerPages
      .map((m) => m.page_key)
      .sort()
      .join(","),
    "admin-plugins,admin-review",
    "审核人菜单"
  );
  await review.goto(BASE + "/admin/apps");
  await review.getByRole("heading", { level: 1 }).first().waitFor();
  step("部门审核人登录直达审核，只显示应用商城与审核入口");
}
