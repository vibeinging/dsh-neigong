---
name: ent-legacy-probe
description: 对接没有接口文档的传统老系统（ERP / OA / CRM / MES / C/S 客户端）：通过脱敏 HAR 抓包、浏览器 CDP 观测或静态客户端分析，带证据链测绘接口、鉴权与签名规则，并直接衔接 ent-extension-dev 生成可通过检查的内功台扩展。仅限拥有开发扩展权限的研发/实施人员使用。
---

# 老系统黑盒勘测与扩展生成

当企业要接入的老系统**没有 OpenAPI 文档、原厂失联、或前端存在隐藏签名/租户字段**时，按本技能完成「脱敏勘测 → 范式决策 → 扩展产出 → 硬门禁验证」。

**合规边界：只对企业自有或已获明确授权的系统执行勘测；严禁将真实生产凭据（Cookie / Token / 密码 / 个人隐私）写入交付物或对话。**

---

## 0. 准备勘测工具（按需启用，用完即关）

1. 本能力依赖 DSH 插件 `@dsh-neigong/legacy-probe`（由管理员按研发/实施角色下发，**默认关闭，零上下文占用**）。
2. 开始勘测前，请提醒开发人员在**当前会话**开启所需档位：
   - 对接老 Web / B-S 系统：点击输入框左下角「**老系统勘测**」胶囊选择 **Web 抓包与前端**，或输入 `/probe web`；
   - 对接 Electron / .NET / Java C/S 客户端：选择 **C/S 桌面客户端**，或输入 `/probe desktop`；
   - 也可用 `/probe:` 直接唤起 4 个场景向导（`har-to-extension` / `cdp-auth-trace` / `sandbox-from-har` / `client-inspect`）。
3. 勘测完成后，提醒开发人员执行 `/probe off` 立即释放会话上下文（无活跃会话时后端进程会自动空闲退出）。

---

## 1. 红线：原始抓包必须先本地脱敏

面对任何从浏览器或代理导出的原始 `.har` 文件，**第一步必须调用 `legacy_probe_sanitize_har`** 生成脱敏副本 `*.sanitized.har` 与接口摘要：

- 工具会在本地自动打码 `Cookie`、`Set-Cookie`、`Authorization`、URL 查询中的敏感参数（`token`/`ticket`/`password` 等）及 JSON 中的密码/手机号/身份证值；
- 同时**完整保留** Cookie 键名（如 `JSESSIONID`）、Header 键名、疑似签名/组织头名称（如 `X-SM3-Sign` / `X-Dept-Code`）、URL 路径模板和响应字段结构。
- **后续所有 REA 分析与人工复核一律只读 `*.sanitized.har`**，严禁直接全文读取或回传原始未脱敏 HAR。

---

## 2. 按系统形态执行带证据链的黑盒测绘

无论采用哪一条路线，结论必须严格区分三栏：**「观测事实（附抓包/脚本坐标）」「合理推断」「待人工确认项」**，绝不编造接口路径、状态码或字段含义。

### 路线 A：老 Web 系统（HAR 抓包优先，最稳最轻）

1. 从 `legacy_probe_sanitize_har` 的接口摘要中，筛选与本次业务需求直接相关的接口（**最小权限原则，剔除无关接口**）。
2. 调用 REA Web 抓包分析工具深入核对每个目标接口的：
   - HTTP 方法、路径参数、Query 参数、JSON / 表单请求体、响应体结构与分页包裹层（用于写 `keep` 字段白名单）；
   - 认证方式（Cookie 键名 / Bearer / 自定义 Header / 过期时的 302 或 401 特征）；
   - 隐藏的组织/租户/用户过滤字段（如 `deptCode`、`companyId`、`userId` —— 直接对应内功台 `body_lock` 或 `fill: admin|app`）；
   - **读写属性分类**：只有纯查询才算只读；哪怕名字含 query/check 但会改状态的接口，一律按写操作对待。

### 路线 B：存在前端加密或动态签名（浏览器 CDP 补充）

1. 让开发人员用带本机 loopback `--remote-debugging-port` 的浏览器打开老系统页面（**只读观测，不提交生产变更**）。
2. 用 `list_browser_targets` 确认目标页面，再用 `inspect_web_page` / `observe_web_execution` 与脚本定位追踪请求头签名（SM3 / HMAC-SHA256 / 时间戳 / Nonce）或动态 Token 的生成位置。
3. 明确判断签名算法是否可由内功台网关原生签名模板承接；若算法依赖复杂浏览器环境，优先评估范式 E（端侧 `legacy-local`）。

### 路线 C：传统 C/S 桌面客户端（Electron / .NET / Java）

1. 切换到 `desktop` 模式，使用静态分析工具（`analyze_javascript_application` / 托管程序集元数据检查）提取客户端调用的后端 HTTP/RPC 地址、认证头与数据结构。
2. 优先判断是否可以绕开脆弱的 GUI 点击，直接通过内功台企业连接网关或 Go 服务扩展完成接口级接入；仅当完全无网络接口时再评估 UIA 受控桌面操作。

---

## 3. 映射到内功台 5 种对接范式并产出扩展

拿齐证据后，先向开发人员汇报勘测摘要并确认对接形态，再直接衔接技能 **`ent-extension-dev`** 落地：

| 勘测结论 | 推荐范式 | 直接产出物 |
|---|---|---|
| 服务端网络可达 REST，且可用服务级凭据 + 签名 / `ee_jwt` / `user_secret` | **声明式扩展**（范式 A / B） | `openapi.yaml` + `dsh-extension.json`（标清 `servers`、`credential`、`readOnly`、`fill: admin/app`、`keep`） |
| 需多步编排、老系统非标 OAuth、或需把 `ee_jwt` 映射为切人头（`Sudo` / `X-Redmine-Switch-User`） | **Go 服务扩展 / 透明代理**（范式 B / D） | `dsh-neigong extension init --kind service` 或复用 `extensions/official/legacy-http-proxy` |
| 仅员工本机内网浏览器可达、无独立 API、只能靠员工本人 Cookie | **TS 端侧扩展**（范式 E） | 复制 `extensions/official/legacy-local`，自动填入 `OA_URL`、`SESSION_COOKIE`、只读/写工具及假系统单测 |

---

## 4. 可选：构建离线仿真沙箱零风险联调

若老系统缺少测试环境、不敢在生产库试写操作：

1. 使用第 1 步生成的 `*.sanitized.har`，调用 REA 环境构建能力导出本地离线 `AgentEnv` 仿真沙箱；
2. 先在离线沙箱配合 `dsh-neigong extension dev` 和微应用工作台跑通读取与写前确认流程，再切换至真实内功台网关。

---

## 5. 收口硬门禁（未通过不得宣布完成）

1. 声明式 / 端侧扩展必须通过 `dsh-neigong extension check <目录> --json`（`ok: true`）；服务扩展须通过 `dsh-neigong extension test`；端侧扩展须通过 `npm test`。
2. 复查所有生成文件，确认**零真实 Cookie / Token / 密码 / 个人隐私数据残留**。
3. 输出面向管理员的交付说明，单独列出「观测证据来源」「写操作清单」「需管理员或老系统团队确认的未知项」，并提醒研发执行 `/probe off` 关闭当前会话勘测。
4. 管理员将扩展安装成企业连接后，可继续通过对话调用技能 `ent-app-design` 为业务部门搭建微应用工作台，并为 1～2 个核心只读组件标注 `"home": true` 直出到员工桌面首页。
