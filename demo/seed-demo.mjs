#!/usr/bin/env node
// 零外部依赖：初始化「内功台（DSH Neigong）」双现代开源企业系统体验站
// 1. 导入星河科技基础组织（6 部门、10 名员工、30 天统计）
// 2. 初始化并真实对接官方原版 NocoDB（采购库存预警 / 供应商比价单 / 采购请购申请三张企业业务表 + 公开免登 Shared Base）
// 3. 初始化并真实对接官方原版 Gitea 1.22（托管 PAT + 写前人工确认）
// 4. 配置纯内网零成本演示模型并启用 ⌘J 管理助手
// 5. 发布两个绑定真实开源系统的网页工作台微应用（/a/nocodb-erp-workbench 与 /a/gitea-ops）

import fs from 'node:fs';

const NEIGONG_URL = (process.env.NEIGONG_URL || 'http://127.0.0.1:18091').replace(/\/+$/, '');
const DEMO_PUBLIC_URL = (process.env.DEMO_PUBLIC_URL || 'https://neigong.mediaprogram.cn').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-demo-2026';

const LLM_INTERNAL_URL = (process.env.LLM_INTERNAL_URL || 'http://neigong-demo-llm:9001').replace(/\/+$/, '');
const LLM_FETCH_URL = (process.env.LLM_FETCH_URL || LLM_INTERNAL_URL).replace(/\/+$/, '');

const NOCODB_FETCH_URL = (process.env.NOCODB_FETCH_URL || '').replace(/\/+$/, '');
const NOCODB_INTERNAL_URL = (process.env.NOCODB_INTERNAL_URL || 'http://neigong-demo-nocodb:8080').replace(/\/+$/, '');
const NOCODB_EMAIL = process.env.NOCODB_EMAIL || 'admin@xinghe.local';
const NOCODB_PASSWORD = process.env.NOCODB_PASSWORD || 'XingheNoco2026!';
const NOCODB_SHARE_OUT = process.env.NOCODB_SHARE_OUT || '';

const GITEA_FETCH_URL = (process.env.GITEA_FETCH_URL || '').replace(/\/+$/, '');
const GITEA_INTERNAL_URL = (process.env.GITEA_INTERNAL_URL || 'http://neigong-demo-gitea:3000').replace(/\/+$/, '');
const GITEA_TOKEN = (process.env.GITEA_TOKEN || '').trim();
const GITEA_OWNER = process.env.GITEA_OWNER || 'xinghe-dev';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHTTP(url, label, timeoutSec = 60) {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
      lastErr = `HTTP ${r.status}`;
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(1000);
  }
  throw new Error(`${label} 未就绪 (${url}): ${lastErr}`);
}

class NeigongClient {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }

  async req(method, path, body, { allowStatus = [] } = {}) {
    const headers = { Accept: 'application/json' };
    if (this.cookie) headers.Cookie = this.cookie;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(this.base + path, { method, headers, body: payload });
    const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    if (setCookie.length > 0) {
      const parts = setCookie.map((c) => c.split(';')[0]).filter(Boolean);
      if (parts.length > 0) this.cookie = parts.join('; ');
    }
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!r.ok && !allowStatus.includes(r.status)) {
      throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 400)}`);
    }
    return { status: r.status, json, text };
  }
}

async function nocoReq(method, path, body, headers = {}, { allowStatus = [] } = {}) {
  const h = { Accept: 'application/json', ...headers };
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${NOCODB_FETCH_URL}${path}`, { method, headers: h, body: payload });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!r.ok && !allowStatus.includes(r.status)) {
    throw new Error(`NocoDB ${method} ${path} -> ${r.status}: ${text.slice(0, 400)}`);
  }
  return { status: r.status, json, text };
}

async function seedNocoDB() {
  if (!NOCODB_FETCH_URL) {
    console.log('[seed] 跳过 NocoDB 初始化（未提供 NOCODB_FETCH_URL）');
    return null;
  }
  console.log(`[seed] 等待 NocoDB 就绪: ${NOCODB_FETCH_URL}`);
  await waitHTTP(`${NOCODB_FETCH_URL}/api/v1/health`, 'NocoDB', 70);

  // 1. 注册或登录 NocoDB 管理员账号
  let auth = await nocoReq('POST', '/api/v1/auth/user/signup', {
    email: NOCODB_EMAIL,
    password: NOCODB_PASSWORD,
  }, {}, { allowStatus: [400, 403, 409, 422] });
  if (auth.status !== 200 || !auth.json?.token) {
    auth = await nocoReq('POST', '/api/v1/auth/user/signin', {
      email: NOCODB_EMAIL,
      password: NOCODB_PASSWORD,
    });
  }
  const jwt = auth.json.token;

  // 2. 创建长期 API Token（xc-token，由内功台加密托管）
  const tokRes = await nocoReq('POST', '/api/v1/tokens', {
    description: `neigong-demo-${Date.now()}`,
  }, { 'xc-auth': jwt });
  const apiToken = tokRes.json.token;
  const th = { 'xc-token': apiToken };
  console.log(`[seed] 已签发 NocoDB API Token（长度 ${apiToken.length}）`);

  // 3. 查找或创建业务库「Xinghe Enterprise ERP」
  const basesRes = await nocoReq('GET', '/api/v2/meta/bases/', undefined, th);
  let base = (basesRes.json?.list || []).find((b) => b.title === 'Xinghe Enterprise ERP');
  if (!base) {
    const created = await nocoReq('POST', '/api/v2/meta/bases/', { title: 'Xinghe Enterprise ERP' }, th);
    base = created.json;
    console.log(`[seed] 已创建 NocoDB 业务库: ${base.title} (${base.id})`);
  }

  // 4. 创建三张真实企业业务表（幂等）
  const tablesRes = await nocoReq('GET', `/api/v2/meta/bases/${base.id}/tables`, undefined, th);
  const existingTables = tablesRes.json?.list || [];

  async function ensureTable(def, rows) {
    let tbl = existingTables.find((t) => t.table_name === def.table_name || t.title === def.title);
    if (!tbl) {
      const c = await nocoReq('POST', `/api/v2/meta/bases/${base.id}/tables`, def, th);
      tbl = c.json;
      await nocoReq('POST', `/api/v2/tables/${tbl.id}/records`, rows, th);
      console.log(`[seed] 已创建 NocoDB 业务表: ${tbl.title} (${tbl.id}, ${rows.length} 行)`);
    } else {
      console.log(`[seed] NocoDB 业务表已存在: ${tbl.title} (${tbl.id})`);
    }
    return tbl;
  }

  const tblInventory = await ensureTable(
    {
      table_name: 'procurement_inventory',
      title: '采购库存预警',
      columns: [
        { column_name: 'sku', title: 'sku', uidt: 'SingleLineText' },
        { column_name: 'item_name', title: 'item_name', uidt: 'SingleLineText' },
        { column_name: 'spec', title: 'spec', uidt: 'SingleLineText' },
        { column_name: 'stock', title: 'stock', uidt: 'Number' },
        { column_name: 'safety_min', title: 'safety_min', uidt: 'Number' },
        { column_name: 'avg_price_cny', title: 'avg_price_cny', uidt: 'Number' },
        { column_name: 'warehouse', title: 'warehouse', uidt: 'SingleLineText' },
        { column_name: 'status', title: 'status', uidt: 'SingleLineText' },
      ],
    },
    [
      { sku: 'MTR-SV400', item_name: '松下伺服电机 400W', spec: 'MSMF042L1U2M', stock: 6, safety_min: 25, avg_price_cny: 1820, warehouse: '华东一号仓', status: '紧急缺货' },
      { sku: 'PLC-FX5U', item_name: '三菱 PLC 主控模块', spec: 'FX5U-32MT/ES', stock: 4, safety_min: 15, avg_price_cny: 2650, warehouse: '华东一号仓', status: '紧急缺货' },
      { sku: 'INV-FR820', item_name: '工业变频器 3.7kW', spec: 'FR-E820-3.7K', stock: 3, safety_min: 12, avg_price_cny: 2180, warehouse: '华东一号仓', status: '低于安全线' },
      { sku: 'SCR-BS2005', item_name: '上银滚珠丝杠', spec: 'R20-5T4-FSI', stock: 11, safety_min: 30, avg_price_cny: 640, warehouse: '苏州总装仓', status: '低于安全线' },
      { sku: 'SNS-OM24V', item_name: '欧姆龙光电传感器', spec: 'E3Z-D61 2M', stock: 18, safety_min: 60, avg_price_cny: 135, warehouse: '苏州总装仓', status: '待补货' },
      { sku: 'CNT-LC1D', item_name: '施耐德交流接触器', spec: 'LC1D25M7C', stock: 54, safety_min: 40, avg_price_cny: 98, warehouse: '苏州总装仓', status: '库存正常' },
    ],
  );

  const tblQuotes = await ensureTable(
    {
      table_name: 'supplier_quotes',
      title: '供应商比价单',
      columns: [
        { column_name: 'supplier', title: 'supplier', uidt: 'SingleLineText' },
        { column_name: 'sku', title: 'sku', uidt: 'SingleLineText' },
        { column_name: 'item_name', title: 'item_name', uidt: 'SingleLineText' },
        { column_name: 'quote_cny', title: 'quote_cny', uidt: 'Number' },
        { column_name: 'hist_avg_cny', title: 'hist_avg_cny', uidt: 'Number' },
        { column_name: 'diff_label', title: 'diff_label', uidt: 'SingleLineText' },
        { column_name: 'lead_days', title: 'lead_days', uidt: 'Number' },
        { column_name: 'rating', title: 'rating', uidt: 'SingleLineText' },
        { column_name: 'flag', title: 'flag', uidt: 'SingleLineText' },
      ],
    },
    [
      { supplier: '华东精工机电（优选）', sku: 'MTR-SV400', item_name: '松下伺服电机 400W', quote_cny: 1760, hist_avg_cny: 1820, diff_label: '-3.3%', lead_days: 3, rating: 'A+', flag: '低于均价，推荐采购' },
      { supplier: '沪苏自动化配件', sku: 'MTR-SV400', item_name: '松下伺服电机 400W', quote_cny: 1815, hist_avg_cny: 1820, diff_label: '-0.3%', lead_days: 5, rating: 'A', flag: '接近历史均价' },
      { supplier: '宏达工控贸易', sku: 'MTR-SV400', item_name: '松下伺服电机 400W', quote_cny: 1973, hist_avg_cny: 1820, diff_label: '+8.4%', lead_days: 2, rating: 'B', flag: '溢价红标预警' },
      { supplier: '沪苏自动化配件', sku: 'PLC-FX5U', item_name: '三菱 PLC 主控模块', quote_cny: 2620, hist_avg_cny: 2650, diff_label: '-1.1%', lead_days: 4, rating: 'A', flag: '推荐采购' },
      { supplier: '昆山精密传动', sku: 'SCR-BS2005', item_name: '上银滚珠丝杠', quote_cny: 630, hist_avg_cny: 640, diff_label: '-1.6%', lead_days: 3, rating: 'A+', flag: '低于均价，推荐采购' },
    ],
  );

  const tblPRs = await ensureTable(
    {
      table_name: 'purchase_requests',
      title: '采购请购申请',
      columns: [
        { column_name: 'pr_no', title: 'pr_no', uidt: 'SingleLineText' },
        { column_name: 'sku', title: 'sku', uidt: 'SingleLineText' },
        { column_name: 'item_name', title: 'item_name', uidt: 'SingleLineText' },
        { column_name: 'qty', title: 'qty', uidt: 'Number' },
        { column_name: 'supplier', title: 'supplier', uidt: 'SingleLineText' },
        { column_name: 'total_cny', title: 'total_cny', uidt: 'Number' },
        { column_name: 'department', title: 'department', uidt: 'SingleLineText' },
        { column_name: 'applicant', title: 'applicant', uidt: 'SingleLineText' },
        { column_name: 'status', title: 'status', uidt: 'SingleLineText' },
      ],
    },
    [
      { pr_no: 'PR-2026-0041', sku: 'MTR-SV400', item_name: '松下伺服电机 400W', qty: 30, supplier: '华东精工机电（优选）', total_cny: 52800, department: '供应链采购部', applicant: '林娜', status: '待审批' },
      { pr_no: 'PR-2026-0042', sku: 'PLC-FX5U', item_name: '三菱 PLC 主控模块', qty: 15, supplier: '沪苏自动化配件', total_cny: 39300, department: '研发部', applicant: '赵磊', status: '已审批' },
      { pr_no: 'PR-2026-0043', sku: 'SCR-BS2005', item_name: '上银滚珠丝杠', qty: 40, supplier: '昆山精密传动', total_cny: 25200, department: '制造工程部', applicant: '刘洋', status: '采购中' },
    ],
  );

  // 5. 开启整个业务库的免登公开浏览链接（先查已有 UUID 保持稳定，没有再新建）
  let shareUuid = '';
  const shGet = await nocoReq('GET', `/api/v2/meta/bases/${base.id}/shared`, undefined, th, { allowStatus: [404] });
  if (shGet.status === 200 && shGet.json?.uuid) {
    shareUuid = shGet.json.uuid;
  } else {
    const sh = await nocoReq('POST', `/api/v2/meta/bases/${base.id}/shared`, { roles: 'viewer' }, th, { allowStatus: [400, 409] });
    shareUuid = sh.json?.uuid || '';
  }
  const sharePath = shareUuid ? `/nc/base/${shareUuid}` : '/demo-nocodb/';
  console.log(`[seed] 已启用 NocoDB 免登公开业务库: ${sharePath}`);

  if (NOCODB_SHARE_OUT) {
    fs.writeFileSync(NOCODB_SHARE_OUT, `${sharePath}\n`, 'utf8');
  }

  return {
    apiToken,
    baseId: base.id,
    sharePath,
    tables: {
      inventory: tblInventory.id,
      quotes: tblQuotes.id,
      prs: tblPRs.id,
    },
  };
}

