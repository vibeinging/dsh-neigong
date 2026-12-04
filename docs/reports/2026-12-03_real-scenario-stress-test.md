# 内功台（DSH Neigong）真实老系统与高强度并发红队实测报告

> **实测日期**：2026-12-03  
> **验证方式**：隔离 PostgreSQL 实例 + 单文件二进制 `dsh-neigong` + 未改源码的真实开源容器（Redmine 6 / Gitea 1.22）+ 高保真企业老系统靶场（动态签名费控 ERP / RS256 JWKS `ee_jwt` HR 薪酬 / 无文档古董 OA / 流式与非流式 LLM 上游）+ 真实浏览器管理台全路由验收。  
> **对抗强度**：连续两轮多角色独立 Agent 实测（首轮 6 路 + 二轮 7 路重度压测，覆盖业务员工、红队攻击者、非技术微应用构建者、`legacy-probe` 实施工程师、运维管理员与真实浏览器视觉验收），针对两轮挖出的边界缺陷全部当场修复并完成黑盒复测。

---

## 一、核心量化结论一览

| 测试维度 | 压测强度 / 攻击载荷 | 实测结果（最终加固版） |
|---|---|---|
| **真实开源老系统保权** | Redmine 6（5 角色）+ Gitea 1.22（入向 OIDC + 出向 `Sudo`/PAT），老系统 **0 行源码改动** | **22/22 端到端保权基线通过**（Redmine `12/12` + Gitea `10/10`）；跨部门/私有工单 IDOR **100% 拦回 `HTTP 403`**，离职锁定账号 **`HTTP 401`** |
| **动态签名 + Query/Body `body_lock`** | 15 路并发 HMAC-SHA256 动态签名 + 伪造 `?department=财务部&employee=bob` 查询参数与嵌套 JSON Body | **0 跨部门泄漏**（Query 与 JSON Body 双重强锁回真实员工部门/账号）；500KB 超大报文 **13ms** 安全截断至 64KiB |
| **写前二次确认并发与混沌防重** | 20 路并发写触发去重 + 10 路并发审批 + 10 路并发消费重放 + 写中途 TCP 断连（`io.EOF`） | **20 路去重 = 严格 1 张确认卡**；**10 路并发审批 = `1×200 / 9×409`**；**10 路重放 = 严格 `1/10` 上游执行**；TCP 断连返回「结果不确定」防重警告并抹除内网回环地址 |
| **`ee_jwt` RS256 验签与密钥轮换** | 12 路并发真 RS256 验签 + 伪造 RSA / `alg:none` / HS256 混淆攻击 + 双密钥 JWKS 热轮换 | **12 路并发 0 串号**；全部伪造算法 **`401`** 拒签；密钥轮换期间新旧令牌零中断过渡 |
| **30 路并发 LLM 额度闸门与热离职** | 30 路混合 SSE 流式 + 非流式并发冲 `15,000` 月度限额 + 上游 500 预占回滚 + 离职秒断权 | **`4×200 + 26×429`（入账 `12,000`，0 超额）**；上游 500 预占 **100% 释放**；停用账号后 **2.6ms–4.6ms** 全接口 `401 token_revoked` 并带离职者归属写入审计日志 |
| **私服插件供应链 14 向量红队** | Tar-Slip / 软硬链逃逸 / 520MB Gzip 炸弹 / 10 类 npm 生命周期脚本 / NUL 字节伪装密钥 / 多顶层目录 / 缺 `main` | **14/14 全拦截**；520MB Gzip 炸弹 **4.9ms** 拦截；含 `prepare`/`postinstall`、隐藏密钥或缺入口文件的包强制扣留人工审核 |
| **`legacy-probe` 无文档老系统探针** | 5.62MB / 2,000 条极端 HAR（三重 URL 编码、OAuth `code`、`multipart`、Base64 响应体、截断 JSON、银行卡/手机号）+ 软链逃逸 + 逆向工具阻断 | 5.62MB HAR 脱敏仅 **81.65ms**，敏感字段 **0 残留**；`realpathSync` 阻止软链越界读；`frida`/`ghidra`/`mitmproxy`/`r2_`/`objdump`/`ida_pro` 全封禁；单测 **21/21 PASS** |
| **微应用隔离、20 路并发写与导出安全** | 星河 Demo 防冒名 + 部门规则隔离 + 跨人访问申请审批 + 20 路并发写表 + CSV 公式注入 `=CMD\|...` | **20 路并发写 34–45ms 零丢数据**；CSV 公式注入自动中和；部门微应用单人放行完整保留 `department_rules` |
| **真实浏览器管理台全路由验收** | 16 个管理台路由 + 暗色模式 + `AI 助手`（`⌘J`）侧栏分屏 + `390×844` 移动端 | **0 JS 报错、0 意外 4xx/5xx、0 漏翻 i18n key、0 横向溢出** |

