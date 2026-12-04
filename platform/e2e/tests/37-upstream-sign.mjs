// 上游承接层 P1（AK/SK 签名 + SSE 收束 + 身份注入锁定）端到端：
// 起一个假上游服务——按协议验 SM3 签名、检查 body_lock 注入的权限声明、
// 以 SSE 剧本回事件流（含 waiting 追问多轮）。员工经 /mcp 调用，平台全程签名/注入/收束。
// 协议参照：本文件的 startFake 签名验证实现。
import http from "node:http";
import crypto from "node:crypto";
import { ADMIN_PW, BASE, api, assert, assertEq, login, logout, newPage, step, tag } from "../lib.mjs";

const SECRET = "agt_sk_e2e_" + tag;

// ---------- SM3（纯 JS，启动时用标准向量自检） ----------
const IV = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e];
const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
const P0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
const P1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;

function sm3(msg) {
  const data = Buffer.from(msg, "utf8");
  const bitLen = data.length * 8;
  const padded = Buffer.concat([data, Buffer.from([0x80])]);
  const padLen = ((56 - padded.length) % 64 + 64) % 64;
  const buf = Buffer.concat([padded, Buffer.alloc(padLen), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(bitLen)); return b; })()]);
  const V = IV.slice();
  for (let off = 0; off < buf.length; off += 64) {
    const W = new Array(68).fill(0), W1 = new Array(64).fill(0);
    for (let i = 0; i < 16; i++) W[i] = buf.readUInt32BE(off + i * 4);
    for (let j = 16; j < 68; j++) W[j] = (P1((W[j - 16] ^ W[j - 9] ^ rotl(W[j - 3], 15)) >>> 0) ^ rotl(W[j - 13], 7) ^ W[j - 6]) >>> 0;
    for (let j = 0; j < 64; j++) W1[j] = (W[j] ^ W[j + 4]) >>> 0;
    let [A, B, C, D, E, F, G, H] = V;
    for (let j = 0; j < 64; j++) {
      const T = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const FF = j < 16 ? (A ^ B ^ C) : ((A & B) | (A & C) | (B & C));
      const GG = j < 16 ? (E ^ F ^ G) : ((E & F) | (~E & G));
      const SS1 = rotl((rotl(A, 12) + E + rotl(T, j % 32)) >>> 0, 7);
      const SS2 = (SS1 ^ rotl(A, 12)) >>> 0;
      const TT1 = ((FF + D + SS2 + W1[j]) >>> 0);
      const TT2 = ((GG + H + SS1 + W[j]) >>> 0);
      D = C; C = rotl(B, 9); B = A; A = TT1;
      H = G; G = rotl(F, 19); F = E; E = P0(TT2);
    }
    const M = [A, B, C, D, E, F, G, H];
    for (let i = 0; i < 8; i++) V[i] = ((V[i] ^ M[i]) >>> 0); // SM3 的 V 回写是异或
  }
  return Buffer.from(V.flatMap((v) => [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff])).toString("hex");
}
const sm3hex = (buf) => sm3(buf.toString("utf8"));
const sha256hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// 启动自检：sm3("abc") 标准向量
{
  const v = sm3("abc");
  if (v !== "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0") throw new Error("SM3 实现自检失败：" + v);
}

