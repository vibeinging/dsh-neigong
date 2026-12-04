#!/usr/bin/env node
// 零外部依赖：初始化「内功台（DSH Neigong）」双真实开源老系统体验站
// 1. 导入星河科技基础组织（6 部门、10 名员工、30 天统计）
// 2. 真实对接开源老系统 ①：官方原版 Redmine 6（L3 员工身份映射 + X-Redmine-Switch-User 私有项目保权隔离）
// 3. 真实对接开源老系统 ②：官方原版 Gitea 1.22（托管 PAT + 写前人工确认）
// 4. 配置纯内网零成本演示模型并启用 ⌘J 管理助手
// 5. 发布两个绑定真实开源老系统的网页工作台微应用（/a/redmine-pm 与 /a/gitea-ops）

const NEIGONG_URL = (process.env.NEIGONG_URL || 'http://127.0.0.1:18091').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-demo-2026';

const LLM_INTERNAL_URL = (process.env.LLM_INTERNAL_URL || 'http://neigong-demo-llm:9001').replace(/\/+$/, '');
const LLM_FETCH_URL = (process.env.LLM_FETCH_URL || LLM_INTERNAL_URL).replace(/\/+$/, '');

const REDMINE_FETCH_URL = (process.env.REDMINE_FETCH_URL || '').replace(/\/+$/, '');
const REDMINE_INTERNAL_URL = (process.env.REDMINE_INTERNAL_URL || 'http://neigong-demo-redmine:3000/demo-redmine').replace(/\/+$/, '');
const REDMINE_API_KEY = (process.env.REDMINE_API_KEY || '').trim();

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
      if (r.ok || r.status === 401) return;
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
    console.log('[seed] 跳过 Gitea 初始化（未提供 GITEA_FETCH_URL / GITEA_TOKEN）');
    return false;
  }
  console.log(`[seed] 等待 Gitea 就绪: ${GITEA_FETCH_URL}`);
  await waitHTTP(`${GITEA_FETCH_URL}/api/v1/version`, 'Gitea', 45);

  const repos = [
    {
      name: 'redmine-gateway-bridge',
      description: '星河科技 Redmine 6 零改源码接入配置、身份映射与采购风控脚本',
      readme: `# 星河科技 Redmine 6 接入与研发治理仓库\n\n本仓库运行在**官方原版 Gitea 1.22** 中，并与**官方原版 Redmine 6**（\`/demo-redmine/\`）一同通过 **内功台（DSH Neigong）** 统一治理：\n\n- 读接口（查仓库、查工单、看详情）开放给研发部与管理员\n- 写接口（\`create_issue\` 新建工单）强制开启 **写前人工确认**\n- PAT 凭据全部由内功台服务端加密托管，员工终端与大模型零接触明文密钥\n`,
      issues: [
        {
          title: '【P1】松下伺服电机 MTR-SV400 库存跌破安全线，联动 Redmine 采购工单补货',
          body: '华东一号仓 MTR-SV400 当前余 6 台（安全线 25 台）。请对照 Redmine 6 供应链项目工单，向华东精工机电（¥1,760/台，低于均价 3.3%）推进补货审批。',
        },
        {
          title: '【P1】宏达工控贸易报价溢价 +8.4% 触发红标风控，需同步研发与采购审计',
          body: '宏达工控报价 ¥1,973/台，高于近 6 个月均价 ¥1,820 达 +8.4%，已在 Redmine 6 立项复核供应商评级。',
        },
        {
          title: '【P2】Redmine 6 X-Redmine-Switch-User L3 身份切人与私有项目隔离回归验证',
          body: '确认财务部陈一（chen.yi）与 IT 部刘洋（liu.yang）在同一工作台 /a/redmine-pm 下严格隔离机密财务项目。',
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
          body: '同步最新《差旅费管理办法》：一线城市普通员工住宿上限 600 元/晚，超标单据自动推送 Redmine 财务机密审计项目复核。',
        },
        {
          title: '【P2】清理脚本明文密钥，统一接入内功台写前确认网关',
          body: '禁止本地脚本持有生产数据库或 Redmine 管理员密钥，全部切换为内功台加密凭据托管 + 审计流水。',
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

const REDMINE_OPENAPI = JSON.stringify({
  openapi: '3.0.3',
  info: {
    title: 'Redmine 6 企业项目与工单接口',
    version: '6.0.0',
    description: '官方原版 Redmine 6（零源码修改），通过内功台 L3 员工身份映射 + X-Redmine-Switch-User 代理切人，完整继承私有项目与只读角色权限。',
  },
  paths: {
    '/projects.json': {
      get: {
        operationId: 'list_projects',
        summary: '列出当前员工在 Redmine 6 中有权限访问的项目（私有财务项目自动按人隔离）',
        parameters: [
          { name: 'limit', in: 'query', required: false, description: '返回数量上限', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '项目列表' } },
      },
    },
    '/issues.json': {
      get: {
        operationId: 'list_issues',
        summary: '列出当前员工有权限查看的 Redmine 6 工单（自动过滤无权限的私有项目与私密工单）',
        parameters: [
          { name: 'project_id', in: 'query', required: false, description: '按项目标识过滤，例如 xinghe-procurement / xinghe-finance / xinghe-it-ops', schema: { type: 'string' } },
          { name: 'status_id', in: 'query', required: false, description: '状态过滤：open / closed / *', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: '返回条数，默认 25', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '工单列表' } },
      },
      post: {
        operationId: 'create_issue',
        summary: '以当前员工本人身份在 Redmine 6 新建工单（写操作 · 强制写前人工确认，只读角色将被 Redmine 原生拒绝）',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['issue'],
                properties: {
                  issue: {
                    type: 'object',
                    required: ['project_id', 'subject'],
                    properties: {
                      project_id: { type: 'string', description: '项目标识，例如 xinghe-procurement 或 xinghe-it-ops' },
                      subject: { type: 'string', description: '工单标题' },
                      description: { type: 'string', description: '工单说明' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: { '201': { description: '工单已创建' } },
      },
    },
    '/issues/{id}.json': {
      get: {
        operationId: 'get_issue',
        summary: '按工单编号查看单条 Redmine 6 工单详情（越权查私有工单将被 Redmine 原生 403 拦截）',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Redmine 工单编号', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '工单详情' } },
      },
    },
    '/time_entries.json': {
      get: {
        operationId: 'list_time_entries',
        summary: '查看当前员工可见项目的工时填报记录',
        parameters: [
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
        ],
        responses: { '200': { description: '工时记录列表' } },
      },
    },
  },
});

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
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 redmine-gateway-bridge 或 finance-audit-scripts', schema: { type: 'string' } },
          { name: 'state', in: 'query', required: false, description: '状态过滤：open / closed / all', schema: { type: 'string' } },
        ],
        responses: { '200': { description: '工单列表' } },
      },
      post: {
        operationId: 'create_issue',
        summary: '在指定 Gitea 仓库新建研发工单（写操作 · 建议开启写前人工确认）',
        parameters: [
          { name: 'owner', in: 'path', required: true, description: '仓库所属组织或用户，例如 xinghe-dev', schema: { type: 'string' } },
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 redmine-gateway-bridge', schema: { type: 'string' } },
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
          { name: 'repo', in: 'path', required: true, description: '仓库名，例如 redmine-gateway-bridge', schema: { type: 'string' } },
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

  // 1. 导入星河科技基础演示数据（组织、10 名员工、30 天统计、内置样板）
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

  // 3. 真实接入开源老系统 ①：官方原版 Redmine 6（L3 员工身份映射 + X-Redmine-Switch-User）
  let redmineReady = false;
  if (REDMINE_FETCH_URL && REDMINE_API_KEY) {
    console.log(`[seed] 等待 Redmine 6 就绪: ${REDMINE_FETCH_URL}`);
    await waitHTTP(`${REDMINE_FETCH_URL}/projects.json`, 'Redmine 6', 60);

    const redmineConn = await ensureConnection(client, {
      slug: 'redmine-pm',
      category: '真实开源老系统',
      secret: REDMINE_API_KEY,
      spec: {
        title: 'Redmine 6（真实企业项目与工单老系统）',
        description: '官方原版开源 Redmine 6（零改源码），含项目管理、工单、甘特图、日历与 Wiki。内功台网关开启 L3 员工身份映射 + X-Redmine-Switch-User 代理切人：财务部陈一可见机密财务审计项目，IT 部刘洋与销售部周航自动隔离。打开 /demo-redmine/ 可直接浏览真实界面。',
        type: 'openapi',
        url: REDMINE_INTERNAL_URL,
        openapi: REDMINE_OPENAPI,
        auth: {
          type: 'header',
          header: 'X-Redmine-API-Key',
        },
        identity_map: {
          mode: 'explicit',
          require_mapped: true,
          impersonate_header: 'X-Redmine-Switch-User',
        },
        instructions: '这是官方原版 Redmine 6（零改源码），通过 X-Redmine-Switch-User 以员工本人身份调用，完整保留私有项目与只读角色权限。新建工单（create_issue）前请先列出项目标识与标题给用户确认。',
      },
      enableTools: ['create_issue'],
    });

    // 绑定所有员工的内功台账号 -> Redmine 6 真实登录名
    const usersRes = await client.req('GET', '/api/admin/users?limit=100');
    const allUsers = usersRes.json?.users || [];
    const mapRules = {
      admin: 'admin',
      'demo.zhao.lei': 'zhao.lei',
      'demo.sun.yue': 'sun.yue',
      'demo.zheng.xiaoyu': 'zheng.xiaoyu',
      'demo.lin.na': 'lin.na',
      'demo.zhou.hang': 'zhou.hang',
      'demo.he.jing': 'he.jing',
      'demo.chen.yi': 'chen.yi',
      'demo.wu.min': 'wu.min',
      'demo.liu.yang': 'liu.yang',
      'demo.xu.nuo': 'xu.nuo',
    };
    let mapped = 0;
    for (const u of allUsers) {
      const ext = mapRules[u.username];
      if (!ext) continue;
      await client.req('PUT', `/api/admin/connections/${redmineConn.id}/identities/${u.id}`, {
        external_user_id: ext,
        external_username: ext,
      });
      mapped++;
    }
    console.log(`[seed] 已完成 Redmine 6 L3 员工身份映射: ${mapped} 人（含 admin / 财务陈一 / IT 刘洋 / 销售周航 / 新人郑小雨）`);
    redmineReady = true;
  } else {
    console.log('[seed] 跳过 Redmine 6 接入（未提供 REDMINE_FETCH_URL / REDMINE_API_KEY）');
  }

  // 4. 初始化并真实接入开源老系统 ②：官方原版 Gitea 1.22
  const giteaReady = await seedGitea();
  if (giteaReady) {
    await ensureConnection(client, {
      slug: 'gitea-rd',
      category: '真实开源老系统',
      secret: `token ${GITEA_TOKEN}`,
      spec: {
        title: 'Gitea 1.22（真实开源代码与工单系统）',
        description: '官方原版开源 Gitea 1.22 实例（零改源码），通过内功台托管 PAT 接入仓库检索、工单查询与写前确认建单。打开 /demo-gitea/ 可直接浏览真实仓库、代码提交与工单。',
        type: 'openapi',
        url: `${GITEA_INTERNAL_URL}/api/v1`,
        openapi: GITEA_OPENAPI,
        auth: {
          type: 'header',
          header: 'Authorization',
        },
        instructions: '这是官方原版 Gitea 1.22，默认组织为 xinghe-dev（包含 redmine-gateway-bridge 与 finance-audit-scripts）。新建工单（create_issue）前请先让用户确认标题与正文。',
      },
      enableTools: ['create_issue'],
      replaySamples: [
        { method: 'GET', path: `/repos/${GITEA_OWNER}/redmine-gateway-bridge/issues` },
      ],
    });
  }

  // 5. 配置纯内网零成本演示模型 + 默认模型 + 启用 ⌘J 管理助手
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

  // 6. 发布两个绑定官方原版开源老系统的网页工作台微应用
  if (depts.length > 0) {
    const itDept = depts.find((d) => String(d.name || '').includes('IT')) || depts[0];
    const topDepts = depts.filter((d) => !d.parent_id);
    const allDeptRules = (topDepts.length > 0 ? topDepts : depts).map((d) => ({
      department_id: d.id,
      include_descendants: true,
    }));

    if (redmineReady) {
      await ensurePublishedApp(client, {
        slug: 'redmine-workbench',
        category: '真实开源老系统',
        ownerDeptId: itDept.id,
        allDeptRules,
        spec: {
          title: 'Redmine 6 项目与工单保权工作台',
          description: '直连官方原版开源 Redmine 6（零改源码），网关自动按当前登录员工注入 X-Redmine-Switch-User 切人。切不同角色（如财务陈一 vs IT 刘洋）打开本工作台，私有财务项目与私密工单严格按 Redmine 原生权限隔离！',
          highlights: [
            '零改 Redmine 6 源码，支持完整项目管理、工单、甘特图与日历',
            'L3 员工本人身份映射 + X-Redmine-Switch-User 原生私有项目保权隔离',
            '点击 /demo-redmine/ 直接打开官方原版 Redmine 6 界面对照验真',
          ],
          icon: '📋',
          persona: '你是星河科技项目与工单治理助理，直连官方原版 Redmine 6。每次查询均由内功台按当前员工身份注入 X-Redmine-Switch-User，严格遵守 Redmine 原生项目与私密工单权限；新建工单（create_issue）前必须由用户确认。',
          starters: [
            '列出我当前有权限查看的 Redmine 6 项目列表',
            '查看供应链采购与库存改造项目的紧急和高优工单',
            '在企业 IT 服务台项目中提一条 VPN 证书排查工单',
          ],
          connections: ['redmine-pm'],
          launch: 'resume',
          web: true,
          workbench: {
            panes: [
              {
                id: 'overview',
                type: 'panel',
                title: 'Redmine 6 实景保权',
                widgets: [
                  {
                    type: 'metric',
                    title: '我可见的项目数',
                    source: { connection: 'redmine-pm', tool: 'list_projects', args: { limit: 20 } },
                    field: 'total_count',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'metric',
                    title: '我可见的工单数',
                    source: { connection: 'redmine-pm', tool: 'list_issues', args: { status_id: '*', limit: 50 } },
                    field: 'total_count',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'metric',
                    title: '可见工时记录数',
                    source: { connection: 'redmine-pm', tool: 'list_time_entries', args: { limit: 20 } },
                    field: 'total_count',
                    format: 'number',
                    width: 'third',
                  },
                  {
                    type: 'markdown',
                    title: '真实开源老系统 + 原生权限隔离对照指南',
                    width: 'full',
                    text: '下方所有项目与工单均实时拉取自本机独立运行的 **官方原版 Redmine 6**（未修改任何源码），并由内功台网关自动附加 **`X-Redmine-Switch-User`** 切换为当前登录员工本人。\n\n- 直接浏览原版 Redmine 6（含项目、工单、甘特图、日历、Wiki）：[`打开 /demo-redmine/`](/demo-redmine/)\n- **保权验真**：管理员或 **陈一（财务部）** 可见 **3 个项目（含机密财务审计）**；退出后在登录页一键切换为 **刘洋（IT 部）** 或 **周航（销售部）** 再打开本页，机密财务项目与私密工单将自动消失！',
                  },
                  {
                    type: 'table',
                    title: '我可见的 Redmine 6 项目列表',
                    source: { connection: 'redmine-pm', tool: 'list_projects', args: { limit: 20 } },
                    rows: 'projects',
                    width: 'full',
                    columns: [
                      { field: 'identifier', title: '项目标识' },
                      { field: 'name', title: '项目名称' },
                      { field: 'description', title: '说明' },
                      { field: 'created_on', title: '创建时间', format: 'date' },
                    ],
                  },
                  {
                    type: 'table',
                    title: '我可见的 Redmine 6 工单清单',
                    source: { connection: 'redmine-pm', tool: 'list_issues', args: { status_id: '*', limit: 30 } },
                    rows: 'issues',
                    width: 'full',
                    columns: [
                      { field: 'id', title: '#', format: 'number' },
                      { field: 'project.name', title: '所属项目' },
                      { field: 'subject', title: '工单标题' },
                      { field: 'priority.name', title: '优先级', format: 'status' },
                      { field: 'status.name', title: '状态', format: 'status' },
                      { field: 'done_ratio', title: '进度(%)', format: 'number' },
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
        category: '真实开源老系统',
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
            '查看 redmine-gateway-bridge 仓库的 P1 阻塞工单',
            '在 redmine-gateway-bridge 提一条 Redmine 隔离回归测试工单',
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
                    text: '下方数据均实时拉取自本机独立运行的 **官方原版 Gitea 1.22** 开源实例（未改任何 Gitea 源码，PAT 密钥由内功台加密托管）。\n\n点击打开真实 Gitea 网页：[`打开 /demo-gitea/`](/demo-gitea/)，对照查看 `xinghe-dev/redmine-gateway-bridge` 与 `xinghe-dev/finance-audit-scripts` 仓库与工单。',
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
                    title: 'redmine-gateway-bridge 未关闭工单',
                    source: { connection: 'gitea-rd', tool: 'list_issues', args: { owner: GITEA_OWNER, repo: 'redmine-gateway-bridge', state: 'open' } },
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

    // 7. 预热一次真实 Redmine 6 工作台查询验证连通
    if (redmineReady) {
      const warm = await client.req('POST', '/api/me/apps/redmine-workbench/source', {
        pane: 'overview',
        widget: 0,
      });
      console.log(`[seed] Redmine 6 工作台连通预热成功: total_projects=${warm.json?.value?.total_count}`);
    }
  }

  console.log('[seed] ✅ 全部初始化与双开源老系统（Redmine 6 + Gitea 1.22）对接完成！');
}

main().catch((err) => {
  console.error('[seed] ❌ 失败:', err.message);
  process.exit(1);
});
