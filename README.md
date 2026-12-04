<div align="center">

<img src="docs/assets/logo.svg" alt="内功台 DSH Neigong" width="64" height="64" />

# 内功台（DSH Neigong）

**企业私有化 AI 智能体系统——接得进所有传统系统，搭得出各部门新应用**

*开源内网部署，省去几十万外包开发：一边快速接入企业现有 ERP、费控、CRM，让传统系统原地拥有 AI 能力；一边通过对话与严选行业包，几分钟上线核票、比价、内容审片、代码排障等新场景；数据与密钥不出内网，权限与算力全可控。*

**单二进制私有化部署 · 4 类企业按行业装机 · 传统系统零改源码 · 纯离线内网可用**

<p>
  <strong>简体中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="https://vibeinging.github.io/dsh-neigong/">项目官网（在线交互展台）</a> ·
  <a href="https://neigong.mediaprogram.cn">在线体验 Demo</a> ·
  <a href="https://github.com/vibeinging/dsh-neigong/releases/latest">桌面端下载 (Mac / Win)</a> ·
  <a href="#场景演示不同公司装成不同-ai-系统">场景视频</a> ·
  <a href="#接入原理传统系统只给-6-个接口如何-3-分钟长出专属-ai-应用">接入原理</a> ·
  <a href="#安全体系数据出不去流程管得住">安全体系</a> ·
  <a href="#产品实景上线后管得住">产品实景</a> ·
  <a href="#内网部署三分钟跑起双端底座">三分钟内网部署</a> ·
  <a href="#交流群与联系作者">交流群</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-DSH%20Neigong%20(Apache--2.0%2B)-10A37F?style=flat-square&labelColor=171A19" alt="License: DSH Neigong Open Source License (Apache-2.0 with Additional Conditions)" height="20" /></a>
  <a href="platform/README.md"><img src="https://img.shields.io/badge/Server-Go%201.27%20%2B%20PostgreSQL-2B302E?style=flat-square&labelColor=171A19" alt="Server: Go 1.27 + PostgreSQL" width="182" height="20" /></a>
  <a href="agent/README.zh.md"><img src="https://img.shields.io/badge/Client-DSH%20Compatible-2B302E?style=flat-square&labelColor=171A19" alt="Client: DSH Compatible" width="142" height="20" /></a>
  <a href="platform/deploy/README.md"><img src="https://img.shields.io/badge/Deploy-Single%20Binary%20%2F%20Air--Gapped-10A37F?style=flat-square&labelColor=171A19" alt="Deploy: Single Binary & Air-Gapped" width="208" height="20" /></a>
</p>

<br />

<img src="docs/assets/hero-demo.gif" alt="内功台双端 3D 协同实景演示：管理后台 MCP 网关托管国密 SM3 签名、body_lock 与写前二次确认卡，员工端依次运行 ERP 采购比价、财务差旅报销与销售 CRM 续约 AI 工作台" width="100%" />

<sub><b>双端协同实景演示</b>：后层 <code>platform/</code> 管理后台与 MCP 网关托管传统系统凭据、国密 SM3 签名、<code>body_lock</code> 数据隔离与写前确认锁；前层 <code>agent/</code> 员工桌面实时工作台直读本机 Excel / PDF 发票 / 会议纪要，实时联动 ERP 采购比价、财务差旅报销与销售 CRM 续约风控。</sub>

</div>

---

## 为什么选择内功台？

> **为什么叫「内功台」？**  
> 多加一个独立聊天框解决不了企业的真实问题。公司真正运转的底盘，往往藏在那些散落各处、改不动也扔不掉的边角系统里——老 ERP、旧费控、CRM、无文档的老客户端、员工本机表格和割裂的 IM。叫「内功台」，是因为我们不做浮在表面的外壳，而是把这些边角系统全部接进同一套受控的 AI 底座，把权限、密钥、数据与流程从底层真正打通（详见 [VISION.md](VISION.md)）。

企业落地 AI 往往卡在两道现实难题：公网 AI 不敢传发票、报价单与核心源码；找外包把现有 **ERP、费控、CRM、OA、MES** 做一轮 AI 二次开发，动辄 **¥38 万起 / 3 个月以上**，且每新增一个部门场景都要重头立项。

**内功台（DSH Neigong）** 用一套私有化双端底座同时解决两条线——**一轨让传统系统零改源码原地长出 AI 能力，一轨通过对话与行业严选包几分钟搭出各部门新应用**：

