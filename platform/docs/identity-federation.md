# 企业身份枢纽与跨系统权限对接架构指南（Identity Federation）

内功台（DSH Neigong）的定位是**企业 AI 主身份枢纽与统一保权网关**：不强迫既有老系统改造用户表或重写权限系统，而是以 **「入向多源同步 → 内部精细治理 → 出向 6 范式按人保权」** 三层机制承接企业全部异构系统。

---

## 一、入向：多身份源共存与 SCIM 2.0 入转调离推流

### 1. 一人多外部身份源绑定（`user_identities`）

传统企业常同时存在 **AD/LDAP（电脑域控）+ OIDC/飞书/钉钉/企业微信（日常办公）+ HR/IDaaS 主数据**。内功台通过独立的 `user_identities` 表支持同一个自然人同时挂接多套外部身份（`ldap` / `oidc` / `feishu` / `dingtalk` / `wecom` / `scim`），并在 OIDC 登录时优先按 `user_identities` 定位账号，避免本地/LDAP 账号向 OIDC 平滑迁移时的同名冲突。

- 管理 API：
  - `GET /api/admin/users/{id}/identities`
  - `POST /api/admin/users/{id}/identities`
  - `DELETE /api/admin/users/{id}/identities/{identId}`

### 2. 标准 SCIM 2.0 推流接口（`/scim/v2/*`）

供北森、Moka、用友/金蝶 HR、竹云、宁盾、Authing、Okta、Entra ID 等上游系统标准推送「入职 / 调岗 / 工号变更 / 离职停用」：

| 接口 | 能力说明 |
|---|---|
| `GET /scim/v2/ServiceProviderConfig` | RFC 7643 能力声明 |
| `GET /scim/v2/Users` | 支持 `filter=userName eq "..."` / `externalId eq "..."` / `emails.value eq "..."` |
| `POST /scim/v2/Users` | 建号（按平台已启用的 LDAP/OIDC 自动推导 `auth_source`，支持 `?auth_source=` 显式指定）、校验 `externalId` 唯一性、同步主部门任职树、绑定 `user_identities(provider=scim)`，并自动写入 `employeeNumber` → `employee_no`、`costCenter` → `cost_center` |
| `PUT / PATCH /scim/v2/Users/{id}` | 支持 `PatchOp` 更新资料、主部门（即使已开启正式任职管理 `appointments_managed` 也能真正切换主岗并保留兼岗）、工号；**收到 `active: false` 时毫秒级停用账号、吊销会话、清除按人连接凭据并记入审计** |
| `DELETE /scim/v2/Users/{id}` | 安全离职停用（保留审计留痕） |
| `GET /scim/v2/Groups` | 将企业多级部门树暴露为只读 SCIM Groups |

> **鉴权要求**：携带具备 `users.manage` 权限的 Bearer / API 客户端令牌（`Authorization: Bearer <token>`）。

---

## 二、内控：工具级部门授权与转岗权限卫生

### 1. 工具级「角色 + 部门子树」双重收紧

同一企业连接下可以按工具精细收权（`PATCH /api/admin/connections/{id}/tools/{name}`）：

- **部门限定（`department_ids`）**：自动涵盖所选部门及全部子部门；
- **角色限定（`roles`）**：同时匹配员工的**全局角色**、**对应部门任职上的部门角色（`Appointment.RoleIDs`）**与**项目组角色**，彻底打通兼岗与项目制场景。

### 2. 转岗遗留权限复核与一键收权（防止 Permission Creep）

员工主部门变更（如从财务部转岗至研发部）时：

- `PUT /api/admin/org/users/{id}/appointments` 自动返回 `transfer_leftovers` 核查摘要，且日常巡检接口 `GET /api/admin/attention` 也会主动上报 `transfer_leftovers` 告警（覆盖 LDAP/飞书/SCIM 自动调岗场景）；
- 管理员可在员工详情抽屉（或调用 `GET /api/admin/users/{id}/transfer-audit`）一目了然地看到该员工超出当前部门任职范围的**跨部门单独放行资产（`scope.users`）**、**失效连接上的个人托管凭据**以及**失效连接上的外部账号映射（`user_connection_identities`）**；
- 点击「一键收回全部遗留权限」（`POST /api/admin/users/{id}/transfer-cleanup`），原子清除个人放行（完整保留原资产 `department_rules`）、个人凭据与外部账号映射，并记录 `user.transfer_cleanup` 审计日志。

