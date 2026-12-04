#!/usr/bin/env node
// 零外部依赖：初始化「内功台（DSH Neigong）」双现代开源企业系统体验站
// 1. 导入星河科技基础组织（6 部门、10 名员工、30 天统计）
// 2. 初始化并真实对接官方原版 NocoDB（采购库存预警 / 供应商比价单 / 采购请购申请三张企业业务表 + 公开免登 Shared Base）
// 3. 初始化并真实对接官方原版 Gitea 1.22（托管 PAT + 写前人工确认）
// 4. 配置纯内网零成本演示模型并启用 ⌘J 管理助手
// 5. 发布两个绑定真实开源系统的网页工作台微应用（/a/nocodb-erp-workbench 与 /a/gitea-ops）

import fs from 'node:fs';

const NEIGONG_URL = (process.env.NEIGONG_URL || 'http://127.0.0.1:18091').replace(/\/+$/, '');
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

  // 5. 开启整个业务库的免登公开浏览链接（Shared Base，访客点击直达三张真实表格！）
  let shareUuid = '';
  const sh = await nocoReq('POST', `/api/v2/meta/bases/${base.id}/shared`, { roles: 'viewer' }, th, { allowStatus: [400, 409] });
  if (sh.status === 200 && sh.json?.uuid) {
    shareUuid = sh.json.uuid;
  } else {
    const shGet = await nocoReq('GET', `/api/v2/meta/bases/${base.id}/shared`, undefined, th, { allowStatus: [404] });
    shareUuid = shGet.json?.uuid || '';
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

  const repos = [
    {
      name: 'nocodb-erp-bridge',
      description: '星河科技 NocoDB 业务库对接规范、采购风控与内功台 OpenAPI 治理配置',
      readme: `# 星河科技 NocoDB 业务库接入与治理仓库\n\n本仓库运行在**官方原版 Gitea 1.22** 中，并与**官方原版 NocoDB**（\`/demo-nocodb/\`）一同由 **内功台（DSH Neigong）** 统一纳管：\n\n- 读接口（查库存预警、查供应商比价、查研发工单）开放给授权员工\n- 写接口（\`create_purchase_request\` / \`create_issue\`）强制开启 **服务端写前人工确认**\n- NocoDB \`xc-token\` 与 Gitea PAT 全部加密托管在内功台服务端，终端零密钥落地\n`,
      issues: [
        {
          title: '【P1】松下伺服电机 MTR-SV400 库存跌破安全线，联动 NocoDB 请购单补货',
          body: 'NocoDB《采购库存预警》显示华东一号仓 MTR-SV400 仅余 6 台（安全线 25 台）。请对比《供应商比价单》，优先向华东精工机电（¥1,760/台，-3.3%）提交补货申请。',
        },
        {
          title: '【P1】宏达工控贸易报价溢价 +8.4% 触发红标风控，需核查供应商准入评级',
          body: 'NocoDB《供应商比价单》记录宏达工控对 MTR-SV400 报价 ¥1,973/台，高于历史均价 ¥1,820 达 +8.4%，触发红标预警。',
        },
        {
          title: '【P2】验证 NocoDB 写入请购单经内功台写前确认落库与全链路审计',
          body: '确保所有写操作必须经人工确认后写入 NocoDB 业务表，且完整记录操作人、参数与响应状态。',
        },
      ],
    },
    {
      name: 'finance-audit-scripts',
      description: '财务月度差旅异常对账、连号发票核验与自动化风控脚本',
      readme: `# 财务月度自动化对账脚本\n\n星河科技财务部与 IT 部共建的对账脚本仓库：\n\n- 核验一线/二线城市差旅住宿超标单据\n- 识别跨单重复发票与缺失电子凭证\n- 所有写库操作统一收口至内功台受控通道与写前人工确认\n`,
      issues: [
        {
          title: '【P1】Q4 华东区差旅住宿超标与重复发票核验规则升级',
          body: '同步最新《差旅费管理办法》：一线城市普通员工住宿上限 600 元/晚，超标单据自动打标并推送财务复核。',
        },
        {
          title: '【P2】清理脚本明文密钥，统一接入内功台写前确认网关',
          body: '禁止本地脚本持有生产数据库或业务台管理员密钥，全部切换为内功台加密凭据托管 + 审计流水。',
        },
      ],
    },
  ];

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
      const readmeInfo = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/contents/README.md`, undefined, { allowStatus: [404] });
      const contentB64 = Buffer.from(repo.readme, 'utf8').toString('base64');
      if (readmeInfo.status === 200 && readmeInfo.json?.sha) {
        await giteaReq('PUT', `/repos/${GITEA_OWNER}/${repo.name}/contents/README.md`, {
          message: 'docs: initialize demo repository README',
          content: contentB64,
          sha: readmeInfo.json.sha,
        });
      } else {
        await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/contents/README.md`, {
          message: 'docs: add README.md',
          content: contentB64,
        });
      }
      console.log(`[seed] 已创建 Gitea 仓库: ${GITEA_OWNER}/${repo.name}`);
    }

    const existingIssues = await giteaReq('GET', `/repos/${GITEA_OWNER}/${repo.name}/issues?state=all&limit=50`);
    const titles = new Set((existingIssues.json || []).map((it) => it.title));
    for (const iss of repo.issues) {
      if (!titles.has(iss.title)) {
        await giteaReq('POST', `/repos/${GITEA_OWNER}/${repo.name}/issues`, {
          title: iss.title,
          body: iss.body,
        });
      }
    }
    console.log(`[seed] 已就绪 Gitea 工单: ${GITEA_OWNER}/${repo.name} (${repo.issues.length} 条)`);
  }
  return true;
}

