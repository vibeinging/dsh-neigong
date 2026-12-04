// 资产归属与维护人（docs/design/2026-11-16-asset-ownership.md）：
// 创建=个人+维护人是自己 → 加维护人 B → B 能发版本 → 移交部门（个人资产 owner 可自愿）→
// 部门资产非管理员移交被拒 → 管理员移交成功 → 禁用 B 后 B 自动移出维护人。
import { ADMIN_PW, BASE, api, assert, assertEq, login, newPage, shot, step, tag } from "../lib.mjs";

export default async function (t) {
  const page = await newPage(t);
  await login(page, "admin", ADMIN_PW);
  const appSlug = `own-${tag}`;
  const userA = `own.a.${tag}`;
  const userB = `own.b.${tag}`;

  // 两名研发部员工；A 建应用（个人资产，维护人=A）
  for (const [name, display] of [[userA, "艾佳"], [userB, "边波"]]) {
    const made = await api(page, "POST", "/api/admin/users", { username: name, password: `${name}-pw-1`, display_name: display, department: "研发部" });
    assertEq(made.status, 201, `创建员工 ${name}`);
  }
  const ua = (await api(page, "GET", "/api/admin/users")).data.users.find((u) => u.username === userA);
  const ub = (await api(page, "GET", "/api/admin/users")).data.users.find((u) => u.username === userB);

  // A 本人创建应用（创建人=维护人=归属人）
  const pa = await newPage(t);
  await login(pa, userA, `${userA}-pw-1`);
  const created = await api(pa, "POST", "/api/hub", {
    kind: "app", slug: appSlug,
    spec: { title: `归属验证 ${tag}`, description: "验证归属与维护人", persona: "你是验证助手。" },
  });
  assertEq(created.status, 201, "A 创建应用");
  const id = created.data.asset.id;
  let a = (await api(page, "GET", `/api/hub/${id}`)).data.asset;
  assertEq(a.owner_kind, "user", "新资产归属个人");
  assertEq(JSON.stringify(a.maintainers), JSON.stringify([ua.id]), "创建时维护人只有创建人");
  step("创建即个人归属，维护人默认是创建人");

  // B 不是维护人 → 发版本被拒
  const pb = await newPage(t);
  await login(pb, userB, `${userB}-pw-1`);
  const denied = await api(pb, "POST", `/api/hub/${id}/versions`, { spec: { ...a.spec, persona: "你是边波的版本。" } });
  assertEq(denied.status, 403, "非维护人发版本被拒");

  // A 把 B 加进维护人（个人资产 owner 本人操作，允许）
  const addB = await api(pa, "PUT", `/api/hub/${id}/ownership`, { owner_kind: "user", maintainers: [ua.id, ub.id] });
  assertEq(addB.status, 200, "A 添加维护人 B");
  const ok = await api(pb, "POST", `/api/hub/${id}/versions`, { spec: { ...a.spec, persona: "你是边波的版本。" } });
  assertEq(ok.status, 201, "维护人 B 能发新版本");
  step("加入维护人后，B 能发版本");

  // 个人资产 A 可自愿移交部门；移交后非管理员再移交被拒
  const toDept = await api(pa, "PUT", `/api/hub/${id}/ownership`, { owner_kind: "dept", owner_dept: "研发部", maintainers: [ua.id, ub.id] });
  assertEq(toDept.status, 200, "个人资产 owner 移交给部门");
  a = (await api(page, "GET", `/api/hub/${id}`)).data.asset;
  assertEq(a.owner_kind, "dept", "归属已是部门");
  assertEq(a.owner_dept, "研发部", "部门名正确");
  const again = await api(pa, "PUT", `/api/hub/${id}/ownership`, { owner_kind: "dept", owner_dept: "销售部", maintainers: [ua.id, ub.id] });
  assertEq(again.status, 403, "部门资产非管理员移交被拒");
  const byAdmin = await api(page, "PUT", `/api/hub/${id}/ownership`, { owner_kind: "dept", owner_dept: "销售部", maintainers: [ua.id, ub.id] });
  assertEq(byAdmin.status, 200, "管理员移交部门资产");
  step("移交：个人可自愿、部门仅管理员");

  // B 的「我的应用」里出现部门资产（他是维护人）；详情页显示归属与维护人
  await pb.goto(`${BASE}/build`);
  await pb.getByText(`归属验证 ${tag}`).waitFor({ timeout: 15_000 });
  assert(await pb.getByText("销售部").first().isVisible(), "列表显示部门归属标签");
  await pb.goto(`${BASE}/assets/${id}`);
  await pb.getByText("归属", { exact: true }).waitFor();
  await pb.getByText("艾佳、边波").waitFor({ timeout: 15_000 });
  await shot(pb, "ownership-detail");
  step("维护人视角：部门资产出现在「我的应用」，详情页显示归属与维护人");

  // 禁用 B → 自动移出维护人
  const dis = await api(page, "PATCH", `/api/admin/users/${ub.id}`, { disabled: true });
  assertEq(dis.status, 200, "禁用 B");
  a = (await api(page, "GET", `/api/hub/${id}`)).data.asset;
  assertEq(JSON.stringify(a.maintainers), JSON.stringify([ua.id]), "禁用后 B 自动移出维护人");
  step("离职禁用：B 自动移出维护人，资产归属不受影响");
}
