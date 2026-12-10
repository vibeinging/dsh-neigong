---
name: neigong-desktop-qa
description: >-
  Run document-driven, AI-operated native desktop click testing for DSH-Neigong
  by spinning up a zero-pollution isolated sandbox (ephemeral Postgres, Go server,
  mock ERP, and native Electron DSH-Neigong window) and driving the real desktop
  GUI step-by-step via cua-driver or computer-use tools according to
  docs/testing/agent-desktop-qa.md. Use whenever the user asks to test the
  desktop app, run UI click regression, verify new desktop features on the real
  machine, or capture real desktop QA screenshots.
---

# Neigong Desktop QA（文档驱动的 Agent 实机桌面点击测试）

本 Skill 指导你在本机以**真实用户视角**操控原生 `DSH-Neigong` 桌面客户端窗口完成端到端点击测试，**禁止**编写脆弱的硬编码 DOM/Playwright 选择器脚本替代真机点击。

## 何时使用

- 用户要求「做一下桌面点击测试」「跑一下真机测试」「回归一下桌面端 UI」「用电脑操作测试新功能」时。
- 你刚修改了 `agent/apps/desktop`、`agent/packages/enterprise/connect` 或 `platform/server` 中影响桌面端体验的功能，需要上机实测并截图验收时。

## 强制前置与安全红线

1. **先读剧本**：读取 [docs/testing/agent-desktop-qa.md](../../../../docs/testing/agent-desktop-qa.md) 确定本次要执行的用例（全量 `TC-01` ～ `TC-07` 或指定子集）。
2. **先读操控规范**：若当前环境使用 `cua-driver`，先确认遵守 `cua-driver` 的 `list_windows` → `get_window_state` → `run_steps` → `screenshot_out_file` → `end_session` 闭环；若使用 `orca computer` 等其他 GUI 驱动，按对应驱动规范操作。
3. **绝对零污染宿主机**：
   - 严禁修改 `~/.dsh`、`~/.dsh-neigong`、`~/.npmrc` 或操作用户已打开的 `/Applications/DSH Desktop.app`。
   - 必须使用 [scripts/qa-env.mjs](./scripts/qa-env.mjs) 拉起隔离沙箱，并严格绑定其返回的 `desktopPid` 与 `windowId`。

## 标准执行步骤

### 1. 拉起隔离沙箱（后端 + 原生 `DSH-Neigong` 窗口）

```bash
# 从空白未配置状态起步（用于 TC-01 完整登录流程）
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs up --persona none

# 或直接以指定角色启动（emp_alice / dept_lead / emp_bob / admin）
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs up --persona emp_alice
```

从输出的 JSON 中提取 `runDir`、`shotsDir`、`serverUrl`、`desktopPid`、`windowId` 与测试账号密码（默认 `NeigongQA-2026!`）。

### 2. 用 Computer-Use 工具逐步操作真实桌面窗口

以 `cua-driver` CLI（或同名 MCP 工具）为例，所有调用共用一个命名会话（如 `"session":"neigong-qa"`）：

```bash
# 确认目标窗口
cua-driver list_windows '{"pid":<desktopPid>,"session":"neigong-qa"}'

# 定向读取无障碍树（拿到 element_token，如 s0000001:14）
cua-driver get_window_state '{"pid":<desktopPid>,"window_id":<windowId>,"query":"登录|服务器|团队权限|创造模式","session":"neigong-qa"}'

# 批量执行点击/输入并增量观察
cua-driver run_steps '{"session":"neigong-qa","pid":<desktopPid>,"window_id":<windowId>,"steps":[...],"observe":{"since":"latest"}}'

# 在每个检查点落盘 PNG 截图并用 read_file 亲自审阅
cua-driver get_window_state '{"pid":<desktopPid>,"window_id":<windowId>,"include_accessibility_tree":false,"screenshot_out_file":"<shotsDir>/tc01-desktop-login-workbench.png","session":"neigong-qa"}'
```

> **提示**：Electron 窗口若对后台合成点击返回 `background_unavailable`，优先使用无障碍 `element_token` 点击；在用户已授权实机点击测试的前提下，可在 `run_steps` 中启用 `"foreground_fallback":true`。

### 3. 角色切换与后台事件触发（无需手工折腾数据库）

```bash
# 切换桌面端登录角色（仅重启沙箱桌面窗口，约 3 秒）
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs switch --persona dept_lead

# 模拟跨部门调岗（TC-06）
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs transfer-user --username emp_alice --dept 研发平台部

# 模拟管理员内网推送客户端新版本（TC-07）
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs push-release --version 9.9.0
```

### 4. 清理与出报告（强制收尾）

```bash
cua-driver end_session '{"session":"neigong-qa"}'
node .agents/skills/neigong-desktop-qa/scripts/qa-env.mjs down
```

核对 `qa-env.mjs down` 返回的 `"hostSafety": { "untouched": true }`，用 `read_file` 复核所有检查点截图，并按 [docs/testing/agent-desktop-qa.md](../../../../docs/testing/agent-desktop-qa.md) 第六节模板输出带截图证据的实机测试报告。
