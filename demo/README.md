# 内功台（DSH Neigong）双真实开源老系统体验栈

本目录提供一套可一键启动的 **双真实开源老系统实景沙盒**（无自写 mock 假页面）：全部对外系统均为**零源码修改的官方开源容器镜像**，直观展示内功台的「零改老系统源码 + L3 员工身份映射保权 + 服务端凭据托管 + 写前人工确认 + AI 管理助手」。

## 架构与服务清单

| 服务 | 官方镜像 / 技术 | 角色与真实对接方式 |
|---|---|---|
| **内功台（DSH Neigong）** | `ghcr.io/vibeinging/dsh-neigong` | 企业级 Agent 控制面；开启公开体验站防打架安全锁（`DSH_NEIGONG_DEMO_MODE=true`）并仅放行本栈伴随容器 |
| **Redmine 6** | `redmine:6-alpine`（官方原版，SQLite） | 零改源码部署的真实企业项目管理与工单老系统（含项目、工单、甘特图、日历、Wiki、工时、角色权限）；通过内功台 **L3 员工身份映射 + `X-Redmine-Switch-User` 代理切人**，完整保留私有项目（如机密财务审计）与只读角色隔离 |
| **Gitea 1.22** | `gitea/gitea:1.22-rootless`（官方原版，SQLite） | 零改源码部署的真实开源研发代码与工单系统；通过内功台托管 PAT 接入仓库与 Issue 读写接口，`create_issue` 开启写前人工确认 |
| **demo-llm（纯内网）** | [`demo/demo-llm/`](./demo-llm/)（纯 Go，~2 MB 内存） | 仅监听 Docker 内网、不对公网暴露的零成本 OpenAI 兼容流式演示模型，专为体验站 `⌘J` AI 管理助手真实调工具与流式回复，零外部 API 费用 |
| **PostgreSQL 17** | `postgres:17-alpine` | 内功台状态与审计日志存储 |

## 1 分钟实景验真路线

1. **一键进入内功台**：体验站首页免填密码一键进入管理员后台，或一键切换不同部门员工（财务部陈一、IT 部刘洋、销售部周航、研发新人郑小雨），并可直达 `/demo-redmine/` 与 `/demo-gitea/` 真实界面。
2. **验真 Redmine 6 原生权限隔离（L3 切人）**：
   - 以管理员或 **陈一（财务部）** 打开工作台 **`/a/redmine-workbench`**，可见 **3 个项目（含机密私有项目「Q4 财务合规与差旅审计」）** 与全部财务私密工单；
   - 退出后一键切换为 **刘洋（IT 部）** 或 **周航（销售部）** 再次打开 **`/a/redmine-workbench`**，机密财务项目与私密工单立刻消失——由官方原版 Redmine 6 原生拦截过滤；
   - 点击 **`/demo-redmine/`** 直接查看官方原版 Redmine 6 的项目、工单、甘特图、日历与 Wiki 对照验真。
3. **验真 Gitea 1.22 托管凭据与写确认**：打开工作台 **`/a/gitea-ops`** 实时拉取 `xinghe-dev/redmine-gateway-bridge` 与 `xinghe-dev/finance-audit-scripts` 的真实 Issue，并与 **`/demo-gitea/`** 页面对照。
4. **零成本体验 `⌘J` AI 管理助手**：按 `⌘J` / `Ctrl+J` 提问（如「查当前已接入的企业连接」「查部门组织架构」「查最近 10 条审计日志」），真实调用内功台只读治理工具并流式汇总。
5. **多人防打架与每 2 小时自动重置**：公开体验站禁用改密码、删预置连接/微应用/模型、改系统设置与访问公网，并每 2 小时自动清空重建。

## 本地快速启动（Docker Compose）

```bash
cd demo
docker compose up -d --build
```

等容器就绪后初始化 Redmine 6、Gitea 1.22 并完成自动对接：

```bash
# 1. 初始化官方 Redmine 6 中文企业数据并获取 API Key
REDMINE_API_KEY=$(docker compose exec -T redmine bundle exec rails runner /tmp/redmine-seed.rb \
  | grep '^SEED_JSON=' | tail -n 1 | sed -n 's/.*"admin_api_key":"\([^"]*\)".*/\1/p')

# 2. 创建 Gitea 1.22 管理员并生成 PAT
docker compose exec -T gitea gitea admin user create --admin \
  --username xinghe-dev --password 'XingheGiteaDemo2026!' \
  --email dev@xinghe-demo.local --must-change-password=false || true

GITEA_TOKEN=$(docker compose exec -T gitea gitea admin user generate-access-token \
  --username xinghe-dev --token-name local-demo --scopes all --raw | tr -d '\r\n' | awk '{print $NF}')

# 3. 运行零依赖初始化脚本
NEIGONG_URL=http://127.0.0.1:8091 \
ADMIN_USER=admin \
ADMIN_PASSWORD='DemoNeigong2026!' \
LLM_FETCH_URL=http://demo-llm:9001 \
LLM_INTERNAL_URL=http://demo-llm:9001 \
REDMINE_FETCH_URL=http://127.0.0.1:8094 \
REDMINE_INTERNAL_URL=http://redmine:3000 \
REDMINE_API_KEY="$REDMINE_API_KEY" \
GITEA_FETCH_URL=http://127.0.0.1:8093 \
GITEA_INTERNAL_URL=http://gitea:3000 \
GITEA_TOKEN="$GITEA_TOKEN" \
node ./seed-demo.mjs
```

## 公开体验服务器部署（纯 Docker，无需 Compose）

生产体验站使用 [`manage.sh`](./manage.sh) 管理生命周期，通过 `demo.env` 配置密钥与域名，并配合 crontab 每 2 小时自动重置：

```bash
chmod +x manage.sh
./manage.sh reset    # 首次初始化或全量重置
./manage.sh status   # 查看容器与健康状态
```
