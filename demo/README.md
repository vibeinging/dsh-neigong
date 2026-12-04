# 内功台（DSH Neigong）真实老系统对接体验栈

本目录提供一套可一键启动的 **4 容器真实对接实景沙盒**，让访客与评估团队无需手工造假数据，直接体验「零改老系统源码 + 服务端凭据托管 + 国密 SM3 签名 + 写前人工确认 + AI 管理助手」全链路。

## 架构与服务清单

| 服务 | 容器 / 技术 | 角色与真实对接方式 |
|---|---|---|
| **内功台（DSH Neigong）** | `ghcr.io/vibeinging/dsh-neigong` | 核心企业级 Agent 控制面；开启公开体验站防打架安全锁（`DSH_NEIGONG_DEMO_MODE=true`）并仅放行本栈两台伴随老系统容器 |
| **星河 ERP V4.2** | [`demo/legacy-erp/`](./legacy-erp/)（纯 Go，~12 MB 内存） | 独立运行的传统采购库存老系统，提供经典 2012 蓝灰网页界面 + 5 读 1 写 REST OpenAPI 接口，**强制校验国密 SM3 动态签名（`X-Auth-Code`）**；另内置零成本 OpenAI 兼容流式演示模型供 `⌘J` 管理助手实时调工具 |
| **Gitea 1.22** | `gitea/gitea:1.22-rootless`（官方原版，SQLite） | 零改源码部署的真实开源研发代码与工单系统；通过内功台托管 PAT 接入仓库与 Issue 读写接口，`create_issue` 开启写前人工确认 |
| **PostgreSQL 16** | `postgres:16-alpine` | 内功台状态与审计日志存储 |

## 预置亮点体验路径（1 分钟跑通）

1. **一键进入内功台**：体验站首页免填密码一键进入管理员后台，同时直达两套独立老系统实景网页（`/legacy-erp/` 与 `/demo-gitea/`）。
2. **真调国密 SM3 老系统**：打开微应用 **「ERP 采购比价与请购台」**（`/a/erp-procurement`）或在「企业连接 → 星河 ERP V4.2」执行接口回放，随后切到 `/legacy-erp/` 刷新，立即看到新的 **SM3 验签通过** 流水与操作人（`X-Uid`）。
3. **真调开源 Gitea 1.22**：打开微应用 **「Gitea 研发工单与仓库巡检台」**（`/a/gitea-ops`），实时拉取 `xinghe-dev/erp-legacy-bridge` 与 `xinghe-dev/finance-audit-scripts` 的真实 Issue，并与 `/demo-gitea/` 页面对照验真。
4. **零成本体验 `⌘J` AI 管理助手**：按 `⌘J` / `Ctrl+J` 提问（如「查当前已接入的企业连接」「查部门组织架构」「查最近 10 条审计日志」），内置演示模型会真实调用内功台只读治理工具并流式返回实时数据。
5. **多人防打架与自动重置**：公开体验站禁用改密码、删预置连接/微应用/模型、改系统设置与访问公网，并默认 **每 2 小时自动重置**回干净初始状态。

## 本地快速启动（Docker Compose）

```bash
cd demo
docker compose up -d --build
```

等 4 个容器就绪后，初始化 Gitea 账号、生成 PAT 并自动完成两套老系统与工作台对接：

```bash
# 1. 创建 Gitea 演示管理员并生成 PAT
docker compose exec gitea gitea admin user create --admin \
  --username xinghe-dev --password 'XingheGiteaDemo2026!' \
  --email dev@xinghe-demo.local --must-change-password=false || true

GITEA_TOKEN=$(docker compose exec -T gitea gitea admin user generate-access-token \
  --username xinghe-dev --token-name local-demo --scopes all --raw | tr -d '\r\n' | awk '{print $NF}')

# 2. 运行零依赖初始化脚本（完成星河科技数据 + ERP/Gitea 真实对接 + 演示模型 + 两个微应用）
NEIGONG_URL=http://127.0.0.1:8091 \
ADMIN_USER=admin \
ADMIN_PASSWORD='DemoNeigong2026!' \
ERP_FETCH_URL=http://127.0.0.1:8092 \
ERP_INTERNAL_URL=http://legacy-erp:9001 \
GITEA_FETCH_URL=http://127.0.0.1:8093 \
GITEA_INTERNAL_URL=http://gitea:3000 \
GITEA_TOKEN="$GITEA_TOKEN" \
node ./seed-demo.mjs
```

完成后访问：
- 内功台：`http://127.0.0.1:8091`
- 星河 ERP V4.2 实景页：`http://127.0.0.1:8092`
- Gitea 1.22 实景页：`http://127.0.0.1:8093`

## 公开体验服务器部署（纯 Docker，无需 Compose）

生产体验站使用 [`manage.sh`](./manage.sh) 管理生命周期，通过 `demo.env` 配置密钥与域名，并配合 crontab 每 2 小时自动重置：

```bash
chmod +x manage.sh
./manage.sh reset    # 首次初始化或全量重置
./manage.sh status   # 查看 4 个容器与健康状态
```
