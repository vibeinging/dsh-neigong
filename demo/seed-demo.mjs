#!/usr/bin/env node
// 零外部依赖：初始化「内功台（DSH Neigong）」公开体验站
// 1. 导入星河科技基础组织与示例数据
// 2. 初始化真实 Gitea 1.22 仓库与工单（若配置了 GITEA_URL + GITEA_TOKEN）
// 3. 真实对接两套独立老系统：星河 ERP V4.2（国密 SM3 动态签名）+ Gitea 1.22（托管 PAT）
// 4. 配置零成本内置演示模型并启用 ⌘J 管理助手
// 5. 发布两个绑定真实老系统的网页工作台微应用（/a/erp-procurement 与 /a/gitea-ops）

const NEIGONG_URL = (process.env.NEIGONG_URL || 'http://127.0.0.1:18091').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-demo-2026';

const ERP_FETCH_URL = (process.env.ERP_FETCH_URL || process.env.ERP_URL || 'http://neigong-demo-erp:9001').replace(/\/+$/, '');
const ERP_INTERNAL_URL = (process.env.ERP_INTERNAL_URL || 'http://neigong-demo-erp:9001').replace(/\/+$/, '');
const ERP_APP_ID = process.env.ERP_APP_ID || 'neigong-erp-v42';
const ERP_SM3_SECRET = process.env.ERP_SM3_SECRET || 'xinghe-erp-v42-sm3-demo-secret-2026';

const GITEA_FETCH_URL = (process.env.GITEA_FETCH_URL || process.env.GITEA_URL || '').replace(/\/+$/, '');
const GITEA_INTERNAL_URL = (process.env.GITEA_INTERNAL_URL || 'http://neigong-demo-gitea:3000').replace(/\/+$/, '');
const GITEA_TOKEN = (process.env.GITEA_TOKEN || '').trim();
const GITEA_OWNER = process.env.GITEA_OWNER || 'xinghe-dev';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHTTP(url, label, timeoutSec = 45) {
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
    console.log('[seed] 跳过 Gitea 初始化（未提供 GITEA_URL / GITEA_TOKEN）');
    return false;
  }
  console.log(`[seed] 等待 Gitea 就绪: ${GITEA_FETCH_URL}`);
  await waitHTTP(`${GITEA_FETCH_URL}/api/v1/version`, 'Gitea', 45);

  const repos = [
    {
      name: 'erp-legacy-bridge',
      description: '星河 ERP V4.2 老系统国密 SM3 网关对接与采购风控脚本',
      readme: `# 星河 ERP V4.2 网关对接仓库\n\n本仓库托管在真实运行的 **Gitea 1.22** 实例中，并通过 **内功台（DSH Neigong）** OpenAPI 网关统一治理：\n\n- 读接口（查仓库、查工单、看详情）开放给研发部与管理员\n- 写接口（\`create_issue\` 新建工单）由平台强制开启 **写前人工确认**\n- PAT 凭据全部由内功台服务端加密托管，员工终端与大模型侧零接触明文密钥\n`,
      issues: [
        {
          title: '【P1】松下伺服电机 MTR-SV400 库存跌破安全线（余 6 台 / 安全线 25 台）',
          body: '华东一号仓最新盘点显示 MTR-SV400 当前库存仅剩 6 台，低于安全库存 25 台。\n\n请通过内功台查询星河 ERP V4.2 三家供应商报价，优先向 **华东精工机电（¥1,760/台，低于均价 3.3%）** 发起补货请购。',
        },
        {
          title: '【P1】宏达工控贸易报价溢价 +8.4% 触发采购红标预警',
          body: '宏达工控贸易对 MTR-SV400 报价 ¥1,973/台，高于近 6 个月历史均价（¥1,820）达 **+8.4%**，已触发风控红标。\n\n需在发起请购前核查供应商准入评级并留存比价审计记录。',
        },
        {
          title: '【P2】ERP V4.2 国密 SM3 签名切流至内功台托管凭据验证',
          body: '已完成 \`X-Auth-Code\` SM3 签名模板配置，所有研发与采购侧调用均经内功台自动附加 \`X-Uid\` / \`X-Dept\` 并写入老系统实时审计流水。',
        },
      ],
    },
    {
      name: 'finance-audit-scripts',
      description: '财务月度差旅异常对账、连号发票核验与自动化风控脚本',
      readme: `# 财务月度自动化对账脚本\n\n星河科技财务部与 IT 部共建的对账脚本仓库：\n\n- 核验一线/二线城市差旅住宿超标单据\n- 识别跨单重复发票与缺失电子凭证\n- 所有写库操作必须走内功台受控连接与写前人工确认\n`,
      issues: [
        {
          title: '【P1】Q4 华东区差旅住宿超标与重复发票核验规则升级',
          body: '同步最新《差旅费管理办法》：一线城市普通员工住宿上限 600 元/晚，超标单据自动打标并推送财务复核。',
        },
        {
          title: '【P2】接入内功台写前人工确认，禁用脚本直连生产财务库',
          body: '禁止本地脚本持有生产数据库或 ERP 写密钥，统一改为通过内功台受控 MCP 通道发起并留痕。',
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
      // Update README.md cleanly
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
    description: '真实独立运行的开源 Gitea 1.22 实例（零改动），通过内功台托管 PAT 接入读/写工单能力，写操作强制写前人工确认。',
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
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-legacy-bridge 或 finance-audit-scripts', schema: { type: 'string' } },
          { name: 'state', in: 'query', required: false, description: '状态过滤：open / closed / all', schema: { type: 'string' } },
        ],
        responses: { '200': { description: '工单列表' } },
      },
      post: {
        operationId: 'create_issue',
        summary: '在指定 Gitea 仓库新建研发工单（写操作 · 建议开启写前人工确认）',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-legacy-bridge', schema: { type: 'string' } },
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
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 erp-legacy-bridge', schema: { type: 'string' } },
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
  let asset = (list.json?.items || []).find((a) => a.slug === slug);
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
  let asset = (list.json?.items || []).find((a) => a.slug === slug);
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
    note: '体验站自动发布：绑定真实运行老系统工作台',
    department_rules: allDeptRules,
  });
  console.log(`[seed] 已创建并全员发布工作台微应用: ${slug} (/a/${slug})`);
  return asset;
}