// ---------- 假 SM3 签名上游 ----------
function startFake() {
  const seen = { sessions: {}, calls: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const fail = (code, msg) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ success: false, message: msg })); };
      // 签名验证：按发布组协议重算
      const h = req.headers;
      const path = req.url.split("?")[0];
      const query = (req.url.split("?")[1] || "");
      const expectSid = "ask." + sha256hex(JSON.stringify([req.method, path, query])).slice(0, 32) + ".";
      if (!String(h["x-session-id"] || "").startsWith(expectSid)) return fail(401, "session-id 不对");
      const caller = String(h["x-session-id"]).split(".")[2];
      if (!caller || !caller.startsWith("ent-")) return fail(401, "调用方会话不对");
      const sigStr = [
        "rawBody=" + (body.length ? sm3hex(body) : sm3("")),
        "secretKey=" + SECRET,
        "x-app-id=" + h["x-app-id"],
        "x-nonce=" + h["x-nonce"],
        "x-session-id=" + h["x-session-id"],
        "x-timestamp=" + h["x-timestamp"],
        "x-uid=" + h["x-uid"],
      ].sort().join("&");
      if (sm3(sigStr) !== String(h["x-auth-code"] || "")) return fail(401, "签名不对");
      if (h["x-app-id"] !== "signed-ask-e2e") return fail(401, "app-id 不对");
      // 会话稳定：同一 uid 的调用方会话段一致（上游要求追问/恢复沿用）
      const uid = String(h["x-uid"]);
      if (seen.sessions[uid] && seen.sessions[uid] !== caller) return fail(401, "会话漂移");
      seen.sessions[uid] = caller;

      let parsed = {};
      try { parsed = body.length ? JSON.parse(body.toString()) : {}; } catch {}
      const sse = (events) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.end();
      };
      seen.calls.push(path);

      if (path.endsWith("/chat")) {
        // body_lock 防覆盖：平台注入的部门必须赢过模型给的
        const dept = parsed?.auth?.orgScope?.dept;
        if (dept !== "研发部") return fail(403, `权限声明不对（得到的部门：${dept}）`);
        if (parsed.keep !== 1) return fail(400, "模型其余字段应保留");
        if (String(parsed.message).includes("等一下")) {
          return sse([
            ["a2ui", { question: { request_id: "q_e2e", surface_id: "s_e2e", surface_revision: 1, fields: [{ id: "range", options: [{ id: "this_month" }, { id: "all" }] }] } }],
            ["done", { status: "waiting" }],
          ]);
        }
        return sse([
          ["a2ui", { updateDataModel: { path: "/queryResults", value: [{ handle_id: "h_e2e_1" }] } }],
          ["done", { status: "completed", handle_id: "h_e2e_1" }],
        ]);
      }
      if (path.endsWith("/answer")) {
        const dept = parsed?.auth?.orgScope?.dept;
        if (dept !== "研发部") return fail(403, "answer 的权限声明不对");
        if (!parsed.request_id || !parsed.surface_id || !parsed.surface_revision) return fail(400, "追问票据不全");
        return sse([
          ["a2ui", { updateDataModel: { path: "/queryResults", value: [{ handle_id: "h_e2e_2" }] } }],
          ["done", { status: "completed", handle_id: "h_e2e_2" }],
        ]);
      }
      if (/\/results\/([^/]+)\/rows$/.test(path)) {
        const offset = Number(new URL(req.url, "http://x").searchParams.get("offset") || 0);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          success: true, data: { rows: [{ n: offset + 1 }, { n: offset + 2 }], has_more: false, result_scope: "complete" },
        }));
      }
      return fail(404, "nf");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen })));
}

