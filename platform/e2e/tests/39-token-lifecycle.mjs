// 令牌生命周期：设备登录签刷新令牌并自动续期、旧刷新令牌被复用后整次登录作废、
// API 客户端用凭据换令牌、令牌自省、下发令牌时可指定为 Agent 终端。
//
// 协议部分直接调接口（这些端点面对的是别人写的客户端）；页面上只看两处：
// 员工的「我的令牌」把会续期的令牌标出来，管理员的「令牌管理」里有 API 客户端。
import http from "node:http";
import { ADMIN_PW, BASE, api, assert, assertEq, login, newPage, shot, step, tag } from "../lib.mjs";

/** 直接调接口。body 走 JSON，form 走表单编码；data 是解析后的响应体，text 是原始响应体。 */
async function request(method, path, { body, form, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (form) {
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(form).toString();
  }
  const response = await fetch(BASE + path, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, text };
}

const asBearer = (value) => ({ Authorization: `Bearer ${value}` });

/** 走一遍设备码登录：发起、本人在网页会话里授权、领取令牌。 */
async function deviceLogin(page, clientName, { refresh = false } = {}) {
  const started = await request("POST", "/api/device/code", { body: { client_name: clientName, client_os: "E2E macOS", client_version: "0.2.1-rc.5", ...(refresh ? { refresh: true } : {}) } });
  assertEq(started.status, 200, "发起设备码");
  const approved = await api(page, "POST", `/api/device/${started.data.user_code}`, { approve: true });
  assertEq(approved.status, 200, "授权设备");
  const granted = await request("POST", "/api/device/token", { body: { device_code: started.data.device_code } });
  assertEq(granted.status, 200, "领取设备令牌");
  return granted.data;
}

export default async function (t) {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "lifecycle-e2e", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1200, completion_tokens: 800, total_tokens: 2000 } }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const admin = await newPage(t);
  const employee = await newPage(t);
  const username = `life-emp-${tag}`;
  const password = `life-employee-${tag}`;
  const department = `E2E-${tag}`;
  const model = `life-chat-${tag}`;
  const upstreamKey = `e2e-upstream-${tag}`;
  let providerId;
  let settingsTouched = false;
  try {
    await login(admin, "admin", ADMIN_PW);
    const created = await api(admin, "POST", "/api/admin/users", { username, password, department });
    assertEq(created.status, 201, "创建员工");
    const employeeId = created.data.id ?? (await api(admin, "GET", "/api/admin/users")).data.users.find((user) => user.username === username).id;
    await login(employee, username, password);

    // ---- 默认关闭 ----
    const off = await request("POST", "/api/auth/refresh", { body: { refresh_token: `ent_rt_${tag}` } });
    assertEq(off.status, 404, "未启用时刷新端点不存在");
    step("默认不启用刷新：刷新端点返回 404");

    // ---- 打开自动续期 ----
    const settings = (await api(admin, "GET", "/api/settings")).data;
    settings.connect.refreshTokens = true;
    settings.connect.refreshAccessMinutes = 60;
    const saved = await api(admin, "PUT", "/api/admin/settings", settings);
    assertEq(saved.status, 200, "打开自动续期");
    settingsTouched = true;

    // 旧版接入应用不声明：照旧拿长期令牌
    const legacy = await deviceLogin(employee, `Legacy-${tag}`);
    assert(!legacy.refresh_token && !legacy.expires_in, "不声明的登录不该发刷新令牌：" + JSON.stringify(legacy));
    const legacyMe = await request("GET", "/api/agent/whoami", { headers: asBearer(legacy.access_token) });
    assertEq(legacyMe.status, 200, "长期令牌可用");
    assertEq(legacyMe.data.client_kind, "dsh", "设备登录的令牌属于 Agent 终端");
    assert(legacyMe.data.refresh_expires_at == null, "长期令牌不自动续期");

    // 声明了：短的访问令牌 + 刷新令牌
    const grant = await deviceLogin(employee, `Renew-${tag}`, { refresh: true });
    assert(grant.access_token?.startsWith("ent_at_") && grant.refresh_token?.startsWith("ent_rt_"), "应交回一对令牌");
    assertEq(grant.token_type, "Bearer", "token_type");
    assert(grant.expires_in > 0 && grant.expires_in <= 3600, "访问令牌一小时：" + grant.expires_in);
    assert(grant.refresh_expires_in > 6 * 86400, "刷新令牌沿用设备令牌有效天数：" + grant.refresh_expires_in);
    let accessToken = grant.access_token;
    let refreshToken = grant.refresh_token;
    const me = await request("GET", "/api/agent/whoami", { headers: asBearer(accessToken) });
    assertEq(me.status, 200, "短访问令牌可用");
    assert(me.data.refresh_expires_at, "whoami 带出最晚能续到什么时候");
    step("声明会刷新的设备登录拿到一对令牌；不声明的照旧是长期令牌");

    // 页面：我的令牌把它标成自动续期
    await employee.goto(`${BASE}/tokens`);
    await employee.getByRole("heading", { name: "我的令牌" }).waitFor();
    await employee.getByText(/自动续期/).first().waitFor();
    await shot(employee, "phase-a-my-tokens-renewable");
    const before = (await api(employee, "GET", "/api/me/tokens")).data.tokens;
    const renewableRow = before.find((item) => item.refresh_expires_at);
    assert(renewableRow, "我的令牌里能看到会续期的令牌");
    step("「我的令牌」把会续期的令牌标成自动续期");

    // ---- 续期 ----
    const first = await request("POST", "/api/auth/refresh", { body: { refresh_token: refreshToken } });
    assertEq(first.status, 200, "刷新");
    assert(first.data.access_token && first.data.access_token !== accessToken && first.data.refresh_token !== refreshToken, "应换到一对新令牌");
    assertEq(first.data.client_kind, "dsh", "刷新不改变客户端类型");
    assertEq((await request("GET", "/api/agent/whoami", { headers: asBearer(accessToken) })).status, 401, "旧访问令牌立刻失效");
    accessToken = first.data.access_token;
    refreshToken = first.data.refresh_token;
    assertEq((await request("GET", "/api/agent/whoami", { headers: asBearer(accessToken) })).status, 200, "新访问令牌可用");
    // 宽限期内重试（客户端丢了响应）：逐字节返回上次的响应
    const replay = await request("POST", "/api/auth/refresh", { body: { refresh_token: grant.refresh_token } });
    assertEq(replay.status, 200, "宽限期内重试");
    assertEq(replay.text, first.text, "宽限期内重试应原样返回上次的响应");
    // 客户端库的写法：表单编码，多带 scope 和 client_id
    const second = await request("POST", "/api/auth/refresh", { form: { refresh_token: refreshToken, scope: "hub", client_id: "some-client" } });
    assertEq(second.status, 200, "表单编码的刷新");
    accessToken = second.data.access_token;
    refreshToken = second.data.refresh_token;
    const tooWide = await request("POST", "/api/auth/refresh", { form: { refresh_token: refreshToken, scope: "admin" } });
    assertEq(tooWide.status, 400, "要一个没有的范围");
    assertEq(tooWide.data.error, "invalid_scope", "超范围的错误码");
    const third = await request("POST", "/api/auth/refresh", { body: { refresh_token: refreshToken } });
    assertEq(third.status, 200, "被拒的那次没有动令牌，下一次照常续期");
    accessToken = third.data.access_token;
    refreshToken = third.data.refresh_token;
    // 还是同一行令牌：额度、用量、审计不断
    const after = (await api(employee, "GET", "/api/me/tokens")).data.tokens.filter((item) => item.refresh_expires_at && !item.revoked_at);
    assertEq(after.length, 1, "续期不该新建令牌行");
    assertEq(after[0].id, renewableRow.id, "续期前后是同一行令牌");
    step("续期换到一对新令牌、旧访问令牌立刻失效；宽限期重试原样返回；超出范围的 scope 被拒且不动令牌");

    // ---- 旧刷新令牌在宽限期外又被用了一次：整次登录作废 ----
    step("等宽限期过去（约 11 秒）…");
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const reused = await request("POST", "/api/auth/refresh", { body: { refresh_token: grant.refresh_token } });
    assertEq(reused.status, 401, "复用旧刷新令牌");
    assertEq(reused.data.error, "invalid_grant", "复用的错误码");
    const dead = await request("GET", "/api/agent/whoami", { headers: asBearer(accessToken) });
    assertEq(dead.status, 401, "复用后访问令牌作废");
    assertEq(dead.data.code, "token_revoked", "复用后的错误码");
    assertEq((await request("POST", "/api/auth/refresh", { body: { refresh_token: refreshToken } })).status, 401, "新一代刷新令牌也一并作废");
    const reuseAudit = await api(admin, "GET", "/api/admin/audit?action=token.refresh_reuse");
    assert(JSON.stringify(reuseAudit.data).includes("token.refresh_reuse"), "应记复用审计");
    const rotateAudit = await api(admin, "GET", "/api/admin/audit?action=token.refresh");
    assertEq(JSON.stringify(rotateAudit.data).split('"action":"token.refresh"').length - 1, 3, "应记三次续期审计");
    await employee.reload();
    await employee.getByText("已吊销", { exact: true }).first().waitFor();
    step("旧刷新令牌在宽限期外被再次使用：整次登录作废，审计里有一次复用、三次续期");

    // ---- 退出登录后不能再续 ----
    const secondLogin = await deviceLogin(employee, `Renew-${tag}`, { refresh: true });
    assertEq((await request("POST", "/api/agent/logout", { headers: asBearer(secondLogin.access_token) })).status, 204, "退出登录");
    assertEq((await request("POST", "/api/auth/refresh", { body: { refresh_token: secondLogin.refresh_token } })).status, 401, "退出后不能续期");
    step("退出登录后刷新令牌随之失效");

    // ---- 自省 ----
    const self = await request("POST", "/api/auth/introspect", { body: {}, headers: asBearer(legacy.access_token) });
    assertEq(self.status, 200, "令牌自己查自己");
    assert(self.data.active && self.data.kind === "access" && self.data.client_kind === "dsh" && self.data.user?.username === username, "自省结果：" + self.text);
    const stranger = await api(employee, "POST", "/api/auth/introspect", { token: legacy.access_token });
    assertEq(stranger.status, 403, "员工不能替别人查");
    const looked = await api(admin, "POST", "/api/auth/introspect", { token: legacy.access_token });
    assertEq(looked.status, 200, "管理员替别人查");
    assert(looked.data.active && looked.data.user?.username === username, "管理员查询：" + JSON.stringify(looked.data));
    const unknown = await api(admin, "POST", "/api/auth/introspect", { token: "not-a-token" });
    assert(!unknown.data.active && unknown.data.reason === "not_found", "认不出的令牌：" + JSON.stringify(unknown.data));
    step("自省：令牌可以查自己；替别人查要令牌管理权限");

    // ---- 下发令牌时可指定为 Agent 终端；员工不能给自己这么签 ----
    const refused = await api(employee, "POST", "/api/me/tokens", { name: "self-declared", scopes: ["hub"], client_kind: "dsh" });
    assertEq(refused.status, 400, "员工不能自报为 Agent 终端");
    const agentIssued = await api(admin, "POST", "/api/admin/tokens", { user_id: employeeId, name: `agent-${tag}`, scopes: ["hub", "connections"], client_kind: "dsh" });
    assertEq(agentIssued.status, 201, "下发 Agent 终端令牌");
    const issuedMe = await request("GET", "/api/agent/whoami", { headers: asBearer(agentIssued.data.token) });
    assertEq(issuedMe.data.client_kind, "dsh", "下发的令牌属于 Agent 终端");
    step("管理员可以下发 Agent 终端类型的令牌，员工不能自己签");

    // ---- API 客户端 ----
    const denied = await api(employee, "POST", "/api/admin/clients", { name: "nope", owner_user_id: employeeId, scopes: ["models"] });
    assertEq(denied.status, 403, "员工不能登记客户端");
    const tooMuch = await api(admin, "POST", "/api/admin/clients", { name: "too-much", owner_user_id: employeeId, scopes: ["config"] });
    assertEq(tooMuch.status, 400, "范围不能超出归属账号");
    const registered = await api(admin, "POST", "/api/admin/clients", { name: `CI-${tag}`, owner_user_id: employeeId, scopes: ["models", "hub", "connections"] });
    assertEq(registered.status, 201, "登记客户端");
    const clientId = registered.data.client_id;
    let clientKey = registered.data.client_secret;
    const clientRowId = registered.data.info.id;
    assert(clientId.startsWith("ent_ci_") && clientKey.startsWith("ent_cs_"), "应交回一对凭据");

    const provider = await api(admin, "POST", "/api/admin/providers", { name: `life-fake-${tag}`, base_url: `http://127.0.0.1:${upstream.address().port}`, api_key: upstreamKey, models: [model] });
    assertEq(provider.status, 201, "创建假上游");
    providerId = provider.data.id;
    assertEq((await api(admin, "PATCH", `/api/admin/users/${employeeId}/quota`, { monthly_token_limit: 100000, allowed_models: [model], quota_expires_at: null })).status, 200, "员工额度");

    // 三种交法：JSON、表单、HTTP Basic（凭据在请求头里，请求体只剩 grant_type）
    const exchanged = [];
    for (const how of ["json", "form", "basic"]) {
      const basic = how === "basic" ? { Authorization: "Basic " + Buffer.from(`${clientId}:${clientKey}`).toString("base64") } : {};
      const res = how === "json"
        ? await request("POST", "/api/auth/token", { body: { grant_type: "client_credentials", client_id: clientId, client_secret: clientKey } })
        : await request("POST", "/api/auth/token", { form: { grant_type: "client_credentials", ...(how === "form" ? { client_id: clientId, client_secret: clientKey } : {}) }, headers: basic });
      assertEq(res.status, 200, `凭据交换（${how}）`);
      assert(res.data.access_token?.startsWith("ent_at_") && res.data.token_type === "Bearer" && res.data.expires_in === 3600, "交换响应：" + res.text);
      assertEq(res.data.client_kind, "third_party", "客户端令牌属于第三方");
      exchanged.push(res.data.access_token);
    }
    const clientMe = await request("GET", "/api/agent/whoami", { headers: asBearer(exchanged[0]) });
    assertEq(clientMe.status, 200, "客户端令牌可用");
    assert(clientMe.data.username === username && clientMe.data.client_name === `CI-${tag}` && clientMe.data.client_kind === "third_party", "以归属账号的身份、属于第三方：" + clientMe.text);
    const chat = await request("POST", "/v1/chat/completions", { body: { model, messages: [{ role: "user", content: "hello" }] }, headers: asBearer(exchanged[0]) });
    assertEq(chat.status, 200, "客户端令牌调用模型");
    const clients = (await api(admin, "GET", "/api/admin/clients")).data.clients;
    const row = clients.find((item) => item.client_id === clientId);
    assert(row && row.month_used === 2000 && row.last_used_at, "用量记在客户端上：" + JSON.stringify(row));
    step("API 客户端三种交法都能换到令牌；以归属账号身份调用，用量记在客户端上");

    // 凭据不对、客户端不存在：回同一种 401
    const wrongKey = await request("POST", "/api/auth/token", { body: { grant_type: "client_credentials", client_id: clientId, client_secret: `${clientKey}x` } });
    const unknownId = await request("POST", "/api/auth/token", { body: { grant_type: "client_credentials", client_id: `${clientId}x`, client_secret: clientKey } });
    assertEq(wrongKey.status, 401, "凭据不对");
    assertEq(wrongKey.text, unknownId.text, "不泄漏是哪一样错了");
    const unsupported = await request("POST", "/api/auth/token", { body: { grant_type: "password", client_id: clientId, client_secret: clientKey } });
    assertEq(unsupported.data.error, "unsupported_grant_type", "不支持的 grant_type");

    // 更换凭据
    const rotated = await api(admin, "POST", `/api/admin/clients/${clientRowId}/rotate`);
    assertEq(rotated.status, 200, "更换凭据");
    assertEq((await request("POST", "/api/auth/token", { body: { grant_type: "client_credentials", client_id: clientId, client_secret: clientKey } })).status, 401, "旧凭据失效");
    clientKey = rotated.data.client_secret;
    assertEq((await request("POST", "/api/auth/token", { form: { grant_type: "client_credentials", client_id: clientId, client_secret: clientKey } })).status, 200, "新凭据可用");
    assertEq((await request("GET", "/api/agent/whoami", { headers: asBearer(exchanged[0]) })).status, 200, "已换出的访问令牌不受影响");

    // 页面：管理员的令牌管理里有这个客户端
    await admin.goto(`${BASE}/admin/tokens`);
    await admin.getByRole("heading", { name: "API 客户端", exact: true }).waitFor();
    // 令牌列表里有它的记账行（来源显示为 API 客户端），客户端列表里有它本身
    const listed = admin.getByText(`CI-${tag}`, { exact: true });
    await listed.first().waitFor();
    assert((await listed.count()) >= 2, "令牌管理与客户端列表里都应有这个客户端");
    await shot(admin, "phase-a-admin-api-clients");

    // 停用
    assertEq((await api(admin, "DELETE", `/api/admin/clients/${clientRowId}`)).status, 204, "停用客户端");
    assertEq((await request("POST", "/api/auth/token", { body: { grant_type: "client_credentials", client_id: clientId, client_secret: clientKey } })).status, 401, "停用后不再签发");
    const revokedClient = await request("GET", "/api/agent/whoami", { headers: asBearer(exchanged[0]) });
    assertEq(revokedClient.status, 401, "停用后已签出的令牌失效");
    assertEq(revokedClient.data.code, "token_revoked", "停用后的错误码");
    step("API 客户端：更换凭据、停用；管理员的令牌管理里能看到客户端");
  } finally {
    upstream.close();
    // 收尾里的失败不能盖住测试本身的错误
    try {
      if (providerId) await api(admin, "DELETE", `/api/admin/providers/${providerId}`);
      if (settingsTouched) {
        // 共用一个服务端的模式下，别把自动续期留给后面的测试
        const settings = (await api(admin, "GET", "/api/settings")).data;
        settings.connect.refreshTokens = false;
        await api(admin, "PUT", "/api/admin/settings", settings);
      }
    } catch (error) {
      console.log("  ！收尾清理失败：", error.message);
    }
  }
}