---

## 二、6 大真实业务场景与实测详情

### 场景 1 · Redmine 6（未改源码 Docker 容器，5 角色行级保权）

- **老系统改动**：**0 行**（官方 `redmine:6-alpine` 原版镜像）。
- **验证链路**：`ee_jwt` 三级身份对齐 → `X-Redmine-Switch-User`（通过 [`redmine-adapter`](../../platform/extensions/official/redmine-adapter) / [`legacy-http-proxy`](../../platform/extensions/official/legacy-http-proxy)）以及员工个人 API Key（`user_secret`）。
- **实测角色**：研发工程师（Alice）、财务专员（Bob）、研发主管（Carol）、只读法务审计员（Dave）、已离职锁定员工（Eve）。
- **核心结果**：
  - 私有项目与私有工单隔离 100% 与 Redmine 原生权限一致；Alice 猜 ID 越权读财务私有工单直接返回 **`HTTP 403`** 并原样记录在统一审计与调用日志中；
  - 只读审计员调用写接口被上游直接拒绝，离职锁定账号（Eve）返回 **`HTTP 401`**；
  - 写操作在员工通过 Web/IM 确认卡批准后以**真实员工本人身份**（而非管理员账号）创建工单；
  - 一键复现基线：[`integrations/redmine/README.md`](../../integrations/redmine/README.md)（`node integrations/redmine/verify.mjs` **12/12 PASS**）。

### 场景 2 · Gitea 1.22（未改源码 Docker 容器，入向 OIDC + 出向 `Sudo`/PAT）

- **老系统改动**：**0 行**（官方 `gitea/gitea:1.22` 原版镜像）。
- **验证链路**：入向 OIDC IdP 单点登录发现 + 出向 `ee_jwt` → `Sudo` 代理与员工个人 PAT（`user_secret`）。
- **核心结果**：
  - 研发与财务私有代码仓严格互相不可见；
  - 写操作参数预检在**弹出写确认卡之前**即刻拦截空参数、`../../etc/passwd`、`..\..` 以及多层 URL 编码路径穿越 `%2e%2e%2fetc%2fpasswd`（确认卡增量 `0`），不再给员工弹无效确认卡；
  - 一键复现基线：[`integrations/gitea/README.md`](../../integrations/gitea/README.md)（`node integrations/gitea/verify.mjs` **10/10 PASS**）。

### 场景 3 · 集团费控 ERP（动态签名 + Query/Body `body_lock` + SSE 问数 + 混沌断连）

- **接入形态**：模拟企业典型严防死守的老费控/ERP 系统——要求 `X-Timestamp` / `X-Nonce` / `HMAC-SHA256`（同链路支持国密 `SM3`）动态请求签名、只读 POST 流式 SSE 经营问数（`x-read-only: true` + `x-sse`）、以及行级部门隔离。
- **高强度实测**：
  - **15 路并发动态签名 + 越权参数篡改**：客户端在 Query（`?department=财务部&employee=bob`）与嵌套 JSON Body 同时伪造他人部门和姓名，网关在动态签名前强制按 `inject.body_lock` 将 Query 与 Body 双重覆写为当前真实员工属性，**0 跨部门数据泄漏**；
  - **20 路并发写确认去重 + 10 路并发审批 + 10 路消费重放**：20 个并发相同写请求仅生成 **1 张**确认卡；10 路并发点击同意仅 **1 次 `200`**、其余 **`9×409`**；10 路并发重放同一已批准令牌时上游严格仅执行 **`1/10`**；
  - **写中途 TCP 突然断连（混沌演练）**：上游在接收写请求后强制断链触发 `io.EOF`，网关不盲目重试，直接返回「**结果不确定，请先核实业务系统后再决定是否重试**」并自动将上游报错里的 `http://127.0.0.1:...` 内网回环地址脱敏为 `<internal-url>`；
  - **大报文保护**：500KB 报表响应在 **13ms** 内安全截断至 64KiB 上限，防止撑爆模型上下文。