let rpcId = 0;
async function mcp(token, method, params) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assertEq(r.status, 200, `/mcp ${method}`);
  const b = await r.json();
  if (b.error) throw new Error(`/mcp ${method} 错误：` + JSON.stringify(b.error));
  return b.result;
}
async function tool(token, name, args) {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  if (!result?.content) throw new Error(`tools/call ${name} 无结果：` + JSON.stringify(result));
  return { isError: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
}

export default async function (t) {
  const fake = await startFake();
  try {
    const page = await newPage(t);
    await login(page, "admin", ADMIN_PW);

    // 员工：研发部；连接由管理员注册，凭据（签名密钥）只在服务端
    const user = `ask.${tag}`;
    const made = await api(page, "POST", "/api/admin/users", { username: user, password: `${user}-pw-1`, display_name: "闻签", department: "研发部" });
    assertEq(made.status, 201, "创建员工");

    const doc = JSON.stringify({
      openapi: "3.0.0", info: { title: "问数（e2e）", version: "1" }, servers: [{ url: `http://127.0.0.1:${fake.port}` }],
      paths: {
        "/api/openapi/ask/v1/biz/chat": { post: { operationId: "chat", "x-read-only": true, "x-sse": { terminal: "done" },
          summary: "发起问数（SSE）",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["message"], properties: { message: { type: "string" } } } } } } } },
        "/api/openapi/ask/v1/biz/answer": { post: { operationId: "answer", "x-read-only": true, "x-sse": { terminal: "done" },
          summary: "回传追问答复",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["request_id", "surface_id", "surface_revision", "values"], properties: { request_id: { type: "string" }, surface_id: { type: "string" }, surface_revision: { type: "integer" }, values: { type: "object" } } } } } } } },
        "/api/openapi/ask/v1/biz/results/{handle_id}/rows": { post: { operationId: "rows", "x-read-only": true, summary: "结果翻页",
          parameters: [
            { name: "handle_id", in: "path", required: true, schema: { type: "string" } },
            { name: "offset", in: "query", schema: { type: "integer" } },
          ] } },
      },
    });
    // 模型伪造的 auth 会被 body_lock 覆盖；keep 字段应原样到达
    const created = await api(page, "POST", "/api/hub", {
      kind: "connection", slug: "ask", delivery: "auto", secret: SECRET,
      scope: { all: true, departments: [], roles: [], users: [] },
      spec: {
        title: `签名问数 e2e ${tag}`, type: "openapi", openapi: doc,
        auth: { type: "signature", sign: {
          signature: "rawBody={{sm3hex(body)}}&secretKey={{secret}}&x-app-id={{x-app-id}}&x-nonce={{x-nonce}}&x-session-id={{x-session-id}}&x-timestamp={{x-timestamp}}&x-uid={{x-uid}}",
          digest: "sm3",
          headers: {
            "x-app-id": "signed-ask-e2e",
            "x-uid": "{{user.username}}",
            "x-timestamp": "{{ts_ms}}",
            "x-nonce": "{{nonce32}}",
            "x-session-id": "ask.{{sha256hex(json([method,path,query]))[:32]}}.{{session}}",
          },
        } },
        inject: { body_lock: { auth: { orgScope: { dept: "{{user.department}}" } } } },
      },
    });
    assertEq(created.status, 201, `注册签名连接：${JSON.stringify(created.data).slice(0, 300)}`);
    const synced = await api(page, "POST", `/api/admin/connections/${created.data.asset.id}/sync`);
    assertEq(synced.status, 200, "同步工具清单");
    step("签名连接上架：ask__chat / ask__answer / ask__rows");

    await logout(page);
    await login(page, user, `${user}-pw-1`);
    const tok = await api(page, "POST", "/api/me/tokens", { name: `ask/${tag}`, scopes: ["connections"] });
    assertEq(tok.status, 201, "员工 /mcp 令牌");
    const token = tok.data.token;

    // 1) 普通问数：SSE 收束成 events，签名与 body_lock 在上游验过
    const c1 = (await tool(token, "ask__chat", {
      body: { message: "本月研发部有几单", auth: { orgScope: { dept: "伪造ALL" } }, keep: 1 },
    })).json();
    assertEq(c1.transport, "sse", "工具结果是收束后的 SSE 事件");
    assertEq(c1.status, "done", "终态事件 done");
    const done1 = c1.events.at(-1).data;
    assertEq(done1.status, "completed", "上游完成");
    assertEq(done1.handle_id, "h_e2e_1", "handle 到达模型");
    step("chat：SM3 签名验过、body_lock 覆盖伪造权限、SSE 收束成 events");

    // 2) waiting 多轮：追问票据给模型 → answer 带票据回传 → completed
    const c2 = (await tool(token, "ask__chat", { body: { message: "等一下，统计口径是什么", keep: 1 } })).json();
    assertEq(c2.events.at(-1).data.status, "waiting", "上游等待补答");
    const q = c2.events[0].data.question;
    const a2 = (await tool(token, "ask__answer", {
      body: { request_id: q.request_id, surface_id: q.surface_id, surface_revision: q.surface_revision, values: { range: "this_month" } },
    })).json();
    assertEq(a2.events.at(-1).data.handle_id, "h_e2e_2", "补答后继续到完成");
    step("waiting → answer：多轮天然成立，会话稳定（上游已验）");

    // 3) 翻页：路径参数 + 查询参数都进签名
    const r3raw = await tool(token, "ask__rows", { handle_id: "h_e2e_1", offset: 10 });
    if (r3raw.isError) console.log("ROWS_ERR:", r3raw.text.slice(0, 400));
    const r3 = r3raw.json();
    assertEq(r3.data.rows[0].n, 11, "路径/查询参数正确到达");
    assertEq(r3.data.result_scope, "complete", "结果完整");
    step("rows：path+query 全部纳入签名");

    // 4) 上游全程校验统计：三次调用、无 401/403（有则上面早就断言失败）
    assert(fake.seen.calls.length >= 4, `上游至少收到 4 次验签调用（chat×2/answer/rows），实际 ${fake.seen.calls.length}`);
    step("上游视角：每次请求签名/会话/权限注入全部通过");
  } finally {
    fake.server.close();
  }
}
