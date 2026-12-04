# Redmine 6 实战案例：0 行源码改造接入与 12 项权限实测

本目录演示如何在**不修改 Redmine 一行源码**的前提下，通过内功台（DSH Neigong）同时以三种适配形态对接企业存量 Redmine 6 系统，并完整保留其原有的**私有项目隔离、同项目行级私密工单（`is_private`）、只读角色拦截、真实建单作者归属**以及**离职锁定零延迟生效**。

> 配套可复用适配器：
> - MCP 服务扩展：[`platform/extensions/official/redmine-adapter`](../../platform/extensions/official/redmine-adapter)
> - 通用 OpenAPI 透明代理：[`platform/extensions/official/legacy-http-proxy`](../../platform/extensions/official/legacy-http-proxy)

---

## 一、架构与用户对齐方式

```mermaid
flowchart LR
    U["内功台普通员工<br/>alice / bob / dave / eve / frank"] -->|"设备码令牌 + emp. 授权会话"| GW["内功台服务端 (dsh-neigong)<br/>写前二次确认 · /credentials/:id · 审计"]
    GW -->|"① 服务扩展 (ee_jwt + shared)"| AD["redmine-adapter (-mode=shared)<br/>三级 Fail-Closed 身份对齐 + 在职核验"]
    GW -->|"② 服务扩展 (user_secret)"| ADP["redmine-adapter (-mode=user_secret)<br/>零管理员密钥，直接透传个人 API Key"]
    GW -->|"③ OpenAPI + ee_jwt"| PX["legacy-http-proxy (-lookup-mode=redmine)<br/>验签 ee_jwt · 清洗伪造头 · 封禁 /my/account"]
    AD & PX -->|"X-Redmine-API-Key + X-Redmine-Switch-User"| RM["原生 Redmine 6 (Docker)<br/>私有项目 · is_private · 角色权限 · 作者归属"]
    ADP -->|"X-Redmine-API-Key (员工本人)"| RM
```

### 角色与异名映射场景（`seed.rb` 自动灌入）

| 内功台员工 | 邮箱 | Redmine 老账号 | Redmine 状态与角色 | 预期可见与可写范围 |
|---|---|---|---|---|
| `alice` | `alice@acme.local` | `legacy_emp_001`（异名） | 活跃 · `proj-east` / `proj-shared` 成员 | 见 `proj-east` + `proj-shared` 公开单 + 自己私密单；可在 `proj-east` 建私密单 |
| `bob` | `bob@acme.local` | `legacy_emp_002`（未在 `user_map`） | 活跃 · `proj-finance` / `proj-shared` 成员 | 靠企业邮箱自动对齐；仅见财务项目 + `proj-shared` 公开单 + 自己私密单 |
| `carol` | `carol@acme.local` | `legacy_mgr_003`（异名） | 活跃 · 3 项目 `Dept Manager`（`issues_visibility=all`） | 3 个项目全部 5 条工单（含 Alice/Bob 私密单） |
| `dave` | `dave@acme.local` | `legacy_viewer_004` | 活跃 · `proj-shared` `ReadOnly Auditor` | 仅见 `proj-shared` 公开工单 `#3`；**尝试建单必须被 Redmine 拒绝** |
| `eve` | `eve@acme.local` | `legacy_resigned_005` | **锁定（`status=3`）** | 虽仍在 `dsh-neigong` 和 `user_map` 中，**双链路立即拒绝** |
| `frank` | `frank@acme.local` | *(无)* | 不存在 | 未映射幽灵账号，**Fail-Closed 拒绝** |

---

## 二、一键复现验证

前提：已构建 `platform/dist/dsh-neigong`、本机可用 PostgreSQL（默认 `postgres://postgres@127.0.0.1:5432/postgres`，可通过 `PG_ADMIN_DSN` 覆盖）、Docker 与 Go 1.27+。

```bash
# 1. 拉起官方未改动的 Redmine 6 容器
docker compose -f integrations/redmine/docker-compose.yml up -d --wait

# 2. 运行全自动端到端联调脚本（自动灌数 + 起独立 dsh-neigong + 起 3 套适配器 + 跑 12 项断言 + 自动清理）
node integrations/redmine/verify.mjs

# 3. 验证完成后清理 Redmine 容器
docker compose -f integrations/redmine/docker-compose.yml down -v
```

---

## 三、12 项实测结果清单

| 编号 | 验证项 | 验证链路 | 结论 |
|---|---|---|---|
| **T01** | 异名显式映射对齐 & 响应脱敏 | `alice` → `legacy_emp_001`（`explicit_map`），剔除 `/my/account.json` 的 `api_key` | ✅ 通过 |
| **T02** | 企业邮箱唯一自动对齐 | `bob` 未配 `user_map`，经 `bob@acme.local` 唯一匹配 `legacy_emp_002` | ✅ 通过 |
| **T03** | 私有项目/部门横向隔离 | 4 名在职员工分别仅见各自所属私有项目 | ✅ 通过 |
| **T04** | 同项目行级私密数据隔离 | `proj-shared` 内 Alice/Bob 互不可见对方 `is_private=true` 工单 | ✅ 通过 |
| **T05** | IDOR 直查编号越权拦截 | `alice` 直查 Bob 私密工单与财务工单均返回原生 403 | ✅ 通过 |
| **T06** | 只读角色写越权（双层交集） | 内功台放开 `create_issue` 且 `dave` 批准确认后，Redmine 仍拒权 | ✅ 通过 |
| **T07** | 服务端写确认 + 真实作者归属 | 他人代批 404；Alice 批准后建单，Redmine 作者真实记为 `Alice East` | ✅ 通过 |
| **T08** | 老系统已锁定账号 Fail-Closed | `eve` 在 Redmine `status=3` 时立刻拒权，绝不回退 Admin | ✅ 通过 |
| **T09** | 未映射幽灵账号 Fail-Closed | `frank` 在 Redmine 不存在，直接拒绝 | ✅ 通过 |
| **T10** | 普通员工个人凭据闭环（`user_secret`） | 纯普通员工经 `/credentials/:id`（`emp.` 会话）自助保存 Key 并隔离访问，后台路由仍 403 | ✅ 通过 |
| **T11** | OpenAPI + `ee_jwt` 透明代理 | `legacy-http-proxy` 清洗伪造头并注入 `X-Redmine-Switch-User`，效果与 MCP 一致 | ✅ 通过 |
| **T12** | 运行时动态锁定零漂移 | 联调中实时锁定 `bob`，MCP 与 OpenAPI 双链路**即时拒权** | ✅ 通过 |

---

## 四、真实联调记录下的 Redmine 6 踩坑与防线

1. **`/my/account.json` 会随切人返回目标员工的 `api_key`**：`redmine-adapter` 的 `whoami` 做了字段白名单脱敏；`legacy-http-proxy` 在 `-lookup-mode=redmine` 下默认封禁 `/my/account` 前缀，防止模型通过代理接口套取他人永久密钥。
2. **无建单权限时返回 `422` 而非 `403`**：当 `ReadOnly Auditor` 调 `POST /issues.json` 时，Redmine 6 返回 `422 {"errors":["Project cannot be blank", ...]}`。`redmine-adapter` 已在 [redmine.go](../../platform/extensions/official/redmine-adapter/redmine.go) 中将其转译为 `sdk.CodeForbidden`，防止大模型误以为参数格式错误而反复重试。
3. **查全状态用户必须显式传 `status=*`**：Redmine 6 对 `/users.json?status=` 返回 `422 Status cannot be blank`，需传 `status=*` 才能在对齐阶段识别已锁定（`status=3`）的离职人员。
