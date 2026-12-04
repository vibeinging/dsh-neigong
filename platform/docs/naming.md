# 命名契约（所有模块必须严格遵守）

## 解耦原则：对外品牌层 vs 内部中性技术层

本项目采用**对外品牌层与内部中性技术层解耦**的命名架构，既保证对外产品识别度，又避免内部代码、目录与协议与单一产品代号强耦合（同时保留 DSH 与 `dsh-ee` 的致谢及原许可证）：

1. **对外品牌层（UI 展示、文档、二进制与对外分发）**
   - 中文展示名：**内功台**（副标与关于页可注明基于 DSH）
   - 英文展示名：**DSH Neigong**
   - 仓库 / CLI 二进制 / Docker 镜像标识：**`dsh-neigong`**（Go module：`github.com/vibeinging/dsh-neigong/platform/server`）
   - 官方对外扩展 npm 作用域：**`@dsh-neigong/*`**（如 `@dsh-neigong/legacy-probe`）
   - 服务端与部署环境变量前缀：**`DSH_NEIGONG_*`**（如 `DSH_NEIGONG_DSN`、`DSH_NEIGONG_TEST_DSN`、`DSH_NEIGONG_SECRET_KEY`、`DSH_NEIGONG_URL`、`DSH_NEIGONG_TOKEN`、`DSH_NEIGONG_INSECURE`）

2. **内部中性技术层（目录结构、REST / MCP / 扩展协议）**
   - 中性目录：`platform/`（服务端控制平面）、`agent/`（员工端桌面/Web/CLI Agent）、`platform/connect-plugin/`（内嵌接入插件构建器）、`agent/packages/enterprise/connect`、`agent/packages/enterprise/brand`、`platform/e2e/agent/`
   - REST 接口族：`/api/agent/*`、`/api/me/agent-clients`、`/api/admin/agent-releases`
   - MCP 工具与元数据：`ent_*`（如 `ent_me`、`ent_hub`、`ent_settings`、`ent_review`、`ent_stats`、`ent_connections_admin`、`ent_workbench`）、`_meta.ent`
   - 令牌前缀：`ent_at_`（统一令牌）、`sk-ent-`（个人 key）、`ent_npm_`（npm 令牌）
   - 请求头：`X-Ent-Client`、`X-Ent-Host`、`X-Ent-Credential`、`X-Ent-Config`
   - 系统技能：`ent-*`（如 `ent-guide`、`ent-doctor`、`ent-app-design`、`ent-extension-dev`、`ent-legacy-probe`；同时保留 `dsh-neigong-` 前缀防员工抢注）
   - 应用与扩展清单：应用导出文件 `<slug>.ent-app.json`（内部 `format: "dsh-ent-app"`，兼容导入旧版 `"dsh-ee-app"`），扩展清单 `dsh-extension.json` / `/.well-known/dsh-extension.json`
   - 端侧服务地址变量：`ENT_SERVER_URL`

3. **上游生态兼容层（协议级保留，不改）**
   - 保留 `@deepseek-ai/*` 内部包名（含 `@deepseek-ai/dsh-enterprise-connect`、`@deepseek-ai/dsh-enterprise-brand`）、`dsh` 命令字面、`engines.dsh`、`dsh.bundle`、`~/.dsh` 数据目录、`--dsw-*` 设计变量、`/index/dsh-index.json` 与 `api.dshfind.com` / `dshfindFeed`。

> 历史背景：服务端实现参考自上游 `dsh-ee`（Apache-2.0），已完成「去上游产品名耦合、内部全链路中性化（`ent` / `agent`）」与「对外品牌化（`内功台` / `DSH Neigong` / `dsh-neigong`）」重构。接口对齐以 `platform/server/internal/api/routes.go` 与 `platform/server/internal/api/server.go` 为唯一事实源。

## 历史迁移对照（上游 `dsh-ee` → 当前规范）

