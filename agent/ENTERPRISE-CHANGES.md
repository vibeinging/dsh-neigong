# ENT-CHANGES — agent 有意偏离上游的清单

> 上游：github.com/deepseek-ai/deepseek-harness（MIT）。同步上游后：`git fetch upstream && git merge upstream/master`，跑 `sh scripts/rebrand-agent.sh` 恢复品牌，再按本清单核对手工项。
> 配套约束：dsh-neigong 依赖 `~/.dsh` 目录、`@deepseek-ai/dsh-typert-protocol` 协议包、`engines.dsh` 兼容检查、`mcp__ent__ent_*` 工具命名。

## 品牌改造（2026-11-13，develop 首轮）

机械替换由 `scripts/rebrand-agent.sh` 执行（幂等；排除 vendor/LICENSE/THIRD_PARTY_NOTICES/BRAND_GUIDELINES/本文件）。映射：

| 上游（旧） | ent（新） |
|---|---|
| 显示名 `DeepSeek Harness`（8 语言 locale、关于面板、协议名） | `ent` |
| 产物名 `deepseek-harness-*`、安装器 `dsh-latest-*` | `ent-*` |
| CLI bin `dsh` | `ent`（**保留 `dsh` 别名**，dsh-neigong 接入脚本与既有文档用 dsh 命令） |
| 上游仓库 URL `github.com/deepseek-ai/deepseek-harness` | **保留不改**（出处如实；脚本有保护占位） |

### 手工项（脚本之外）

1. **更新源自控**：`apps/desktop/scripts/desktop-auto-update-environment.mjs` production 改为 `AGENT_DOWNLOAD_ORIGIN` 环境变量必填（原硬编码 `https://download.deepseek.com`）；feed 路径前缀 `dsh-desk` → `dsh-desk`；`desktopWebsiteInstallerUrl(env, target)` 签名加 env；`desktop-publish-config.ts` 断言改为 origin 合法性 + 与 env 一致。
2. **renderer 内的品牌组件已还原上游（2026-11-13 外观插件化）**：FishLogo.tsx / BrandWordmark.tsx / index.ts / EmptyHero.tsx / SidebarRoot.tsx / Brand.tsx / viewer-brand.tsx 及对应测试、快照、locale（brand.localBuild 8 语言）全部 `git checkout upstream/master` 还原。ent 视觉标识改由 **ent-brand 插件**（`packages/enterprise/brand`）承载：以 priority -1000 抢占 `sidebar.brand.mark` / `sidebar.brand.name` / `conversation.hero.brand.mark` 三个槽位 + `ctx.theme.overrideTokens` 铺 teal `--dsw-*` 令牌（accent #0d9488/#2dd4bf、accentSoft、sidebar 面）。dsh-enterprise-connect 的 BrandMark/面板同理内置 V 标，不再依赖 ui-primitives。
3. **PixelWhale 停用**（唯一保留的 renderer 核心改动）：`ui-brand-official/index.ts` 不再注册 `conversation.hero.frame`（上游点击彩蛋：鲸鱼跃水像素动画）；`home-whale/` 文件保留。CSS 隐藏方案不稳（无稳定选择器），保留这 5 行改动；对应 browser-plugin spec 的 hero.frame 空置断言为 ent 版。
4. **图标**：`resources/icon{,-macos,-windows}.svg` 重画（teal #0d9488 圆角方 + 白 V，与 dsh-neigong favicon 同源）；png 由 sharp 从 svg 渲染；tray-windows.ico 由 `pnpm -C apps/desktop run render:tray-icon` 重渲（icon-windows.svg 里有 `tray-glyph` 组）。
5. **CLI**：`apps/cli` bin 双名（ent 主、dsh 别名）；`args.ts` commander name/usage/description ent 化；`pnpm run gen-cli-help` 已重新生成快照（docs/cli-help*.md）。
6. **README.md / README.zh.md**：重写为 ent agent 定位（fork 声明 + AGENT_DOWNLOAD_ORIGIN 说明 + 开源声明）。

## 明确不做（功能性引用，改了会坏）

- 内部包名 `@deepseek-ai/*`（388 包 + 374 peer 契约 + `plugin-compatibility.ts` 按 `@deepseek-ai/dsh*` 前缀匹配第三方插件 peer —— 改名即废整个插件生态）
- `~/.dsh` 数据目录与 `DSH_HOME`（dsh-neigong 接入依赖 `~/.dsh/profiles/<p>/.npmrc`；定义点 `packages/util/home-paths`）
- `dsh://` 深链 scheme、`engines.dsh` 字段、`DSH_DESKTOP_*` 环境变量名
- `docs/` 深层文档、`promo` 类内容不逐字精修

