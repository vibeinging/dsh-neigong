import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const GITEA_PORT = Number(process.env.GITEA_PORT || 13001);
const DSH_PORT = Number(process.env.DSH_PORT || 28081);
const PROXY_PORT = 29104;

const GITEA_URL = `http://127.0.0.1:${GITEA_PORT}`;
const DSH_BASE = `http://127.0.0.1:${DSH_PORT}`;
const DSH_ADDR = `127.0.0.1:${DSH_PORT}`;

const GITEA_CONTAINER = process.env.GITEA_CONTAINER || "dsh-integration-gitea";
const DSH_BIN = process.env.DSH_BIN || path.join(ROOT, "platform/dist/dsh-neigong");
const PG_ADMIN_DSN = process.env.PG_ADMIN_DSN || "postgres://postgres@127.0.0.1:5432/postgres";
const TEST_DB = `dsh_neigong_gitea_int_${crypto.randomBytes(3).toString("hex")}`;

function dsnWithDB(base, db) {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
}

const TEST_DSN = dsnWithDB(PG_ADMIN_DSN, TEST_DB);
const ADMIN_PW = "AdminTestPass123!";
const USER_MAP = JSON.stringify({
  alice: "git_emp_001",
  carol: "git_mgr_003",
  eve: "git_resigned_005",
});

const GITEA_OPENAPI = fs.readFileSync(path.join(HERE, "openapi.json"), "utf8");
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

async function giteaAPI(adminPat, method, p, body) {
  const headers = { Authorization: `token ${adminPat}`, Accept: "application/json" };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const resp = await fetch(GITEA_URL + p, { method, headers, body: payload });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: resp.status, text, json };
}

function giteaCLI(args) {
  const out = runCmd("docker", ["exec", "-u", "git", GITEA_CONTAINER, "gitea", ...args]);
  // Strip any Gitea warning/log lines and return last non-empty line when raw token is expected
  return out;
}

