# ee_jwt：企业连接的身份透传（接入指南与协议说明）

> 上半部分（§0～§5）是**第三方系统接入指南**——你要把企业系统的能力接入 dsh-ent 智能体平台时读的。下半部分（§6 起）是协议细节与实现对照。
> 对方系统的适配层样例在 [extensions/official/ee-jwt-adapter](../extensions/official/ee-jwt-adapter)。

## 0. 接入总览：你只需要懂 ee_jwt

把系统接入 dsh-ent 后，全公司员工的 AI 助手（终端里的智能体）就能直接调用你的接口。三条路径按你系统现状选：

| 你们系统的现状 | 怎么接 | 你要做的 |
|---|---|---|
| 已是 MCP server | 管理员直接注册为「企业连接」 | 验 ee_jwt（本文）+ 最小权限数据库账号 |
| 有 HTTP API（有/能写 OpenAPI 文档） | OpenAPI 导入，每个 REST 接口自动变成 AI 工具 | 同上 |
| 只有数据库 / 老系统 | 包一个约 200 行的 MCP server（生态有参考模板） | 同上 |

其余全是行业标准（MCP 协议、OpenAPI 规范）。**ee_jwt 是你唯一需要理解的平台特有机制**：员工在 AI 助手里触发调用 → 平台转发请求到你的服务，请求头里带着该员工的一次性 JWT。你不用做账号体系、不用发密码、不用接 SSO——信任平台身份，一次接入全公司可用。

## 1. 令牌怎么到达你的服务

每次转发工具调用时，dsh-ent 为当前员工**现签**一个 5 分钟有效的 JWT：

```
GET /api/orders?limit=10          ← 员工的 AI 发起的调用
Authorization: Bearer <ee_jwt>    ← 默认放在这个头
X-Custom-Header: <ee_jwt>         ← 或者：连接配置里指定了自定义头名
```

每个请求一个新令牌（`jti` 不同），不要缓存复用。连接若同时配了共享凭据（如 API Key），两者各占一个请求头并存。

## 2. Claims（员工令牌）

RS256 签名的 JWT。头部带 `kid`，标明用的是哪一把钥匙。

| 声明 | 内容 |
|---|---|
| `iss` | dsh-ent 的访问地址（系统设置里的「访问地址」；没填时按请求推断，生产环境请填上，否则可能不稳定） |
| `aud` | 你声明给管理员的 audience：连接里填的 `audience`，没填就是连接标识 |
| `sub` | 员工在 dsh-ent 里的 id（字符串，**不会变，认人用它**） |
| `preferred_username` | 用户名 |
| `name` | 显示名 |
| `email` | 邮箱，没有就不带 |
| `iat` / `nbf` / `exp` | 签发时间、生效时间、过期时间。`exp - iat` 固定 300 秒 |
| `jti` | 每个令牌不同的随机串 |
| `dept` | 部门。连接里打开了才带 |
| `roles` | 角色标识的数组。连接里打开了才带 |
| `idp_sub` | 员工在企业目录或统一登录里的标识（LDAP 的 DN、OIDC 的 `sub`）。打开了、而且员工是从那里来的才带——你方系统已有账号映射时用它对齐 |

每次调用现签，不缓存：员工调了岗，下一次调用的 `dept` 就是新的。

### 系统令牌（无员工身份）

健康检查、保存配置前的连通性测试、Webhook 回调转发用的是系统令牌：`sub="system"`、`sys=true`、`name="dsh-ent"`，其余同上。你的服务应区分对待——系统令牌只允许执行管理性/无数据面的操作。

## 3. 验签（四件事，缺一不可）

1. 只接受 `alg` 为 `RS256` 的令牌。
2. 从 `https://<dsh-ent>/.well-known/jwks.json` 取公钥（不需要登录），按头部的 `kid` 找到对应的那把，验签。
3. 检查 `exp` 没过期。
4. 检查 `iss` 是这台 dsh-ent，`aud` 是自己。**`aud` 必须查**，否则 dsh-ent 给别的系统签的令牌也能拿来调这个系统。

