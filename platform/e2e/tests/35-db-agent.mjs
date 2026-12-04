// 智能问数端到端：mini db-agent（本文件内嵌的 fixture）+ 真实 PostgreSQL RLS + ee_jwt 身份透传。
// 验证平台定位（docs/design/2026-11-15-semantic-query-boundaries.md）的核心链路：
//   员工 agent 经 /mcp 调外部问数服务的工具 → dsh-neigong 换发 ee_jwt → 服务验签注入数据库会话
//   → RLS 在数据库层过滤越权行。两名员工各查同一条 SQL，只能看到各自的行。
import http from "node:http";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ADMIN_PW, BASE, api, assert, assertEq, login, logout, newPage, shot, step, tag } from "../lib.mjs";
import { dsnFor } from "../server.mjs";

const PSQL = process.env.E2E_PSQL || "psql";
const baseDsn = process.env.E2E_DSN;
const db = `dsh_ent_e2e_dbagent_${tag}`;
const dsn = baseDsn ? dsnFor(baseDsn, db) : null;

function psql(target, args, input) {
  const r = spawnSync(PSQL, [target, ...args], { input, encoding: "utf8", timeout: 15000 });
  return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || "") };
}

// ---------- 1. 业务库：表 + 注释 + 数据 + RLS + 只读账号 ----------
// 只读账号密码每次随机：它就是被测链路的「业务库凭据」，只存在于本测试进程内存
const roPassword = crypto.randomBytes(12).toString("hex");
let roDsn = "";

function prepareDatabase() {
  const root = psql(baseDsn, ["-v", "ON_ERROR_STOP=1", "-c", `SELECT 'ensure role' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dbagent_ro')`], "")
  assert(root.ok, `检查只读角色：${root.out.slice(0, 200)}`);
  if (root.out.includes("ensure role")) {
    const made = psql(baseDsn, ["-c", "CREATE ROLE dbagent_ro LOGIN"]);
    assert(made.ok, `建只读角色：${made.out.slice(0, 200)}`);
  }
  psql(baseDsn, ["-v", `ro_pw=${roPassword}`, "-c", "ALTER ROLE dbagent_ro LOGIN PASSWORD :'ro_pw'"]);
  psql(baseDsn, ["-c", `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`]);
  const created = psql(baseDsn, ["-c", `CREATE DATABASE "${db}"`]);
  assert(created.ok, `建问数业务库：${created.out.slice(0, 200)}`);
  const script = `
CREATE TABLE contracts (id serial PRIMARY KEY, customer text NOT NULL, amount numeric NOT NULL, owner text NOT NULL);
COMMENT ON TABLE contracts IS '客户合同';
COMMENT ON COLUMN contracts.customer IS '客户名称';
COMMENT ON COLUMN contracts.amount IS '合同金额（万元）';
COMMENT ON COLUMN contracts.owner IS '负责销售的登录名';
INSERT INTO contracts (customer, amount, owner) VALUES
  ('华东精密制造', 120, 'zhang.${tag}'), ('启明软件', 80, 'zhang.${tag}'),
  ('南方物流集团', 200, 'li.${tag}'), ('北方重工', 55, 'li.${tag}');
ALTER TABLE contracts ENABLE ROW LEVEL SECURITY;
CREATE POLICY row_filter ON contracts FOR SELECT TO dbagent_ro
  USING (owner = current_setting('app.username', true));
GRANT USAGE ON SCHEMA public TO dbagent_ro;
GRANT SELECT ON contracts TO dbagent_ro;
`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dbagent-")), "seed.sql");
  fs.writeFileSync(file, script);
  const seeded = psql(dsn, ["-v", "ON_ERROR_STOP=1", "-X", "-f", file]);
  assert(seeded.ok, `建表开 RLS：${seeded.out.slice(0, 300)}`);
  // 只读连接串：RLS 只对非 owner 生效（表 owner 是 postgres，会 BYPASSRLS），
  // 因此 db-agent 一律以 dbagent_ro 连接——这也是真实部署的形态
  const u = new URL(baseDsn);
  roDsn = `postgres://dbagent_ro:${encodeURIComponent(roPassword)}@${u.host}/${db}`;
  const probe = psql(roDsn, ["-c", "SELECT count(*) FROM contracts"]);
  assert(probe.ok, `只读账号能连业务库：${probe.out.slice(0, 200)}`);
}

