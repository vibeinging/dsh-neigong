# Redmine 老系统服务扩展适配器（redmine-adapter）

基于 [`extensions/sdk-go`](../../sdk-go) 实现的生产级服务扩展适配器，用于在**不修改 Redmine 源码**的前提下，完成内功台（DSH Neigong）与老系统 Redmine 的**用户体系对齐**和**原生权限完整保留**。

## 两种运行模式

| 模式 | 启动参数 | 适用场景 | 身份与权限链路 |
|---|---|---|---|
| **身份对齐切人（默认）** | `-mode=shared` | 员工零配置，统一由服务端托管管理员服务密钥 | `dsh-neigong` 现签 `ee_jwt` → 适配器三级身份对齐 + 实时核验 Redmine `status==1` → `X-Redmine-API-Key` + `X-Redmine-Switch-User` |
| **员工个人凭据** | `-mode=user_secret` | 零管理员密钥托管，极简最小权限 | 员工在「我的凭据」填入个人 Redmine API Key → `dsh-neigong` 加密托管并单次透传 → 直接以员工本人 Key 调用 |

## 三级 Fail-Closed 身份对齐（`shared` 模式）

1. **显式映射表（`user_map`）**：按 `idp_sub → sub → preferred_username → email` 查找管理员配置的 JSON 映射（如 `{"alice":"legacy_emp_001"}`），解决“一人多号 / 老系统与内功台用户名不一致”。
2. **唯一企业邮箱反查**：未命中映射表时查询 `/users.json?name=<email>&status=*`，仅当精确匹配唯一账号时采信；出现多账号重名直接拒绝。
3. **可选同名兜底**：默认关闭（`allow_username_match=false`），避免用户名重名或回收复用导致串权。
4. **强制在职核验**：无论走哪一级解析，均核验 Redmine 目标账号 `status == 1`（活跃）；锁定/离职账号（`status == 3`）或未映射账号一律返回 `forbidden`，绝不静默回退为管理员身份。

## 快速运行

```bash
# 模式 A：身份对齐切人模式（默认）
DSH_NEIGONG_URL=http://127.0.0.1:8080 EXTENSION_URL=http://127.0.0.1:9101 \
  go run . -mode=shared -addr=127.0.0.1:9101

# 模式 B：员工个人 API Key 模式
DSH_NEIGONG_URL=http://127.0.0.1:8080 EXTENSION_URL=http://127.0.0.1:9102 \
  go run . -mode=user_secret -addr=127.0.0.1:9102
```

在管理后台「企业连接 → 安装扩展」填入服务地址即可完成预检与安装；`create_issue` 默认作为写工具关闭，启用后受内功台服务端写操作二次确认保护，且创建出的工单作者真实归属该员工（而非管理员）。
