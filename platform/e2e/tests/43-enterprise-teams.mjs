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
  async function create(path, data) {
    const response = await api(admin, "POST", path, data);
    assertEq(response.status, 201, path);
    return response.data;
  }
  const department = await create("/api/admin/org/departments", {
    name: "合同部-" + tag,
  });
  const password = "local-project-user";
  async function employee(label, canReview) {
    const user = await create("/api/admin/users", {
      username: label + "-" + tag,
      password,
    });
    const assignment = await api(
      admin,
      "PUT",
      "/api/admin/org/users/" + user.id + "/appointments",
      {
        appointments: [
          {
            department_id: department.id,
            is_primary: true,
            can_review: canReview,
          },
        ],
      }
    );
    assertEq(assignment.status, 200, "任职");
    return user;
  }
  const source = await employee("lead", true);
  const delegate = await employee("reviewer", false);
  const manager = await employee("manager", false);
  await admin.goto(BASE + "/admin/departments#project-groups");
  const projects = admin.locator("#project-groups");
  await projects.getByRole("button", { name: "新建项目组" }).click();
  const name = "合同交付-" + tag;
  await projects.getByLabel("项目名称").fill(name);
  await projects.getByLabel("项目负责人").selectOption(String(manager.id));
  await projects.getByLabel("添加成员").selectOption(String(delegate.id));
  await projects.getByRole("button", { name: "保存", exact: true }).click();
  await projects.getByRole("button", { name }).waitFor();
  const saved = (
    await api(admin, "GET", "/api/admin/org/collaboration")
  ).data.projects.find((p) => p.name === name);
  assertEq(saved.lead_user_id, manager.id, "项目负责人");
  assertEq(saved.members[0].user_id, delegate.id, "项目成员");
  step("从部门管理创建项目组并保存负责人和成员");

  await admin.goto(BASE + "/admin/users");
  await admin
    .getByRole("button", { name: delegate.username, exact: true })
    .click();
  const card = admin.getByRole("dialog");
  await card.getByText("汇报关系", { exact: true }).click();
  await card.getByText(name, { exact: true }).waitFor();
  await card.getByLabel("直属主管").selectOption(String(manager.id));
  await card.getByLabel(source.username, { exact: true }).check();
  await card
    .locator("details[open]")
    .getByRole("button", { name: "保存", exact: true })
    .click();
  await card
    .locator("details[open]")
    .getByRole("button", { name: "保存", exact: true })
    .waitFor({ state: "hidden" });
  const lines = (
    await api(admin, "GET", "/api/admin/org/collaboration")
  ).data.reporting_lines.filter((l) => l.user_id === delegate.id);
  assertEq(
    lines.find((l) => l.kind === "direct")?.manager_id,
    manager.id,
    "直属主管"
  );
  assertEq(
    lines.find((l) => l.kind === "dotted")?.manager_id,
    source.id,
    "虚线负责人"
  );
  step("员工详情显示项目组并保存两类汇报关系");

  await admin.goto(BASE + "/admin/departments#review-delegations");
  const form = admin.locator("#review-delegations");
  await form
    .getByLabel("部门", { exact: true })
    .selectOption(String(department.id));
  await form.getByLabel("原审核人").selectOption(String(source.id));
  await form
    .getByLabel("代理人", { exact: true })
    .selectOption(String(delegate.id));
  await form.getByLabel("结束时间").fill("2099-01-01T18:00");
  await form.getByRole("button", { name: "添加代理" }).click();
  await form.getByRole("button", { name: "结束代理" }).waitFor();
  const me = (await api(admin, "GET", "/api/auth/me")).data;
  assertEq(
    (
      await api(
        admin,
        "PUT",
        "/api/admin/org/users/" + me.id + "/appointments",
        {
          appointments: [{ department_id: department.id, is_primary: true }],
        }
      )
    ).status,
    200,
    "作者归属部门"
  );
  const title = "项目合同检查-" + tag;
  const draft = await create("/api/hub", {
    kind: "app",
    slug: "project-" + tag,
    owner_department_id: department.id,
    spec: { title, description: "检查项目合同", persona: "核对交付合同" },
  });
  assertEq(
    (
      await api(admin, "POST", "/api/hub/" + draft.asset.id + "/submit", {
        version: 1,
      })
    ).status,
    200,
    "提交审核"
  );
  const acting = await newPage(t);
  await login(acting, delegate.username, password);
  await acting.waitForURL("**/admin/review");
  await acting.getByRole("button", { name: new RegExp(title) }).click();
  await acting
    .getByLabel("共享给部门或项目组")
    .selectOption("project-" + saved.id);
  await acting.getByText("预览示例员工", { exact: true }).click();
  await acting.getByRole("button", { name: "查看结果" }).click();
  await acting.getByText(delegate.username, { exact: true }).locator("..").getByText("可使用", { exact: true }).waitFor();
  const publish = acting.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      r.url().endsWith("/app-reviews/" + draft.asset.id)
  );
  await acting.getByRole("button", { name: "批准并上架" }).click();
  assertEq((await publish).status(), 200, "代理审核并共享给项目组");
  await acting.goto(BASE + "/admin/apps");
  await acting.getByLabel("模拟目标任职").selectOption("project-" + saved.id);
  await acting.getByRole("row").filter({ hasText: title }).getByRole("cell", { name: new RegExp(name) }).waitFor();
  step("代理审核具体应用版本并共享给项目组，商城显示项目范围");
  await form.getByRole("button", { name: "结束代理" }).click();
  await form
    .getByRole("button", { name: "结束代理" })
    .waitFor({ state: "hidden" });
  const after = await api(acting, "GET", "/api/org/app-reviews");
  assertEq(after.status, 403, "撤销后原会话失去审核权限");
  step("限期代理可以进入部门审核，撤回后原会话立即失效");
}