function buildNocoDBOpenAPI(tables) {
  return JSON.stringify({
    openapi: '3.0.3',
    info: {
      title: 'NocoDB 企业业务台（星河采购与供应商多维库）',
      version: '2.0.0',
      description: '官方原版开源 NocoDB 业务库（零源码修改），由内功台加密托管 xc-token，开放采购库存、供应商比价读接口与写前确认请购单写入接口。',
    },
    paths: {
      [`/api/v2/tables/${tables.inventory}/records`]: {
        get: {
          operationId: 'list_inventory',
          summary: '查询企业采购库存预警表（含当前库存、安全库存线、仓库与历史均价）',
          parameters: [
            { name: 'limit', in: 'query', required: false, description: '返回行数，默认 25', schema: { type: 'integer' } },
          ],
          responses: { '200': { description: '库存预警记录列表' } },
        },
      },
      [`/api/v2/tables/${tables.quotes}/records`]: {
        get: {
          operationId: 'list_supplier_quotes',
          summary: '查询三家及以上供应商报价对比表（含历史均价偏差与溢价红标预警）',
          parameters: [
            { name: 'limit', in: 'query', required: false, description: '返回行数，默认 25', schema: { type: 'integer' } },
          ],
          responses: { '200': { description: '供应商报价列表' } },
        },
      },
      [`/api/v2/tables/${tables.prs}/records`]: {
        get: {
          operationId: 'list_purchase_requests',
          summary: '查询企业采购请购申请单列表与审批状态',
          parameters: [
            { name: 'limit', in: 'query', required: false, description: '返回行数，默认 25', schema: { type: 'integer' } },
          ],
          responses: { '200': { description: '请购申请单列表' } },
        },
        post: {
          operationId: 'create_purchase_request',
          summary: '在 NocoDB 采购请购申请表中新增一条请购单（写操作 · 强制写前人工确认）',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['pr_no', 'sku', 'item_name', 'qty', 'supplier', 'total_cny'],
                  properties: {
                    pr_no: { type: 'string', description: '请购单号，例如 PR-2026-0044' },
                    sku: { type: 'string', description: '物料编码，例如 MTR-SV400' },
                    item_name: { type: 'string', description: '物料名称' },
                    qty: { type: 'integer', description: '请购数量' },
                    supplier: { type: 'string', description: '推荐供应商' },
                    total_cny: { type: 'number', description: '合计金额（元）' },
                    department: { type: 'string', description: '申请部门' },
                    applicant: { type: 'string', description: '申请人' },
                    status: { type: 'string', description: '状态，默认 待审批' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: '请购单已写入 NocoDB' } },
        },
      },
    },
  });
}

