# 内功台老系统勘测工作台（`@dsh-neigong/legacy-probe`）

面向**企业 IT 研发与实施人员**的内功台定制插件（DSH 兼容，基于开源 `rea-agents` 深度裁剪适配）。仅用于**对接无文档传统老系统**的实施阶段，**不建议面向普通业务员工全员下发**。

## 为什么不直接裸引社区 `dsh-rea`？

1. **进程级安全隔离**：强制以 `REA_MCP_TOOL_FAMILIES=browser,electron,javascript-runtime,managed,application,session` 启动上游进程，从源头彻底不加载 `frida`、`native`（Ghidra/IDA/GDB）、`android`/`adb`、`firmware`、`pcap` 等 13 个高敏工具族；再叠加会话级三档切换（`web` / `desktop` / `all`）与 `*_build_*` 硬封禁。
2. **真·按会话惰性门禁 + 懒启动回收**：安装后默认关闭（**0 工具 Schema 注入、0 后台子进程、0 内存常驻**）；任一会话开启时才以 `REA_MCP_OUTPUT_SCHEMA_PROFILE=off` 极速拉起，全部会话关闭后空闲 60 秒自动退出。
3. **内置本地 HAR 凭据脱敏守卫**：提供 `legacy_probe_sanitize_har` 本地工具，在喂给 REA 或大模型前 1 秒打码 `Cookie` / `Authorization` / `Set-Cookie` / `password` / 手机号 / 身份证号，同时**完整保留 Cookie 键名、Header 键名、签名特征、URL 与 JSON 字段结构**；超长结果自动落盘防撑爆上下文。
4. **直连内功台扩展交付闭环**：内置 5 个中文 `/` 向导（`/probe:screen-scout`、`/probe:har-to-extension`、`/probe:cdp-auth-trace`、`/probe:sandbox-from-har`、`/probe:client-inspect`），与服务端 `creative.use`（使用创造模式）权限下的系统技能 `ent-field-engineer` + `ent-legacy-probe` + `ent-extension-dev` 联动，直接产出可通过 `dsh-neigong extension check --json` 的声明式扩展或 `legacy-local` 端侧扩展。
5. **Electron 与 Node 24.23.0 原生兼容**：内置 Node 版本强检与多路径探测，自动处理 Electron 宿主 `ELECTRON_RUN_AS_NODE=1`。

## 快速使用

- **可视化操作**：点击输入框左下角「**老系统勘测**」胶囊切换当前会话模式、运行环境体检或打开 5 大对接向导。
- **快捷向导**：在输入框输入 `/probe:` 选择场景模板，填完参数预览后一键插入草稿并自动开启推荐模式。
- **命令行**：
  - `/probe` 或 `/probe on [web|desktop|all]` — 开启当前会话勘测
  - `/probe 帮我分析 ./oa.har` — 开启默认 Web 模式并立刻执行首轮分析
  - `/probe status` — 查看当前会话模式与工具上下文开销
  - `/probe doctor` — 检查 Node 版本、REA 依赖、安全工具族隔离与进程状态
  - `/probe off` — 关闭当前会话勘测并释放上下文

## 运行测试

```bash
npm test
```

## 打包与分发（管理员）

1. 在 `platform/` 目录执行一键测试与打包：
   ```bash
   make legacy-probe
   ```
   产物将输出到 `platform/dist/dsh-neigong-legacy-probe-0.1.0.tgz` 及 `dsh-neigong-legacy-probe.sha256`。
2. 在内功台管理后台「**应用商城管理 → 上传本地 `.tgz` 包**」上传上述 `.tgz`，并同步其上游依赖 `rea-agents`（支持内置 npm 私服闭包镜像与纯离线 `.tar` 摆渡）。
3. 在应用商城可见范围中将其限定为 **IT 研发 / 实施项目组 / 已开通「使用创造模式（`creative.use`）」功能权限的团队或员工**（不建议对普通业务员工开放）。
4. 推理流量经内功台统一模型网关 `/v1` 走企业私有模型，避免老系统抓包结构外流。
