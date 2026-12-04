import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const REDMINE_PORT = Number(process.env.REDMINE_PORT || 13000);
const DSH_PORT = Number(process.env.DSH_PORT || 28080);
const REDMINE_URL = `http://127.0.0.1:${REDMINE_PORT}`;
const DSH_BASE = `http://127.0.0.1:${DSH_PORT}`;
const DSH_ADDR = `127.0.0.1:${DSH_PORT}`;

const ADAPTER_SHARED_PORT = 29101;
const ADAPTER_PERSONAL_PORT = 29102;
const PROXY_PORT = 29103;

const REDMINE_CONTAINER = process.env.REDMINE_CONTAINER || "dsh-integration-redmine";
const REDMINE_SECRET = process.env.REDMINE_SECRET_KEY_BASE || "dsh-neigong-redmine-integration-secret-key-base";
const DSH_BIN = process.env.DSH_BIN || path.join(ROOT, "platform/dist/dsh-neigong");
const PG_ADMIN_DSN = process.env.PG_ADMIN_DSN || "postgres://postgres@127.0.0.1:5432/postgres";
const TEST_DB = `dsh_neigong_redmine_int_${crypto.randomBytes(3).toString("hex")}`;

function dsnWithDB(base, db) {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
}

const TEST_DSN = dsnWithDB(PG_ADMIN_DSN, TEST_DB);
const ADMIN_PW = "AdminTestPass123!";
const USER_MAP = JSON.stringify({
  alice: "legacy_emp_001",
  carol: "legacy_mgr_003",
  eve: "legacy_resigned_005",
});

const REDMINE_OPENAPI = fs.readFileSync(path.join(HERE, "openapi.json"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(" ")}\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

class CookieClient {
  constructor(base) {
    this.base = base;
    this.cookie = "";
  }
  async req(method, p, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (this.cookie) headers["Cookie"] = this.cookie;
    let payload;
    if (body !== undefined && body !== null) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const resp = await fetch(this.base + p, { method, headers, body: payload });
    const setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const pair = sc.split(";")[0];
      const [k, v] = pair.split("=");
      if (v === "") continue;
      if (k === "dsh_ent_session") this.cookie = pair;
    }
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: resp.status, text, json };
  }
}

async function issueEmployeeTokenViaDeviceFlow(base, username, password) {
  const dcResp = await fetch(`${base}/api/device/code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `e2e-agent-${username}`,
      client_os: "darwin",
      client_version: "1.0.0",
    }),
  });
  const dcText = await dcResp.text();
  assert(dcResp.status === 200, `device/code for ${username}: ${dcResp.status} ${dcText}`);
  const dc = JSON.parse(dcText);
  const userCode = String(dc.user_code).replace(/-/g, "");

  const c = new CookieClient(base);
  let r = await c.req("POST", "/api/auth/authorize-login", { username, password });
  assert(r.status === 200, `authorize-login for ${username}: ${r.status} ${r.text}`);

  r = await c.req("POST", `/api/device/${userCode}`, { approve: true });
  assert(r.status === 200, `device approve for ${username}: ${r.status} ${r.text}`);

  const tokResp = await fetch(`${base}/api/device/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_code: dc.device_code }),
  });
  const tokText = await tokResp.text();
  assert(tokResp.status === 200, `device/token for ${username}: ${tokResp.status} ${tokText}`);
  const tok = JSON.parse(tokText);
  return { sessionClient: c, accessToken: tok.access_token };
}

async function mcpCall(base, token, toolName, args = {}, extraHeaders = {}) {
  const resp = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const text = await resp.text();
  if (resp.status !== 200) {
    throw new Error(`MCP HTTP ${resp.status}: ${text}`);
  }
  const rpc = JSON.parse(text);
  if (rpc.error) {
    throw new Error(`MCP JSON-RPC error: ${JSON.stringify(rpc.error)}`);
  }
  const r = rpc.result;
  const outText = (r.content || []).map((c) => c.text || "").join("");
  let parsed = null;
  try {
    parsed = JSON.parse(outText);
  } catch {}
  return { isError: Boolean(r.isError), text: outText, json: parsed };
}