// ---------- 2. mini db-agent fixture：验 ee_jwt，psql 单事务注入身份后执行 ----------
// 身份值经 psql 变量引用（:'sub'）传入 set_config，等价参数绑定；查询文本经 stdin 交给 psql。
const denied = /\b(set_config|current_setting|reset|insert|update|delete|create|drop|alter|into|grant|revoke|copy|pg_sleep|pg_read_file)\b/i;
function validateQuery(sql) {
  const flat = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!/^(select|with)\b/i.test(flat)) return "只能是 SELECT 或 WITH 开头的只读查询";
  if (flat.slice(1).includes(";")) return "只能执行一条查询";
  const hit = flat.match(denied);
  return hit ? `查询里不允许出现 ${hit[0]}` : "";
}
function runAsEmployee(dsnOfDb, { sub, username, name, dept }, sql) {
  // 身份值经 psql 变量（:'sub'）传入 set_config，等价参数绑定；\o 把这条的结果输出丢弃；
  // -1 把身份注入与查询放进同一事务，set_config 的 local=true 让 RLS 策略在同一事务里读得到。
  const inject = `\\o /dev/null
SELECT set_config('app.sub', :'sub', true), set_config('app.username', :'uname', true), set_config('app.name', :'nm', true), set_config('app.dept', :'dp', true);
\\o
`;
  const r = spawnSync(PSQL, [roDsn, "-X", "-q", "-1", "--csv", "-v", `sub=${sub}`, "-v", `uname=${username}`, "-v", `nm=${name}`, "-v", `dp=${dept}`], {
    input: inject + sql + "\n",
    encoding: "utf8",
    timeout: 15000,
  });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
function parseCsv(out) {
  const [head, ...rows] = out.split("\n").filter(Boolean);
  if (!head) return { columns: [], rows: [] };
  return { columns: head.split(","), rows: rows.map((r) => r.split(",")) };
}

async function startDbAgent() {
  // ee_jwt 公钥从这里取：fixture 验签只认服务端签的令牌（真实实现同样只依赖 JWKS）
  const server = http.createServer(async (req, res) => {
    const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (req.url === "/openapi.json") {
      return json(200, {
        openapi: "3.0.0", info: { title: "问数（db-agent）", version: "1" }, servers: [{ url: `http://127.0.0.1:${server.address().port}` }],
        paths: {
          "/tables": { get: { operationId: "tables", summary: "列出可查询的表、列和业务说明（来自数据库注释）" } },
          "/query": { post: { operationId: "query", "x-read-only": true, summary: "执行只读 SQL 查询（单条 SELECT/WITH；行级权限由数据库按当前员工过滤）",
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sql"], properties: { sql: { type: "string" } } } } } } } },
        },
      });
    }
    // ---- 以下端点要求员工 ee_jwt：只信令牌 claims，请求参数里的身份一律不认 ----
    const bearer = (req.headers.authorization || "").replace(/^Bearer /, "");
    const claims = globalThis.__verifyToken ? await globalThis.__verifyToken(bearer) : null;
    if (!claims) return json(401, { error: "令牌不对" });
    if (String(claims.sub) === "system") return json(403, { error: "要员工身份的令牌" });
    const identity = { sub: String(claims.sub), username: claims.preferred_username || "", name: claims.name || "", dept: claims.dept || "" };
    if (req.url === "/tables" && req.method === "GET") {
      // 固定的 catalog 查询 + 按当前员工过滤的样例行（走 RLS）
      const sample = runAsEmployee(dsn, identity, "SELECT customer, amount, owner FROM contracts LIMIT 3");
      return json(200, [
        { name: "contracts", description: "客户合同",
          columns: [
            { name: "customer", type: "text", description: "客户名称" },
            { name: "amount", type: "numeric", description: "合同金额（万元）" },
            { name: "owner", type: "text", description: "负责销售的登录名" },
          ],
          sample_columns: sample.ok ? parseCsv(sample.out).columns : [],
          sample_rows: sample.ok ? parseCsv(sample.out).rows : [] },
      ]);
    }
    if (req.url === "/query" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      return req.on("end", () => {
        let sql = "";
        try { sql = JSON.parse(body).sql || ""; } catch {}
        const problem = validateQuery(sql);
        if (problem) return json(400, { error: problem });
        const ran = runAsEmployee(dsn, identity, sql);
        if (!ran.ok) return json(502, { error: "查询失败：" + ran.err.slice(0, 300) });
        const parsed = parseCsv(ran.out);
        return json(200, { ...parsed, row_count: parsed.rows.length, truncated: false });
      });
    }
    return json(404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

// ---- ee_jwt 验签（fixture 版）：JWKS + RS256 + exp/iss/aud，等真实实现的最小集 ----
async function makeVerifier(issuer) {
  const { createPublicKey, createVerify, verify: verifySig } = await import("node:crypto");
  let cached = { at: 0, keys: new Map() };
  async function jwks() {
    if (Date.now() - cached.at < 60_000) return cached.keys;
    const doc = await (await fetch(`${issuer}/.well-known/jwks.json`)).json();
    const keys = new Map(doc.keys.filter((k) => k.kty === "RSA").map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })]));
    cached = { at: Date.now(), keys };
    return keys;
  }
  return async function verifyToken(token) {
    try {
      const [h, p, s] = token.split(".");
      const head = JSON.parse(Buffer.from(h, "base64url"));
      if (head.alg !== "RS256") return null;
      const key = (await jwks()).get(head.kid);
      if (!key) return null;
      const v = createVerify("RSA-SHA256"); v.update(`${h}.${p}`);
      if (!v.verify(key, Buffer.from(s, "base64url"))) return null;
      const claims = JSON.parse(Buffer.from(p, "base64url"));
      if (claims.iss !== issuer || claims.aud !== "crm" || Date.now() / 1000 > claims.exp) return null;
      return claims;
    } catch { return null; }
  };
}

let rpcId = 0;
async function mcp(token, method, params) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assertEq(r.status, 200, `/mcp ${method}`);
  const body = await r.json();
  if (body.error) throw new Error(`/mcp ${method} 错误：${JSON.stringify(body.error)}`);
  return body.result;
}
async function tool(token, name, args) {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  if (!result?.content) throw new Error(`tools/call ${name} 没有结果：${JSON.stringify(result)}`);
  const text = result.content[0].text;
  return { isError: !!result.isError, text, json: () => JSON.parse(text) };
}
async function userToken(page, username, password) {
  await logout(page);
  await login(page, username, password);
  const r = await api(page, "POST", "/api/me/tokens", { name: `dbagent/${username}`, scopes: ["connections"] });
  assertEq(r.status, 201, `给 ${username} 发 /mcp 令牌`);
  return r.data.token;
}

export default async function (t) {
  if (!baseDsn) { step("问数场景需要 E2E_DSN（隔离模式自带）"); return; }
  prepareDatabase();
  const agent = await startDbAgent();
  globalThis.__verifyToken = await makeVerifier(BASE);
  try {
    const page = await newPage(t);
    await login(page, "admin", ADMIN_PW);

    // 两名销售：各自的行级视野靠数据库 RLS 划分
    for (const [name, display] of [[`zhang.${tag}`, "张三"], [`li.${tag}`, "李四"]]) {
      const made = await api(page, "POST", "/api/admin/users", { username: name, password: `${name}-pw-1`, display_name: display, department: "销售部" });
      assertEq(made.status, 201, `创建员工 ${name}`);
    }

    // 注册问数连接：OpenAPI 导入 + 员工身份 ee_jwt（aud=crm，带 dept）
    const doc = await (await fetch(`http://127.0.0.1:${agent.port}/openapi.json`)).text();
    const created = await api(page, "POST", "/api/hub", {
      kind: "connection", slug: "crm", delivery: "auto",
      scope: { all: true, departments: [], roles: [], users: [] },
      spec: {
        title: "CRM 问数（参考实现）", type: "openapi", openapi: doc,
        auth: { type: "none" },
        user_auth: { mode: "ee_jwt", header: "", audience: "crm", claims: ["dept"] },
      },
    });
    assertEq(created.status, 201, `注册问数连接（OpenAPI + ee_jwt）：${JSON.stringify(created.data)}`);
    const id = created.data.asset.id;
    const synced = await api(page, "POST", `/api/admin/connections/${id}/sync`);
    assertEq(synced.status, 200, "同步工具清单");
    step("问数应用上架：crm__tables（GET 只读）/ crm__query（POST + x-read-only 声明只读）都默认可用");
    await shot(page, "db-agent-connection");

    const zhang = await userToken(page, `zhang.${tag}`, `${`zhang.${tag}`}-pw-1`);
    const li = await userToken(page, `li.${tag}`, `${`li.${tag}`}-pw-1`);

    // 员工视角的工具清单：AI 看到的就是这两个问数工具
    const listed = await mcp(zhang, "tools/list", {});
    const names = listed.tools.map((x) => x.name).filter((n) => n.startsWith("crm__"));
    assertEq(JSON.stringify(names.sort()), JSON.stringify(["crm__query", "crm__tables"]), `员工可见的问数工具：${names.join(",")}`);

    // ---- 1. 两名员工跑同一条 SQL，RLS 只给各自的行：ee_jwt 身份真实透传 ----
    const sql = "SELECT customer, amount, owner FROM contracts ORDER BY amount DESC";
    const who = await tool(zhang, "crm__query", { body: { sql: "SELECT :'uname' AS injected_username, :'sub' AS injected_sub" } });
    step(`会话身份注入：${who.text}`);
    const z = (await tool(zhang, "crm__query", { body: { sql } })).json();
    assertEq(z.row_count, 2, "张三只看到自己的 2 条合同");
    assert(z.rows.every((r) => r[2] === `zhang.${tag}`), `张三的行都属于他（实际 owner：${z.rows.map((r) => r[2]).join(",")}）`);
    const l = (await tool(li, "crm__query", { body: { sql } })).json();
    assertEq(l.row_count, 2, "李四只看到自己的 2 条合同");
    assert(l.rows.every((r) => r[2] === `li.${tag}`), "李四的行都属于他");
    step("同一条 SQL，两个员工各自只看到自己的行（RLS + ee_jwt）");

    // ---- 2. 表结构 + 样例行也按人过滤：AI 看到的世界即是权限边界 ----
    const tables = (await tool(zhang, "crm__tables", {})).json();
    const contracts = Array.isArray(tables) ? tables[0] : tables;
    assertEq(contracts.name, "contracts", "表清单带业务名");
    assertEq(contracts.sample_rows.length, 2, "张三的样例行也只剩自己的");
    assert(contracts.columns.some((c) => c.description === "合同金额（万元）"), "列带业务说明（数据库注释）");
    step("tables 工具：业务语义（COMMENT）+ 按人过滤的样例数据");

    // ---- 3. 攻击面：试图改会话变量冒充别人 → 词法黑名单拒绝 ----
    const attack = await tool(zhang, "crm__query", { body: { sql: `SELECT set_config('app.sub', 'li.${tag}', true); SELECT customer FROM contracts` } });
    assert(attack.isError, "set_config 冒充别人的 SQL 必须被拒");
    const write = await tool(zhang, "crm__query", { body: { sql: "DELETE FROM contracts" } });
    assert(write.isError, "写操作必须被拒");
    step("SQL 黑名单：冒充（set_config）与写操作都被拒在执行前");

    // ---- 4. 不带令牌直连问数服务 → 401（凭据只存在于受信链路） ----
    const direct = await fetch(`http://127.0.0.1:${agent.port}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql }) });
    assertEq(direct.status, 401, "绕过平台直连问数服务被拒");
    step("平台外直连：401");

    await shot(page, "db-agent-done");
  } finally {
    agent.server.close();
    psql(baseDsn, ["-c", `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`]);
    psql(baseDsn, ["-c", "ALTER ROLE dbagent_ro PASSWORD NULL"]);
  }
}