---

## 三、出向：对接企业异构业务系统用户体系（平台级外部账号映射）

面对企业里 10～30 套各自独立的用户表（工号 `EMP00821`、ERP 操作员编码 `F_ZS01`、老系统内部 ID 等），内功台提供统一的 **平台级连接外部账号映射表（`user_connection_identities`）** 与 **Fail-Closed 门禁**：

### 1. 映射模式与 Fail-Closed 门禁（`spec.identity_map`）

- `mode`：`explicit`（仅查平台映射表，最严）| `user_field`（按同步来的用户扩展字段如 `employee_no`）| `email` | `username`；
- `require_mapped: true`：**Fail-Closed 强拦截**——同时覆盖 **OpenAPI 与 MCP** 两类企业连接；未映射外部账号的员工在进入上游请求与写确认卡之前即被网关直接拦截，写入 `mcp.identity_unmapped` 审计，绝不降级成共享管理员账号；
- `impersonate_header`（可选）：如 `X-Redmine-Switch-User` / `Sudo` / `X-Legacy-User`——网关洗去客户端伪造的同名头后直接注入已校验的 `ext_id`（自动启用 Fail-Closed，按人隔离 MCP 会话池，且禁止搭配易重名的 `mode: "username"`）；
- **模板变量空值自动 Fail-Closed**：`body_lock` / `query_lock` / 动态签名模板中任何 `{{user.*}}`（如 `{{user.field.employee_no}}`、`{{user.ext_id}}`）对当前员工解析为空值时，网关自动阻断调用，杜绝空字符串下推老系统触发全表查全公司数据；
- 同一连接下 `external_user_id` 具备数据库级唯一约束，彻底杜绝两名员工被误绑到同一个老系统操作员账号。
- 管理接口支持单条绑定与 **CSV 批量导入**（`POST /api/admin/connections/{id}/identities/bulk`）。

### 2. 丰富的模板变量与 `ee_jwt` Claims

- **`body_lock` / `query_lock` / 动态签名模板**全部支持：
  `{{user.id}}`、`{{user.username}}`、`{{user.name}}`、`{{user.email}}`、`{{user.department}}`、`{{user.primary_dept}}`（主岗精确部门名）、`{{user.primary_dept_id}}`、`{{user.ext_id}}`、`{{user.ext_username}}`、`{{user.ext_dept_id}}`、以及任意员工扩展字段 `{{user.field.<key>}}`（如 `{{user.field.employee_no}}`、`{{user.field.cost_center}}`）。
- **`ee_jwt`（RS256 JWKS）**可按连接勾选额外声明：
  `dept`（主部门名）、`departments`（结构化主岗 + 兼岗数组）、`roles`、`idp_sub`、`ext_id`（含 `ext_username`/`ext_dept_id`）、以及受 `field_keys` 白名单过滤的 `fields`。

### 3. 连接保权安全分级（管理台自动标示）

| 等级标识 | 含义 | 适用建议 |
|---|---|---|
| `l3_user_identity` | **L3 按人实名保权**（`ee_jwt` / `user_secret` / `oauth` / 代理切人头 / 端侧 Cookie） | 生产核心读写系统首选 |
| `l2_gateway_lock` | **L2 网关强制锁权**（`body_lock` / `query_lock` 强锁操作人或部门） | 仅支持全局 AK/SK 的老 ERP/OA |
| `l1_shared_readonly` | **L1 共享只读**（仅开启只读工具、无按人身份） | 公共字典、公告、公开目录查询 |
| `l0_shared_write_risk` | **风险：共享写未锁权**（无按人身份、无 `body_lock` 且开启了写工具） | 管理台标红预警，强烈建议补齐按人身份或 `body_lock` |