async function waitHTTP(url, label, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status === 200) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timeout waiting for ${label} at ${url}`);
}

function seedRedmine() {
  runCmd("docker", ["cp", path.join(HERE, "seed.rb"), `${REDMINE_CONTAINER}:/tmp/seed_redmine.rb`]);
  const out = runCmd("docker", [
    "exec",
    "-e",
    `SECRET_KEY_BASE=${REDMINE_SECRET}`,
    REDMINE_CONTAINER,
    "bundle",
    "exec",
    "rails",
    "runner",
    "-e",
    "production",
    "/tmp/seed_redmine.rb",
  ]);
  const line = out.split(/\r?\n/).find((l) => l.startsWith("SEED_JSON="));
  assert(line, `SEED_JSON missing in Redmine seed output:\n${out}`);
  return JSON.parse(line.slice("SEED_JSON=".length));
}

function setRedmineUserStatus(login, status) {
  runCmd("docker", [
    "exec",
    "-e",
    `SECRET_KEY_BASE=${REDMINE_SECRET}`,
    REDMINE_CONTAINER,
    "bundle",
    "exec",
    "rails",
    "runner",
    "-e",
    "production",
    `User.find_by!(login: '${login}').update_column(:status, ${status})`,
  ]);
}

const procs = [];
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-neigong-redmine-int-"));
const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-redmine-bins-"));
const results = [];

function record(id, title, detail) {
  results.push({ id, title, status: "PASS", detail });
  console.log(`✅ [${id}] ${title}\n   → ${detail}`);
}

async function main() {
  try {
    assert(fs.existsSync(DSH_BIN), `dsh-neigong binary not found at ${DSH_BIN}; build platform first`);
    await waitHTTP(`${REDMINE_URL}/`, "Redmine");
    console.log("Seeding Redmine 6 legacy data...");
    const seed = seedRedmine();

    const adapterBin = path.join(binDir, "redmine-adapter");
    const proxyBin = path.join(binDir, "legacy-http-proxy");
    const goEnv = { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "go1.27.3" };
    runCmd("go", ["build", "-o", adapterBin, "."], {
      cwd: path.join(ROOT, "platform/extensions/official/redmine-adapter"),
      env: goEnv,
    });
    runCmd("go", ["build", "-o", proxyBin, "."], {
      cwd: path.join(ROOT, "platform/extensions/official/legacy-http-proxy"),
      env: goEnv,
    });

    console.log(`Creating isolated PG database: ${TEST_DB}`);
    runCmd("psql", [PG_ADMIN_DSN, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${TEST_DB}"`]);

    // 1. Start isolated dsh-neigong
    const dshLog = fs.openSync(path.join(dataDir, "dsh-neigong.log"), "w");
    procs.push(
      spawn(DSH_BIN, [], {
        env: {
          ...process.env,
          DSH_NEIGONG_ADDR: DSH_ADDR,
          DSH_NEIGONG_DSN: TEST_DSN,
          DSH_NEIGONG_SECRET_KEY: crypto.randomBytes(32).toString("base64"),
          DSH_NEIGONG_BOOTSTRAP_ADMIN: "admin",
          DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PW,
          DSH_NEIGONG_DATA_DIR: dataDir,
        },
        stdio: ["ignore", dshLog, dshLog],
      })
    );
    await waitHTTP(`${DSH_BASE}/api/auth/methods`, "dsh-neigong");

    // 2. Start redmine-adapter (shared mode)
    const a1Log = fs.openSync(path.join(dataDir, "adapter-shared.log"), "w");
    procs.push(
      spawn(adapterBin, ["-mode=shared", `-addr=127.0.0.1:${ADAPTER_SHARED_PORT}`, "-identity-cache-seconds=0"], {
        env: { ...process.env, DSH_NEIGONG_URL: DSH_BASE, EXTENSION_URL: `http://127.0.0.1:${ADAPTER_SHARED_PORT}` },
        stdio: ["ignore", a1Log, a1Log],
      })
    );
    await waitHTTP(`http://127.0.0.1:${ADAPTER_SHARED_PORT}/.well-known/dsh-extension.json`, "redmine-adapter(shared)");

    // 3. Start redmine-adapter (user_secret mode)
    const a2Log = fs.openSync(path.join(dataDir, "adapter-personal.log"), "w");
    procs.push(
      spawn(adapterBin, ["-mode=user_secret", `-addr=127.0.0.1:${ADAPTER_PERSONAL_PORT}`], {
        env: { ...process.env, DSH_NEIGONG_URL: DSH_BASE, EXTENSION_URL: `http://127.0.0.1:${ADAPTER_PERSONAL_PORT}` },
        stdio: ["ignore", a2Log, a2Log],
      })
    );
    await waitHTTP(`http://127.0.0.1:${ADAPTER_PERSONAL_PORT}/.well-known/dsh-extension.json`, "redmine-adapter(user_secret)");

    // 4. Start legacy-http-proxy (OpenAPI transparent proxy with ee_jwt)
    const a3Log = fs.openSync(path.join(dataDir, "legacy-http-proxy.log"), "w");
    procs.push(
      spawn(
        proxyBin,
        [
          `-addr=127.0.0.1:${PROXY_PORT}`,
          `-upstream=${REDMINE_URL}`,
          `-issuer=${DSH_BASE}`,
          "-audience=redmine-openapi",
          "-upstream-auth-header=X-Redmine-API-Key",
          "-impersonate-header=X-Redmine-Switch-User",
          "-lookup-mode=redmine",
          `-user-map=${USER_MAP}`,
          "-cache-seconds=0",
        ],
        {
          env: { ...process.env, LEGACY_UPSTREAM_AUTH_VALUE: seed.admin_api_key },
          stdio: ["ignore", a3Log, a3Log],
        }
      )
    );
    await waitHTTP(`http://127.0.0.1:${PROXY_PORT}/healthz`, "legacy-http-proxy");

    // 5. Admin login, configure baseUrl, enforce server-side write confirmation (always)
    const admin = new CookieClient(DSH_BASE);
    let r = await admin.req("POST", "/api/auth/login", { username: "admin", password: ADMIN_PW });
    assert(r.status === 200, `admin login: ${r.status} ${r.text}`);

    r = await admin.req("GET", "/api/settings");
    assert(r.status === 200, `get settings: ${r.status}`);
    r = await admin.req("PUT", "/api/admin/settings", { ...r.json, baseUrl: DSH_BASE });
    assert(r.status === 200, `put baseUrl: ${r.status} ${r.text}`);

    r = await admin.req("PUT", "/api/admin/write-confirm", { mode: "always" });
    assert(r.status === 200, `put write-confirm always: ${r.status} ${r.text}`);

    // 6. Install Connections 1, 2, 3
    r = await admin.req("POST", "/api/admin/extensions/install", {
      service_url: `http://127.0.0.1:${ADAPTER_SHARED_PORT}`,
      slug: "redmine",
      secret: seed.admin_api_key,
      config: { base_url: REDMINE_URL, user_map: USER_MAP, allow_username_match: false },
    });
    assert(r.status === 201, `install redmine(shared): ${r.status} ${r.text}`);
    const redmineAssetID = r.json.asset.id;
    r = await admin.req("PATCH", `/api/hub/${redmineAssetID}`, { delivery: "auto" });
    assert(r.status === 200, `set redmine delivery=auto: ${r.status}`);
    r = await admin.req("PATCH", `/api/admin/connections/${redmineAssetID}/tools/create_issue`, { enabled: true });
    assert(r.status === 204, `enable create_issue: ${r.status}`);

    r = await admin.req("POST", "/api/admin/extensions/install", {
      service_url: `http://127.0.0.1:${ADAPTER_PERSONAL_PORT}`,
      slug: "redmine-personal",
      config: { base_url: REDMINE_URL },
    });
    assert(r.status === 201, `install redmine-personal: ${r.status} ${r.text}`);
    const personalAssetID = r.json.asset.id;
    r = await admin.req("PATCH", `/api/hub/${personalAssetID}`, { delivery: "auto" });
    assert(r.status === 200, `set redmine-personal delivery=auto: ${r.status}`);

    r = await admin.req("POST", "/api/hub", {
      kind: "connection",
      slug: "redmine-openapi",
      delivery: "auto",
      spec: {
        title: "Redmine OpenAPI (Proxy)",
        description: "Transparent OpenAPI proxy with ee_jwt alignment",
        type: "openapi",
        url: `http://127.0.0.1:${PROXY_PORT}`,
        openapi: REDMINE_OPENAPI,
        auth: { type: "none" },
        user_auth: { mode: "ee_jwt", audience: "redmine-openapi", claims: ["dept", "roles", "idp_sub"] },
      },
    });
    assert(r.status === 201, `create redmine-openapi: ${r.status} ${r.text}`);

    // 7. Provision 6 pure regular employees (NO admin roles!) via authentic Device-Code flow
    const userDefs = [
      { name: "alice", email: "alice@acme.local", dept: "华东研发部", display: "Alice" },
      { name: "bob", email: "bob@acme.local", dept: "财务部", display: "Bob" },
      { name: "carol", email: "carol@acme.local", dept: "产研管理部", display: "Carol" },
      { name: "dave", email: "dave@acme.local", dept: "审计部", display: "Dave" },
      { name: "eve", email: "eve@acme.local", dept: "华东研发部", display: "Eve" },
      { name: "frank", email: "frank@acme.local", dept: "市场部", display: "Frank" },
    ];
    const clients = {};
    const tokens = {};
    for (const u of userDefs) {
      const pw = `${u.name}-Pass12345!`;
      r = await admin.req("POST", "/api/admin/users", {
        username: u.name,
        password: pw,
        display_name: u.display,
        department: u.dept,
        email: u.email,
      });
      assert(r.status === 201, `create user ${u.name}: ${r.status} ${r.text}`);
      const { sessionClient, accessToken } = await issueEmployeeTokenViaDeviceFlow(DSH_BASE, u.name, pw);
      clients[u.name] = sessionClient;
      tokens[u.name] = accessToken;
    }

    console.log("\n================ REDMINE LIVE 12-ITEM VERIFICATION ================\n");

    // T01
    let res = await mcpCall(DSH_BASE, tokens.alice, "redmine__whoami");
    assert(!res.isError && res.json.redmine_user.login === "legacy_emp_001" && res.json.alignment.matched_by === "explicit_map", `T01: ${res.text}`);
    assert(!res.text.includes(seed.alice_api_key) && !res.text.includes(seed.admin_api_key), "T01 leaked API key");
    record("T01", "异名显式映射对齐 (explicit_map) & 密钥脱敏", `dsh-neigong:alice -> redmine:legacy_emp_001 (matched_by=explicit_map, api_key已脱敏)`);

    // T02
    res = await mcpCall(DSH_BASE, tokens.bob, "redmine__whoami");
    assert(!res.isError && res.json.redmine_user.login === "legacy_emp_002" && res.json.alignment.matched_by === "email_lookup", `T02: ${res.text}`);
    record("T02", "唯一企业邮箱自动对齐 (email_lookup)", `dsh-neigong:bob -> 通过 bob@acme.local 自动对齐 redmine:legacy_emp_002`);

    // T03
    const projOf = async (who) => {
      const x = await mcpCall(DSH_BASE, tokens[who], "redmine__list_projects");
      assert(!x.isError, `T03 ${who}: ${x.text}`);
      return x.json.projects.map((p) => p.identifier).sort();
    };
    const [pAlice, pBob, pCarol, pDave] = await Promise.all([projOf("alice"), projOf("bob"), projOf("carol"), projOf("dave")]);
    assert(JSON.stringify(pAlice) === JSON.stringify(["proj-east", "proj-shared"]), `T03 alice: ${pAlice}`);
    assert(JSON.stringify(pBob) === JSON.stringify(["proj-finance", "proj-shared"]), `T03 bob: ${pBob}`);
    assert(JSON.stringify(pCarol) === JSON.stringify(["proj-east", "proj-finance", "proj-shared"]), `T03 carol: ${pCarol}`);
    assert(JSON.stringify(pDave) === JSON.stringify(["proj-shared"]), `T03 dave: ${pDave}`);
    record("T03", "私有项目/部门隔离", `alice=${JSON.stringify(pAlice)}, bob=${JSON.stringify(pBob)}, carol=${JSON.stringify(pCarol)}, dave=${JSON.stringify(pDave)}`);

    // T04
    const issuesOf = async (who) => {
      const x = await mcpCall(DSH_BASE, tokens[who], "redmine__list_issues");
      assert(!x.isError, `T04 ${who}: ${x.text}`);
      return x.json.issues.map((i) => i.id).sort((a, b) => a - b);
    };
    const [iAlice, iBob, iCarol, iDave] = await Promise.all([issuesOf("alice"), issuesOf("bob"), issuesOf("carol"), issuesOf("dave")]);
    assert(JSON.stringify(iAlice) === JSON.stringify([1, 3, 4]), `T04 alice: ${iAlice}`);
    assert(JSON.stringify(iBob) === JSON.stringify([2, 3, 5]), `T04 bob: ${iBob}`);
    assert(JSON.stringify(iCarol) === JSON.stringify([1, 2, 3, 4, 5]), `T04 carol: ${iCarol}`);
    assert(JSON.stringify(iDave) === JSON.stringify([3]), `T04 dave: ${iDave}`);
    record("T04", "同项目行级私密数据隔离 (is_private)", `alice=${JSON.stringify(iAlice)}, bob=${JSON.stringify(iBob)}, carol=${JSON.stringify(iCarol)}, dave=${JSON.stringify(iDave)}`);

    // T05
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine__get_issue", { issue_id: seed.issues.shared_bob_private });
    assert(res.isError && (res.text.includes("403") || res.text.includes("没有权限")), `T05 #5: ${res.text}`);
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine__get_issue", { issue_id: seed.issues.finance });
    assert(res.isError && (res.text.includes("403") || res.text.includes("没有权限")), `T05 #2: ${res.text}`);
    record("T05", "IDOR 越权直查拦截", `alice 直查 Bob 私密工单与财务工单均被 Redmine 原生 403 拒绝`);

    // T06
    const daveWriteArgs = { project_id: "proj-shared", subject: "审计员越权测试建单" };
    res = await mcpCall(DSH_BASE, tokens.dave, "redmine__create_issue", daveWriteArgs);
    assert(res.isError && res.text.includes("/confirm/"), `T06 confirm: ${res.text}`);
    let confs = await clients.dave.req("GET", "/api/me/confirmations");
    r = await clients.dave.req("POST", `/api/me/confirmations/${confs.json.items[0].id}`, { approve: true });
    assert(r.status === 200, `T06 approve: ${r.status}`);
    res = await mcpCall(DSH_BASE, tokens.dave, "redmine__create_issue", daveWriteArgs);
    assert(res.isError && (res.text.includes("403") || res.text.includes("没有权限")), `T06 expected 403/forbidden: ${res.text}`);
    record("T06", "只读角色写越权拦截（双层权限交集）", `即使内功台放开 create_issue 且 dave 批准确认，Redmine 只读角色仍拒绝建单`);

    // T07
    const aliceWriteArgs = { project_id: "proj-east", subject: "AI 辅助创建的真实工单", description: "验证真实员工归属", is_private: true };
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine__create_issue", aliceWriteArgs);
    assert(res.isError && res.text.includes("/confirm/"), `T07 confirm: ${res.text}`);
    confs = await clients.alice.req("GET", "/api/me/confirmations");
    const cid = confs.json.items[0].id;
    r = await clients.bob.req("POST", `/api/me/confirmations/${cid}`, { approve: true });
    assert(r.status === 404, `T07 cross-user approve expected 404, got ${r.status}`);
    r = await clients.alice.req("POST", `/api/me/confirmations/${cid}`, { approve: true });
    assert(r.status === 200, `T07 alice approve: ${r.status}`);
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine__create_issue", aliceWriteArgs);
    assert(!res.isError && res.json.issue.author.name === "Alice East" && res.json.issue.is_private === true, `T07 create: ${res.text}`);
    const createdIssueID = res.json.issue.id;
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine__create_issue", aliceWriteArgs);
    assert(res.isError && res.text.includes("/confirm/"), `T07 single-use: ${res.text}`);
    record("T07", "服务端写确认 + 真实员工归属（非管理员代签）", `他人代批404；Alice批准后建单 #${createdIssueID}，Redmine 作者="${res.json ? "" : ""}Alice East"`);

    // T08
    res = await mcpCall(DSH_BASE, tokens.eve, "redmine__list_issues");
    assert(res.isError && (res.text.includes("锁定") || res.text.includes("没有权限")), `T08: ${res.text}`);
    record("T08", "老系统离职/锁定零延迟拒权 (Fail-Closed)", `eve 在内功台活跃且在 user_map，但 Redmine status=3(锁定) -> 立即被拒`);

    // T09
    res = await mcpCall(DSH_BASE, tokens.frank, "redmine__list_issues");
    assert(res.isError && (res.text.includes("未在 Redmine") || res.text.includes("没有权限")), `T09: ${res.text}`);
    record("T09", "未映射幽灵账号拦截 (Fail-Closed)", `frank 在 Redmine 无对应账号 -> 立即拒绝访问`);

    // T10: Pure regular employees (alice, dave) using fixed emp. session to set personal API keys!
    res = await mcpCall(DSH_BASE, tokens.bob, "redmine-personal__list_issues");
    assert(res.isError && res.text.includes(`/credentials/${personalAssetID}`), `T10 bob expected /credentials/${personalAssetID}: ${res.text}`);

    r = await clients.alice.req("PUT", `/api/me/connections/${personalAssetID}/credential`, { secret: seed.alice_api_key });
    assert(r.status === 204, `T10 pure employee alice PUT credential expected 204, got ${r.status} ${r.text}`);
    r = await clients.dave.req("PUT", `/api/me/connections/${personalAssetID}/credential`, { secret: seed.dave_api_key });
    assert(r.status === 204, `T10 pure employee dave PUT credential expected 204, got ${r.status} ${r.text}`);

    // Security check: emp. session still blocked from admin/console routes!
    for (const p of ["/api/me/menus", "/api/admin/users", `/api/hub/${personalAssetID}`]) {
      r = await clients.alice.req("GET", p);
      assert(r.status === 403, `T10 emp. session must stay 403 on ${p}, got ${r.status}`);
    }

    res = await mcpCall(DSH_BASE, tokens.alice, "redmine-personal__list_issues");
    assert(!res.isError, `T10 alice personal list_issues: ${res.text}`);
    const alicePersonalIds = res.json.issues.map((i) => i.id).sort((a, b) => a - b);
    assert(JSON.stringify(alicePersonalIds) === JSON.stringify([1, 3, 4, createdIssueID]), `T10 alice personal scope: ${alicePersonalIds}`);

    res = await mcpCall(DSH_BASE, tokens.dave, "redmine-personal__list_issues");
    assert(!res.isError && JSON.stringify(res.json.issues.map((i) => i.id)) === JSON.stringify([3]), `T10 dave personal scope: ${res.text}`);
    record("T10", "普通员工个人凭据闭环 (user_secret + /credentials/:id)", `纯普通员工 alice/dave 经 emp. 会话自助保存个人 Key(204)，后台路由仍保持 403；alice见${JSON.stringify(alicePersonalIds)}，dave仅见[3]，bob被导流至/credentials/${personalAssetID}`);

    // T11
    res = await mcpCall(DSH_BASE, tokens.alice, "redmine-openapi__listIssues", { status_id: "*" });
    assert(!res.isError && JSON.stringify(res.json.issues.map((i) => i.id).sort((a, b) => a - b)) === JSON.stringify([1, 3, 4, createdIssueID]), `T11 alice: ${res.text}`);
    res = await mcpCall(DSH_BASE, tokens.bob, "redmine-openapi__listIssues", { status_id: "*" });
    assert(!res.isError && JSON.stringify(res.json.issues.map((i) => i.id).sort((a, b) => a - b)) === JSON.stringify([2, 3, 5]), `T11 bob: ${res.text}`);
    res = await mcpCall(DSH_BASE, tokens.eve, "redmine-openapi__listIssues", { status_id: "*" });
    assert(res.isError && res.text.includes("403"), `T11 eve: ${res.text}`);
    res = await mcpCall(DSH_BASE, tokens.frank, "redmine-openapi__listIssues", { status_id: "*" });
    assert(res.isError && res.text.includes("403"), `T11 frank: ${res.text}`);
    record("T11", "OpenAPI 连接 + ee_jwt 透明代理 (legacy-http-proxy)", `alice见[1,3,4,${createdIssueID}]，bob见[2,3,5]，eve/frank返回 HTTP 403`);

    // T12
    setRedmineUserStatus("legacy_emp_002", 3);
    try {
      const r1 = await mcpCall(DSH_BASE, tokens.bob, "redmine__list_issues");
      const r2 = await mcpCall(DSH_BASE, tokens.bob, "redmine-openapi__listIssues", { status_id: "*" });
      assert(r1.isError && (r1.text.includes("锁定") || r1.text.includes("没有权限")), `T12 MCP: ${r1.text}`);
      assert(r2.isError && r2.text.includes("403"), `T12 OpenAPI: ${r2.text}`);
      record("T12", "运行时动态离职/锁定实时生效（零权限漂移）", `bob 在内功台会话未失效时被 Redmine 实时锁定 -> MCP 与 OpenAPI 双链路立刻拒权`);
    } finally {
      setRedmineUserStatus("legacy_emp_002", 1);
    }

    console.log(`\n🎉 REDMINE INTEGRATION: ALL ${results.length}/${results.length} LIVE TESTS PASSED!`);
  } finally {
    for (const p of procs) {
      try {
        p.kill("SIGTERM");
      } catch {}
    }
    await sleep(400);
    for (const p of procs) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
    try {
      spawnSync("psql", [PG_ADMIN_DSN, "-c", `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`], { stdio: "ignore" });
    } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\n❌ REDMINE VERIFY FAILED:", err.message);
  process.exit(1);
});