验过之后按 `sub`（首选，稳定）或 `idp_sub`、`preferred_username`、`email` 找到自己系统里的用户，后面的权限判断照旧。

用现成的 JWT 库（Spring Security、`jose`、PyJWT 等）配 JWKS 地址即可。不想引入依赖的，[适配层样例](../extensions/official/ee-jwt-adapter/main.go)用 Go 标准库写了完整的验签，一百行出头。

### 最小验签示例（Node.js）

```js
import { createRemoteJWKSet, jwtVerify } from 'jose'

const JWKS = createRemoteJWKSet(new URL('https://ee.company.com/.well-known/jwks.json'))

export async function authenticate(req) {
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  if (!token) throw new Error('missing token')
  const { payload } = await jwtVerify(token, JWKS, {
    algorithms: ['RS256'],
    audience: 'your-service-audience',   // 必须与连接配置一致
    issuer: 'https://ee.company.com',
  })
  return payload   // payload.sub / .name / .dept / ...
}
```

### Python 示例

```python
import jwt
from jwt import PyJWKClient

jwks_client = PyJWKClient('https://ee.company.com/.well-known/jwks.json')

def authenticate(auth_header):
    token = auth_header.removeprefix('Bearer ')
    key = jwks_client.get_signing_key_from_jwt(token).key
    return jwt.decode(token, key, algorithms=['RS256'],
                      audience='your-service-audience',
                      issuer='https://ee.company.com')
```

## 4. 拿到身份之后：数据权限怎么做

**不要**把令牌里的身份字段拼进业务 SQL；推荐在数据库层收口（PostgreSQL RLS 模式）：

```sql
ALTER TABLE crm.contracts ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON crm.contracts
  USING (owner = current_setting('app.user'));
```

```js
// 每个请求开始时：把验签得到的员工身份注入数据库会话，然后才执行 AI 生成的查询
await client.query("SELECT set_config('app.user', $1, true)", [payload.sub])
```

越权行在数据库层就不存在——无论上层逻辑（包括 AI 生成的自由 SQL）怎么写。

### 安全清单

- [ ] 校验签名 + `exp` + `iss` + `aud`，一个都不能少
- [ ] 用 `sub`（或 `idp_sub`）认人，不要用 `name`/`preferred_username`（会重名、会改）
- [ ] 系统令牌（`sub=system`）单独限制能力范围
- [ ] 不相信请求体/查询参数里任何自报的员工身份字段——身份只来自验签后的 claims
- [ ] 你给 dsh-ent 的数据库账号只授最小权限（只读优先）

## 5. 给管理员的对接参数（你提供）

| 参数 | 说明 | 示例 |
|---|---|---|
| 接入地址 | MCP server URL 或 OpenAPI 文档地址 | `https://crm.company.com/mcp` |
| audience | 你验签时要求的 `aud` | `crm-service` |
| 身份头 | 默认 `Authorization: Bearer`，可自定义 | `X-CRM-Token` |
| 附加 claims | 需要平台额外携带的字段 | `dept`、`roles`、`idp_sub` |
| `x-read-only`（OpenAPI 连接） | POST 接口在 operation 上声明 `"x-read-only": true` 即被当作只读工具：默认可用、不走写确认。问数/GraphQL 这类「POST 但只读」的查询接口必填 | 见 `e2e/tests/35-db-agent.mjs` 内嵌的参考实现 |

### 端到端参考

`e2e/tests/35-db-agent.mjs` 是问数场景的完整可运行参考（mini db-agent + PG RLS + ee_jwt 验签）：两名员工调同一个查询工具，数据库 RLS 按 ee_jwt 注入的身份各只返回自己的行；`set_config` 冒充与写操作被词法黑名单拒绝；绕过平台直连服务返回 401。

---

## 6. 在连接里打开（配置对照）

连接原来只有一份管理员配的共享凭据，源系统分不清是谁在调。现在连接上可以再开一层**员工身份**，和共享凭据并存（各放一个请求头）：

| 方式 | 适用 | 每次调用带什么 |
|---|---|---|
| `ee_jwt` | 企业自研系统，或愿意加一层适配的系统 | dsh-ent 为当前员工现签的 JWT，5 分钟有效 |
| `user_secret` | 员工各有 API token 的系统 | 员工自己在连接页面填的 token，按人加密存放 |