![多系统真实接入与 ee_jwt 签名密钥管理](../assets/qa-connections-real-systems.png)

### 场景 4 · HR 薪酬休假系统（RS256 JWKS `ee_jwt` 真验签 + 密钥热轮换）

- **接入形态**：上游业务系统不依赖网关代管静态密码，直接拉取内功台 `/.well-known/jwks.json` 公钥对网关实时签发的短期 `ee_jwt`（5 分钟 TTL + `aud` 绑定 + `dept`/`roles` 声明）做真实 RS256 密码学验签。
- **高强度实测**：
  - **12 路并发 RS256 真验签**：多员工并发拉取个人工资条，**0 身份串号**；
  - **JWT 伪造对抗**：自签伪造 RSA 密钥、`alg: "none"`、HS256 公钥混淆攻击全部被 **`401`** 拒签；
  - **双密钥热轮换**：管理员在后台点击「轮换密钥」或调用轮换接口后，JWKS 同时发布新旧公钥，在途旧令牌与新签令牌平滑过渡零中断。

### 场景 5 · 无文档老 OA 探针 `@dsh-neigong/legacy-probe`（极端 HAR 脱敏与防逃逸）

- **业务场景**：面对缺少 OpenAPI 文档、混合 Cookie/动态签名/多步跳转的古董内网 OA，由具备 `extensions.develop` 权限的实施工程师借助官方只读探针扩展沉淀接口草案。
- **极端压测与安全红线**：
  - **默认关闭会话门禁**：未显式开启探针门禁前严禁采集，多会话间门禁状态 100% 隔离；
  - **5.62MB / 2,000 条极端 HAR 压测**：脱敏总耗时仅 **81.65ms**，完整覆盖相对路径 `Location`/`Referer`、**三重递归 URL 编码跳转参数**、URL Query 级 OAuth `code`（且不误伤 JSON 业务状态码 `"code": 0`）、`multipart/form-data` 表单凭据、截断/非法 JSON 正则兜底、Base64 编码响应体解码脱敏再回写、JSON 数组内 `Basic` 凭据、手机号/身份证/银行卡号；
  - **防软链接逃逸与逆向工具封禁**：`legacy_probe_read_spill` 与 `cwdAllow` 全面切换 `realpathSync()` 按真实物理路径防越界；`profiles.js` 大小写不敏感封禁 `frida`/`ghidra`/`mitmproxy`/`r2_`/`radare`/`objdump`/`ida_pro`/`ida64`；
  - 单元测试：`npm test` **21/21 PASS**（84ms），且官方市场包与服务端内嵌包 SHA-256 100% 一致。

### 场景 6 · 30 路并发额度风暴、热离职秒断权、私服供应链红队与微应用治理

- **30 路混合 SSE + 非流式 LLM 额度风暴**：给压测账号设置 `15,000` Token 月度上限，同时发起 30 路混合流式/非流式并发推理（单次 3,000 Token）。实测精确返回 **`4×200 + 26×429`**，实际入账 **`12,000` Token（0 超额）**；上游返回 HTTP 500 时在途预占额度 **100% 即刻回滚**。
- **热离职毫秒级全域断权与归属审计**：管理员禁用员工账号瞬间，已颁发的 Access Token 在 **2.6ms–4.6ms** 内全线失效——`/mcp`、`/v1/chat/completions`、`/api/me/calls/connection`、`/api/connect` 统一返回 **`401 token_revoked`**，且审计日志 `MCP 鉴权拒绝` 精确记录离职员工姓名、部门、令牌前缀与 `user_disabled=true`；Refresh Token 宽限期后被重放时整族令牌立即吊销。

![统一审计日志：热离职秒拒归属、禁调工具拦截与写前确认全留痕](../assets/qa-audit-unified-mcp.png)

