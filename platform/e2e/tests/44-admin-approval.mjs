import {
  ADMIN_PW,
  BASE,
  api,
  assertEq,
  login,
  newPage,
  step,
  tag,
} from "../lib.mjs";

export default async function (t) {
  const admin = await newPage(t);
  await login(admin, "admin", ADMIN_PW);
  const all = (await api(admin, "GET", "/api/admin/roles")).data.roles;
  const root = all.find((r) => r.is_super);
  const password = "approval-test-password";
  const approver = "approver-" + tag;
  assertEq(
    (
      await api(admin, "POST", "/api/admin/users", {
        username: approver,
        password,
        role_ids: [root.id],
      })
    ).status,
    201,
    "创建第二位管理员"
  );
  const role = await api(admin, "POST", "/api/admin/roles", {
    name: "测试员工管理员",
    code: "approve-" + tag,
    permissions: ["users.manage"],
  });
  assertEq(role.status, 201, "创建受控角色");

  await admin.goto(BASE + "/admin/roles#role-governance");
  await admin.getByText("给人授带管理权限的角色", { exact: true }).click();
  const policySaved = admin.waitForResponse(
    (r) =>
      r.url().endsWith("/api/admin/policy") && r.request().method() === "PUT"
  );
  await admin.getByRole("button", { name: "保存约束" }).click();
  assertEq((await policySaved).status(), 200, "启用双人审批");
  const pending = await api(admin, "POST", "/api/admin/users", {
    username: "trainee-" + tag,
    password,
    role_ids: [role.data.id],
  });
  assertEq(pending.status, 202, "授权变更进入待办");
  const change = pending.data.change_request.id;
  const path = "/api/admin/config/changes/" + change;
  assertEq(
    (await api(admin, "POST", path, { approve: true })).status,
    403,
    "发起人不能自批"
  );

  const second = await newPage(t);
  await login(second, approver, password);
  await second.goto(BASE + "/admin/roles#role-governance");
  const row = second.locator(`[data-change="${change}"]`);
  await row.getByRole("button", { name: "批准并生效" }).click();
  await row.getByText("已生效", { exact: true }).waitFor();
  const employee = (
    await api(admin, "GET", "/api/admin/users")
  ).data.users.find((u) => u.id === pending.data.user.id);
  assertEq(
    employee.roles.some((r) => r.id === role.data.id),
    true,
    "获批角色生效"
  );
  step("从角色与权限启用双人审批，由另一名管理员在网页批准，回读角色已生效");
}