## 脚本盲区与注意事项

- 显示名替换**有意放过**：`DeepSeek`（公司名，如 "developed by DeepSeek AI" 句式需人工改写语义）、`DSH` 缩写（代码标识符与文案混用，只改了 locale 里 8 语言的 startupAddressInUse 文案）、`dsh-desk`（Phase C 手工改成了 dsh-desk）
- 上游合并后：跑 rebrand-agent.sh → `grep -rn "DeepSeek Harness"` 应只剩 LICENSE/BRAND_GUIDELINES/THIRD_PARTY_NOTICES → 重新生成 cli-help 快照 → 跑受影响测试
- appId 来自构建环境变量（reverse-DNS），发布时可用 `io.github.vibeinging.dsh-neigong`

## 验证轮修复（2026-11-13，两个并行 agent 跑全量测试发现）

产品代码真 bug（改名遗留，已修）：
- `apps/desktop/cli/dsh` 与 `dsh.cmd`：安装后 CLI 启动器仍 exec 旧二进制名（`DeepSeek Harness`/`DeepSeek Harness.exe`）与旧 host 包名——改为 `ent` / `dsh-neigong.exe` + `@deepseek-ai/dsh-desktop-host`
- `prepare-installed-update-runtime.ts`：release-owned 包过滤条件补 `dsh-desktop-host`（installed-update 资格链）
- `publish-desktop-rollout-ci.ts` / `publish-desktop-ci.ts`：生产 environment 构造补注入 `AGENT_DOWNLOAD_ORIGIN`（原硬编码 origin 移除后 CI 会直接抛错）
- `publish-website-ci.ts` / `desktop-publication-summary.ts`：`desktopWebsiteInstallerUrl` 调用点改双参签名
- `desktop-auto-update-environment.d.mts`：手写声明与实现签名同步

**包名例外**：`apps/desktop-host` 的包名由 `@deepseek-ai/dsh-desktop-host` 改为 `@deepseek-ai/dsh-desktop-host`（Electron 内置 host 运行时，随 app 打包、不是插件 peer 面，不影响第三方插件兼容检查；全量 desktop 测试与插件兼容套件均绿）。这是内部包名「整体不改」原则的唯一例外。

测试与快照同步：desktop 13 个 spec 补 `AGENT_DOWNLOAD_ORIGIN` 测试环境（约定用 `https://dl.ent.example`）、expected/ 下欢迎页与 fatal 文案、发布摘要、latest-installer 清单等快照更新；ui-sidebar 4 个组件快照重生成；ui-brand-official 的 hero.frame slot 断言改为「保持空置」。

验证结论：desktop **179 文件 / 2238 测试 0 失败**（连续两轮）；client + CLI 受影响面 **17 文件 / 737 测试全过**；完整 `pnpm run build`（host/client 编译、三端 bundle、web 构建、聚合类型检查）通过。

## 欢迎窗停用 + dsh-enterprise-connect 接管（2026-11-13）

**原则**：对 agent 的修改尽量以插件外挂方案做（用户明确要求）；原生欢迎窗是「无插件区」（无宿主/slot/IPC 白名单），企业登录由新插件 `packages/enterprise/connect` 的 shell.overlay 面板接管。

核心改动（品牌层 3 处，尽量少）：
- `apps/desktop/src/welcome-api.ts` needsWelcome() 恒 false——ent 构建不弹原生欢迎窗，登录职责由插件 overlay 承担
- `apps/desktop/renderer/assets/welcome-brand.svg` 重制为 ent 字标（V 折线 + "ent" + AGENT 徽章；原 SVG 为 deepseek 鲸鱼+HARNESS 矢量字，是品牌脚本盲区）
- `apps/desktop/src/locale.ts` welcomeKeyDescription 8 语言去 DeepSeek/Harness（改通用「配置模型服务」措辞）

**dsh-enterprise-connect 插件**（新 workspace 包 `packages/enterprise/connect/`，cordis 双半插件）：
- host half：设备码登录（POST /api/device/code → 浏览器 → 轮询 /api/device/token）→ 令牌写 credentials → llm-pi-ai 用户设置注册 ent-gateway 路由（`{ baseURL: <server>/v1, apiKeyEnv: ENT_AT_TOKEN, api: 'openai-completions' }`）→ .npmrc 同步企业源
- client half：shell.overlay 全屏 ent 面板（服务器地址输入 → 浏览器授权 → 自动关闭）；sidebar.brand.mark 注册 EntLogo
- **模型 provider 不自建**：利用 llm-pi-ai 已有的自定义路由机制（user settings 声明 `providers` 字典），dsh-enterprise-connect 只写设置不写 adapter