- **私服插件供应链 14 向量对抗**：
  - 拒绝入库（400）：Tar-Slip（`../../escaped.txt`）、软链接/硬链接逃逸、520MB Gzip 压缩炸弹（**4.9ms** 即刻阻断）；
  - 强制扣留人工审核（`status=pending`，禁止 `?publish=1` 直发）：全套 10 种 npm 生命周期脚本（`preinstall`/`install`/`postinstall`/`prepare`/`prepublish`/`prepack` 等）、NUL 字节（`\x00`）绕过伪装的明文密钥、多顶层目录隐藏凭证文件（`evil_root/leak.js`）、缺失声明 `main` 入口文件。

![应用审核队列：拦截含 prepare 远程脚本、NUL 伪装密钥与多顶层目录泄漏的恶意插件包](../assets/qa-review-supply-chain.png)

- **微应用数据隔离、20 路并发写与暗色/分屏管理台验收**：
  - 部门微应用支持员工提交单人访问申请，部门审阅人批准后以行锁原子追加 `scope.users` 且**完整保留 `department_rules`**，个人私有应用严格返回 `404` 不可见；
  - 微应用内置数据表经受 **20 路并发写**（34–45ms 零丢行），CSV 导出自动中和 `=CMD|...` 公式注入，15 类畸形导入 Fuzz 零 500；
  - 真实浏览器走完 16 个管理台路由，暗色模式 `/admin/im` 展开 `AI 助手`（`⌘J`）侧栏与 `390×844` 移动端均做到 **0 JS 报错、0 卡片溢出、0 漏翻 key**。

![暗色模式 IM 渠道页与展开 AI 助手侧栏分屏实测](../assets/qa-im-dark-assistant.png)

---

## 三、两轮对抗中关闭的关键加固项（共 27 项）

通过两轮真实红队与混沌压测，我们在发版前提前消灭了以下深层隐患（均已合入主干代码并补齐回归单测/集成测试）：

1. **供应链防线加固**：封堵私服 Tar-Slip / 软硬链穿透；将全部 10 类 npm 生命周期脚本升级为强制人工审核；堵死 NUL 字节短路与多顶层目录逃逸绕过密钥/体积扫描；拦截缺失 `main` 入口包；`extension check` 补齐断链/循环 OpenAPI `$ref` 检测与非 `secret` 字段默认值明文密钥检测。
2. **并发一致性与防重**：引入并发在途额度预扣与上游失败自动回滚（根治高并发击穿月度限额）；写确认卡增加参数哈希去重与一次性消费原子锁；将 `io.EOF` 纳入 `outcomeUnknown()` 防止写中途断连被误重试。
3. **身份边界与隐私脱敏**：`inject.body_lock` 同步锁定 OpenAPI Query 参数并为内置星河 Demo 补全 `body_lock`；MCP 写确认前置执行必填项、基础类型及多层 URL 编码路径穿越校验；统一对上游错误响应和日志剥离 `127.0.0.1` 回环地址；`mcp.auth_denied` 补全被吊销/离职员工归属；`legacy-probe` 补齐 `realpathSync` 防软链逃逸、6 类极端 HAR 脱敏盲区与 `profiles.js` 逆向工具清单。
4. **管理台治理与体验**：统一 `/api/admin/audit` 与 MCP/连接/离职拦截审计视图；开放员工本人 `/api/me/calls/*` 与部门微应用访问申请闭环；修复暗色模式 `/admin/im` 对比度、展开 `AI 助手` 侧栏时的卡片与表单容器自适应排版，以及全部中英文 i18n 键覆盖。

---

## 四、本地一键复现命令

```bash
# 1. 真实开源老系统 Docker 保权基线（Redmine 6：12/12，Gitea 1.22：10/10）
node integrations/redmine/verify.mjs
node integrations/gitea/verify.mjs

# 2. 官方 legacy-probe 探针安全脱敏与门禁单测（21/21）
cd platform/extensions/official/legacy-probe && npm test

# 3. 服务端核心协议、供应链扫描、权限矩阵与并发测试
cd platform/server && go vet ./... && go test ./internal/... ./cmd/...
```