| 上游原名（`dsh-ee`） | 当前规范命名（内部中性层 / 对外品牌层） |
|---|---|
| Go module `github.com/hikariming/dsh-ee/server` | `github.com/vibeinging/dsh-neigong/platform/server` |
| `/api/dsh/*` 接口族 | `/api/agent/*`（如 `/api/dsh/catalog` → `/api/agent/catalog`） |
| `handleDsh*`（如 `handleDshCatalog`） | `handleAgent*`（如 `handleAgentCatalog`、`handleAgentWhoami`、`handleAgentSkill`） |
| `/api/me/dsh-clients`、`handleMyDshClients` | `/api/me/agent-clients`、`handleMyAgentClients` |
| `/api/admin/dsh-releases` | `/api/admin/agent-releases`；handler 为 `handleAdminAgentReleases`、`handleCheckAgentReleases`、`handleMirrorAgentRelease`、`handleRecommendAgentRelease`、`handleDeleteAgentRelease`、`handleDownloadAgentRelease` |
| `/api/dsh/releases`、`handleDshReleases` | `/api/agent/releases`、`handleAgentReleases` |
| `s.initDshReleases()` / `s.runDshReleases(ctx)` | `s.initAgentReleases()` / `s.runAgentReleases(ctx)` |
| 表 `dsh_releases` / `dsh_clients` | `agent_releases` / `agent_clients` |
| 文件名 `dsh_releases.go`、`dsh_clients.go`、`dsh_release_api.go`、`dsh.go`、`dsh_apps_test.go` | `agent_releases.go`、`agent_clients.go`、`agent_release_api.go`、`ent.go`、`ent_apps_test.go` |
| 服务端环境变量 `DSHEE_*` | `DSH_NEIGONG_*`（如 `DSH_NEIGONG_TEST_DSN`、`DSH_NEIGONG_SECRET_KEY`、`DSH_NEIGONG_URL`）；端侧连接地址用 `ENT_SERVER_URL` |
| 品牌串 `dsh-ee` / `DSH-EE` | 对外统一用「内功台 / `DSH Neigong` / `dsh-neigong`」；内部兼容格式保留 `dsh-ent`（如 `dsh-ent-app`） |
| 目录 `dsh-plugin/`、包 `dsh-connect` | 构建目录 `platform/connect-plugin/`（源码位于 `agent/packages/enterprise/connect/`，包名 `@deepseek-ai/dsh-enterprise-connect`；企业下发接入包 `<主作用域>/dsh-enterprise-connect`） |
| 目录 `e2e/dsh/` | `platform/e2e/agent/` |
| 前端下载导航键 `dsh-download` | `agent-download`（标题「下载 Agent 端」） |
| 令牌前缀 | `ent_at_`（统一令牌）、`sk-ent-`（个人 key）、`ent_npm_`（npm 令牌） |
| Cookie / 默认库名 | Session Cookie `dsh_ent_session`、默认库名 `dsh_ent` |
| 注释中指代员工终端的「DSH」 | 改称「Agent」（如「Agent 终端的接入插件」） |
| `engines.dsh` 之外的包名字段 | 内部接入包采用 `dsh-enterprise-connect` 等中性名，官方对外扩展使用 `@dsh-neigong/*` |

## 必须保留（协议级，不许改）

- `/index/dsh-index.json`（Agent 生态的插件索引文件名与格式 version 1）
- `api.dshfind.com` 上游 feed 及 `dshfindFeed` 设置字段（上游服务名）
- `/npm/`、`/mcp`、`/v1/models`、`/v1/chat/completions`、`/setup.sh`、`/setup.ps1`、
  `/api/device/code`、`/api/device/token`、`/.well-known/jwks.json`、`/x/{token}/...`、`/dl/...`
- npm 协议、MCP 协议、OpenAI 兼容协议的字段名
- `engines.dsh`、`dsh.bundle` 等插件清单协议字段；`--dsw-*` 设计变量名
- 上游包名 `@deepseek-ai/*`（只出现在镜像/兼容逻辑里）

## 知识库（KB）——彻底移除，零残留

不许出现：`internal/kb`、`kb_bases/kb_docs/kb_doc_texts/kb_queries/kb_sources/kb_source_docs` 表、
`rbac.KnowledgeManage`（"knowledge.manage" 权限点）、`/knowledge` 菜单与页面、
`kb_scope` / `kb_doc` workbench 部件类型、app spec 的 `Knowledge []string` 成分、
settings 的 `Knowledge` 段、访问申请 kind `knowledge`、扩展能力 `knowledge.*`、
`kb-qa` 系统微应用、`kb__*` MCP 工具、demo 内容里的知识库数据。
迁移文件已全部处理完毕，不要新建任何 kb 相关内容。

## 其他统一决定

