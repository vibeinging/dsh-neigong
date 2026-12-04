// 邀请码注册：登录页有注册入口 → 管理员生成邀请码（网页）→ 凭码注册即登录 →
// 同码次数用尽被拒 → 审计里能看到 invite 动作。
import { ADMIN_PW, BASE, assert, newPage, shot, step } from "../lib.mjs";

export default async function (t) {
  // 管理员生成邀请码：走管理页真实界面，顺便验证「邀请注册」页面本身
  const admin = await newPage(t);
  await admin.goto(`${BASE}/login`);
  await admin.getByLabel("用户名").fill("admin");
  await admin.getByLabel("密码").fill(ADMIN_PW);
  await admin.getByRole("button", { name: "登录" }).click();
  await admin.waitForURL(/\/(workbench|admin|go)/);
  step("管理员登录");

  await admin.goto(`${BASE}/admin/invites`);
  await admin.getByLabel(/备注/).fill("e2e 注册用");
  await admin.getByLabel(/可用次数/).fill("2");
  await admin.getByRole("button", { name: "生成邀请码" }).click();
  const codeEl = admin.locator("code").first();
  await codeEl.waitFor();
  const code = (await codeEl.innerText()).trim();
  assert(/^[0-9A-F]{5}(-[0-9A-F]{5}){3}$/.test(code), "邀请码格式不对：" + code);
  await shot(admin, "invite-created");
  step("生成邀请码");

  // 员工凭码注册：登录页入口 → 注册页 → 提交 → 直接进入工作台
  const u = await newPage(t);
  await u.goto(`${BASE}/login`);
  await u.getByRole("link", { name: /注册账号/ }).click();
  await u.waitForURL(/\/register/);
  await u.getByLabel("邀请码").fill(code);
  await u.getByLabel("用户名").fill("invite.e2e");
  await u.getByLabel(/姓名/).fill("邀请注册员");
  await u.getByLabel(/设置密码/).fill("invitee-pass-1");
  await u.getByRole("button", { name: "注册并进入" }).click();
  await u.waitForURL(/\/(workbench|go|get-started)/);
  const me = await u.evaluate(() => fetch("/api/auth/me").then((r) => r.json()));
  assert(me.username === "invite.e2e", "注册会话用户不对：" + JSON.stringify(me));
  await shot(u, "invite-registered");
  step("凭码注册即登录：" + me.username);

  // 员工从设备授权页进入登录，注册后回到原授权页。
  const device = await newPage(t);
  const start = await device.request.post(BASE + "/api/device/code", { data: { client_name: "ENT 注册测试", connection_link: true } });
  assert(start.ok(), "发起设备授权失败");
  const grant = await start.json();
  await device.goto(grant.verification_uri_complete);
  await device.waitForURL(/\/login\?next=/);
  await device.getByRole("link", { name: /注册账号/ }).click();
  await device.getByLabel("邀请码").fill(code);
  await device.getByLabel("用户名").fill("invite.e2e2");
  await device.getByLabel(/设置密码/).fill("invitee-pass-2");
  await device.getByRole("button", { name: "注册并进入" }).click();
  await device.waitForURL(grant.verification_uri_complete);
  await device.getByRole("button", { name: "授权", exact: true }).click();
  const returnToApp = device.getByRole("link", { name: "返回 ENT Agent" });
  const linkInput = device.getByRole("textbox", { name: "连接链接" });
  await returnToApp.waitFor();
  const connectionLink = await linkInput.inputValue();
  assert(await returnToApp.getAttribute("href") === connectionLink, "返回按钮和复制框应使用同一链接");
  await device.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  await device.getByRole("button", { name: "复制连接码" }).click();
  assert(await device.evaluate(() => navigator.clipboard.readText()) === connectionLink, "剪贴板应复制完整连接链接");
  await device.reload();
  await returnToApp.waitFor();
  assert(await linkInput.inputValue() === connectionLink, "刷新后应保留待使用的连接链接");
  const parsed = new URL(connectionLink);
  assert(parsed.protocol === "dsh:" && parsed.hostname === "connect" && parsed.searchParams.get("server") === BASE, "连接链接格式不对");
  const connectionCode = parsed.searchParams.get("code");
  const otherDevice = await device.request.post(BASE + "/api/device/code", { data: { client_name: "ENT 另一设备" } });
  assert(otherDevice.ok(), "发起另一台设备的授权失败");
  const mismatch = await device.request.post(BASE + "/api/device/token", { data: { connection_code: connectionCode, device_code: (await otherDevice.json()).device_code } });
  assert((await mismatch.json()).error === "expired_token", "自动返回不能使用其他设备的授权");
  const poll = await device.request.post(BASE + "/api/device/token", { data: { device_code: grant.device_code } });
  assert((await poll.json()).error === "connection_link_required", "后台轮询不能抢先使用连接链接");
  const token = await device.request.post(BASE + "/api/device/token", { data: { connection_code: connectionCode } });
  const signedIn = await token.json();
  assert(token.ok() && signedIn.user.username === "invite.e2e2", "设备令牌账号不对");
  const lifetime = Date.parse(signedIn.expires_at) - Date.now();
  assert(Math.abs(lifetime - 7 * 24 * 60 * 60 * 1000) < 60_000, "默认设备令牌有效期应为 7 天");
  const reused = await device.request.post(BASE + "/api/device/token", { data: { connection_code: connectionCode } });
  assert((await reused.json()).error === "expired_token", "连接链接只可使用一次");
  step("注册返回授权页，网页链接换取七天设备令牌，链接用后失效");

  const third = await newPage(t);
  await third.goto(`${BASE}/register?invite=${code}`);
  await third.getByLabel("用户名").fill("invite.e2e3");
  await third.getByLabel(/设置密码/).fill("invitee-pass-3");
  await third.getByRole("button", { name: "注册并进入" }).click();
  const warn = third.getByRole("alert");
  await warn.waitFor();
  assert((await warn.innerText()).includes("用完"), "次数用尽的提示不对：" + (await warn.innerText()));
  await shot(third, "invite-used-up");
  await third.close();
  step("第三次被拒：次数用尽");

  // 审计里有 invite.create / invite.redeem
  await admin.goto(`${BASE}/admin/audit`);
  await admin.getByPlaceholder(/搜索/).fill("invite.");
  const rows = admin.locator("table tbody tr");
  await rows.first().waitFor();
  const text = await admin.locator("table").innerText();
  assert(text.includes("生成邀请码") && text.includes("凭邀请码注册"), "审计应包含 invite 动作：" + text.slice(0, 200));
  step("审计记录 invite.create / invite.redeem");
}