async function main() {
  console.log(`[seed] 等待内功台服务就绪: ${NEIGONG_URL}`);
  await waitHTTP(`${NEIGONG_URL}/healthz`, 'dsh-neigong', 45);
  await waitHTTP(`${ERP_FETCH_URL}/healthz`, '星河 ERP V4.2', 45);

  const client = new NeigongClient(NEIGONG_URL);
  await client.req('POST', '/api/auth/login', {
    username: ADMIN_USER,
    password: ADMIN_PASSWORD,
  });
  console.log(`[seed] 已登录管理员账号: ${ADMIN_USER}`);

  // 1. 导入星河科技基础演示数据（组织、10 名员工、30 天统计、内置样板）
  const demoRes = await client.req('POST', '/api/admin/demo');
  console.log(`[seed] 星河科技基础数据已就绪 (items=${(demoRes.json?.items || []).length})`);

  // 2. 给 admin 配置部门（供国密 SM3 x-dept 隔离属性）与主岗审核权（供创建并上架工作台微应用）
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

  // 3. 初始化 Gitea 1.22 仓库与工单
  const giteaReady = await seedGitea();

  // 4. 真实接入老系统 ①：星河 ERP V4.2（国密 SM3 动态签名）
  const erpSpecRes = await fetch(`${ERP_FETCH_URL}/openapi.yaml`);
  if (!erpSpecRes.ok) throw new Error(`拉取 ERP OpenAPI 失败: HTTP ${erpSpecRes.status}`);
  const erpOpenAPI = await erpSpecRes.text();

  await ensureConnection(client, {
    slug: 'xinghe-erp-v42',
    category: '真实老系统',
    secret: ERP_SM3_SECRET,
    spec: {
      title: '星河 ERP V4.2（真实采购库存老系统）',
      description: '独立运行的传统采购与库存老系统（零改源码），5 读 1 写接口全部强制校验国密 SM3 动态签名（X-Auth-Code），密钥由内功台服务端托管。打开 /legacy-erp/ 可实时对照验签流水与落库请购单。',
      type: 'openapi',
      url: ERP_INTERNAL_URL,
      openapi: erpOpenAPI,
      auth: {
        type: 'signature',
        sign: {
          sign_header: 'x-auth-code',
          digest: 'sm3',
          headers: {
            'x-app-id': ERP_APP_ID,
            'x-nonce': '{{nonce32}}',
            'x-timestamp': '{{ts_ms}}',
            'x-uid': '{{user.username}}',
            'x-dept': '{{user.department}}',
          },
          signature: 'rawBody={{sm3hex(body)}}&secretKey={{secret}}&x-app-id={{x-app-id}}&x-nonce={{x-nonce}}&x-timestamp={{x-timestamp}}&x-uid={{x-uid}}',
        },
      },
      instructions: '这是真实独立运行的星河 ERP V4.2 老系统，所有调用由内功台服务端自动计算国密 SM3 签名。起草请购单（pr_draft）属于写操作，必须先向用户确认物料、数量、供应商后再执行；执行后可打开 /legacy-erp/ 刷新验真。',
    },
    enableTools: ['pr_draft'],
    replaySamples: [
      { method: 'GET', path: '/erp/low-stock' },
      { method: 'GET', path: '/erp/suppliers' },
    ],
  });

  // 5. 真实接入老系统 ②：Gitea 1.22（开源研发代码与工单系统）
  if (giteaReady) {
    await ensureConnection(client, {
      slug: 'gitea-rd',
      category: '真实老系统',
      secret: `token ${GITEA_TOKEN}`,
      spec: {
        title: 'Gitea 1.22（真实开源代码与工单系统）',
        description: '真实部署的官方开源 Gitea 1.22 实例（零改源码），通过内功台托管 PAT 接入仓库检索、工单查询与写前确认建单。打开 /demo-gitea/ 可直接浏览真实仓库与工单。',
        type: 'openapi',
        url: `${GITEA_INTERNAL_URL}/api/v1`,
        openapi: GITEA_OPENAPI,
        auth: {
          type: 'header',
          header: 'Authorization',
        },
        instructions: '这是真实运行的开源 Gitea 1.22 实例，默认仓库组织为 xinghe-dev（包含 erp-legacy-bridge 与 finance-audit-scripts）。新建工单（create_issue）前请先让用户确认标题与正文。',
      },
      enableTools: ['create_issue'],
      replaySamples: [
        { method: 'GET', path: `/repos/${GITEA_OWNER}/erp-legacy-bridge/issues` },
      ],
    });
  }

  // 6. 配置零成本内置演示模型 + 默认模型 + 启用 ⌘J 管理助手
  const provs = await client.req('GET', '/api/admin/providers');
  const demoProvName = '体验站内置演示模型（零外部费用）';
  const existingProv = (provs.json?.providers || []).find((p) => p.name === demoProvName);
  if (!existingProv) {
    await client.req('POST', '/api/admin/providers', {
      name: demoProvName,
      vendor: 'custom',
      base_url: `${ERP_INTERNAL_URL}/demo-llm/v1`,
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

  // 7. 发布绑定真实老系统的网页工作台微应用
  if (depts.length > 0) {
    const itDept = depts.find((d) => String(d.name || '').includes('IT')) || depts[0];
    const topDepts = depts.filter((d) => !d.parent_id);
    const allDeptRules = (topDepts.length > 0 ? topDepts : depts).map((d) => ({
      department_id: d.id,
      include_descendants: true,
    }));

    await ensurePublishedApp(client, {
      slug: 'erp-procurement',
      category: '真实老系统',
      ownerDeptId: itDept.id,
      allDeptRules,
      spec: {
        title: 'ERP 采购比价与请购台',
        description: '直连真实运行的「星河 ERP V4.2」老系统（国密 SM3 动态签名），实时展示低库存预警、供应商溢价红标与在途请购单。每次刷新都会在老系统侧留下真实 SM3 验签流水。',
        highlights: [
          '实时调用星河 ERP V4.2（国密 SM3 服务端签名，零明文密钥暴露）',
          '自动识别低于安全线物料与 +8.4% 溢价供应商红标',
          '在 /legacy-erp/ 老系统网页可实时对照本次调用的 SM3 验签审计记录',
        ],
        icon: '🏭',
        persona: '你是星河科技供应链采购风控助理，直连真实运行的星河 ERP V4.2 老系统。查库存与比价先调用低库存、历史均价与供应商报价接口，指出溢价红标；起草请购单（pr_draft）前必须列出物料、数量、推荐供应商与金额由员工确认。',
        starters: [
          '查一下哪些物料低于安全库存，给出补货优先级',
          '对比 MTR-SV400 三家供应商报价，哪家触发溢价红标？',
          '帮我按优选供应商起草一份 20 台 MTR-SV400 的采购请购单',
        ],
        connections: ['xinghe-erp-v42'],
        launch: 'resume',
        web: true,
        workbench: {
          panes: [
            {
              id: 'overview',
              type: 'panel',
              title: '采购风控实景',
              widgets: [
                { type: 'metric', title: '低库存预警（项）', source: { connection: 'xinghe-erp-v42', tool: 'low_stock' }, field: 'count', format: 'number', width: 'quarter' },
                { type: 'metric', title: '在途采购单', source: { connection: 'xinghe-erp-v42', tool: 'po_in_transit' }, field: 'total_in_transit', format: 'number', width: 'quarter' },
                { type: 'metric', title: '月度采购额（元）', source: { connection: 'xinghe-erp-v42', tool: 'po_in_transit' }, field: 'monthly_spend_cny', format: 'compact', width: 'quarter' },
                { type: 'metric', title: '优选比价可省（元）', source: { connection: 'xinghe-erp-v42', tool: 'suppliers' }, field: 'potential_savings_cny', format: 'money', width: 'quarter' },
                {
                  type: 'chart',
                  title: 'MTR-SV400 近 6 个月采购均价趋势（¥/台）',
                  chart: 'line',
                  source: { connection: 'xinghe-erp-v42', tool: 'price_history' },
                  rows: 'history',
                  x: 'month',
                  y: [{ field: 'avg_price_cny', title: '均价', format: 'money' }],
                  width: 'wide',
                },
                {
                  type: 'markdown',
                  title: '对照验真指南',
                  width: 'third',
                  text: '本工作台所有数字均由内功台通过 **国密 SM3 动态签名** 实时请求独立老系统 **星河 ERP V4.2**。\n\n打开老系统实景页 [`/legacy-erp/`](/legacy-erp/) 刷新，即可立即看到你刚才触发的真实 **SM3 验签记录**。',
                },
                {
                  type: 'table',
                  title: '低于安全库存物料清单（GET /erp/low-stock）',
                  source: { connection: 'xinghe-erp-v42', tool: 'low_stock' },
                  rows: 'items',
                  width: 'full',
                  columns: [
                    { field: 'sku', title: '物料编码' },
                    { field: 'name', title: '物料名称' },
                    { field: 'stock', title: '当前库存', format: 'number' },
                    { field: 'safety_min', title: '安全线', format: 'number' },
                    { field: 'avg_price_cny', title: '历史均价', format: 'money' },
                    { field: 'warehouse', title: '仓库' },
                  ],
                },
                {
                  type: 'table',
                  title: '三家供应商报价对比与溢价预警（GET /erp/suppliers）',
                  source: { connection: 'xinghe-erp-v42', tool: 'suppliers' },
                  rows: 'quotes',
                  width: 'half',
                  columns: [
                    { field: 'supplier', title: '供应商' },
                    { field: 'quote_cny', title: '报价', format: 'money' },
                    { field: 'lead_days', title: '交期(天)', format: 'number' },
                    { field: 'flag', title: '风控评估' },
                  ],
                },
                {
                  type: 'table',
                  title: 'ERP 当前请购单（GET /erp/pr-status）',
                  source: { connection: 'xinghe-erp-v42', tool: 'pr_status' },
                  rows: 'requests',
                  width: 'half',
                  columns: [
                    { field: 'pr_no', title: '请购单号' },
                    { field: 'item_name', title: '物料' },
                    { field: 'qty', title: '数量', format: 'number' },
                    { field: 'total_cny', title: '总额', format: 'money' },
                    { field: 'status', title: '状态', format: 'status' },
                  ],
                },
              ],
            },
          ],
        },
      },
    });

    if (giteaReady) {
      await ensurePublishedApp(client, {
        slug: 'gitea-ops',
        category: '真实老系统',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: 'Gitea 研发工单与仓库巡检台',
          description: '直连真实部署的开源 Gitea 1.22 实例，实时拉取星河科技代码仓库与未关闭研发工单；建单写操作强制经过写前人工确认。',
          highlights: [
            '零改 Gitea 源码，内功台服务端托管 PAT 凭据安全转发',
            '实时聚合研发代码仓库与 P1/P2 工单状态',
            '打开 /demo-gitea/ 可直接对照真实的 Git 仓库与 Issue 页面',
          ],
          icon: '🦊',
          persona: '你是星河科技研发效能助理，直连企业内部 Gitea 1.22 实例。回答前先查询实时仓库与工单；新建工单（create_issue）前必须先列出仓库、标题、描述并等用户确认。',
          starters: [
            '列出 Gitea 里所有仓库和未关闭工单数',
            '查看 erp-legacy-bridge 仓库的 P1 阻塞工单',
            '在 erp-legacy-bridge 提一条 SM3 验签回归测试工单',
          ],
          connections: ['gitea-rd'],
          launch: 'resume',
          web: true,
          workbench: {
            panes: [
              {
                id: 'issues',
                type: 'panel',
                title: '研发工单实景',
                widgets: [
                  {
                    type: 'markdown',
                    title: '真实开源系统直连说明',
                    width: 'full',
                    text: '下方数据均实时拉取自本机独立运行的 **Gitea 1.22** 开源实例（未改任何 Gitea 源码，PAT 密钥由内功台加密托管）。\n\n点击打开真实 Gitea 网页：[`/demo-gitea/`](/demo-gitea/)，对照查看 `xinghe-dev/erp-legacy-bridge` 与 `xinghe-dev/finance-audit-scripts` 仓库与工单。',
                  },
                  {
                    type: 'table',
                    title: '企业内部代码仓库（Gitea GET /api/v1/repos/search）',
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
                    title: 'erp-legacy-bridge 未关闭工单（Gitea Issues）',
                    source: { connection: 'gitea-rd', tool: 'list_issues', args: { owner: GITEA_OWNER, repo: 'erp-legacy-bridge', state: 'open' } },
                    width: 'half',
                    columns: [
                      { field: 'number', title: '#', format: 'number' },
                      { field: 'title', title: '工单标题' },
                      { field: 'state', title: '状态', format: 'status' },
                    ],
                  },
                  {
                    type: 'table',
                    title: 'finance-audit-scripts 未关闭工单（Gitea Issues）',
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

    // 8. 预热一次真实工作台查询（确保 ERP 审计表里已有实时 SM3 流水）
    const warm = await client.req('POST', '/api/me/apps/erp-procurement/source', {
      pane: 'overview',
      widget: 0,
    });
    console.log(`[seed] 工作台真实调用预热完成: erp-procurement -> ${JSON.stringify(warm.json?.value || warm.json).slice(0, 120)}`);
  }

  console.log('[seed] ✅ 全部初始化与真实老系统对接完成！');
}

main().catch((err) => {
  console.error('[seed] ❌ 失败:', err.message);
  process.exit(1);
});