权限仍由源系统判定，dsh-ent 只负责告诉它「是谁」。

企业连接 → 编辑 → 「员工身份」。存在连接的版本内容里：

```json
{
  "type": "openapi",
  "url": "https://oa.acme.internal/api",
  "auth": { "type": "header", "header": "X-API-Key" },
  "user_auth": { "mode": "ee_jwt", "header": "", "audience": "oa", "claims": ["dept"] }
}
```

| 字段 | 说明 |
|---|---|
| `mode` | `ee_jwt` 或 `user_secret` |
| `header` | 放在哪个请求头。空则 `Authorization: Bearer <值>`；填了就把值原样放进这个头。不能和共享凭据用同一个请求头 |
| `audience` | 只用于 `ee_jwt`：令牌的 `aud`。空则用连接标识 |
| `claims` | 只用于 `ee_jwt`：额外带哪些员工信息，可选 `dept`、`roles`、`idp_sub`，默认都不带 |
| `hint` | 只用于 `user_secret`：告诉员工这个凭据去哪里拿 |

MCP 连接和 OpenAPI 连接都支持。MCP 连接开了员工身份后，每位员工各用各的上游会话。

> 保存前「试连」：`ee_jwt` 会用页面上的连接标识作为 `aud`（填了 `audience` 则用配置值），所以对方校验 `aud` 的连接也能在保存前试通。`user_secret` 的员工凭据要保存连接后才能填，试连只测共享凭据。

## 7. 密钥和轮换

- 第一次用到时生成一把 RSA-2048 密钥。私钥用 `DSH_NEIGONG_SECRET_KEY` 加密后保存在数据库里，几个副本共用。
- 企业连接页面（有连接用了 `ee_jwt` 时）显示签发方、JWKS 地址和钥匙列表，可以「轮换密钥」。
- 轮换是平滑的：新公钥马上出现在 JWKS 里，**过 10 分钟才开始用它签名**，这段时间仍用旧钥匙签。对方系统多半缓存着 JWKS，这样它们有时间取到新公钥，不会出现「新令牌验不过」的空档。
- 换下来的公钥继续在 JWKS 里公开 24 小时，已经签出去的令牌照常能验。
- 已经有一把钥匙在排队时，再点「轮换」不会再生成新的。
- 对方系统按 JWKS 地址取公钥、按 `kid` 选钥匙即可，轮换时不用改任何配置。几个副本各自每分钟重读一次密钥，到时间一起换。
- 这是例行轮换，不是紧急吊销：怀疑私钥泄露时，还要同时更换主密钥并重新部署。

## 8. user_secret（员工各自的 API token）

- 员工在连接的页面上看到「我的凭据」，填自己的 token。只加密存在 dsh-ent，不下发到员工电脑。
- 没填的员工调用这个连接的工具时，请求不会发出去，工具结果里告诉他去哪个页面填。
- 管理员在连接页面能看到哪些员工填了、什么时候填的，可以逐个收回；看不到内容，也看不到末尾几位。
- 员工被停用（包括企业目录同步时停用）时，他按人存的凭据一起删掉。连接被删除时，上面所有员工的凭据一起删掉。
- MCP 连接同步工具清单时没有「当前员工」，用的是点同步的管理员自己的凭据，所以管理员要先填自己的。

## 9. 记录

- 连接的调用记录多了一列，写明这次带的是哪种员工身份。
- 填、删、收回凭据和轮换密钥都进审计（`connection.credential_set` / `credential_delete` / `credential_revoke` / `ee_jwt_rotate`），不记凭据内容。

## 10. 实现对照与待办

- 签发：`server/internal/api/user_identity.go`（员工令牌）、`server/internal/api/service_ext.go`（系统令牌）；算法与 JWKS：`server/internal/eejwt/`。
- [plugins.md](./plugins.md) §7 里留给后面批次的：`oauth`、同一连接存多份共享凭据、写操作的服务端确认、清单（`dsh-extension.json`）里的 `credential.mode`。
