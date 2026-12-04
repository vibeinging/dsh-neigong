# dsh-neigong 开发须知

企业 Agent 控制平面。单一 Go 二进制 + 内嵌 React 管理台，PostgreSQL 库。
实现参考自 dsh-ee（Apache-2.0，见 NOTICE），已裁剪知识库模块并全链路 ent 化。

## 结构

- `server/` Go 后端：`internal/api`（HTTP 层，路由表在 `routes.go`，网页与 Agent 工具同源）、
  `internal/store`（唯一写 SQL 的地方 + `migrations/`）、`internal/registry`（npm 私服）、
  `internal/rbac`、`internal/mcp|openapi|eejwt|extension|ldapauth|oidc|feishu`
- `web/` React 19 + Vite + Tailwind 4 + shadcn；i18n zh/en（zh 为源，缺 key 挂 tsc）
- `connect-plugin/` 员工终端的接入插件（npm 包 `dsh-enterprise-connect`，esbuild 打包，构建产物嵌入
  `server/internal/api/connectpkg/`）
- `e2e/` Playwright 端到端（`node run.mjs`，需已起服务与 ADMIN_PW）
- `extensions/` 连接扩展生态（sdk-go / sdk-local / schemas / official / examples）
- `deploy/` compose（PostgreSQL）、systemd、离线包
- `docs/` 设计文档（移植自 dsh-ee，已品牌化）；`docs/naming.md` 是命名契约

## 常用命令

```bash
make build              # 前端+插件+单文件二进制 → dist/dsh-neigong
make test               # go vet + go test（需 DSH_NEIGONG_TEST_DSN）
make e2e                # Playwright（需 E2E_BASE、ADMIN_PW）
scripts/dev-backend.sh  # 本地起后端（读 server/.env.local）
```

本地数据库：`cd deploy && docker compose -f compose.yml -f compose.pg.yml -f compose.dev.yml up -d postgres`

## 硬规则

1. **命名契约**（`docs/naming.md`）：产品级路径/标识一律 ent（/api/agent/*、DSH_NEIGONG_*、ent_at_
   令牌、agent_releases 表）；协议级路径不动（/npm/、/mcp、/v1、/setup.sh、
   /index/dsh-index.json、dshfind、@deepseek-ai/*、engines.dsh、--dsw-*）。
2. **知识库已移除**：不得引入 kb_* 表、/knowledge 页面、kb_scope/kb_doc 部件、
   knowledge.* 扩展能力等（完整清单见 naming.md）。
3. 接口先改 `server/internal/api/routes.go`（路由表是唯一事实源），再改 handler；
   网页与 Agent 工具共用同一 handler。
4. 迁移只增不改：新增 `server/internal/store/migrations/NNNN_*.sql`，禁止改已合入的文件。
5. 安全 Hook 会拦 Bash 写源码（.go/.ts/.tsx/.sh）：一律 Read→Write/Edit。
6. 没有明确指示不 git commit/push；commit message 不带 AI 工具名。
