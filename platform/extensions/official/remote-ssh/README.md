# @dsh-neigong/remote-ssh

内功台官方 L3 严选插件：**远程 SSH 工作区（企业安全加固版）**。

基于 MIT 开源项目 [flymysql/dsh-remote](https://github.com/flymysql/dsh-remote)（v1.6.7）Fork 并完成企业合规与安全加固：

## 企业安全加固项

1. **零遥测外呼**：彻底移除 `lib/telemetry.js` 与每日匿名心跳上报（`flymysql.workers.dev`），`/dsh-remote/telemetry` 固定返回禁用状态。
2. **禁止插件绕过私服自更新**：彻底移除 `lib/auto-update.js`、`lib/update.js`、`lib/self-heal.js` 与 GitHub Releases 后台轮询替换逻辑，版本升级统一由内功台私服 / `neigong-market` 审核与 SHA-256 锁定管控。
3. **移除外网管道安装脚本**：移除 `rw_dsh_install` 中的 `curl/wget https://get.dsh.dev/install.sh | sh` 管道安装分支，仅允许通过企业配置的 `npm`/`pnpm` 源安装。
4. **Fail-Closed 远端沙箱围栏**：将 `remoteSandbox` 默认回退策略由 `danger-full-access` 收紧为 `workspace-write`（解析异常时收紧为 `read-only`），不允许静默关闭远端操作围栏。
5. **去捆绑二进制依赖**：移除内嵌 `node_modules` 中的第三方 SSH 测试私钥夹具，保留标准 npm 依赖清单并通过内功台镜像源受控安装。

## 合规与角色建议

- 信任等级：**L3 高权需审批**（可触达本机 `~/.ssh/config`、SSH Agent、PTY 终端与远程主机执行），建议按研发 / 运维角色按需下发。
- 原上游 MIT 版权归属声明完整保留于 `LICENSE`。
