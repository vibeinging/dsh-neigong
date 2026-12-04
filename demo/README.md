# 内功台（DSH Neigong）双现代开源企业系统体验栈

本目录提供一套可一键启动的 **双现代开源企业系统实景沙盒**（零自写 mock 网页）：全部对外业务系统均为**零源码修改的官方开源容器镜像**，直观呈现内功台的「零改业务系统源码 + 服务端凭据托管 + 自动 OpenAPI 纳管 + 写前人工确认 + AI 管理助手」。

## 架构与服务清单

| 服务 | 官方镜像 / 技术 | 角色与真实对接方式 |
|---|---|---|
| **内功台（DSH Neigong）** | `ghcr.io/vibeinging/dsh-neigong` | 企业级 Agent 控制面；开启公开体验站防打架安全锁（`DSH_NEIGONG_DEMO_MODE=true`）并仅放行本栈伴随容器 |
| **NocoDB 企业业务台** | `nocodb/nocodb:latest`（官方原版） | 现代开源多维业务库（Airtable / 多维表格开源替代），内置《采购库存预警》《供应商比价单》《采购请购申请》三张真实业务表并开启免登公开视图（Shared Base）；通过内功台加密托管 `xc-token` 开放读/写 OpenAPI，写请购单强制人工确认 |
| **Gitea 1.22** | `gitea/gitea:1.22-rootless`（官方原版，SQLite） | 零改源码部署的企业内网代码与研发协作平台，演示「代码零泄密检索 + 待评审 PR 联查 + 线上故障溯源 + 写前确认建单」：含 3 个真实业务仓库（Go 采购风控服务、Python 财务对账任务、IT 排障手册）、3 个带真实代码 Diff 的 Open PR 与 13 条带排查评论的故障/需求工单 |
| **demo-llm（纯内网）** | [`demo/demo-llm/`](./demo-llm/)（纯 Go，~2 MB 内存） | 仅监听 Docker 内网、不对公网暴露的零成本 OpenAI 兼容流式演示模型，专为体验站 `⌘J` AI 管理助手真实调工具与流式回复，零外部 API 费用 |
| **PostgreSQL 17** | `postgres:17-alpine` | 内功台状态与审计日志存储 |

## 1 分钟实景验真路线

1. **一键进入内功台**：体验站首页免填密码一键进入管理员后台，同时可免登直达 **NocoDB 企业业务台** 与 **Gitea 1.22** 实景网页。
2. **验真 NocoDB 业务库实景对接**：打开工作台 **`/a/nocodb-erp-workbench`** 实时拉取《采购库存预警》《供应商比价单》《采购请购申请》，并点击免登链接直达官方 NocoDB 界面筛选/排序/对照每一行数据。
3. **验真 Gitea 1.22 研发效能与值班排障场景**：打开工作台 **`/a/gitea-ops`** 实时查看全部 3 个代码库、待评审 PR（含修复 +5% 供应商溢价漏洞的真实代码分支）、最近提交历史与 13 条带评论工单，并点击直达 **`/demo-gitea/xinghe-dev/erp-procurement-service`** 浏览真实源码、PR Diff 与值班手册。
4. **零成本体验 `⌘J` AI 管理助手**：按 `⌘J` / `Ctrl+J` 提问（如「查当前已接入的企业连接」「查部门组织架构」「查最近 10 条审计日志」），真实调用内功台只读治理工具并流式汇总。
5. **多人防打架与每 2 小时自动重置**：公开体验站禁用改密码、删预置连接/微应用/模型、改系统设置与访问公网，并每 2 小时自动清空重建。

## 本地快速启动（Docker Compose）

```bash
cd demo
docker compose up -d --build
```

等容器就绪后初始化 Gitea PAT 并一键完成 NocoDB + Gitea 1.22 自动建表与对接：

```bash
docker compose exec -T gitea gitea admin user create --admin \
  --username xinghe-dev --password 'XingheGiteaDemo2026!' \
  --email dev@xinghe-demo.local --must-change-password=false || true

GITEA_TOKEN=$(docker compose exec -T gitea gitea admin user generate-access-token \
  --username xinghe-dev --token-name local-demo --scopes all --raw | tr -d '\r\n' | awk '{print $NF}')

NEIGONG_URL=http://127.0.0.1:8091 \
ADMIN_USER=admin \
ADMIN_PASSWORD='DemoNeigong2026!' \
LLM_FETCH_URL=http://demo-llm:9001 \
LLM_INTERNAL_URL=http://demo-llm:9001 \
NOCODB_FETCH_URL=http://127.0.0.1:8094 \
NOCODB_INTERNAL_URL=http://nocodb:8080 \
GITEA_FETCH_URL=http://127.0.0.1:8093 \
GITEA_INTERNAL_URL=http://gitea:3000 \
GITEA_TOKEN="$GITEA_TOKEN" \
node ./seed-demo.mjs
```

## 公开体验服务器部署（纯 Docker，并行启动，无需 Compose）

```bash
chmod +x manage.sh
./manage.sh reset    # 并行拉起整套栈并全量初始化
./manage.sh status   # 查看容器与健康状态
```