- `agent_excluded`/agentSpecs 机制保留（routes.go 引用 `agentSpecs`，由 S7 的 agent*.go 提供）
- workbench 部件类型去掉 kb_scope/kb_doc 后**不补新类型**，校验数组直接删项
- store 的 `unanswered` 表已去掉 `kb` 列（见迁移 0017）：对应 Go 代码同步去掉该字段
- access_requests 的 kind 只有 `connection` / `skill`
- 扩展能力清单去掉 `knowledge.documents/files/search`、config type `kb`、field object `kbase`/`document`
- 语言：注释、日志、错误消息保持中文（与源一致）
- 代码风格：保持与源文件一致，不做无关重构

## 文件写入方式（重要）

本仓库有安全 Hook：`.go/.ts/.tsx/.sh` 等**源码文件禁止用 Bash cp/sed/echo 写入**，
必须用 Read 读源 → Write 写目标（或 Edit 改已有文件）。`.sql/.yml/.md/.json` 可用 Bash。

## 编排者裁定（2026-11-13 第二轮，对全体生效）

- 网关错误头 **统一改为** `X-Ent-Client` / `X-Ent-Host`，错误码前缀 `ent_*`（gateway.go、agent.go、write_confirm.go、connect-plugin 已按此改，不得保留 DshEE 字面量）。
- Agent 工具元数据键 `_meta.dshee` → **`_meta.ent`**（agent.go 已改）。
- 应用导入兼容：允许读旧格式名 `"dsh-ee-app"`（`studio.go` 的 `legacyAppFileFormat` 常量，仅用于旧版应用包导入兼容）；导出统一 `format: "dsh-ent-app"`、文件名 `<slug>.ent-app.json`。
- Agent 工具名前缀：**`ee_*` → `ent_*`**（`ent_me`、`ent_hub`、`ent_settings`、`ent_review`、`ent_stats`、`ent_connections_admin` 等，含插件侧的 `ent_workbench`）；`ee_jwt` 作为身份令牌概念名保留（`/api/admin/ee-jwt`、`eeKeyring` 等）。
- 扩展协议名（S1 裁定）：well-known `/.well-known/dsh-extension.json`、清单 `dsh-extension.json`、示例身份 `dsh-ent/demo-itsm@0.1.0`、环境变量 `DSH_NEIGONG_URL`/`DSH_NEIGONG_INSECURE`；扩展调用头 `X-Ent-Credential`/`X-Ent-Config`。
- 审计动作串：`dsh_release.*` → `agent_release.*`（`agent_releases.go` 与前端 i18n 同步）；demoStat 事件 `ent_connect`；store 方法 `ListActiveAgentClients`（过滤 `last_client LIKE 'dsh-enterprise-connect/%'`）。
- MCP 命名空间：`mcpServerNameCtx` 取企业主作用域（`@acme` → `acme`）；**兜底值保留 `"ee"`**（当主作用域为空或 `@company` 时的历史兼容兜底，勿改成 `ent`；插件侧从 `catalog.server_name` 动态取，默认作用域下工具全名形如 `mcp__ee__ent_hub`，e2e 已按此断言）。

## agent 对接补丁（2026-11-13 深夜）

- 新增 `POST /api/agent/feedback-note`（{app?, note}，vote=0 复用 feedback 表；fork 自有功能，插件「意见反馈」用）与 `GET /api/admin/feedback-notes`（管理端查看）。
- agent 侧 dsh-enterprise-connect 插件补丁：`/api/dsh/whoami` → `/api/agent/whoami`、`/api/dsh/feedback-note` → `/api/agent/feedback-note`；设备码 `/api/device/{code,token}`、`/v1/*`、`/npm/` 本就兼容。

## 术语裁定（2026-11-13 深夜）

- **插件 → 应用（界面口径）**：能力种类「插件」在员工/管理界面的口径统一改为「应用」
  （zh/en 的 i18n 文案值、RBAC 默认菜单标题等用户可见串同步）。英文界面词 Plugin/Plugins/plugin/plugins
  相应改为 App/Apps/app/apps。
- **终端字面保留原词**：Agent 终端自身 UI 的字面名与命令不改——中文「插件页」（Plugins page）、
  「添加插件」（Add plugin）按钮字面，命令 `dsh plugin add`、`dsh plugin --profile` 原样保留。
- **内部标识符一律不改**：kind `plugin`、`plugins.manage` 等权限码、`agentSpecs`、
  前端路由 `plugins/:name`、i18n 键名（tabs.plugin、viewAllPlugins、pluginsAdmin 等）
  都是代码标识符，保持原样；只有冒号右侧的文案值才改。