| 维度 | 传统外包二开定制 | 纯云端聊天 / Workflow 平台 | **内功台（DSH Neigong）** |
| --- | --- | --- | --- |
| **传统系统改造** | 动源码重做中台与前端，¥38 万起、3–12 个月 | 仅能调简单 Webhook，复杂鉴权仍需自研 | **零改老系统源码**：开放几个现成接口即可原生承接 OpenAPI / MCP / 国密 SM3 / AK-SK 签名 |
| **数据与写库安全** | 每套系统单独补权限与审批链路 | 常见共用管理员凭据，数据出内网、写库难控 | **数据不出内网 · 密钥 0 落地**：`body_lock` + `ee_jwt` 硬锁部门边界，**写操作默认挂起经真人确认才落库** |
| **端侧本机融合** | 需另行开发维护桌面客户端 | 纯浏览器沙箱，碰不到员工本机表格与合同 | **推理在端侧**：直读本机 Excel / PDF / 源码 / 纪要，与传统系统实时数据融合并生成业务看板 |
| **部门新应用上线** | 需求排期长、跨环境升级脆弱 | 单一聊天框，员工仍要回老系统手工录单 | **内置 Skill 对话装配 `.ent-app.json` 微应用**（对话 Agent + 实时看板 + 写前确认卡），3 分钟热推全员桌面 |
| **行业适配与插件治理** | 无统一生态，内网运维成本高 | 社区野插件鱼龙混杂，安全隐患不可控 | **4 套行业一键装机包**（传统企业 / 视频 MCN / 软件研发 / 政企离线）+ `neigong-market` **L2/L3 静态安检与 `.tar` 离线摆渡** |

---

## 场景演示：不同公司装成不同 AI 系统