- monorepo 完整构建走 `pnpm build`（scripts/build.ts 分阶段编排：api 包 tsdown 生成 `*/remote` 类型 → tsc -b → 打包）；裸跑 `tsc -b tsconfig.client.json` 会报 ~980 个「找不到 */remote 模块」——那是缺前置阶段，不是代码坏了
- apps/web 的 `pnpm build` 需要先构建 `webworker-runtime`、`ui-theme` 等依赖包（各自 tsdown）；`build:preview` 脚本里有完整依赖链参考
- 桌面 Electron 完整打包（dmg/exe + 签名）在 CI 做，本地验证到类型/单测/渲染层即可

### dsh-enterprise-connect 落地实现（2026-11-13）

插件已按上述设计实现并通过验证。与任务书的偏差与关键决策（代码里有完整注释）：

- **host↔client 通道走 settings 区块而非新增 Typert Remote**：dsh-enterprise-connect 的 client bundle 挂载自产 `/remote` artifact 会被浏览器纯度门拦下（`packages/client/tsdown.client.ts` 的 `GENERATED_REMOTE` 只认 `@deepseek-ai/dsh-*` 前缀，而包名按任务书定为 `@deepseek-ai/dsh-enterprise-connect`；该文件属「不改」区）。改用插件自己的 settings 命名空间 `dsh-enterprise-connect` 当共享状态：面板写 `loginRequest`/`logoutRequest` nonce，host 监听 `settings/document-updated` 消费请求，进度/结果（user_code、username、loginError）写回同一区块，客户端经 `ctx.configForms` 镜像实时读到——这正是 ui-settings-account 桌面 onboarding 的既有模式。全部字段 `.volatile()`（settings 写入门只放行 volatile 字段）。
- **设备码流必须在 host**：dsh-neigong 不发 CORS 头，浏览器直连企业端点会被拦；host 起流、`open`/`xdg-open`/`cmd start` 开浏览器、5s 轮询至 access_token（slow_down +5s，600s 超时，可被新请求中止）。
- **令牌存 credentials ref `ENT_AT_TOKEN`**（任务书写的 `dsh-neigong/token` 不合 REF 语法 `[A-Za-z_][A-Za-z0-9_]*`）；`credentialRef` 不能直接 import（verify-package-dependencies 未把它分类为 host 安全导出），经 duplicate-safe 的 `@deepseek-ai/dsh-brand#brandString` 本地构造同值 branded ref。
- **模型路由**：登录成功后拉 `<server>/v1/models`（Bearer）写进 llm-pi-ai 的 `providers['ent-gateway']`（`api: 'openai-completions'`，模型容量落 pi-ai 默认）；目录拉不到则路由仍注册但无模型，登出经 `settings.mutate` unset 撤销。
- **.npmrc 同步**：与 dsh-neigong token.ts 同语义——profile 目录（`ctx.get('profileContext')?.dir`，缺省用户级）下的 `.npmrc`，只管 `@scope:registry` 与 `//host/npm/:_authToken` 几行，其余行原样保留，0600。
- **sidebar.brand.mark**：official 构建（DSH_CLIENT_BUILD_PROFILE=official）已由 ui-brand-official 占位（单座位，重复注册会 shadow），故 dsh-enterprise-connect 仅在非 official 构建注册 EntLogo——dev 构建也有 V 标。
- **panel 视觉**：自带深色底 + 白卡片（不读主题 token，新员工首屏不依赖主题状态）；`z-index:1000` 压过 desktop-onboarding 的 900；已连接（`username` 非空）时渲染 null，登出后面板自动回来。
- 集成点：`packages/bundle/web-app/cordis.patch.yml` 新增 `dsh-enterprise-connect` 行（`serverUrl: !!js process.env.ENT_SERVER_URL ?? ''` 作预填基线；`npmPath`/`npmScopes` 企业源配置）+ web-app 依赖；`tsconfig.client.json` references。
- 门禁验证全绿：constraints、verify-package-dependencies（97 包）、verify-plugin-entry-exports、README 三门（Model Experience/Summary/Limitations）、publint、oxlint 全仓 0 error、`pnpm run typecheck` 5/5 门、client bundle 纯度（externals 仅 react/react-jsx/ui-primitives 基线）。i18n README 配对 sidecar 已生成（python/sdk 等 165 条 out-of-sync 为存量漂移，与本次无关）。