const GITEA_OPENAPI = JSON.stringify({
  openapi: '3.0.3',
  info: {
    title: 'Gitea 1.22 研发代码与工单接口',
    version: '1.22.0',
    description: '官方原版开源 Gitea 1.22 实例（零源码修改），通过内功台托管 PAT 接入仓库检索、工单查询与写前确认建单。',
  },
  paths: {
    '/repos/search': {
      get: {
        operationId: 'list_repos',
        summary: '查询企业内部 Gitea 代码仓库列表与待处理工单数',
        parameters: [
          { name: 'q', in: 'query', required: false, description: '仓库名称关键词', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: '返回数量上限，默认 20', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '仓库列表' } },
      },
    },
    '/repos/{owner}/{repo}/issues': {
      get: {
        operationId: 'list_issues',
        summary: '查询指定 Gitea 仓库的研发工单 / Issue 列表',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 nocodb-erp-bridge 或 finance-audit-scripts', schema: { type: 'string' } },
          { name: 'state', in: 'query', required: false, description: '状态过滤：open / closed / all', schema: { type: 'string' } },
        ],
        responses: { '200': { description: '工单列表' } },
      },
      post: {
        operationId: 'create_issue',
        summary: '在指定 Gitea 仓库新建研发工单（写操作 · 建议开启写前人工确认）',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 nocodb-erp-bridge', schema: { type: 'string' } },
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
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 nocodb-erp-bridge', schema: { type: 'string' } },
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
    console.log(`[seed] 微应用已存在: ${slug} (id=${asset.id})`);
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
        title: 'Gitea 1.22（官方原版研发代码与工单系统）',
        description: '官方原版开源 Gitea 1.22 实例（零改源码），通过内功台托管 PAT 接入仓库检索、工单查询与写前确认建单。打开 /demo-gitea/ 可直接浏览真实仓库、代码提交与工单。',
        type: 'openapi',
        url: `${GITEA_INTERNAL_URL}/api/v1`,
        openapi: GITEA_OPENAPI,
        auth: {
          type: 'header',
          header: 'Authorization',
        },
        instructions: '这是官方原版 Gitea 1.22，默认组织为 xinghe-dev（包含 nocodb-erp-bridge 与 finance-audit-scripts）。新建工单（create_issue）前请先让用户确认标题与正文。',
      },
      enableTools: ['create_issue'],
      replaySamples: [
        { method: 'GET', path: `/repos/${GITEA_OWNER}/nocodb-erp-bridge/issues` },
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
  console.log('[seed] 已设置默认模型并开启 ⌘J AI 管理助手');

  // 7. 发布两个绑定官方原版开源系统的网页工作台微应用
  if (depts.length > 0) {
    const itDept = depts.find((d) => String(d.name || '').includes('IT')) || depts[0];
    const topDepts = depts.filter((d) => !d.parent_id);
    const allDeptRules = (topDepts.length > 0 ? topDepts : depts).map((d) => ({
      department_id: d.id,
      include_descendants: true,
    }));

    if (noco) {
      await ensurePublishedApp(client, {
        slug: 'nocodb-erp-workbench',
        category: '真实开源系统',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: 'NocoDB 采购与供应商实景工作台',
          description: '直连官方原版开源 NocoDB 企业业务台（零改源码），实时拉取《采购库存预警》《供应商比价单》《采购请购申请》三张业务表；写请购单强制经服务端写前人工确认。',
          highlights: [
            '零改 NocoDB 源码，API 密钥 xc-token 由内功台加密托管',
            '实时聚合低库存物料、+8.4% 供应商溢价红标与在途请购单',
            '点击 /demo-nocodb/ 免登直达官方原版 NocoDB 多维表格界面对照验真',
          ],
          icon: '📊',
          persona: '你是星河科技供应链采购与风控助理，直连官方原版 NocoDB 企业业务台。先查库存预警与供应商比价单，标出溢价红标；写新请购单（create_purchase_request）前必须列出物料、数量、推荐供应商与金额由员工确认。',
          starters: [
            '查一下 NocoDB 里哪些物料低于安全库存，给出补货优先级',
            '对比 MTR-SV400 三家供应商报价，哪家触发了溢价红标？',
            '按优选供应商帮我起草一条 20 台 MTR-SV400 的 NocoDB 采购请购单',
          ],
          connections: ['nocodb-erp'],
          launch: 'resume',
          web: true,
          workbench: {
            panes: [
              {
                id: 'overview',
                type: 'panel',
                title: 'NocoDB 采购实景',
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
                    title: '供应商报价条数',
                    source: { connection: 'nocodb-erp', tool: 'list_supplier_quotes', args: { limit: 25 } },
                    field: 'pageInfo.totalRows',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'metric',
                    title: '采购请购申请单',
                    source: { connection: 'nocodb-erp', tool: 'list_purchase_requests', args: { limit: 25 } },
                    field: 'pageInfo.totalRows',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'markdown',
                    title: '官方原版 NocoDB 对照验真',
                    width: 'full',
                    text: `下方所有业务记录均实时拉取自本机独立运行的 **官方原版 NocoDB**（开源多维业务库，未修改任何源码，\`xc-token\` 密钥由内功台加密托管）。\n\n- 点击免登直达 NocoDB 真实多维表格界面（支持筛选、分组、排序、卡片视图）：[\`打开官方 NocoDB 业务库\`](${noco.sharePath})`,
                  },
                  {
                    type: 'table',
                    title: '采购库存预警表（NocoDB 实时数据）',
                    source: { connection: 'nocodb-erp', tool: 'list_inventory', args: { limit: 25 } },
                    rows: 'list',
                    width: 'full',
                    columns: [
                      { field: 'sku', title: '物料编码' },
                      { field: 'item_name', title: '物料名称' },
                      { field: 'stock', title: '当前库存', format: 'number' },
                      { field: 'safety_min', title: '安全库存线', format: 'number' },
                      { field: 'avg_price_cny', title: '历史均价', format: 'money' },
                      { field: 'warehouse', title: '仓库' },
                      { field: 'status', title: '预警状态', format: 'status' },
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
          title: 'Gitea 1.22 研发工单与仓库巡检台',
          description: '直连官方原版开源 Gitea 1.22 实例，实时拉取星河科技代码仓库与未关闭研发工单；建单写操作强制经过写前人工确认。',
          highlights: [
            '零改 Gitea 1.22 源码，内功台服务端托管 PAT 凭据安全转发',
            '实时聚合研发代码仓库与 P1/P2 工单状态',
            '打开 /demo-gitea/ 可直接对照真实的 Git 仓库、提交与 Issue 页面',
          ],
          icon: '🦊',
          persona: '你是星河科技研发效能助理，直连企业内部 Gitea 1.22 实例。回答前先查询实时仓库与工单；新建工单（create_issue）前必须先列出仓库、标题、描述并等用户确认。',
          starters: [
            '列出 Gitea 里所有仓库和未关闭工单数',
            '查看 nocodb-erp-bridge 仓库的 P1 阻塞工单',
            '在 nocodb-erp-bridge 提一条采购风控联调工单',
          ],
          connections: ['gitea-rd'],
          launch: 'resume',
          web: true,
          workbench: {
            panes: [
              {
                id: 'issues',
                type: 'panel',
                title: 'Gitea 1.22 研发实景',
                widgets: [
                  {
                    type: 'markdown',
                    title: '真实开源系统直连说明',
                    width: 'full',
                    text: '下方数据均实时拉取自本机独立运行的 **官方原版 Gitea 1.22** 开源实例（未改任何 Gitea 源码，PAT 密钥由内功台加密托管）。\n\n点击打开真实 Gitea 网页：[`打开 /demo-gitea/`](/demo-gitea/)，对照查看 `xinghe-dev/nocodb-erp-bridge` 与 `xinghe-dev/finance-audit-scripts` 仓库与工单。',
                  },
                  {
                    type: 'table',
                    title: '企业内部代码仓库（Gitea）',
                    source: { connection: 'gitea-rd', tool: 'list_repos', args: { limit: 20 } },
                    rows: 'data',
                    width: 'full',
                    columns: [
                      { field: 'full_name', title: '仓库' },
                      { field: 'description', title: '说明' },
                      { field: 'open_issues_count', title: '待处理工单', format: 'number' },
                      { field: 'default_branch', title: '默认分支' },
                    ],
                  },
                  {
                    type: 'table',
                    title: 'nocodb-erp-bridge 未关闭工单',
                    source: { connection: 'gitea-rd', tool: 'list_issues', args: { owner: GITEA_OWNER, repo: 'nocodb-erp-bridge', state: 'open' } },
                    width: 'half',
                    columns: [
                      { field: 'number', title: '#', format: 'number' },
                      { field: 'title', title: '工单标题' },
                      { field: 'state', title: '状态', format: 'status' },
                    ],
                  },
                  {
                    type: 'table',
                    title: 'finance-audit-scripts 未关闭工单',
                    source: { connection: 'gitea-rd', tool: 'list_issues', args: { owner: GITEA_OWNER, repo: 'finance-audit-scripts', state: 'open' } },
                    width: 'half',
                    columns: [
                      { field: 'number', title: '#', format: 'number' },
                      { field: 'title', title: '工单标题' },
                      { field: 'state', title: '状态', format: 'status' },
                    ],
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