同一套内功台底座像电脑系统一样可插拔——根据企业所属行业加载对应装机包与老系统连接，直接化解各行业最头疼的 **5 分钟真实痛点**（可在[在线交互官网](https://vibeinging.github.io/dsh-neigong/)中按公司类型直接播放高清视频）：

| 公司类型 | 核心痛点 | 真实场景演示（高清 MP4） |
| --- | --- | --- |
| **传统制造 / 商贸企业（5 集）** | 老费控 / ERP / CRM 改不动，填单、验重、比价全靠手工 | [▶ 员工报销 · 周五 18:25](website/assets/videos/promo-expense.mp4) · [▶ 财务稽核 · 周五 18:27](website/assets/videos/promo-finance.mp4) · [▶ 采购 ERP · 周三 10:55](website/assets/videos/promo-erp.mp4) · [▶ 销售 CRM · 周四 13:55](website/assets/videos/promo-crm.mp4) · [▶ 高铁飞书 · 周五 18:25](website/assets/videos/promo-im.mp4) |
| **视频 / MCN 内容公司** | 热点赶出片只剩 5 分钟，怕侵权图与误点公开发布 | [▶ 黄金档抢发前 5 分钟（19 步制片 + 识图生图 + 发前确认）](website/assets/videos/promo-video-mcn.mp4) |
| **软件与研发团队** | 封版前 5 分钟急修 P0，代码禁出内网、防 AI 盲改 | [▶ 封版前 5 分钟急修 P0（私网代码 + 逐块 Diff 审查）](website/assets/videos/promo-software.mp4) |
| **政企 / 金融纯离线集团** | 物理断网 + 2008 老客户端无 API，脱敏填报零泄密 | [▶ 断网老客户端报送（纯离线 `.tar` 摆渡 + 脱敏协同）](website/assets/videos/promo-gov-offline.mp4) |

---

## 接入原理：传统系统只给 6 个接口，如何 3 分钟长出专属 AI 应用？

以企业常见的 **传统 ERP V4.2（库存采购模块，外包二开报价 ¥38 万 / 3 个月）** 为例，内功台通过三段全链路演进，零改老代码 3 分钟长出全员桌面 AI 工作台：

### ① 传统系统仅需开放 6 个现成接口（5 读 1 写 · 零改源码）

| 传统 ERP 接口 | 转译后的 MCP 工具 | 映射生成的桌面工作台模块 | 安全边界 |
| --- | --- | --- | --- |
| `GET /erp/low-stock` | `mcp__ee__erp_low_stock` | **低于安全库存物料表**（一键触发「AI 比价请购」） | 只读直通 · 0 密钥落地 |
| `GET /erp/po-in-transit` | `mcp__ee__erp_po_in_transit` | **顶部 KPI 看板**（18 笔在途采购单 / 286 万月度采购额） | 只读直通 · `body_lock` 隔离 |
| `GET /erp/price-history` | `mcp__ee__erp_price_history` | **近 6 个月采购额趋势图与历史均价基线**（¥1,820/台） | 只读直通 · 国密 SM3 服务端签名 |
| `GET /erp/suppliers` | `mcp__ee__erp_suppliers` | **三家供应商比价与溢价红标拦截**（省 ¥9,650，+8.4% 红标拦截） | 只读直通 · 规则自动核验 |
| `GET /erp/pr-status` | `mcp__ee__erp_pr_status` | **待比价请购进度卡片**（实时同步待办计数） | 只读直通 · 按员工权限过滤 |
| `POST /erp/pr-draft` | `mcp__ee__erp_pr_draft` | **AI 起草请购单（唯一写接口）** | **写前人工确认锁 · 真人点确认才写回 ERP** |

### ② 内功台 · 双端工作原理（3 步零重构上线）

1. **服务端协议转译（`platform`）**：导入传统系统 OpenAPI / 接口样例 → 自动转译为标准 MCP AI 工具 → `replay` 回放验通。
2. **服务端三道安全阀（密钥 0 落地）**：**国密 SM3 托管**（账号与签名全锁服务端） + **`body_lock` + `ee_jwt`**（硬锁当前员工部门边界） + **写前人工确认锁**（只读直通，写操作挂起弹窗等真人点确认）。
3. **内置 Skill 对话装配（零前端代码）**：将「MCP 老 ERP 实时数 + 本机报价单/制度规则 + 私有模型 `/v1` 统一控额」对话装配为不含凭据的 `.ent-app.json` 岗位微应用（含对话 Agent + 实时业务看板 + 写前确认卡），审核后热推全员桌面并支持 Dry-run 预检与 v2 覆盖升级。

```mermaid
flowchart LR
    subgraph Upstream["企业存量系统与外部生态"]
        ERP["传统系统接口<br/>ERP · 费控 · CRM · OA · MES<br/>(REST / OpenAPI / MCP)"]
        LLM["大模型上游<br/>私有化部署 / 商业 API<br/>(OpenAI 兼容)"]
        MKT["neigong-market 严选 & DSH 生态<br/>4 套行业一键装机包 · L2/L3 分级<br/>DSH 官方包 · dsh-market · 自定义索引"]
        IDP["组织身份与国内 IM<br/>飞书 · 钉钉 · 企业微信（0 公网端口）<br/>LDAP · OIDC"]
    end

    subgraph Server["内功台服务端 platform/（单 Go 二进制 + PostgreSQL）"]
        MCP["企业连接与 MCP 网关 /mcp<br/>SM3/SHA256 签名 · 命名凭据托管<br/>body_lock 锁权 · ee_jwt · 写前确认锁"]
        GW["统一模型网关 /v1<br/>多上游故障转移 · 部门/账号 Token 额度"]
        HUB["应用商城与内置 npm 私服<br/>.ent-app.json 预检升级 · L2/L3 静态扫描<br/>上架审核队列 · /index/dsh-index.json"]
        AIA["AI 管理助手 ⌘J & 全链路审计<br/>对话运维 · 人工确认卡 · 只增不改日志<br/>多级部门 RBAC · 模拟目标任职预演"]
    end

    subgraph Client["员工端 AI 工作台 agent/（Desktop / Web / CLI）"]
        APP["岗位级 AI 微应用<br/>中：端侧 Agent 对话与本机文件融合<br/>右：传统系统实时业务看板与写前确认卡"]
        PLUG["企业已审核插件与能力中心<br/>端侧推理 · 密钥 0 落地<br/>一条命令全员接入"]
    end

    ERP --> MCP
    LLM --> GW
    MKT --> HUB
    IDP --> AIA

    MCP --> APP
    GW --> APP
    HUB --> PLUG
    AIA -.->|"策略与审计"| MCP
    AIA -.->|"按岗下发"| HUB
```

### ③ 员工桌面 1:1 实景工作台

<img src="docs/assets/stage-workbenches.png" alt="员工本地 AI 工作台（财务差旅报销五列 AI 明细看板）与企业能力中心双层实景" width="100%" />

<details>
<summary><strong>展开查看 1:1 原始全屏工作台（ERP 采购比价 · 财务差旅报销 · 销售 CRM 续约 · 员工能力中心）</strong></summary>

<br />

**ERP 采购比价与安全库存工作台**

<img src="website/assets/agent-erp-procurement-workbench.png" alt="ERP 采购比价与安全库存工作台原始界面" width="100%" />

<br />

**财务与差旅报销稽核工作台**

<img src="website/assets/agent-expense-workbench.png" alt="财务与差旅报销稽核工作台原始界面" width="100%" />

<br />

**销售 CRM 客户拜访与 60 天续约风控工作台**

<img src="website/assets/agent-crm-workbench.png" alt="销售 CRM 客户拜访与 60 天续约风控工作台原始界面" width="100%" />

<br />

**员工端「能力中心」：仅展示已获批的部门微应用、技能与个人助手**

<img src="website/assets/agent-capability-center.png" alt="员工端企业能力中心原始界面" width="100%" />

</details>

---

## 安全体系：数据出不去，流程管得住

把决策者与 IT 总监最担心的**「机密外泄」**与**「AI 幻觉误操作」**全部锁死在底层架构，8 项承诺均可直接在管理后台实景核验：

| 维度 | 安全防线 | 架构级落实机制 |
| --- | --- | --- |
| **数据安全**<br>*(数据不出内网 · 密钥 0 落地)* | **1. 纯内网私有部署，支持物理断网** | 单 Go 二进制或 Docker 运行在企业自有机房，默认零遥测、零外连；发票、报价表与源码不出内网，不发公网 AI |
| | **2. 传统系统密钥服务端托管（国密 SM3）** | ERP、费控、CRM 账号 Token 与 AK/SK、国密 SM3 / SHA256 签名全部锁在服务端 MCP 网关，员工电脑永不存密钥，人员离职即刻断权 |
| | **3. 硬隔离数据权限边界（`body_lock` + `ee_jwt`）** | 员工身份与所属部门由服务端在转发前强制注入请求体，AI 无法越权跨部门查数，也不能篡改申请人与组织字段 |
| | **4. 零公网端口暴露 IM 长连接** | 飞书长连接、钉钉 Stream、企业微信智能机器人均由内网主动外连 WebSocket，企业防火墙无需开放任何公网入站端口 |
| **流程安全**<br>*(写前必确认 · 发前必审核)* | **5. 读写分离 + 写操作人工二次确认** | 查询类接口自动汇总提效；提交报销、起草请购单、修改代码、对外发布等写操作默认锁定，必须经真人点击确认卡才落库 |
| | **6. 应用上架审核 + 模拟任职预演** | 部门自建应用须进入审批队列并精确限定部门/项目组/角色共享范围；发版前可一键「模拟目标任职」预演员工实际可见边界 |
| | **7. 插件供应链 L2 / L3 静态安检** | 严选行业包与自研技能入库前自动执行恶意脚本、硬编码密钥与未鉴权路由扫描，支持 `.tar` 纯离线摆渡审核，防止员工私装野插件 |
| | **8. 只增不改全链路审计 + 算力控费** | 每一次 AI 对话、传统系统调用、写单确认与配置变更全部留痕不可篡改，配合部门级 Token 用量月报做到出事可查、成本可控 |

<img src="docs/assets/stage-connections.png" alt="企业连接与 MCP 协议网关：OpenAPI / MCP 转译、国密 SM3 托管与 body_lock 锁权" width="100%" />

---

## 产品实景：上线后管得住

管理后台围绕 **应用与按岗分发**、**行业严选与供应链安检**、**连接 / 算力控费 / 审计** 三大治理模块提供一体化控制平面（并内置受控 API 的 `⌘J` AI 管理助手，对话运维的所有写操作同样经过人工确认卡与不可篡改审计）：

### 1. 应用管理与按岗分发（审核队列 · 模拟目标任职 · 员工能力中心）

<img src="docs/assets/stage-governance.png" alt="应用商城权限治理、模拟目标任职可见范围预演与 ⌘J AI 管理助手" width="100%" />

### 2. 行业严选与供应链安检（`neigong-market` · 4 套行业包）

面对 `dsh-market` 公共目录中已有 **7,424+** 良莠不齐的社区包（实测含 **240 个**未鉴权本地 HTTP 路由警告、**4,355 个**缺失 `engines` 声明与 **1,165+** 娱乐/主题包），内功台官方维护 **[`neigong-market/`](neigong-market/README.md)** 并默认置顶为管理后台 Tab #1：

- **4 套行业一键装机包（23 个严选真实插件）**：覆盖「传统企业与办公」「视频与内容制作」「软件与研发团队」「安全与基础底座」，逐包标注 `L2 严选通过` / `L3 高权需审批` 与「纯内网可用」。
- **四道供应链安检**：① [`audit-build.mjs`](neigong-market/scripts/audit-build.mjs) 前置 tarball 静态扫描与 **SHA-256** 锁定 → ② 服务端私服入库二次扫描与白名单人工审核 → ③ 外网 DMZ 导出纯离线 `.tar` 依赖闭包（SHA-512 校验）与 `.ent-app.json` 跨环境预检升级 → ④ 运行期最小权限隔离与写操作挂起确认。

<img src="docs/assets/stage-dsh-market.png" alt="内功台严选市场（neigong-market）：按行业一键装机包、L2/L3 静态安检与纯离线摆渡" width="100%" />

### 3. 连接、算力控费、多级组织、零公网 IM 与全链路审计（全 9 张后台与端侧实景）

<details>
<summary><strong>展开查看管理后台全部 9 张高清实景（应用商城 · 审核队列 · 严选安检 · Token 月报 · 审计日志 · 企业连接 · 多级部门 · 零公网 IM · 能力中心）</strong></summary>

<br />

**应用商城管理与模拟目标任职预演**

<img src="website/assets/console-apps-market.png" alt="管理后台应用商城管理与模拟目标任职预演" width="100%" />

<br />

**部门应用审核队列与共享范围设置**

<img src="website/assets/console-review.png" alt="管理后台部门应用审核队列与共享范围设置" width="100%" />

<br />

**内功台严选市场（`neigong-market` · L2/L3 静态安检）**

<img src="website/assets/console-dsh-market-import.png" alt="管理后台内功台严选市场（neigong-market）：按行业一键勾选装机包与 L2/L3 静态安检" width="100%" />

<br />

**模型用量统计、每日 Token 消耗趋势与月度报告**

<img src="website/assets/console-model-usage.png" alt="管理后台模型用量统计、每日 Token 消耗趋势与月度报告" width="100%" />

<br />

**操作审计与 AI 对话审计日志（只增不改）**

<img src="website/assets/console-audit-logs.png" alt="管理后台操作审计与 AI 对话审计日志（只增不改）" width="100%" />

<br />

**企业连接与 MCP 网关（OpenAPI / 国密 SM3 凭据托管）**

<img src="website/assets/console-connections.png" alt="管理后台企业连接与 MCP 网关（OpenAPI / 凭据托管）" width="100%" />

<br />

**多级部门架构、主兼岗成员与交接记录**

<img src="website/assets/console-departments.png" alt="管理后台多级部门架构、主兼岗成员与交接记录" width="100%" />

<br />

**飞书 / 钉钉 / 企业微信零公网长连接机器人接入**

<img src="website/assets/console-im-channels.png" alt="管理后台飞书、钉钉、企业微信零公网长连接机器人接入" width="100%" />

</details>

---

## 真实老系统兼容与高强度并发红队实测

除了内置零依赖的「星河科技 Demo」，我们针对**未经任何源码修改的真实开源老系统容器**与**高保真企业靶场（动态签名 ERP / RS256 `ee_jwt` HR / 无文档老 OA / 30 路并发流式 LLM）**完成了两轮多角色对抗压测（覆盖业务员工、红队攻击、供应链投毒、混沌断连与 16 路由真实浏览器验收），完整指标与复现命令见 [**真实老系统与高强度并发红队实测报告**](docs/reports/2026-12-03_real-scenario-stress-test.md)：

| 实测场景 / 靶场系统 | 改动 / 对接机制 | 实测强度与关键量化指标 | 可复用组件 / 复现 |
|---|---|---|---|
| **[Redmine 6](integrations/redmine/README.md)**（官方 Docker 容器） | 老系统 **0 行改动**；`ee_jwt` 三级对齐 → `X-Redmine-Switch-User` + `user_secret` 个人 Key | 5 角色（研发/财务/主管/只读审计/离职锁定）私有工单 IDOR **100% `HTTP 403`**、离职 **`HTTP 401`**、写确认按真实员工落库 | ✅ **12/12 通过**（`node integrations/redmine/verify.mjs`）· [`redmine-adapter`](platform/extensions/official/redmine-adapter) |
| **[Gitea 1.22](integrations/gitea/README.md)**（官方 Docker 容器） | 老系统 **0 行改动**；入向 OIDC IdP + 出向 `ee_jwt` → `Sudo` / 个人 PAT | 研发/财务私有仓严格隔离；空参数、`../../etc/passwd` 与 `%2e%2e%2f` 编码路径穿越在**写确认卡弹出前即刻拦截**（确认卡增量 `0`） | ✅ **10/10 通过**（`node integrations/gitea/verify.mjs`）· [`legacy-http-proxy`](platform/extensions/official/legacy-http-proxy) |
| **集团费控 ERP**（动态签名 + `body_lock` + SSE + 混沌断连） | `HMAC-SHA256` / 国密 `SM3` 动态签名 + Query/Body 双重 `body_lock` + `x-sse` 流式问数 | 15 路并发篡改 Query/Body **0 跨部门泄漏**；**20 路并发写确认去重 = 1 卡**、**10 路审批 = `1×200 / 9×409`**、**10 路重放 = 严格 `1/10` 执行**；写中途 `io.EOF` 断连触发防重警告并抹除 `127.0.0.1` 回环地址；500KB 报文 **13ms** 截断至 64KiB | 声明式 OpenAPI + 动态签名与写前确认网关 |
| **HR 薪酬休假系统**（RS256 JWKS 真验签） | 上游拉取 `/.well-known/jwks.json` 实时校验网关签发的 5 分钟短期 `ee_jwt` | **12 路并发 RS256 0 串号**；伪造 RSA / `alg:none` / HS256 混淆全 **`401`** 拒签；密钥热轮换期间双公钥平滑过渡零中断 | 内置 `ee_jwt` JWKS 签发与在线轮换 |
| **无文档老 OA 探针**（[`@dsh-neigong/legacy-probe`](platform/extensions/official/legacy-probe)） | 默认关闭 per-session 安全门禁 + 只读抓包脱敏 + 双层逆向工具封禁 | **5.62MB / 2,000 条极端 HAR 81.65ms 全脱敏**（覆盖三重 URL 编码跳转、Query OAuth `code`、`multipart`、Base64 响应体、截断 JSON、手机号/银行卡）；`realpathSync` 阻断软链逃逸；封禁 `frida`/`ghidra`/`mitmproxy`/`r2_`/`objdump`/`ida_pro` | ✅ **21/21 单测通过**（`cd platform/extensions/official/legacy-probe && npm test`） |
| **30 路并发额度、热离职秒断权与私服供应链红队** | 在途 Token 预占回滚 + 离职吊销归属审计 + 私服 14 向量 Tarball 安检 + 部门微应用隔离 | **30 路混合 SSE/非流式冲 `15,000` 限额 → `4×200 + 26×429`（入账 `12,000` 零超额）**；上游 500 预占 100% 释放；**热离职 2.6ms–4.6ms 全接口 `401`**；Tar-Slip / 520MB Gzip 炸弹（**4.9ms**）/ 10 类 npm 生命周期脚本 / NUL 字节伪装密钥 / 多顶层目录 **14/14 拦截**；微应用 20 路并发写 34–45ms 零丢行且自动中和 CSV 公式注入 | 完整实测明细见 [2026-12-03 压测报告](docs/reports/2026-12-03_real-scenario-stress-test.md) |

**实测管理台真机截图：多老系统统一接入（Redmine 6 · Gitea 1.22 · 动态签名 ERP · RS256 `ee_jwt` HR）**

<img src="docs/assets/qa-connections-real-systems.png" alt="管理后台多老系统真实接入与 ee_jwt JWKS 签名密钥管理" width="100%" />

<br />

<details>
<summary><strong>展开更多实测截图：统一离职/写确认审计 · 私服供应链恶意包拦截 · 暗色 IM 渠道与 AI 助手分屏</strong></summary>

<br />

**统一审计日志：热离职秒拒归属（`MCP 鉴权拒绝`）、禁调写工具拦截与写前确认 SHA-256 留痕**

<img src="docs/assets/qa-audit-unified-mcp.png" alt="管理后台统一审计日志：热离职秒拒归属、MCP 工具拒调与写前确认留痕" width="100%" />

<br />

**私服应用审核队列：自动拦截含 `prepare` 远程脚本、NUL 字节伪装密钥、多顶层目录泄漏与缺失 `main` 的恶意插件包**

<img src="docs/assets/qa-review-supply-chain.png" alt="管理后台应用审核队列：拦截含安装脚本与伪装密钥的供应链恶意包" width="100%" />

<br />

**暗色模式 IM 渠道页（零公网长连接）+ 展开 `AI 助手`（`⌘J`）分屏实测（16 路由 0 报错 / 0 溢出）**

<img src="docs/assets/qa-im-dark-assistant.png" alt="管理后台暗色模式 IM 渠道页与展开 AI 助手侧栏分屏实测" width="100%" />

</details>

更多 5 种通用 Adapter 对接范式与实测记录，见 [真实老系统兼容中心](integrations/README.md)、[官方扩展适配器目录](platform/extensions/README.md) 与 [真实老系统与高强度并发红队实测报告](docs/reports/2026-12-03_real-scenario-stress-test.md)。

---

## 内网部署：三分钟跑起双端底座

> **先在线试用？** 可直接打开公开体验站 **[https://neigong.mediaprogram.cn](https://neigong.mediaprogram.cn)**（一键免填密码进入，零改源码真实对接两套现代开源系统：**NocoDB 企业业务台** `/demo-nocodb/` 采购库存/供应商比价/请购申请多维库 + **Gitea 1.22 研发代码库** `/demo-gitea/xinghe-dev/erp-procurement-service` 含 3 个真实业务项目、带 Diff 的 PR 与故障排障工单，内置纯内网零成本 `⌘J` 演示模型、防打架锁与每 2 小时自动重置；完整沙盒见 [`demo/`](demo/README.md)）。

默认不预设任何外部云端地址，遥测默认关闭，完整私有化可控。

### 1. 启动服务端（管理后台与 MCP 网关）

**方式 A · Docker Compose 预构建镜像（推荐 · 无需克隆源码与编译，30 秒启动）**

环境要求：Docker 与 Docker Compose v2（支持 `linux/amd64` 与 `linux/arm64` 多架构预构建镜像 `ghcr.io/vibeinging/dsh-neigong:latest`）。

```bash
curl -fsSL https://github.com/vibeinging/dsh-neigong/releases/latest/download/dsh-neigong-deploy-compose.tar.gz | tar xz
cd dsh-neigong-deploy && ./install.sh pg
```

启动后访问 `http://localhost:8080`，使用安装脚本输出的管理员账号与随机密码登录，即可配置私有模型、传统系统接口、行业装机包与组织架构。

**方式 B · 预编译单文件 Go 二进制（零运行时依赖，适配纯离线内网 / systemd）**

从 [GitHub Releases](https://github.com/vibeinging/dsh-neigong/releases/latest) 直接下载对应平台单文件包（提供 `linux-amd64` / `linux-arm64` / `darwin-arm64` / `darwin-amd64` 与 `SHA256SUMS.txt`）：

```bash
curl -fsSL https://github.com/vibeinging/dsh-neigong/releases/latest/download/dsh-neigong-linux-amd64.tar.gz | tar xz
export DSH_NEIGONG_DSN='postgres://dsh_ent:password@127.0.0.1:5432/dsh_ent?sslmode=disable'
export DSH_NEIGONG_SECRET_KEY="$(openssl rand -base64 32)"
./dsh-neigong
```

单文件 Go 二进制内嵌管理台前端与企业连接插件，零运行时依赖。更多部署方式（外部 PostgreSQL、systemd、完全无外网离线包）见 [platform/deploy/README.md](platform/deploy/README.md)。

### 2. 下载桌面客户端（macOS / Windows · 开箱免登录 Demo 版 + 纯净企业标准版）

| 平台 | 架构 | 🚀 开箱免登录 Demo 版（推荐体验） | 🏢 纯净企业标准版（自部署用） |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon (M1–M4) | [DSH-Neigong-Demo-mac-arm64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-arm64.dmg) | [DSH-Neigong-mac-arm64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-mac-arm64.dmg) |
| **macOS** | Intel (x86_64) | [DSH-Neigong-Demo-mac-x64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-x64.dmg) | [DSH-Neigong-mac-x64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-mac-x64.dmg) |
| **Windows** | x64 安装程序 | [DSH-Neigong-Demo-win-x64-setup.exe](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-win-x64-setup.exe) | [DSH-Neigong-win-x64-setup.exe](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-win-x64-setup.exe) |

- **🚀 开箱免登录 Demo 版**：打开即自动登录公开体验站 `https://neigong.mediaprogram.cn` 并直达「我的工作台」，首屏即见 NocoDB 与 Gitea 1.22 实时小组件，内置 **采购风控与补货决策台（含内嵌 NocoDB 原库）、研发值班与变更排障台（含内嵌 Gitea 源码/PR 与跨系统 SOP 清单）、经营风控与合规驾驶舱（跨 5 系统）、出差报销助手、IT 服务台、客户拜访简报** 六大精品应用，完整演示写前人工确认与 AI 看板回写；随时可退出并切到企业自部署地址。
- **🏢 纯净企业标准版**：不含任何体验站预设，首次启动由员工填写贵司内网服务端地址或通过 `setup.sh` 接入。

> 首次打开提示（社区开源未公证构建）：macOS 如提示无法验证开发者，请右键应用选「打开」（或运行 `xattr -cr /Applications/DSH-Neigong.app`）；Windows 如遇 SmartScreen 提示，点击「更多信息 → 仍要运行」。

### 3. 或一条命令接入自部署内网服务端

```bash
curl -sSL http://<server>/setup.sh | sh
```

将 `<server>` 替换为企业内网地址，自动完成设备码绑定、模型网关、MCP 企业连接与私服插件索引配置，员工电脑**零密钥落地**。也可在桌面客户端登录页点击「设置服务器地址」，或启动时指定 `ENT_SERVER_URL=http://<server>`，详见 [配置说明](agent/docs/open-source-configuration.zh.md)。

<details>
<summary><strong>从源码本地构建（服务端 &amp; 客户端）</strong></summary>

- **服务端**（需要 Go 1.27、Node 22、corepack pnpm）：
  ```bash
  cd platform
  make build          # 构建前端 + 校验内嵌插件 + 单文件二进制 dist/dsh-neigong
  ```
- **客户端**（需要 Node ≥ 24.9、pnpm 11.x）：
  ```bash
  cd agent
  pnpm install
  pnpm run build      # 完整编译宿主、客户端、桌面包与 Web 资源
  ```
- 打包桌面端安装包时需显式设置更新源 `AGENT_DOWNLOAD_ORIGIN`，详见 [agent/README.zh.md](agent/README.zh.md)。

</details>

---

## 仓库结构与文档索引

| 目录 / 文档 | 定位 | 技术栈 / 说明 | 许可证 |
| --- | --- | --- | --- |
| [platform/](platform/README.md) | 企业级 AI 控制平面（单二进制 + 内嵌管理台） | Go 1.27、React 19、Tailwind 4、PostgreSQL | [DSH Neigong (Apache-2.0+)](platform/LICENSE) |
| [agent/](agent/README.zh.md) | 员工端桌面 / Web / CLI Agent（端侧推理执行） | TypeScript、Node ≥ 24.9、Electron、Python SDK | [MIT（上游）](agent/LICENSE) / [DSH Neigong](LICENSE) |
| [neigong-market/](neigong-market/README.md) | 内功台严选插件市场（4 套行业装机包 + tarball 安检脚本） | Format-1 `index.json`、`packs.json`、SHA-256 审计报告 | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [integrations/](integrations/README.md) | 真实开源老系统兼容与保权验证中心（Redmine 6 · Gitea 1.22） | Docker Compose + 一键端到端保权验证脚本（`verify.mjs`） | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [demo/](demo/README.md) | 双现代开源企业系统体验栈（官方原版 NocoDB + Gitea 1.22 + 内网零成本演示模型） | 零 mock 网页，免登公开业务库、托管凭据与写确认、Compose & `manage.sh` | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [压测与红队实测报告](docs/reports/2026-12-03_real-scenario-stress-test.md) | 6 大真实老系统与高强度并发红队实测全记录 | 动态签名、RS256 `ee_jwt`、30 路并发额度、14 向量供应链与 `legacy-probe` | — |
| [website/index.html](website/index.html) | 项目官方网站（暗室 3D 交互展台 + 8 集场景视频，中英双语 · [在线访问](https://vibeinging.github.io/dsh-neigong/)） | 纯静态零外链 HTML/CSS/JS，本地双击即可预览 | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [deck/index.html](deck/index.html) | 产品汇报演示 Deck（13 页决策者视角完整介绍 · 附 [PDF 版](deck/dsh-neigong-deck.pdf)） | 纯静态 HTML 幻灯片，支持键盘翻页 | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [产品愿景](VISION.md) | 架构理念与演进方向 | 推理在端侧，治理在服务端 | — |
| [部署指南](platform/deploy/README.md) | Docker / systemd / 纯离线交付 | 含单文件二进制与内网部署说明 | — |
| [权限与访问控制](platform/docs/access-control.md) | 企业 RBAC、组织任职与访问规则 | 多级部门、项目组、双轨审核 | — |
| [跨系统身份枢纽与保权指南](platform/docs/identity-federation.md) | 多身份源、SCIM 2.0、外部账号映射与转岗收权 | Fail-Closed 映射、工具部门限定、保权分级 | — |
| [微应用工作台规范](platform/docs/workbench-panels.md) | 老系统数据面板与 AI 协同设计 | 指标卡、表格、看板、表单 | — |
| [插件与扩展协议](platform/docs/plugins.md) | 声明式/服务扩展、凭据托管与插件治理 | OpenAPI、OAuth、命名凭据、依赖检查 | — |
| [国内 IM 开箱即用接入](platform/docs/im-channels.md) | 飞书长连接 / 钉钉 Stream / 企业微信智能机器人 | 零公网 IP、员工自绑定、微应用对话与写确认卡 | — |
| [飞书与目录集成](platform/docs/feishu.md) | 飞书单点登录、通讯录同步与审批卡片 | 同步支持 LDAP / OIDC | — |

---

## 交流群与联系作者

欢迎加入开源交流群讨论私有化部署、传统老系统接入与插件开发，或直接联系作者沟通企业定制交付与商业授权（也可以在 [GitHub Discussions](https://github.com/vibeinging/dsh-neigong/discussions) / [Issues](https://github.com/vibeinging/dsh-neigong/issues) 留言）：

<table>
  <tr>
    <td align="center" width="320">
      <img src="docs/assets/feishu-group-qr.png" alt="内功台飞书开源交流群永久二维码" width="180" /><br />
      <b>飞书开源交流群（永久有效）</b><br />
      <sub>飞书扫码直接加入话题群，技术问答沉淀不断链</sub>
    </td>
    <td align="center" width="320">
      <img src="docs/assets/wechat-contact-qr.png" alt="作者个人微信二维码" width="180" /><br />
      <b>作者微信（进微信群 / 商业合作）</b><br />
      <sub>微信扫码添加作者，备注 <code>内功台</code> 拉进微信交流群或咨询商业授权</sub>
    </td>
  </tr>
</table>

---

## 开源协议与致谢

- **隐私默认安全**：默认不连接外部云端或预设企业服务器，遥测与外部反馈默认关闭（仅在显式配置后启用）；安全漏洞上报与生产加固建议见 [SECURITY.md](SECURITY.md)。
- 参与贡献与开发规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 本项目整体（含根目录、`platform/`、`neigong-market/`、`integrations/`、官方扩展及企业集成层）采用 [DSH Neigong Open Source License](LICENSE)（基于 Apache-2.0 附加商业限制条款）：**个人与企业内部自用完全免费**，且不传染企业自研扩展与微应用；未经书面商业授权，禁止对外提供商业多租户 / SaaS 代托管服务，以及去除/替换版权与「内功台 / DSH Neigong」品牌标识进行白标贴牌或换皮转售。
- 上游开源合规归属：`agent/` 上游基础代码保留 [MIT 许可证](agent/LICENSE) 与 [第三方声明](agent/THIRD_PARTY_NOTICES.md)；`platform/` 上游 `dsh-ee` 基础归属与修改说明保留于 [platform/NOTICE](platform/NOTICE)。
- 感谢 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 提供客户端基础与插件生态，感谢 [dsh-ee](https://github.com/hikariming/dsh-ee) 提供企业服务端实现基础。各目录保留上游许可证、版权声明及第三方依赖说明。本项目独立维护，与上游作者无隶属或背书关系。