async function seedGitea() {
  // 1. Bootstrap gitea_admin & mint admin PAT (idempotent)
  try {
    giteaCLI([
      "admin",
      "user",
      "create",
      "--username",
      "gitea_admin",
      "--password",
      "AdminPassword123!",
      "--email",
      "admin@acme.local",
      "--admin",
      "--must-change-password=false",
    ]);
  } catch (e) {
    if (!String(e.message).includes("already exists")) throw e;
  }

  const rawPatOut = giteaCLI([
    "admin",
    "user",
    "generate-access-token",
    "--username",
    "gitea_admin",
    "--token-name",
    `e2e-admin-${crypto.randomBytes(3).toString("hex")}`,
    "--scopes",
    "all",
    "--raw",
  ]);
  const adminPat = rawPatOut
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  assert(adminPat && !adminPat.includes(" "), `failed to mint Gitea admin PAT: ${rawPatOut}`);

  const ensureUser = async (username, email, fullName) => {
    let r = await giteaAPI(adminPat, "POST", "/api/v1/admin/users", {
      username,
      email,
      full_name: fullName,
      password: "LegacyPass123!",
      must_change_password: false,
      send_notify: false,
    });
    assert(r.status === 201 || r.status === 422, `create gitea user ${username}: ${r.status} ${r.text}`);
  };

  await ensureUser("git_emp_001", "alice@acme.local", "Alice East");
  await ensureUser("git_emp_002", "bob@acme.local", "Bob Finance");
  await ensureUser("git_mgr_003", "carol@acme.local", "Carol Manager");
  await ensureUser("git_auditor_004", "dave@acme.local", "Dave Auditor");
  await ensureUser("git_resigned_005", "eve@acme.local", "Eve Resigned");

  // Lock eve via prohibit_login=true
  let r = await giteaAPI(adminPat, "PATCH", "/api/v1/admin/users/git_resigned_005", {
    login_name: "git_resigned_005",
    source_id: 0,
    prohibit_login: true,
  });
  assert(r.status === 200, `lock eve in Gitea: ${r.status} ${r.text}`);

  const mintUserPat = (username) =>
    giteaCLI([
      "admin",
      "user",
      "generate-access-token",
      "--username",
      username,
      "--token-name",
      `e2e-pat-${crypto.randomBytes(3).toString("hex")}`,
      "--scopes",
      "read:user,read:repository,write:issue,read:organization",
      "--raw",
    ])
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();

  const alicePat = mintUserPat("git_emp_001");
  const davePat = mintUserPat("git_auditor_004");

  const ensureOrgRepo = async (org, repo, seedTitle) => {
    await giteaAPI(adminPat, "POST", "/api/v1/orgs", { username: org, visibility: "private" });
    const cr = await giteaAPI(adminPat, "POST", `/api/v1/orgs/${org}/repos`, {
      name: repo,
      private: true,
      auto_init: true,
    });
    if (cr.status === 201) {
      const ir = await giteaAPI(adminPat, "POST", `/api/v1/repos/${org}/${repo}/issues`, {
        title: seedTitle,
        body: `Seeded private issue for ${org}/${repo}`,
      });
      assert(ir.status === 201, `seed issue in ${org}/${repo}: ${ir.status} ${ir.text}`);
    }
  };

  await ensureOrgRepo("org-east", "secret-chip", "华东芯片底层固件机密需求");
  await ensureOrgRepo("org-finance", "tax-audit", "Q4 财务合规审计底稿");
  await ensureOrgRepo("org-shared", "portal", "跨部门门户发布清单");

  const ensureTeam = async (org, name, permission, unitsMap, repo, members) => {
    let list = await giteaAPI(adminPat, "GET", `/api/v1/orgs/${org}/teams`);
    let team = (list.json || []).find((t) => t.name === name);
    if (!team) {
      const cr = await giteaAPI(adminPat, "POST", `/api/v1/orgs/${org}/teams`, {
        name,
        permission,
        units_map: unitsMap,
      });
      assert(cr.status === 201, `create team ${org}/${name}: ${cr.status} ${cr.text}`);
      team = cr.json;
    }
    const tr = await giteaAPI(adminPat, "PUT", `/api/v1/teams/${team.id}/repos/${org}/${repo}`);
    assert(tr.status === 204 || tr.status === 200, `assign repo ${org}/${repo} to team ${name}: ${tr.status} ${tr.text}`);
    for (const m of members) {
      const mr = await giteaAPI(adminPat, "PUT", `/api/v1/teams/${team.id}/members/${m}`);
      assert(mr.status === 204 || mr.status === 200, `add ${m} to team ${name}: ${mr.status} ${mr.text}`);
    }
  };

  const writeUnits = { "repo.code": "write", "repo.issues": "write", "repo.pulls": "write" };
  const readUnits = { "repo.code": "read", "repo.issues": "read" };

  await ensureTeam("org-east", "east-devs", "write", writeUnits, "secret-chip", ["git_emp_001", "git_mgr_003", "git_resigned_005"]);
  await ensureTeam("org-finance", "fin-devs", "write", writeUnits, "tax-audit", ["git_emp_002", "git_mgr_003"]);
  await ensureTeam("org-shared", "shared-writers", "write", writeUnits, "portal", ["git_emp_001", "git_emp_002", "git_mgr_003"]);
  await ensureTeam("org-shared", "shared-auditors", "read", readUnits, "portal", ["git_auditor_004"]);

  // Register OAuth2 / OIDC Application for dsh-neigong
  r = await giteaAPI(adminPat, "POST", "/api/v1/user/applications/oauth2", {
    name: `dsh-neigong-${crypto.randomBytes(2).toString("hex")}`,
    redirect_uris: [`${DSH_BASE}/api/auth/oidc/callback`],
    confidential_client: true,
  });
  assert(r.status === 201, `create Gitea OAuth2 app: ${r.status} ${r.text}`);

  return {
    adminPat,
    alicePat,
    davePat,
    oidcClientID: r.json.client_id,
    oidcClientSecret: r.json.client_secret,
  };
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

const procs = [];
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-neigong-gitea-int-"));
const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gitea-bins-"));
const results = [];

function record(id, title, detail) {
  results.push({ id, title, status: "PASS", detail });
  console.log(`✅ [${id}] ${title}\n   → ${detail}`);
}

async function main() {
  try {
    assert(fs.existsSync(DSH_BIN), `dsh-neigong binary not found at ${DSH_BIN}; build platform first`);
    await waitHTTP(`${GITEA_URL}/api/healthz`, "Gitea");
    console.log("Seeding Gitea 1.22 legacy orgs, teams, private repos, OAuth2 app, and users...");
    const seed = await seedGitea();

    const proxyBin = path.join(binDir, "legacy-http-proxy");
    const goEnv = { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "go1.27.3" };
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

    // 2. Start legacy-http-proxy in Gitea Sudo mode
    const pxLog = fs.openSync(path.join(dataDir, "legacy-http-proxy.log"), "w");
    procs.push(
      spawn(
        proxyBin,
        [
          `-addr=127.0.0.1:${PROXY_PORT}`,
          `-upstream=${GITEA_URL}`,
          `-issuer=${DSH_BASE}`,
          "-audience=gitea-openapi",
          "-upstream-auth-header=Authorization",
          "-impersonate-header=Sudo",
          "-lookup-mode=gitea",
          `-user-map=${USER_MAP}`,
          "-cache-seconds=0",
        ],
        {
          env: { ...process.env, LEGACY_UPSTREAM_AUTH_VALUE: `token ${seed.adminPat}` },
          stdio: ["ignore", pxLog, pxLog],
        }
      )
    );
    await waitHTTP(`http://127.0.0.1:${PROXY_PORT}/healthz`, "legacy-http-proxy(gitea)");

    // 3. Admin login, configure baseUrl, enforce server-side write confirmation (always)
    const admin = new CookieClient(DSH_BASE);
    let r = await admin.req("POST", "/api/auth/login", { username: "admin", password: ADMIN_PW });
    assert(r.status === 200, `admin login: ${r.status} ${r.text}`);

    r = await admin.req("GET", "/api/settings");
    assert(r.status === 200, `get settings: ${r.status}`);
    r = await admin.req("PUT", "/api/admin/settings", { ...r.json, baseUrl: DSH_BASE });
    assert(r.status === 200, `put baseUrl: ${r.status} ${r.text}`);

    r = await admin.req("PUT", "/api/admin/write-confirm", { mode: "always" });
    assert(r.status === 200, `put write-confirm always: ${r.status} ${r.text}`);

    // 4. Create Connection 1: gitea (OpenAPI + ee_jwt -> legacy-http-proxy -> Sudo)
    r = await admin.req("POST", "/api/hub", {
      kind: "connection",
      slug: "gitea",
      delivery: "auto",
      spec: {
        title: "Gitea 研发协同（ee_jwt + Sudo）",
        description: "通过 legacy-http-proxy 零改造接入 Gitea 私有仓库与议题",
        type: "openapi",
        url: `http://127.0.0.1:${PROXY_PORT}`,
        openapi: GITEA_OPENAPI,
        auth: { type: "none" },
        user_auth: { mode: "ee_jwt", audience: "gitea-openapi", claims: ["dept", "roles", "idp_sub"] },
      },
    });
    assert(r.status === 201, `create gitea conn: ${r.status} ${r.text}`);
    const giteaAssetID = r.json.asset.id;

    // Enable write tools (createRepoIssue & createRepoFile)
    for (const tool of ["createRepoIssue", "createRepoFile"]) {
      r = await admin.req("PATCH", `/api/admin/connections/${giteaAssetID}/tools/${tool}`, { enabled: true });
      assert(r.status === 204, `enable ${tool}: ${r.status}`);
    }

    // 5. Create Connection 2: gitea-personal (Direct Gitea OpenAPI + user_secret personal PAT, ZERO admin PAT!)
    r = await admin.req("POST", "/api/hub", {
      kind: "connection",
      slug: "gitea-personal",
      delivery: "auto",
      spec: {
        title: "Gitea 个人令牌直连（user_secret）",
        description: "零管理员密钥，直接以员工个人 Gitea PAT 调用",
        type: "openapi",
        url: GITEA_URL,
        openapi: GITEA_OPENAPI,
        auth: { type: "none" },
        user_auth: { mode: "user_secret", header: "Authorization", hint: "填写 Gitea 个人访问令牌（格式：token <你的PAT>）" },
      },
    });
    assert(r.status === 201, `create gitea-personal conn: ${r.status} ${r.text}`);
    const personalAssetID = r.json.asset.id;

    // 6. Provision 6 pure regular employees via Device-Code flow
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

    console.log("\n================ GITEA LIVE 10-ITEM VERIFICATION ================\n");

    // G01: Inbound OIDC discovery + config validation pointing to live Gitea OIDC Provider
    r = await admin.req("POST", "/api/admin/auth/oidc/test", {
      enabled: true,
      preset: "custom",
      name: "Gitea 统一登录",
      issuer: GITEA_URL,
      clientId: seed.oidcClientID,
      clientSecret: seed.oidcClientSecret,
      scopes: "openid profile email",
      usernameClaim: "preferred_username",
      nameClaim: "name",
      emailClaim: "email",
      autoCreate: true,
    });
    assert(r.status === 200 && r.json.ok === true && r.json.provider?.jwks_uri?.includes("/login/oauth/keys"), `G01 oidc test failed: ${r.text}`);
    r = await admin.req("PUT", "/api/admin/auth/oidc", {
      enabled: true,
      preset: "custom",
      name: "Gitea 统一登录",
      issuer: GITEA_URL,
      clientId: seed.oidcClientID,
      clientSecret: seed.oidcClientSecret,
      scopes: "openid profile email",
      usernameClaim: "preferred_username",
      nameClaim: "name",
      emailClaim: "email",
      autoCreate: true,
    });
    assert(r.status === 200 && r.json.enabled === true, `G01 save oidc failed: ${r.text}`);
    const authMethods = await (await fetch(`${DSH_BASE}/api/auth/methods`)).json();
    assert(authMethods.oidc && authMethods.oidc.name === "Gitea 统一登录", `G01 /api/auth/methods missing Gitea OIDC: ${JSON.stringify(authMethods)}`);
    record("G01", "入向 OIDC 身份源发现与对接验通", `Gitea /.well-known/openid-configuration 与 JWKS 验通并启用「Gitea 统一登录」`);

    // G02: Explicit user_map alignment (alice -> git_emp_001)
    let res = await mcpCall(DSH_BASE, tokens.alice, "gitea__whoami");
    assert(!res.isError && res.json.login === "git_emp_001", `G02 alice whoami: ${res.text}`);
    record("G02", "异名显式映射对齐 (ee_jwt -> Sudo)", `dsh-neigong:alice -> gitea:git_emp_001`);

    // G03: Email lookup alignment (bob -> git_emp_002)
    res = await mcpCall(DSH_BASE, tokens.bob, "gitea__whoami");
    assert(!res.isError && res.json.login === "git_emp_002", `G03 bob whoami: ${res.text}`);
    record("G03", "唯一企业邮箱自动对齐 (email_lookup)", `dsh-neigong:bob -> 通过 bob@acme.local 自动对齐 gitea:git_emp_002`);

    // G04: Private org & repo isolation
    const reposOf = async (who) => {
      const x = await mcpCall(DSH_BASE, tokens[who], "gitea__listRepos");
      assert(!x.isError, `G04 ${who}: ${x.text}`);
      return x.json.map((repo) => repo.full_name).sort();
    };
    const [rAlice, rBob, rCarol, rDave] = await Promise.all([reposOf("alice"), reposOf("bob"), reposOf("carol"), reposOf("dave")]);
    assert(JSON.stringify(rAlice) === JSON.stringify(["org-east/secret-chip", "org-shared/portal"]), `G04 alice: ${rAlice}`);
    assert(JSON.stringify(rBob) === JSON.stringify(["org-finance/tax-audit", "org-shared/portal"]), `G04 bob: ${rBob}`);
    assert(JSON.stringify(rCarol) === JSON.stringify(["org-east/secret-chip", "org-finance/tax-audit", "org-shared/portal"]), `G04 carol: ${rCarol}`);
    assert(JSON.stringify(rDave) === JSON.stringify(["org-shared/portal"]), `G04 dave: ${rDave}`);
    record("G04", "私有组织与仓库横向隔离", `alice=${JSON.stringify(rAlice)}, bob=${JSON.stringify(rBob)}, carol=${JSON.stringify(rCarol)}, dave=${JSON.stringify(rDave)}`);

    // G05: Cross-department private repo issue access denied
    res = await mcpCall(DSH_BASE, tokens.alice, "gitea__listRepoIssues", { owner: "org-finance", repo: "tax-audit" });
    assert(res.isError && (res.text.includes("404") || res.text.includes("403")), `G05 expected 404/403: ${res.text}`);
    record("G05", "越权直查他部门私有仓库拦截", `alice 直查 org-finance/tax-audit 议题被 Gitea 原生 404 拒绝`);

    // G06: Read-only team cannot write files to repo even after dsh-neigong write confirmation (AND-intersection!)
    const daveFileArgs = {
      owner: "org-shared",
      repo: "portal",
      filepath: "unauthorized-audit-note.txt",
      body: {
        content: Buffer.from("unauthorized write test").toString("base64"),
        message: "auditor write attempt",
      },
    };
    res = await mcpCall(DSH_BASE, tokens.dave, "gitea__createRepoFile", daveFileArgs);
    assert(res.isError && res.text.includes("/confirm/"), `G06 confirm: ${res.text}`);
    let confs = await clients.dave.req("GET", "/api/me/confirmations");
    r = await clients.dave.req("POST", `/api/me/confirmations/${confs.json.items[0].id}`, { approve: true });
    assert(r.status === 200, `G06 approve: ${r.status}`);
    res = await mcpCall(DSH_BASE, tokens.dave, "gitea__createRepoFile", daveFileArgs);
    assert(res.isError && res.text.includes("403"), `G06 dave expected Gitea 403: ${res.text}`);
    record("G06", "只读团队写代码越权拦截（双层权限交集）", `即使内功台放开写工具且 dave 批准确认，Gitea 只读团队仍原生 HTTP 403 拒权`);

    // G07: Write confirmation + real employee author attribution on Gitea issue
    const aliceIssueArgs = {
      owner: "org-east",
      repo: "secret-chip",
      body: {
        title: "AI 协同提交的固件缺陷单",
        body: "通过内功台确认后写入，验证真实作者归属 git_emp_001",
      },
    };
    res = await mcpCall(DSH_BASE, tokens.alice, "gitea__createRepoIssue", aliceIssueArgs);
    assert(res.isError && res.text.includes("/confirm/"), `G07 confirm: ${res.text}`);
    confs = await clients.alice.req("GET", "/api/me/confirmations");
    const cid = confs.json.items[0].id;
    r = await clients.bob.req("POST", `/api/me/confirmations/${cid}`, { approve: true });
    assert(r.status === 404, `G07 cross-user approve expected 404, got ${r.status}`);
    r = await clients.alice.req("POST", `/api/me/confirmations/${cid}`, { approve: true });
    assert(r.status === 200, `G07 alice approve: ${r.status}`);
    res = await mcpCall(DSH_BASE, tokens.alice, "gitea__createRepoIssue", aliceIssueArgs);
    assert(!res.isError && res.json.user.login === "git_emp_001", `G07 expected author git_emp_001, got: ${res.text}`);
    record("G07", "服务端写确认 + 真实员工归属（非管理员代签）", `他人代批404；Alice批准后创建议题 #${res.json.number}，Gitea 作者真实记为 "${res.json.user.login}"`);

    // G08: Locked (prohibit_login=true) & unmapped ghost user Fail-Closed
    res = await mcpCall(DSH_BASE, tokens.eve, "gitea__listRepos");
    assert(res.isError && res.text.includes("403"), `G08 eve prohibit_login expected 403: ${res.text}`);
    res = await mcpCall(DSH_BASE, tokens.frank, "gitea__listRepos");
    assert(res.isError && res.text.includes("403"), `G08 frank unmapped expected 403: ${res.text}`);
    record("G08", "老系统禁止登录 (prohibit_login) 与幽灵账号拦截", `eve(prohibit_login=true) 与 未映射 frank 均返回 HTTP 403，绝不回退 Admin`);

    // G09: Direct personal PAT mode (user_secret) via pure regular employee emp. session
    res = await mcpCall(DSH_BASE, tokens.bob, "gitea-personal__listRepos");
    assert(res.isError && res.text.includes(`/credentials/${personalAssetID}`), `G09 bob expected /credentials/${personalAssetID}: ${res.text}`);

    r = await clients.alice.req("PUT", `/api/me/connections/${personalAssetID}/credential`, { secret: `token ${seed.alicePat}` });
    assert(r.status === 204, `G09 alice PUT personal PAT expected 204, got ${r.status} ${r.text}`);
    r = await clients.dave.req("PUT", `/api/me/connections/${personalAssetID}/credential`, { secret: `token ${seed.davePat}` });
    assert(r.status === 204, `G09 dave PUT personal PAT expected 204, got ${r.status} ${r.text}`);

    res = await mcpCall(DSH_BASE, tokens.alice, "gitea-personal__listRepos");
    assert(!res.isError, `G09 alice listRepos: ${res.text}`);
    const pAliceRepos = res.json.map((x) => x.full_name).sort();
    assert(JSON.stringify(pAliceRepos) === JSON.stringify(["org-east/secret-chip", "org-shared/portal"]), `G09 alice repos: ${pAliceRepos}`);

    res = await mcpCall(DSH_BASE, tokens.dave, "gitea-personal__listRepos");
    assert(!res.isError, `G09 dave listRepos: ${res.text}`);
    const pDaveRepos = res.json.map((x) => x.full_name).sort();
    assert(JSON.stringify(pDaveRepos) === JSON.stringify(["org-shared/portal"]), `G09 dave repos: ${pDaveRepos}`);
    record("G09", "普通员工个人 PAT 直连模式 (user_secret，零管理员密钥)", `alice/dave 经 emp. 会话自助存 PAT(204)；alice见${JSON.stringify(pAliceRepos)}，dave仅见["org-shared/portal"]`);

    // G10: Live dynamic revocation in Gitea while bob's dsh-neigong session is active
    r = await giteaAPI(seed.adminPat, "PATCH", "/api/v1/admin/users/git_emp_002", {
      login_name: "git_emp_002",
      source_id: 0,
      prohibit_login: true,
    });
    assert(r.status === 200, `G10 lock bob in Gitea: ${r.status} ${r.text}`);
    try {
      res = await mcpCall(DSH_BASE, tokens.bob, "gitea__listRepos");
      assert(res.isError && res.text.includes("403"), `G10 expected live 403 for bob: ${res.text}`);
      record("G10", "运行时动态禁用实时生效（零权限漂移）", `bob 在内功台会话未失效时被 Gitea 设 prohibit_login=true -> 下一次调用立刻 403 拒权`);
    } finally {
      await giteaAPI(seed.adminPat, "PATCH", "/api/v1/admin/users/git_emp_002", {
        login_name: "git_emp_002",
        source_id: 0,
        prohibit_login: false,
      });
    }

    console.log(`\n🎉 GITEA INTEGRATION: ALL ${results.length}/${results.length} LIVE TESTS PASSED!`);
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
  console.error("\n❌ GITEA VERIFY FAILED:", err.message);
  process.exit(1);
});