async function giteaReq(method, path, body, { allowStatus = [] } = {}) {
  const headers = {
    Accept: 'application/json',
    Authorization: `token ${GITEA_TOKEN}`,
  };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${GITEA_FETCH_URL}/api/v1${path}`, { method, headers, body: payload });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!r.ok && !allowStatus.includes(r.status)) {
    throw new Error(`Gitea ${method} ${path} -> ${r.status}: ${text.slice(0, 400)}`);
  }
  return { status: r.status, json, text };
}

async function seedGitea() {
  if (!GITEA_FETCH_URL || !GITEA_TOKEN) {
    console.log('[seed] 跳过 Gitea 初始化（未提供 GITEA_FETCH_URL / GITEA_TOKEN）');
    return false;
  }
  console.log(`[seed] 等待 Gitea 就绪: ${GITEA_FETCH_URL}`);
  await waitHTTP(`${GITEA_FETCH_URL}/api/v1/version`, 'Gitea', 45);

  const upsertFile = async (repoName, filePath, content, message, branch = 'main') => {
    const contentB64 = Buffer.from(content, 'utf8').toString('base64');
    const info = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repoName}/contents/${filePath}?ref=${encodeURIComponent(branch)}`, undefined, { allowStatus: [404] });
    if (info.status === 200 && info.json?.sha) {
      await giteaReq('PUT', `/repos/${GITEA_OWNER}/${repoName}/contents/${filePath}`, {
        message,
        content: contentB64,
        sha: info.json.sha,
        branch,
      });
    } else {
      await giteaReq('POST', `/repos/${GITEA_OWNER}/${repoName}/contents/${filePath}`, {
        message,
        content: contentB64,
        branch,
      });
    }
  };

  const repos = [
    {
      name: 'erp-procurement-service',
      description: '星河供应链采购风控核心服务（Go 微服务 · 对接 NocoDB 业务库与内功台写前确认网关）',
      labels: [
        { name: 'P0-线上故障', color: '#dc2626', description: '阻塞生产业务或触发资金风控红线' },
        { name: 'P1-高优需求', color: '#ea580c', description: '当期迭代必须交付的核心功能' },
        { name: '供应链风控', color: '#2563eb', description: '采购比价、安全库存与供应商准入' },
        { name: '安全合规', color: '#7c3aed', description: '密钥收口、写前确认与审计留痕' },
        { name: '待评审', color: '#ca8a04', description: '等待研发负责人代码评审' },
      ],
      milestones: [
        { title: 'v2.4.0 Q4 采购风控升级', description: '修复 +5% 溢价红标边界漏洞，接入内功台写前确认与 NocoDB 联动' },
        { title: 'v2.5.0 全链路审计自动化', description: '请购单提交自动写入不可篡改审计流水' },
      ],
      files: [
        {
          path: 'README.md',
          msg: 'docs: add erp-procurement-service architecture and Neigong governance guide',
          content: `# 星河供应链采购风控服务 (\`erp-procurement-service\`)\n\n本服务负责星河科技核心工业物料的安全库存监控、多供应商溢价风控与采购请购审批流，数据持久化在企业 **NocoDB 业务库**，并通过 **内功台（DSH Neigong）** 向研发与采购团队安全开放 AI 排障与提单能力。\n\n## 在内功台中的典型研发治理场景\n\n1. **代码与值班手册零泄密检索**：研发值班在 Agent 终端排查线上报警时，通过内功台受控连接检索本仓库源码、提交历史与 [\`docs/runbook-incident.md\`](docs/runbook-incident.md)，**员工电脑零 PAT 密钥落地**。\n2. **PR 变更与故障单联查**：结合 \`list_pulls\` 与 \`list_issues\` 一键汇总当前待评审 PR（如修复 +5% 溢价边界的 PR）与阻塞故障。\n3. **跨系统排障（Gitea ↔ NocoDB）**：故障单指向具体 SKU（如 \`MTR-SV400\`）时，Agent 自动查 NocoDB《采购库存预警》《供应商比价单》，核对数据后再发起**写前人工确认**提单。\n\n## 目录结构\n\n\`\`\`text\n.\n├── cmd/server/main.go                 # HTTP 服务入口与健康检查\n├── internal/pricing/quote_guard.go    # 供应商报价溢价红标判定（含 5% 风控阈值）\n├── internal/inventory/reorder.go      # 安全库存缺口与建议补货量计算\n└── docs/runbook-incident.md           # 线上采购风控报警值班排障手册\n\`\`\`\n`,
        },
        {
          path: 'cmd/server/main.go',
          msg: 'feat: bootstrap procurement HTTP service entrypoint',
          content: `package main\n\nimport (\n\t"encoding/json"\n\t"log"\n\t"net/http"\n\t"os"\n)\n\nfunc main() {\n\taddr := os.Getenv("LISTEN_ADDR")\n\tif addr == "" {\n\t\taddr = ":8088"\n\t}\n\tmux := http.NewServeMux()\n\tmux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {\n\t\t_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "service": "erp-procurement-service"})\n\t})\n\tlog.Printf("erp-procurement-service listening on %s", addr)\n\tlog.Fatal(http.ListenAndServe(addr, mux))\n}\n`,
        },
        {
          path: 'internal/pricing/quote_guard.go',
          msg: 'feat(pricing): add supplier quote premium check logic',
          content: `package pricing\n\n// MaxPremiumPct 是星河科技采购制度规定的单次报价溢价红线（+5.0%）。\nconst MaxPremiumPct = 5.0\n\ntype QuoteCheckResult struct {\n\tSupplier    string  \`json:"supplier"\`\n\tSKU         string  \`json:"sku"\`\n\tDiffPct     float64 \`json:"diff_pct"\`\n\tRedFlagged  bool    \`json:"red_flagged"\`\n\tRecommended bool    \`json:"recommended"\`\n}\n\n// EvaluateQuote 对比供应商报价与近 6 个月历史均价。\n// FIXME(#1): 当前硬编码 10.0% 导致宏达工控贸易 +8.4% 溢价未在自动拦截阶段触发红标！\nfunc EvaluateQuote(supplier, sku string, quoteCNY, histAvgCNY float64) QuoteCheckResult {\n\tdiffPct := (quoteCNY - histAvgCNY) / histAvgCNY * 100.0\n\tredFlag := diffPct > 10.0 // BUG: 应严格使用 MaxPremiumPct (5.0)\n\treturn QuoteCheckResult{\n\t\tSupplier:    supplier,\n\t\tSKU:         sku,\n\t\tDiffPct:     diffPct,\n\t\tRedFlagged:  redFlag,\n\t\tRecommended: diffPct <= 0,\n\t}\n}\n`,
        },
        {
          path: 'internal/inventory/reorder.go',
          msg: 'feat(inventory): add safety stock deficit calculator',
          content: `package inventory\n\ntype StockItem struct {\n\tSKU       string\n\tName      string\n\tStock     int\n\tSafetyMin int\n}\n\n// SuggestedReorderQty 计算补足安全库存 1.5 倍缓冲所需的采购数量。\nfunc SuggestedReorderQty(it StockItem) int {\n\tif it.Stock >= it.SafetyMin {\n\t\treturn 0\n\t}\n\ttarget := int(float64(it.SafetyMin) * 1.5)\n\tif target <= it.Stock {\n\t\treturn it.SafetyMin - it.Stock\n\t}\n\treturn target - it.Stock\n}\n`,
        },
        {
          path: 'docs/runbook-incident.md',
          msg: 'docs: add procurement incident response runbook',
          content: `# 采购风控线上值班排障手册\n\n## 1. 收到「供应商溢价红标未拦截」告警\n- 检查 \`internal/pricing/quote_guard.go\` 中的 \`MaxPremiumPct\` 是否为 \`5.0\`；\n- 对照 NocoDB《供应商比价单》确认溢价超过 5% 的报价单是否已人工冻结；\n- 严禁值班人员直接绕过内功台写前确认修改生产请购单状态。\n\n## 2. 收到「华东一号仓低于安全线」缺货告警\n- 优先核查 \`MTR-SV400\`（安全线 25 台）与 \`PLC-FX5U\`（安全线 15 套）在途采购单；\n- 通过内功台工作台发起补货请购草稿，经供应链负责人林娜确认后落库。\n`,
        },
      ],
      issues: [
        {
          title: '【P0 线上缺陷】宏达工控报价溢价 +8.4% 未触发自动拦截（quote_guard 阈值误写为 10%）',
          body: '### 现象\nNocoDB《供应商比价单》中 **宏达工控贸易** 对 `MTR-SV400` 报价 ¥1,973/台（历史均价 ¥1,820，溢价 **+8.4%**），按采购制度超过 +5% 应自动标红并阻断直发。\n\n### 定位\n排查 `internal/pricing/quote_guard.go` 发现 `EvaluateQuote()` 仍硬编码了 `diffPct > 10.0`，未引用常量 `MaxPremiumPct (5.0)`。\n\n### 期望\n修复阈值比较并补充单测覆盖 `+5.0%` 与 `+8.4%` 场景。',
          labels: ['P0-线上故障', '供应链风控'],
          milestone: 'v2.4.0 Q4 采购风控升级',
          comments: [
            '【赵磊 · 研发总监】已复现！历史调试遗留了 `10.0` 常量，孙悦请今天提交 PR 修复并补齐边界单测。',
            '【孙悦 · 后端工程师】已在分支 `fix/quote-guard-threshold` 提交修复并提了 PR，同时补充了 `+5.0%` 临界值与宏达工控 `+8.4%` 回归用例，请评审。',
          ],
        },
        {
          title: '【P1】松下伺服电机 MTR-SV400 库存跌破安全线（余 6 台 / 安全线 25 台）自动补货联动',
          body: '华东一号仓 `MTR-SV400` 库存跌至 6 台，需在 `internal/inventory/reorder.go` 补货计算后自动生成请购草稿推送至 NocoDB《采购请购申请》，并由内功台触发写前人工确认。',
          labels: ['P1-高优需求', '供应链风控'],
          milestone: 'v2.4.0 Q4 采购风控升级',
          comments: [
            '【林娜 · 供应链】三家比价里 **华东精工机电（¥1,760，低于均价 3.3%，交期 3 天）** 最优，请先按 30 台起草 PR-2026-0041。',
          ],
        },
        {
          title: '【P1】采购写操作接入内功台服务端写前人工确认与审计头校验',
          body: '所有经由 Agent 或工作台触发的请购单创建请求必须携带内功台写前确认回执，禁止大模型在未经人工确认的情况下直接落库。',
          labels: ['P1-高优需求', '安全合规'],
          milestone: 'v2.4.0 Q4 采购风控升级',
          comments: [
            '【刘洋 · IT 主管】内功台网关侧已对 `nocodb-erp.create_purchase_request` 开启写前确认锁，服务侧需补上审计头透传校验。',
          ],
        },
        {
          title: '【P2】上银滚珠丝杠 SCR-BS2005 苏州总装仓低库存预警阈值按季节动态调整',
          body: 'Q4 产线排产增加 35%，建议将 `SCR-BS2005` 安全库存线由 30 根上调至 45 根，避免临近月底停线待料。',
          labels: ['供应链风控'],
          milestone: 'v2.5.0 全链路审计自动化',
          comments: [],
        },
        {
          title: '【P2】补齐三菱 PLC 主控模块（PLC-FX5U）供应商交期违约率评分维度',
          body: '当前比价逻辑只看价格偏差，建议纳入近 6 个月准时交付率，避免低价但频繁延期供应商排在优选位。',
          labels: ['供应链风控'],
          milestone: 'v2.5.0 全链路审计自动化',
          comments: [],
        },
        {
          title: '【安全合规】清理历史 CI 脚本中的明文 NocoDB Token，统一改为内功台托管凭据',
          body: '审计巡检发现旧版 Jenkinsfile 存在明文 token 环境变量，需在本周内全部下线并改走内功台受控连接。',
          labels: ['安全合规', 'P1-高优需求'],
          milestone: 'v2.4.0 Q4 采购风控升级',
          comments: [
            '【何静 · 财务经理】财务审计侧同步要求所有写业务库密钥 100% 收口至内功台托管，禁止散落到研发本机。',
          ],
        },
      ],
      prs: [
        {
          branch: 'fix/quote-guard-threshold',
          title: 'fix(pricing): 修复供应商溢价阈值误写为 10%，严格按 5% 红线拦截 +8.4% 溢价',
          body: '### 变更说明\n- 修复 `internal/pricing/quote_guard.go` 中 `EvaluateQuote()` 将阈值硬编码为 `10.0` 的缺陷，改为严格比较 `diffPct >= MaxPremiumPct` (`5.0%`)；\n- 新增 `internal/pricing/quote_guard_test.go` 覆盖优选报价（-3.3%）、临界值（+5.0%）与宏达工控红标报价（+8.4%）。\n\nCloses #1',
          files: [
            {
              path: 'internal/pricing/quote_guard.go',
              msg: 'fix(pricing): enforce MaxPremiumPct (5.0%) instead of hardcoded 10.0%',
              content: `package pricing\n\n// MaxPremiumPct 是星河科技采购制度规定的单次报价溢价红线（+5.0%）。\nconst MaxPremiumPct = 5.0\n\ntype QuoteCheckResult struct {\n\tSupplier    string  \`json:"supplier"\`\n\tSKU         string  \`json:"sku"\`\n\tDiffPct     float64 \`json:"diff_pct"\`\n\tRedFlagged  bool    \`json:"red_flagged"\`\n\tRecommended bool    \`json:"recommended"\`\n}\n\n// EvaluateQuote 对比供应商报价与近 6 个月历史均价，严格按 +5.0% 触发红标风控。\nfunc EvaluateQuote(supplier, sku string, quoteCNY, histAvgCNY float64) QuoteCheckResult {\n\tdiffPct := (quoteCNY - histAvgCNY) / histAvgCNY * 100.0\n\tredFlag := diffPct >= MaxPremiumPct\n\treturn QuoteCheckResult{\n\t\tSupplier:    supplier,\n\t\tSKU:         sku,\n\t\tDiffPct:     diffPct,\n\t\tRedFlagged:  redFlag,\n\t\tRecommended: diffPct <= 0,\n\t}\n}\n`,
            },
            {
              path: 'internal/pricing/quote_guard_test.go',
              msg: 'test(pricing): cover +5.0% threshold and +8.4% Hongda red-flag quote',
              content: `package pricing\n\nimport "testing"\n\nfunc TestEvaluateQuote(t *testing.T) {\n\tbest := EvaluateQuote("华东精工机电", "MTR-SV400", 1760, 1820)\n\tif best.RedFlagged || !best.Recommended {\n\t\tt.Fatalf("expected preferred supplier to be recommended: %+v", best)\n\t}\n\thonda := EvaluateQuote("宏达工控贸易", "MTR-SV400", 1973, 1820)\n\tif !honda.RedFlagged {\n\t\tt.Fatalf("expected +8.4%% quote to trigger red flag: %+v", honda)\n\t}\n}\n`,
            },
          ],
        },
        {
          branch: 'feat/neigong-confirm-audit',
          title: 'feat(audit): 采购请购写入接口接入内功台操作人归属与写确认审计中间件',
          body: '### 变更说明\n- 新增 `internal/audit/confirm_hook.go`，强制记录经内功台网关透传的操作员工与部门归属；\n- 配合内功台服务端写前人工确认形成端到端双保险。\n\nRefs #3',
          files: [
            {
              path: 'internal/audit/confirm_hook.go',
              msg: 'feat(audit): add Neigong write-confirmation audit header validator',
              content: `package audit\n\nimport (\n\t"log"\n\t"net/http"\n)\n\n// RequireNeigongActor 记录内功台网关透传的真实员工身份，确保请购写入留痕到人。\nfunc RequireNeigongActor(next http.Handler) http.Handler {\n\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {\n\t\tactor := r.Header.Get("X-Neigong-Actor")\n\t\tif actor == "" {\n\t\t\tactor = "unknown"\n\t\t}\n\t\tlog.Printf("[AUDIT] %s %s actor=%s", r.Method, r.URL.Path, actor)\n\t\tnext.ServeHTTP(w, r)\n\t})\n}\n`,
            },
          ],
        },
      ],
    },
    {
      name: 'finance-reconcile-jobs',
      description: '财务月度差旅超标核验、连号发票检测与自动化风控对账任务（Python）',
      labels: [
        { name: 'P1-财务合规', color: '#dc2626', description: '影响月度关账与税务合规' },
        { name: '规则引擎', color: '#2563eb', description: '差旅与发票核验规则' },
        { name: '安全合规', color: '#7c3aed', description: '凭据托管与写确认' },
      ],
      milestones: [
        { title: 'Q4 财务关账自动化', description: '覆盖一线/二线城市住宿上限与跨单重复发票校验' },
      ],
      files: [
        {
          path: 'README.md',
          msg: 'docs: add finance-reconcile-jobs README',
          content: `# 财务月度自动化对账任务 (\`finance-reconcile-jobs\`)\n\n星河科技财务部与 IT 部共建的自动化审计脚本库：\n\n- [\`jobs/hotel_limit_check.py\`](jobs/hotel_limit_check.py)：核验一线/二线城市住宿费是否超过《差旅费管理办法》上限\n- [\`jobs/invoice_dedup.py\`](jobs/invoice_dedup.py)：检测跨报销单重复发票号与异常连号发票\n- [\`config/policy_2026.yaml\`](config/policy_2026.yaml)：2026 版差旅报销标准配置\n\n> 所有外部系统访问均通过 **内功台（DSH Neigong）** 托管凭据，脚本仓库内零明文密钥。\n`,
        },
        {
          path: 'config/policy_2026.yaml',
          msg: 'feat: add 2026 travel expense policy limits',
          content: `version: "2026.1"\nhotel_cap_cny:\n  tier1_cities: ["北京", "上海", "广州", "深圳"]\n  tier1_staff: 600\n  tier1_manager: 800\n  tier2_staff: 420\nmeal_allowance_per_day_cny: 100\n`,
        },
        {
          path: 'jobs/hotel_limit_check.py',
          msg: 'feat: add hotel expense cap checker job',
          content: `"""核验差旅住宿费是否超标（一线城市普通员工 600 元/晚，经理及以上 800 元/晚）。"""\n\nTIER1 = {"北京", "上海", "广州", "深圳"}\n\ndef check_hotel(city: str, nights: int, rate_cny: float, is_manager: bool = False) -> dict:\n    cap = (800 if is_manager else 600) if city in TIER1 else 420\n    over = max(0.0, rate_cny - cap) * nights\n    return {\n        "city": city,\n        "cap_per_night": cap,\n        "reimbursable_cny": min(rate_cny, cap) * nights,\n        "self_pay_cny": over,\n        "flagged": over > 0,\n    }\n`,
        },
        {
          path: 'jobs/invoice_dedup.py',
          msg: 'feat: add duplicate invoice detector',
          content: `"""跨报销单检测重复发票号。"""\n\ndef find_duplicates(claims: list[dict]) -> list[dict]:\n    seen: dict[str, str] = {}\n    dups = []\n    for c in claims:\n        inv = (c.get("invoice") or "").strip()\n        if not inv:\n            continue\n        if inv in seen:\n            dups.append({"invoice": inv, "first_claim": seen[inv], "dup_claim": c.get("id")})\n        else:\n            seen[inv] = c.get("id", "")\n    return dups\n`,
        },
      ],
      issues: [
        {
          title: '【P1】Q4 华东区差旅住宿超标与连号发票核验规则升级',
          body: '同步最新《差旅费管理办法》：新增杭州、南京为新一线 500 元/晚档位，并自动识别同人 30 天内连号餐饮发票。',
          labels: ['P1-财务合规', '规则引擎'],
          milestone: 'Q4 财务关账自动化',
          comments: [
            '【何静 · 财务经理】12 月 15 日关账前必须上线，陈一负责核对样例单据。',
          ],
        },
        {
          title: '【P2】禁止脚本直连财务生产库，统一接入内功台写前确认网关',
          body: '历史脚本直接写入月度异常汇总表存在误覆盖风险，全部迁移至内功台受控写接口。',
          labels: ['安全合规'],
          milestone: 'Q4 财务关账自动化',
          comments: [],
        },
        {
          title: '【P2】导出财务复核 CSV 自动中和公式注入字符（= / + / - / @）',
          body: '防止供应商名称或事由字段含 `=` 触发 Excel 公式执行，沿用内功台统一转义规范。',
          labels: ['安全合规'],
          milestone: 'Q4 财务关账自动化',
          comments: [],
        },
        {
          title: '【P2】按部门维度汇总季度差旅预算消耗率与异常单 TOP 5',
          body: '供 CFO 月度经营例会复盘，直接对接内功台月度运营报表模块。',
          labels: ['规则引擎'],
          milestone: 'Q4 财务关账自动化',
          comments: [],
        },
      ],
      prs: [
        {
          branch: 'feat/new-tier1-hotel-cap',
          title: 'feat(policy): 新增杭州/南京 500 元/晚住宿档位并补齐单测',
          body: '按财务部 2026 Q4 补充通知新增新一线城市住宿上限 500 元/晚。\n\nRefs #1',
          files: [
            {
              path: 'jobs/hotel_limit_check.py',
              msg: 'feat(policy): support Hangzhou/Nanjing 500 CNY tier',
              content: `"""核验差旅住宿费是否超标（一线 600 / 新一线 500 / 其他 420）。"""\n\nTIER1 = {"北京", "上海", "广州", "深圳"}\nNEW_TIER1 = {"杭州", "南京", "苏州", "成都"}\n\ndef check_hotel(city: str, nights: int, rate_cny: float, is_manager: bool = False) -> dict:\n    if city in TIER1:\n        cap = 800 if is_manager else 600\n    elif city in NEW_TIER1:\n        cap = 650 if is_manager else 500\n    else:\n        cap = 420\n    over = max(0.0, rate_cny - cap) * nights\n    return {\n        "city": city,\n        "cap_per_night": cap,\n        "reimbursable_cny": min(rate_cny, cap) * nights,\n        "self_pay_cny": over,\n        "flagged": over > 0,\n    }\n`,
            },
          ],
        },
      ],
    },
    {
      name: 'it-ops-runbooks',
      description: '企业 IT 运维排障手册、证书巡检脚本与办公网络应急 SOP',
      labels: [
        { name: 'P1-办公阻塞', color: '#dc2626', description: '影响员工正常联网或办公' },
        { name: '运维自动化', color: '#059669', description: '巡检脚本与排障文档' },
      ],
      milestones: [
        { title: '2026 Q4 办公网稳定性专项', description: '消除 VPN 证书过期与打印机假脱机故障' },
      ],
      files: [
        {
          path: 'README.md',
          msg: 'docs: add IT ops runbooks index',
          content: `# 星河科技 IT 运维与值班排障手册 (\`it-ops-runbooks\`)\n\n本仓库沉淀企业 IT 服务台高频排障文档与巡检脚本，供内功台「IT 服务台」微应用与值班工程师直接检索：\n\n- [\`runbooks/vpn-tls-expired.md\`](runbooks/vpn-tls-expired.md)：VPN 提示证书过期 3 步排查\n- [\`runbooks/printer-spooler-reset.md\`](runbooks/printer-spooler-reset.md)：5F 网络打印机队列卡死恢复\n- [\`scripts/check-cert-expiry.sh\`](scripts/check-cert-expiry.sh)：内网 TLS 证书 14 天到期自动预警脚本\n`,
        },
        {
          path: 'runbooks/vpn-tls-expired.md',
          msg: 'docs: add VPN TLS certificate troubleshooting guide',
          content: `# VPN 提示证书错误 / 过期排查步骤\n\n1. 打开企业客户端确认本地系统时间误差不超过 30 秒；\n2. 清除旧版根证书缓存并重新通过内功台下发最新 \`xinghe-corp-ca-2026.crt\`；\n3. 若仍报 \`ERR_CERT_DATE_INVALID\`，在内功台 IT 服务台一键提交工单并附上错误截图。\n`,
        },
        {
          path: 'scripts/check-cert-expiry.sh',
          msg: 'feat: add TLS certificate expiry checker script',
          content: `#!/usr/bin/env bash\n# 巡检企业内网关键网关 TLS 证书剩余有效期（小于 14 天告警）\nset -euo pipefail\nHOST="\${1:-vpn.xinghe.internal}"\necho "Checking TLS certificate expiry for \${HOST}:443..."\nopenssl s_client -servername "$HOST" -connect "\${HOST}:443" </dev/null 2>/dev/null | openssl x509 -noout -dates\n`,
        },
      ],
      issues: [
        {
          title: '【P1】华东研发部 macOS 端 VPN 证书过期告警与自动更新推送',
          body: '多名 macOS 同事反馈连接内网 VPN 提示证书过期，需本周内通过内功台推送新版 CA 证书并更新排障手册。',
          labels: ['P1-办公阻塞'],
          milestone: '2026 Q4 办公网稳定性专项',
          comments: [
            '【刘洋 · IT 主管】已更新 `runbooks/vpn-tls-expired.md`，今晚 22:00 窗口完成网关证书平滑轮换。',
          ],
        },
        {
          title: '【P2】办公区 5F 东侧惠普网络打印机假脱机队列卡死自动恢复脚本',
          body: '月底报销集中打印期间 5F 打印机易出现任务积压卡死，需增加定时探活与队列自愈。',
          labels: ['运维自动化'],
          milestone: '2026 Q4 办公网稳定性专项',
          comments: [],
        },
        {
          title: '【P2】新员工入职一条命令接入内功台（setup.sh）与企业 VPN 联动验证',
          body: '验证新入职前端工程师郑小雨 3 分钟内完成设备码绑定、模型网关与代码库只读权限自动开通。',
          labels: ['运维自动化'],
          milestone: '2026 Q4 办公网稳定性专项',
          comments: [],
        },
      ],
      prs: [],
    },
  ];

  // 清理旧的简陋演示仓库（如 nocodb-erp-bridge / finance-audit-scripts），确保组织首页全部是高质量真实项目
  for (const legacyRepo of ['nocodb-erp-bridge', 'finance-audit-scripts', 'erp-legacy-bridge', 'redmine-gateway-bridge']) {
    await giteaReq('DELETE', `/repos/${GITEA_OWNER}/${legacyRepo}`, undefined, { allowStatus: [404] });
  }

  for (const repo of repos) {
    const existing = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}`, undefined, { allowStatus: [404] });
    if (existing.status === 404) {
      await giteaReq('POST', '/user/repos', {
        name: repo.name,
        description: repo.description,
        private: false,
        auto_init: true,
        default_branch: 'main',
      });
      console.log(`[seed] 已创建 Gitea 仓库: ${GITEA_OWNER}/${repo.name}`);
    }

    // 写入真实代码与文档文件
    for (const f of repo.files) {
      await upsertFile(repo.name, f.path, f.content, f.msg, 'main');
    }

    // 创建彩色标签
    const existingLabels = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/labels`);
    const labelMap = new Map((existingLabels.json || []).map((l) => [l.name, l.id]));
    for (const lb of repo.labels || []) {
      if (!labelMap.has(lb.name)) {
        const c = await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/labels`, lb);
        if (c.json?.id) labelMap.set(lb.name, c.json.id);
      }
    }

    // 创建里程碑
    const existingMs = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/milestones?state=all`);
    const msMap = new Map((existingMs.json || []).map((m) => [m.title, m.id]));
    for (const ms of repo.milestones || []) {
      if (!msMap.has(ms.title)) {
        const c = await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/milestones`, ms);
        if (c.json?.id) msMap.set(ms.title, c.json.id);
      }
    }

    // 创建真实工单 + 标签 + 里程碑 + 讨论评论
    const existingIssues = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/issues?state=all&type=issues&limit=50`);
    const existingTitles = new Set((existingIssues.json || []).map((it) => it.title));
    for (const iss of repo.issues || []) {
      if (existingTitles.has(iss.title)) continue;
      const body = {
        title: iss.title,
        body: iss.body,
        labels: (iss.labels || []).map((n) => labelMap.get(n)).filter(Boolean),
      };
      if (iss.milestone && msMap.has(iss.milestone)) {
        body.milestone = msMap.get(iss.milestone);
      }
      const created = await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/issues`, body);
      const num = created.json?.number;
      if (num && iss.comments?.length) {
        for (const cmt of iss.comments) {
          await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/issues/${num}/comments`, { body: cmt });
        }
      }
    }

    // 创建真实代码分支 + Diff 提交 + Open Pull Requests
    const existingPRs = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/pulls?state=all&limit=50`);
    const prTitles = new Set((existingPRs.json || []).map((p) => p.title));
    for (const pr of repo.prs || []) {
      if (prTitles.has(pr.title)) continue;
      await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/branches`, {
        new_branch_name: pr.branch,
        old_branch_name: 'main',
      }, { allowStatus: [409] });
      for (const f of pr.files) {
        await upsertFile(repo.name, f.path, f.content, f.msg, pr.branch);
      }
      await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/pulls`, {
        title: pr.title,
        body: pr.body,
        head: pr.branch,
        base: 'main',
      }, { allowStatus: [409] });
    }

    console.log(`[seed] 已就绪 Gitea 项目 ${GITEA_OWNER}/${repo.name}（${repo.files.length} 个源码文件 · ${(repo.issues || []).length} 条工单 · ${(repo.prs || []).length} 个真实 PR）`);
  }
  return true;
}

const GITEA_OPENAPI = JSON.stringify({
  openapi: '3.0.3',
  info: {
    title: 'Gitea 1.22 研发代码、PR 与工单接口',
    version: '1.22.0',
    description: '官方原版开源 Gitea 1.22（零改源码），开放企业私有仓库检索、源码提交历史、待评审 PR 列表、研发缺陷工单查询与写前确认建单。',
  },
  paths: {
    '/repos/search': {
      get: {
        operationId: 'list_repos',
        summary: '查询企业内部 Gitea 代码仓库列表、待处理工单数与最近更新时间',
        parameters: [
          { name: 'q', in: 'query', required: false, description: '仓库名称关键词', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: '返回数量上限，默认 20', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '仓库列表' } },
      },
    },
    '/repos/{owner}/{repo}/pulls': {
      get: {
        operationId: 'list_pulls',
        summary: '查询指定 Gitea 仓库的待评审 Pull Request 列表与分支变更',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-procurement-service 或 finance-reconcile-jobs', schema: { type: 'string' } },
          { name: 'state', in: 'query', required: false, description: '状态：open / closed / all', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Pull Request 列表' } },
      },
    },
    '/repos/{owner}/{repo}/commits': {
      get: {
        operationId: 'list_commits',
        summary: '查询指定 Gitea 仓库最近代码提交记录（用于线上故障溯源与周报汇总）',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-procurement-service', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: '返回条数，默认 10', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '提交历史列表' } },
      },
    },
    '/repos/{owner}/{repo}/issues': {
      get: {
        operationId: 'list_issues',
        summary: '查询指定 Gitea 仓库的研发缺陷与需求工单列表',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-procurement-service / finance-reconcile-jobs / it-ops-runbooks', schema: { type: 'string' } },
          { name: 'state', in: 'query', required: false, description: '状态过滤：open / closed / all', schema: { type: 'string' } },
          { name: 'type', in: 'query', required: false, description: '类型：issues / pulls', schema: { type: 'string' } },
        ],
        responses: { '200': { description: '工单列表' } },
      },
      post: {
        operationId: 'create_issue',
        summary: '在指定 Gitea 仓库新建研发工单（写操作 · 强制开启写前人工确认）',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-procurement-service', schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string', description: '工单标题' },
                  body: { type: 'string', description: '工单详细描述' },
                },
              },
            },
          },
        },
        responses: { '201': { description: '工单已创建' } },
      },
    },
    '/repos/{owner}/{repo}/issues/{index}': {
      get: {
        operationId: 'get_issue',
        summary: '查看单条 Gitea 研发工单详情',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-procurement-service', schema: { type: 'string' } },
          { name: 'index', in: 'path', required: true, description: '工单编号，例如 1', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '工单详情' } },
      },
    },
  },
});

async function ensureConnection(client, { slug, category, secret, spec, enableTools = [], replaySamples = [] }) {
  for (const sample of replaySamples) {
    const rep = await client.req('POST', '/api/me/connections/replay', {
      spec,
      secret,
      sample,
      expect_status: 200,
    });
    if (!rep.json?.ok) {
      throw new Error(`连接 ${slug} 回放失败 (${sample.method} ${sample.path}): ${JSON.stringify(rep.json)}`);
    }
    console.log(`[seed] 回放验证通过: ${slug} ${sample.method} ${sample.path} -> HTTP ${rep.json.status}`);
  }

  const list = await client.req('GET', '/api/hub?kind=connection');
  let asset = (list.json?.assets || list.json?.items || []).find((a) => a.slug === slug);
  if (!asset) {
    const created = await client.req('POST', '/api/hub', {
      kind: 'connection',
      slug,
      category,
      delivery: 'auto',
      scope: { all: true },
      secret,
      spec,
    });
    asset = created.json?.asset;
    console.log(`[seed] 已创建并上架企业连接: ${slug} (id=${asset?.id}, tools=${created.json?.tools ?? '?'})`);
  } else {
    console.log(`[seed] 企业连接已存在: ${slug} (id=${asset.id})`);
    await client.req('POST', `/api/admin/connections/${asset.id}/sync`);
  }

  for (const toolName of enableTools) {
    await client.req('PATCH', `/api/admin/connections/${asset.id}/tools/${toolName}`, {
      enabled: true,
      roles: [],
    });
    console.log(`[seed] 已开启写工具（受写前确认保护）: ${slug}.${toolName}`);
  }
  return asset;
}

async function ensurePublishedApp(client, { slug, category, ownerDeptId, allDeptRules, spec }) {
  const list = await client.req('GET', '/api/hub?kind=app');
  let asset = (list.json?.assets || list.json?.items || []).find((a) => a.slug === slug);
  if (asset) {
    const verRes = await client.req('POST', `/api/hub/${asset.id}/versions`, { spec });
    const ver = verRes.json?.version;
    if (ver) {
      if (verRes.json?.status === 'draft') {
        await client.req('POST', `/api/hub/${asset.id}/submit`, { version: ver });
        await client.req('POST', `/api/org/app-reviews/${asset.id}`, {
          version: ver,
          approve: true,
          note: '体验站自动升级：更新桌面端多窗格实景工作台配置',
          department_rules: allDeptRules,
        });
      }
      console.log(`[seed] 已升级并发布工作台微应用: ${slug} (v${ver})`);
    } else {
      console.log(`[seed] 微应用已存在: ${slug} (id=${asset.id})`);
    }
    return asset;
  }
  const created = await client.req('POST', '/api/hub', {
    kind: 'app',
    slug,
    category,
    delivery: 'auto',
    owner_department_id: ownerDeptId,
    spec,
  });
  asset = created.json?.asset;
  await client.req('POST', `/api/hub/${asset.id}/submit`, { version: 1 });
  await client.req('POST', `/api/org/app-reviews/${asset.id}`, {
    version: 1,
    approve: true,
    note: '体验站自动发布：绑定官方原版开源系统工作台',
    department_rules: allDeptRules,
  });
  console.log(`[seed] 已创建并全员发布工作台微应用: ${slug} (/a/${slug})`);
  return asset;
}

async function demoteAppToOptional(client, slug) {
  const list = await client.req('GET', '/api/hub?kind=app');
  const asset = (list.json?.assets || list.json?.items || []).find((a) => a.slug === slug);
  if (!asset) return;
  if (asset.owner_department_id && asset.owner_department_id > 0) return;
  const res = await client.req('PATCH', `/api/hub/${asset.id}`, { delivery: 'optional' }, { allowStatus: [400, 403] });
  if (res.status === 200) {
    console.log(`[seed] 已将非主线应用调为应用商店自选（聚焦 6 大核心体验应用）: ${slug}`);
  }
}

async function main() {
  console.log(`[seed] 等待内功台服务就绪: ${NEIGONG_URL}`);
  await waitHTTP(`${NEIGONG_URL}/healthz`, 'dsh-neigong', 45);
  await waitHTTP(`${LLM_FETCH_URL}/healthz`, 'demo-llm', 30);

  const client = new NeigongClient(NEIGONG_URL);
  await client.req('POST', '/api/auth/login', {
    username: ADMIN_USER,
    password: ADMIN_PASSWORD,
  });
  console.log(`[seed] 已登录管理员账号: ${ADMIN_USER}`);

  // 1. 导入星河科技基础演示数据
  const demoRes = await client.req('POST', '/api/admin/demo');
  console.log(`[seed] 星河科技基础数据已就绪 (items=${(demoRes.json?.items || []).length})`);

  // 2. 给 admin 配置主岗部门与审核权
  const me = await client.req('GET', '/api/auth/me');
  const adminId = me.json?.id ?? me.json?.user?.id;
  const dir = await client.req('GET', '/api/org/directory');
  const depts = dir.json?.departments || [];
  if (adminId && depts.length > 0) {
    const itDept = depts.find((d) => String(d.name || '').includes('IT')) || depts[0];
    await client.req('PATCH', `/api/admin/users/${adminId}`, {
      department: itDept.name,
      display_name: '平台体验管理员',
    });
    await client.req('PUT', `/api/admin/org/users/${adminId}/appointments`, {
      appointments: [
        {
          department_id: itDept.id,
          is_primary: true,
          is_lead: true,
          can_review: true,
          title: '平台体验管理员',
        },
      ],
    });
    console.log(`[seed] 已绑定管理员部门与审核权: ${itDept.name} (user_id=${adminId}, dept_id=${itDept.id})`);
  }

  // 3. 并行初始化官方原版 NocoDB 与官方原版 Gitea 1.22！
  const [noco, giteaReady] = await Promise.all([seedNocoDB(), seedGitea()]);

  // 4. 真实接入开源系统 ①：官方原版 NocoDB
  if (noco) {
    const nocoOpenAPI = buildNocoDBOpenAPI(noco.tables);
    await ensureConnection(client, {
      slug: 'nocodb-erp',
      category: '真实开源系统',
      secret: noco.apiToken,
      spec: {
        title: 'NocoDB 企业业务台（采购库存与供应商多维库）',
        description: `官方原版开源 NocoDB 业务库（零改源码），内置《采购库存预警》《供应商比价单》《采购请购申请》三张实时业务表；API 密钥 xc-token 由内功台服务端加密托管，写请购单强制开启写前人工确认。免登实景业务库：${noco.sharePath}`,
        type: 'openapi',
        url: NOCODB_INTERNAL_URL,
        openapi: nocoOpenAPI,
        auth: {
          type: 'header',
          header: 'xc-token',
        },
        instructions: '这是官方原版开源 NocoDB 业务台，包含采购库存预警、供应商比价单与采购请购申请三张真实数据表。写入新请购单（create_purchase_request）前必须经员工确认；确认落库后可在 NocoDB 实景页刷新看到新增行。',
      },
      enableTools: ['create_purchase_request'],
      replaySamples: [
        { method: 'GET', path: `/api/v2/tables/${noco.tables.inventory}/records`, query: 'limit=10' },
        { method: 'GET', path: `/api/v2/tables/${noco.tables.quotes}/records`, query: 'limit=10' },
      ],
    });
  }

  // 5. 真实接入开源系统 ②：官方原版 Gitea 1.22
  if (giteaReady) {
    await ensureConnection(client, {
      slug: 'gitea-rd',
      category: '真实开源系统',
      secret: `token ${GITEA_TOKEN}`,
      spec: {
        title: 'Gitea 1.22（企业私有代码、PR 与研发工单）',
        description: '官方原版开源 Gitea 1.22（零改源码），含 3 个真实业务代码库（Go 采购风控 / Python 财务对账 / IT 值班手册）、带真实代码 Diff 的待评审 PR 与 13 条带讨论评论的故障/需求工单。内功台托管 PAT + 写前人工确认。',
        type: 'openapi',
        url: `${GITEA_INTERNAL_URL}/api/v1`,
        openapi: GITEA_OPENAPI,
        auth: {
          type: 'header',
          header: 'Authorization',
        },
        instructions: '这是官方原版 Gitea 1.22 企业研发代码与工单系统（组织 xinghe-dev，含 erp-procurement-service / finance-reconcile-jobs / it-ops-runbooks）。排查故障时可先查 PR、提交记录与工单；新建工单（create_issue）前请先让用户确认。',
      },
      enableTools: ['create_issue'],
      replaySamples: [
        { method: 'GET', path: `/repos/${GITEA_OWNER}/erp-procurement-service/issues`, query: 'type=issues' },
        { method: 'GET', path: `/repos/${GITEA_OWNER}/erp-procurement-service/pulls`, query: 'state=open' },
      ],
    });
  }

  // 6. 配置纯内网零成本演示模型 + 默认模型 + 启用 ⌘J 管理助手
  const provs = await client.req('GET', '/api/admin/providers');
  const demoProvName = '体验站内置演示模型（零外部费用）';
  const existingProv = (provs.json?.providers || []).find((p) => p.name === demoProvName);
  if (!existingProv) {
    await client.req('POST', '/api/admin/providers', {
      name: demoProvName,
      vendor: 'custom',
      base_url: `${LLM_INTERNAL_URL}/v1`,
      api_key: 'demo-local-zero-cost-key',
      priority: 10,
      enabled: true,
      models: ['neigong-demo-assistant'],
    });
    console.log(`[seed] 已配置零成本演示模型供应商: ${demoProvName}`);
  }
  await client.req('PUT', '/api/admin/models/default', { model: 'neigong-demo-assistant' });
  await client.req('PUT', '/api/admin/assistant/config', {
    enabled: true,
    engine: 'builtin',
    model: 'neigong-demo-assistant',
  });

  // 6.1 配置模型单价与各账号月度费用上限（CNY 分），支持在管理后台直观看见每个账号的费用预算与消耗
  const inputPriceFen = Number(process.env.DEMO_MODEL_INPUT_FEN_PER_M || 200);
  const outputPriceFen = Number(process.env.DEMO_MODEL_OUTPUT_FEN_PER_M || 800);
  const userCostLimitFen = Number(process.env.DEMO_USER_COST_LIMIT_FEN || 200);
  const adminCostLimitFen = Number(process.env.DEMO_ADMIN_COST_LIMIT_FEN || 5000);
  const userTokenLimit = Number(process.env.DEMO_USER_TOKEN_LIMIT || 500000);
  const allModels = await client.req('GET', '/api/admin/models');
  for (const m of allModels.json?.models || []) {
    if (m.name === 'neigong-demo-assistant') {
      await client.req('PATCH', `/api/admin/models/${m.id}`, {
        input_price_fen_per_m: inputPriceFen,
        output_price_fen_per_m: outputPriceFen,
      });
    }
  }
  const allUsers = await client.req('GET', '/api/admin/users');
  let quotaCount = 0;
  for (const u of allUsers.json?.users || []) {
    const isAdminAcc = u.username === ADMIN_USER;
    await client.req('PATCH', `/api/admin/users/${u.id}/quota`, {
      monthly_token_limit: isAdminAcc ? userTokenLimit * 20 : userTokenLimit,
      monthly_cost_limit_fen: isAdminAcc ? adminCostLimitFen : userCostLimitFen,
    });
    quotaCount++;
  }
  console.log(`[seed] 已设置模型单价(输入 ¥${(inputPriceFen / 100).toFixed(2)}/M, 输出 ¥${(outputPriceFen / 100).toFixed(2)}/M)及 ${quotaCount} 个账号的月度费用上限`);
  console.log('[seed] 已设置默认模型并开启 ⌘J AI 管理助手');

  // 7. 发布两个绑定官方原版开源系统的网页工作台微应用
  if (depts.length > 0) {
    const itDept = depts.find((d) => String(d.name || '').includes('IT')) || depts[0];
    const topDepts = depts.filter((d) => !d.parent_id);
    const allDeptRules = (topDepts.length > 0 ? topDepts : depts).map((d) => ({
      department_id: d.id,
      include_descendants: true,
    }));

    // 聚焦 6 大核心精品 Demo 应用：把新人入职 / 团建报名保留在应用商店供自选启用，让员工工作台首屏清爽直击企业痛点
    await demoteAppToOptional(client, 'onboarding-buddy');
    await demoteAppToOptional(client, 'team-outing');

    if (noco) {
      await ensurePublishedApp(client, {
        slug: 'nocodb-erp-workbench',
        category: '真实开源系统',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: '采购风控与补货决策台',
          description: '直连官方原版开源 NocoDB 企业业务台：实时监控库存缺口、识别 +8.4% 供应商溢价红标、写前人工确认落库请购单，右侧内嵌原库即刻验真。',
          highlights: [
            '零改 NocoDB 源码，API 密钥 xc-token 由内功台服务端加密托管',
            '库存对比柱状图 + 行内一键查比价/起草请购 + AI 决策看板联动',
            '右侧内嵌「NocoDB 实时原库」浏览器窗格，写请购单批准后刷新即见真数据',
          ],
          icon: '📊',
          persona: '你是星河科技供应链采购与风控决策助理，直连官方原版 NocoDB 企业业务台。先查库存预警与三家供应商比价单，标出超过 +5% 红线的溢价风险（如宏达工控贸易 +8.4%），再按优选供应商发起补货请购单（create_purchase_request，受写前人工确认保护），并把结论表格写入右侧「AI 决策看板」。',
          starters: [
            '盘点 NocoDB 紧急缺货物料，给出补货优先级与优选供应商建议',
            '对比 MTR-SV400 三家供应商报价，哪家触发了 +5% 溢价红标？',
            '按优选供应商帮我起草一条 20 台 MTR-SV400 的 NocoDB 采购请购单',
          ],
          connections: ['nocodb-erp'],
          launch: 'resume',
          web: true,
          tables: [
            {
              name: 'procurement_notes',
              title: '采购跟进备忘',
              visibility: 'own',
              fields: [
                { name: 'sku', title: '物料编码', kind: 'select', required: true, options: ['MTR-SV400', 'PLC-FX5U', 'INV-FR820', 'SCR-BS2005', 'SNS-OM24V'] },
                { name: 'supplier', title: '跟进供应商', kind: 'text', required: true },
                { name: 'action', title: '待跟进事项', kind: 'text', required: true },
                { name: 'status', title: '状态', kind: 'select', options: ['待跟进', '核价中', '已完成'] },
              ],
            },
          ],
          workbench: {
            panes: [
              {
                id: 'overview',
                type: 'panel',
                title: '风控决策台',
                widgets: [
                  {
                    type: 'metric',
                    title: '监控物料条目',
                    source: { connection: 'nocodb-erp', tool: 'list_inventory', args: { limit: 25 } },
                    field: 'pageInfo.totalRows',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'metric',
                    title: '供应商报价记录',
                    source: { connection: 'nocodb-erp', tool: 'list_supplier_quotes', args: { limit: 25 } },
                    field: 'pageInfo.totalRows',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'metric',
                    title: '在途请购单数',
                    source: { connection: 'nocodb-erp', tool: 'list_purchase_requests', args: { limit: 25 } },
                    field: 'pageInfo.totalRows',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'chart',
                    title: '各物料当前库存 vs 安全库存线（NocoDB）',
                    chart: 'bar',
                    source: { connection: 'nocodb-erp', tool: 'list_inventory', args: { limit: 25 } },
                    rows: 'list',
                    x: 'sku',
                    y: [
                      { field: 'stock', title: '当前库存', format: 'number' },
                      { field: 'safety_min', title: '安全库存线', format: 'number' },
                    ],
                    width: 'wide',
                  },
                  {
                    type: 'actions',
                    title: '一键风控巡检',
                    width: 'third',
                    actions: [
                      { label: '盘点缺货优先级', prompt: '盘点 NocoDB 里所有低于安全库存线的物料，按紧急程度排序并给出建议补货数量。' },
                      { label: '核查 +5% 溢价红标', prompt: '核查 NocoDB 供应商比价单，标出超过 +5% 采购红线的溢价报价和优选供应商。' },
                      { label: '起草 MTR-SV400 请购', prompt: '按优选供应商华东精工机电帮我起草一条 20 台 MTR-SV400 的 NocoDB 采购请购单。' },
                      { label: '复盘在途请购单', prompt: '列出 NocoDB 里所有在途采购请购申请单，核对金额与供应商是否合理。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '采购库存预警表（NocoDB 实时数据）',
                    home: true,
                    source: { connection: 'nocodb-erp', tool: 'list_inventory', args: { limit: 25 } },
                    rows: 'list',
                    width: 'full',
                    columns: [
                      { field: 'sku', title: '物料编码' },
                      { field: 'item_name', title: '物料名称' },
                      { field: 'stock', title: '当前库存', format: 'number' },
                      { field: 'safety_min', title: '安全线', format: 'number' },
                      { field: 'avg_price_cny', title: '历史均价', format: 'money' },
                      { field: 'status', title: '预警状态', format: 'status' },
                    ],
                    detail: [
                      { field: 'spec', title: '型号规格' },
                      { field: 'warehouse', title: '所属仓库' },
                      { field: 'avg_price_cny', title: '近 6 月历史均价', format: 'money' },
                    ],
                    row_actions: [
                      { label: '三家比价', prompt: '查询 NocoDB 中 {{row.sku}}（{{row.item_name}}）的全部供应商报价，对比历史均价 ¥{{row.avg_price_cny}} 并识别溢价风险。' },
                      { label: '起草补货请购', prompt: '物料：{{row.sku}}（{{row.item_name}}），当前库存 {{row.stock}} / 安全线 {{row.safety_min}}。请按优选供应商帮我起草 20 台补货请购单写入 NocoDB。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '供应商报价与溢价红标（NocoDB）',
                    source: { connection: 'nocodb-erp', tool: 'list_supplier_quotes', args: { limit: 25 } },
                    rows: 'list',
                    width: 'half',
                    columns: [
                      { field: 'supplier', title: '供应商' },
                      { field: 'sku', title: 'SKU' },
                      { field: 'quote_cny', title: '报价', format: 'money' },
                      { field: 'diff_label', title: '偏差' },
                      { field: 'flag', title: '风控结论', format: 'status' },
                    ],
                    detail: [
                      { field: 'item_name', title: '物料名称' },
                      { field: 'hist_avg_cny', title: '历史均价', format: 'money' },
                      { field: 'lead_days', title: '交期（天）', format: 'number' },
                      { field: 'rating', title: '供应商评级' },
                    ],
                    row_actions: [
                      { label: '复核风险', prompt: '复核供应商「{{row.supplier}}」对 {{row.sku}} 报价 ¥{{row.quote_cny}}（偏差 {{row.diff_label}}，{{row.flag}}）的合规风险并给出处理建议。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '采购请购申请单（NocoDB）',
                    source: { connection: 'nocodb-erp', tool: 'list_purchase_requests', args: { limit: 25 } },
                    rows: 'list',
                    width: 'half',
                    columns: [
                      { field: 'pr_no', title: '请购单号' },
                      { field: 'item_name', title: '物料' },
                      { field: 'qty', title: '数量', format: 'number' },
                      { field: 'total_cny', title: '金额', format: 'money' },
                      { field: 'status', title: '审批状态', format: 'status' },
                    ],
                    detail: [
                      { field: 'sku', title: '物料编码' },
                      { field: 'supplier', title: '供应商' },
                      { field: 'department', title: '申请部门' },
                      { field: 'applicant', title: '申请人' },
                    ],
                    row_actions: [
                      { label: '核验合规', prompt: '核验 NocoDB 请购单 {{row.pr_no}}（{{row.sku}} × {{row.qty}}，供应商 {{row.supplier}}，金额 ¥{{row.total_cny}}）是否符合采购比价红线。' },
                    ],
                  },
                  {
                    type: 'form',
                    title: '发起补货请购单（写前人工确认）',
                    width: 'half',
                    fields: [
                      { name: 'sku', label: '补货物料', kind: 'select', required: true, options: ['MTR-SV400', 'PLC-FX5U', 'INV-FR820', 'SCR-BS2005', 'SNS-OM24V'] },
                      { name: 'qty', label: '请购数量', kind: 'number', required: true },
                      { name: 'supplier', label: '拟选供应商', kind: 'select', required: true, options: ['华东精工机电（优选）', '沪苏自动化配件', '昆山精密传动'] },
                      { name: 'department', label: '申请部门', kind: 'select', required: true, options: ['供应链采购部', '研发部', '制造工程部'] },
                    ],
                    submit: {
                      label: '提交请购单（需审批确认）',
                      prompt: '发起 NocoDB 采购请购单：物料：{{form.sku}}，数量：{{form.qty}} 台，供应商：{{form.supplier}}，部门：{{form.department}}。请核价并写入 NocoDB《采购请购申请》表。',
                    },
                  },
                  {
                    type: 'board',
                    title: 'AI 采购风控决策看板',
                    width: 'half',
                  },
                ],
              },
              {
                id: 'nocodb-live',
                type: 'web',
                title: 'NocoDB 实时原库',
                url: `${DEMO_PUBLIC_URL}${noco.sharePath}`,
              },
              {
                id: 'notes',
                type: 'panel',
                title: '我的跟进备忘',
                widgets: [
                  {
                    type: 'form',
                    title: '登记采购跟进事项',
                    width: 'third',
                    submit: { label: '直接保存', table: 'procurement_notes' },
                  },
                  {
                    type: 'table',
                    title: '我的采购跟进备忘（应用自有表 CRUD）',
                    source: { table: 'procurement_notes' },
                    rows: 'items',
                    width: 'wide',
                    columns: [
                      { field: 'sku', title: '物料' },
                      { field: 'supplier', title: '供应商' },
                      { field: 'action', title: '跟进事项' },
                      { field: 'status', title: '状态', format: 'status' },
                    ],
                    row_actions: [
                      { label: '已完成', table: 'procurement_notes', set: { status: '已完成' } },
                      { label: '删除', table: 'procurement_notes', delete: true },
                    ],
                    empty: { text: '暂无采购跟进备忘。左侧表单可直接入库，无需消耗模型额度。' },
                  },
                ],
              },
            ],
          },
        },
      });
    }

    if (giteaReady) {
      await ensurePublishedApp(client, {
        slug: 'gitea-ops',
        category: '真实开源系统',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: '研发值班与变更排障台',
          description: '直连官方原版 Gitea 1.22 并跨系统联动 NocoDB：零 PAT 落地评审 PR、跨系统排查 P0 溢价红线故障、AI 自动勾选 SOP 清单、写前确认建研发工单。',
          highlights: [
            '零改 Gitea 1.22 源码，服务端加密托管 PAT，员工电脑零密钥落地',
            'Gitea PR/故障单 ↔ NocoDB 报价数据跨系统联查 + 4 步值班 SOP 自动打勾',
            '右侧内嵌「Gitea 源码与 PR」浏览器窗格，直看真实代码 Diff 与新建 Issue',
          ],
          icon: '🦊',
          persona: '你是星河科技研发效能与值班排障助理，同时连接 Gitea 1.22（erp-procurement-service / finance-reconcile-jobs / it-ops-runbooks）与 NocoDB 业务库。排查 P0 线上故障时，联查 Gitea 待评审 PR、故障工单与 NocoDB 报价数据，实时更新「AI 排障看板」并勾选「P0 采购风控值班排查 SOP」清单；新建 Gitea 工单（create_issue）受写前人工确认保护。',
          starters: [
            '跨系统排查 P0 故障 #1（宏达工控 +8.4% 溢价未拦截），核对 Gitea 修复 PR 与 NocoDB 报价',
            '汇总 erp-procurement-service 当前待评审 PR 的代码变更要点',
            '在 erp-procurement-service 提一条上线前回归验证工单',
          ],
          connections: noco ? ['gitea-rd', 'nocodb-erp'] : ['gitea-rd'],
          launch: 'resume',
          web: true,
          tables: [
            {
              name: 'oncall_log',
              title: '值班交接日志',
              visibility: 'own',
              fields: [
                { name: 'repo', title: '关联仓库', kind: 'select', required: true, options: ['erp-procurement-service', 'finance-reconcile-jobs', 'it-ops-runbooks'] },
                { name: 'issue', title: '工单/PR 编号', kind: 'text', required: true },
                { name: 'summary', title: '处理进展与交接说明', kind: 'text', required: true },
                { name: 'status', title: '状态', kind: 'select', options: ['排查中', '待验证', '已闭环'] },
              ],
            },
          ],
          workbench: {
            panes: [
              {
                id: 'issues',
                type: 'panel',
                title: '值班排障台',
                widgets: [
                  {
                    type: 'actions',
                    title: '一键研发值班排障',
                    width: 'full',
                    actions: [
                      { label: '跨系统排查 P0 溢价漏洞', prompt: '跨系统排查 P0 故障 #1（宏达工控 +8.4% 溢价未拦截）：联查 Gitea 待评审 PR、故障单与 NocoDB 供应商报价，更新看板并勾选 SOP。' },
                      { label: '评审待合入 PR 变更', prompt: '查看 erp-procurement-service 当前全部待评审 PR 和最近代码提交，输出代码评审意见。' },
                      { label: '盘点全部研发仓库', prompt: '汇总星河科技 Gitea 全部研发代码库的开放工单与待评审 PR 态势。' },
                      { label: '登记上线前回归工单', prompt: '在 erp-procurement-service 提一条上线前回归验证研发工单，覆盖 +5% 溢价红线与宏达工控 +8.4% 用例。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '待评审 PR（含代码 Diff · Gitea）',
                    home: true,
                    source: { connection: 'gitea-rd', tool: 'list_pulls', args: { owner: GITEA_OWNER, repo: 'erp-procurement-service', state: 'open' } },
                    width: 'half',
                    columns: [
                      { field: 'number', title: '#', format: 'number' },
                      { field: 'title', title: 'PR 标题' },
                      { field: 'head.ref', title: '分支' },
                      { field: 'state', title: '状态', format: 'status' },
                    ],
                    detail: [
                      { field: 'body', title: '变更说明' },
                      { field: 'base.ref', title: '目标分支' },
                    ],
                    row_actions: [
                      { label: '评审 PR', prompt: '评审 Gitea PR #{{row.number}}「{{row.title}}」（分支 {{row.head.ref}}），结合最近提交记录评估合入风险。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '线上故障与需求工单（Gitea）',
                    home: true,
                    source: { connection: 'gitea-rd', tool: 'list_issues', args: { owner: GITEA_OWNER, repo: 'erp-procurement-service', state: 'open', type: 'issues' } },
                    width: 'half',
                    columns: [
                      { field: 'number', title: '#', format: 'number' },
                      { field: 'title', title: '工单标题' },
                      { field: 'comments', title: '评论', format: 'number' },
                      { field: 'state', title: '状态', format: 'status' },
                    ],
                    detail: [
                      { field: 'body', title: '故障详情' },
                      { field: 'created_at', title: '创建时间', format: 'date' },
                    ],
                    row_actions: [
                      { label: '跨系统排障', prompt: '跨系统排障 Gitea 工单 #{{row.number}}「{{row.title}}」：联查相关修复 PR 与 NocoDB 业务表数据，给出根因和处置建议。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '企业内部研发代码库（Gitea）',
                    source: { connection: 'gitea-rd', tool: 'list_repos', args: { limit: 20 } },
                    rows: 'data',
                    width: 'half',
                    columns: [
                      { field: 'full_name', title: '仓库' },
                      { field: 'open_issues_count', title: '工单', format: 'number' },
                      { field: 'open_pr_counter', title: '待评审 PR', format: 'number' },
                    ],
                    detail: [
                      { field: 'description', title: '业务定位' },
                    ],
                    row_actions: [
                      { label: '查仓库进展', prompt: '汇总 Gitea 仓库 {{row.full_name}} 的活跃工单与近期代码提交进展。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '最近代码提交记录（Gitea）',
                    source: { connection: 'gitea-rd', tool: 'list_commits', args: { owner: GITEA_OWNER, repo: 'erp-procurement-service', limit: 6 } },
                    width: 'half',
                    columns: [
                      { field: 'commit.message', title: '提交说明' },
                      { field: 'commit.author.name', title: '提交人' },
                    ],
                  },
                  {
                    type: 'checklist',
                    title: 'P0 采购风控值班排查 SOP',
                    width: 'half',
                    items: [
                      { id: 'check-issue', text: '1. 调取 Gitea 故障单 #1 核实溢价未拦截现象' },
                      { id: 'check-pr', text: '2. 审查 fix/quote-guard-threshold 修复 PR 与边界单测' },
                      { id: 'verify-nocodb', text: '3. 跨系统核对 NocoDB 宏达工控 +8.4% 红标报价记录' },
                      { id: 'file-regression', text: '4. 经人工确认在 Gitea 登记上线前回归验证工单' },
                    ],
                  },
                  {
                    type: 'board',
                    title: 'AI 排障与代码评审看板',
                    width: 'half',
                  },
                  {
                    type: 'form',
                    title: '新建 Gitea 研发工单（写前人工确认）',
                    width: 'full',
                    fields: [
                      { name: 'repo', label: '目标仓库', kind: 'select', required: true, options: ['erp-procurement-service', 'finance-reconcile-jobs', 'it-ops-runbooks'] },
                      { name: 'title', label: '工单标题', kind: 'text', required: true },
                      { name: 'detail', label: '详细说明', kind: 'text', required: true },
                    ],
                    submit: {
                      label: '提交至 Gitea（需审批确认）',
                      prompt: '在 Gitea 仓库 {{form.repo}} 新建研发工单，标题：{{form.title}}，说明：{{form.detail}}。',
                    },
                  },
                ],
              },
              {
                id: 'gitea-live',
                type: 'web',
                title: 'Gitea 源码与 PR',
                url: `${DEMO_PUBLIC_URL}/demo-gitea/${GITEA_OWNER}/erp-procurement-service`,
              },
              {
                id: 'handover',
                type: 'panel',
                title: '值班交接日志',
                widgets: [
                  {
                    type: 'form',
                    title: '记录值班交接',
                    width: 'third',
                    submit: { label: '保存日志', table: 'oncall_log' },
                  },
                  {
                    type: 'table',
                    title: '值班交接记录（应用自有表 CRUD）',
                    source: { table: 'oncall_log' },
                    rows: 'items',
                    width: 'wide',
                    columns: [
                      { field: 'repo', title: '仓库' },
                      { field: 'issue', title: '单号' },
                      { field: 'summary', title: '进展说明' },
                      { field: 'status', title: '状态', format: 'status' },
                    ],
                    row_actions: [
                      { label: '已闭环', table: 'oncall_log', set: { status: '已闭环' } },
                      { label: '删除', table: 'oncall_log', delete: true },
                    ],
                    empty: { text: '暂无交接记录。在左侧填写本次值班处置结论并直接入库。' },
                  },
                ],
              },
            ],
          },
        },
      });
    }

    if (noco && giteaReady) {
      await ensurePublishedApp(client, {
        slug: 'exec-governance-hub',
        category: '经营治理',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: '经营风控与合规驾驶舱',
          description: '一屏打通 NocoDB 采购、Gitea 研发、差旅财务、IT 服务台与 CRM 5 套企业系统，供管理层一键生成跨部门早会简报与联合风控复盘。',
          highlights: [
            '同时连接 5 套企业系统，单次提问并发跨库取数，彻底告别多系统切屏',
            '差旅异常单与高风险续约客户实时指标直钉工作台首页',
            '一键生成今日早会经营简报并自动写入右侧「AI 经营早会看板」',
          ],
          icon: '💼',
          persona: '你是星河科技高管经营分析与合规治理助理，同时连接 NocoDB 采购库、Gitea 研发库、差旅系统、IT 服务台与 CRM。回答经营态势时并发拉取多系统实时数据，按「供应链风险 / 研发 P0 阻塞 / 财务合规 / 客户续约」四栏提炼高管早会简报，并同步写入右侧「AI 经营早会看板」。',
          starters: [
            '生成今日早会一页经营简报（并发汇总采购、研发、财务与 CRM 风险）',
            '联合复盘供应链 +8.4% 溢价预警与研发 P0 故障修复进度',
            '排查本月差旅异常报销单与 60 天内高风险续约客户',
          ],
          connections: ['nocodb-erp', 'gitea-rd', 'demo-travel', 'demo-itsm', 'demo-crm'],
          launch: 'resume',
          web: true,
          workbench: {
            panes: [
              {
                id: 'cockpit',
                type: 'panel',
                title: '经营风控总览',
                widgets: [
                  {
                    type: 'metric',
                    title: '本月差旅已报（元）',
                    source: { connection: 'demo-travel', tool: 'get_summary' },
                    field: 'total',
                    format: 'money',
                    width: 'quarter',
                  },
                  {
                    type: 'metric',
                    title: '差旅异常待查',
                    home: true,
                    source: { connection: 'demo-travel', tool: 'get_summary' },
                    field: 'flagged',
                    format: 'number',
                    width: 'quarter',
                  },
                  {
                    type: 'metric',
                    title: 'IT 未解决工单',
                    source: { connection: 'demo-itsm', tool: 'get_summary' },
                    field: 'open',
                    format: 'number',
                    width: 'quarter',
                  },
                  {
                    type: 'metric',
                    title: '高风险续约客户',
                    home: true,
                    source: { connection: 'demo-crm', tool: 'get_summary' },
                    field: 'high_risk',
                    format: 'number',
                    width: 'quarter',
                  },
                  {
                    type: 'actions',
                    title: '跨 5 系统一键经营巡检',
                    width: 'full',
                    actions: [
                      { label: '生成今日早会一页简报', prompt: '生成今日早会一页经营简报：并发拉取 NocoDB 采购缺口、Gitea 研发 P0 故障、本月差旅异常与 CRM 60 天高风险续约客户，汇总到 AI 经营早会看板。' },
                      { label: '采购溢价 + 研发 P0 联合复盘', prompt: '联合复盘宏达工控 +8.4% 采购溢价红标事件与 Gitea P0 故障 #1 的代码修复 PR 进展。' },
                      { label: '财务差旅超标审计', prompt: '审计本月差旅报销单异常情况（超标、连号/重复发票）与剩余预算消耗。' },
                      { label: '60 天大客户续约攻坚', prompt: '列出 60 天内到期的高风险续约客户，按年合同额排序并给出管理层介入策略。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: 'NocoDB 在途采购请购单',
                    source: { connection: 'nocodb-erp', tool: 'list_purchase_requests', args: { limit: 25 } },
                    rows: 'list',
                    width: 'half',
                    columns: [
                      { field: 'pr_no', title: '单号' },
                      { field: 'item_name', title: '物料' },
                      { field: 'total_cny', title: '金额', format: 'money' },
                      { field: 'status', title: '状态', format: 'status' },
                    ],
                    row_actions: [
                      { label: '合规复核', prompt: '结合 NocoDB 供应商比价与 Gitea 风控进展，复核请购单 {{row.pr_no}}（{{row.item_name}}，¥{{row.total_cny}}）。' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '60 天内高风险续约客户（CRM）',
                    source: { connection: 'demo-crm', tool: 'list_renewals', args: { days: 60 } },
                    rows: 'items',
                    width: 'half',
                    columns: [
                      { field: 'name', title: '客户' },
                      { field: 'arr', title: '年合同额', format: 'money' },
                      { field: 'risk', title: '风险', format: 'status' },
                    ],
                    row_actions: [
                      { label: '续约方案', prompt: '针对高风险客户「{{row.name}}」（年合同额 ¥{{row.arr}}）给出管理层保续约行动方案。' },
                    ],
                  },
                  {
                    type: 'chart',
                    title: '近 6 个月企业差旅支出趋势',
                    chart: 'bar',
                    source: { connection: 'demo-travel', tool: 'monthly' },
                    rows: 'items',
                    x: 'month',
                    y: [{ field: 'amount', title: '报销金额', format: 'money' }],
                    width: 'half',
                  },
                  {
                    type: 'board',
                    title: 'AI 经营早会看板',
                    width: 'half',
                  },
                ],
              },
            ],
          },
        },
      });
    }

    if (noco) {
      const warm = await client.req('POST', '/api/me/apps/nocodb-erp-workbench/source', {
        pane: 'overview',
        widget: 0,
      });
      console.log(`[seed] NocoDB 工作台连通预热成功: totalRows=${warm.json?.value?.pageInfo?.totalRows}`);
    }
  }

  console.log('[seed] ✅ 全部初始化与双现代开源系统（NocoDB + Gitea 1.22）对接完成！');
}

main().catch((err) => {
  console.error('[seed] ❌ 失败:', err.message);
  process.exit(1);
});
