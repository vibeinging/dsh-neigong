# Gitea 1.22 实战案例：入向 OIDC + 出向 `Sudo` / 个人 PAT 全双向对齐

本目录演示内功台（DSH Neigong）与开源研发协同系统 **Gitea 1.22（0 行源码改动）** 的双向用户与权限集成：

1. **入向对齐（OIDC IdP）**：利用 Gitea 原生 OAuth2/OIDC 能力作为企业统一身份源，内功台通过 `/.well-known/openid-configuration` 与 JWKS 验通接入。
2. **出向对齐与保权（双模式并行）**：
   - **OpenAPI + `ee_jwt` 透明代理（`legacy-http-proxy -lookup-mode=gitea`）**：验签 `ee_jwt` → 三级身份对齐 + 实时核验 Gitea `active && !prohibit_login` → 清洗伪造头并注入 `Authorization: token <ADMIN_PAT>` + `Sudo: <gitea_login>`，同时封禁 `/api/v1/admin/`、`/api/v1/users/`、`/api/v1/user/applications/oauth2` 等敏感管理/发 Token 端点。
   - **个人 PAT 直连模式（`user_secret`）**：零管理员密钥托管，纯普通员工通过内功台 `/credentials/:id`（`emp.` 会话）自助填入本人 Gitea PAT，直接按个人权限调用 Gitea REST API。

> 配套可复用适配器：[`platform/extensions/official/legacy-http-proxy`](../../platform/extensions/official/legacy-http-proxy)

---

## 一、组织与权限隔离设计

```mermaid
flowchart LR
    G_IDP["Gitea OIDC Provider<br/>/.well-known/openid-configuration"] -.->|"入向 SSO 发现/验签"| GW["内功台 (dsh-neigong)"]
    GW -->|"① OpenAPI + ee_jwt"| PX["legacy-http-proxy<br/>-lookup-mode=gitea · Sudo 切人"]
    GW -->|"② OpenAPI + user_secret"| GT["原生 Gitea 1.22 (Docker)<br/>私有组织 · 团队读写矩阵 · prohibit_login"]
    PX -->|"Authorization + Sudo"| GT
```

| 内功台员工 | Gitea 账号 | 组织与团队权限 | 预期能力边界 |
|---|---|---|---|
| `alice` | `git_emp_001`（异名） | `org-east/east-devs`（write）、`org-shared/shared-writers`（write） | 见 `secret-chip` 与 `portal`，可在 `secret-chip` 建议题（作者归属 `git_emp_001`），**不可见 `org-finance/tax-audit`** |
| `bob` | `git_emp_002`（邮箱对齐） | `org-finance/fin-devs`（write）、`org-shared/shared-writers`（write） | 见 `tax-audit` 与 `portal` |
| `carol` | `git_mgr_003`（异名） | 3 个私有组织全部具备 write 权限 | 见全部 3 个私有仓库 |
| `dave` | `git_auditor_004` | `org-shared/shared-auditors`（**`read` 只读团队**） | 仅见 `org-shared/portal`；写文件必被 Gitea 原生 HTTP 403 拒绝 |
| `eve` | `git_resigned_005` | `org-east` 成员，但 **`prohibit_login=true`** | 被 Gitea 禁止登录，**代理层直接返回 HTTP 403** |
| `frank` | *(无)* | 不存在 | 未映射幽灵账号，**Fail-Closed 返回 HTTP 403** |

---

## 二、一键复现验证

```bash
# 1. 拉起官方 Gitea 1.22 容器
docker compose -f integrations/gitea/docker-compose.yml up -d --wait

# 2. 运行全自动端到端联调脚本（自动灌数 + 起独立 dsh-neigong + 起代理 + 跑 10 项断言 + 自动清理）
node integrations/gitea/verify.mjs

# 3. 清理 Gitea 容器
docker compose -f integrations/gitea/docker-compose.yml down -v
```

---

## 三、10 项实测结果清单

| 编号 | 验证项 | 结论 |
|---|---|---|
| **G01** | 入向 OIDC 发现与对接验通（`/api/admin/auth/oidc/test` + `/api/auth/methods`） | ✅ 通过 |
| **G02** | 异名显式映射对齐（`alice` → `git_emp_001`，`ee_jwt` → `Sudo`） | ✅ 通过 |
| **G03** | 企业邮箱唯一自动对齐（`bob` → `bob@acme.local` → `git_emp_002`） | ✅ 通过 |
| **G04** | 私有组织与仓库横向隔离（4 名在职员工各自精确隔离） | ✅ 通过 |
| **G05** | 越权直查他部门私有仓库议题拦截（原生 HTTP 404） | ✅ 通过 |
| **G06** | 只读团队写代码越权拦截（`dave` 即使通过内功台写确认，Gitea 仍 HTTP 403 拒绝写文件） | ✅ 通过 |
| **G07** | 服务端写确认 + 真实作者归属（建单作者记为 `git_emp_001`，非 `gitea_admin`） | ✅ 通过 |
| **G08** | `prohibit_login=true`（`eve`）与未映射幽灵账号（`frank`）Fail-Closed 403 | ✅ 通过 |
| **G09** | 纯普通员工个人 PAT 直连模式（`user_secret` + `/credentials/:id`） | ✅ 通过 |
| **G10** | 运行时动态禁用 `prohibit_login=true` 实时生效（零权限漂移） | ✅ 通过 |

---

## 四、真实联调记录下的 Gitea 1.22 踩坑记录

1. **不能用「只读团队在私有仓库建 Issue」充当越权写测试**：实测 Gitea 1.22 中只要成员具备 `repo.issues:read`，原生机制允许查看者提交新 Issue（但禁止修改他人 Issue、禁止写代码文件 `POST /contents/{filepath}`）；因此真正的团队写权限边界应以代码写操作或变更他人资源验证。
2. **Gitea `Sudo` 头对 `prohibit_login=true` 用户会直接返回 `200 []` 而非报错**：经实测，`Authorization: token <admin> + Sudo: <prohibited_user>` 并不会像 Redmine 那样返回 `412`，而是返回空列表或隐式继续。**因此绝不能只靠上游 `Sudo` 拦截离职人员，必须在代理层显式核验 `active && !prohibit_login`（已内置在 `legacy-http-proxy -lookup-mode=gitea` 中）**。
3. **封禁高危管理员与发 Token 接口**：开启 `Sudo` 的代理必须拦截 `/api/v1/admin/`、`/api/v1/users/*/tokens` 与 `/api/v1/user/applications/oauth2`，防止模型借助员工上下文越权查看全量用户或签发新应用。
