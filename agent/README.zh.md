# 内功台

[English](README.md) | 中文

**内功台客户端**（项目标识 `dsh-neigong`，位于 `agent/` 目录）是[内功台服务端](../platform/README.md)（`platform/`）配套的员工端桌面 Agent。基于 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 开发；推理与工具调用在员工本机执行。

- 产品愿景：[VISION.md](../VISION.md)
- 服务端：[内功台服务端](../platform/README.md)（模型网关、能力中心、MCP 网关、审计）
- 对上游的有意偏离记录在 [ENTERPRISE-CHANGES.md](ENTERPRISE-CHANGES.md)

## 构建与开发

```bash
pnpm install          # Node >= 24.9, pnpm 11.x
pnpm run build
pnpm -C apps/desktop build
```

桌面应用由 electron-builder 打包；构建时必须通过 `AGENT_DOWNLOAD_ORIGIN` 提供更新源地址（没有默认上游）。

启动时设置 `ENT_SERVER_URL` 可配置企业服务器和应用索引，也可以在桌面登录页填写地址。默认不连接任何企业服务器。遥测与外部反馈须显式配置后才启用，见[开源配置说明](docs/open-source-configuration.zh.md)。

## 开源声明

`agent/` 中的上游 DSH 基础代码保留 [MIT 许可证](LICENSE)；内功台新增的企业集成层及整体分发遵循仓库根目录的 [DSH Neigong Open Source License](../LICENSE)（基于 Apache-2.0 附加商业限制条款）。感谢 DSH 和 [dsh-ee](https://github.com/hikariming/dsh-ee) 为客户端和企业服务端提供基础：

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）——基础实现；其许可证与三方声明原样保留
- monorepo 内部包保留上游 `@deepseek-ai/*` 命名，以兼容第三方插件

内功台是独立产品，与 DeepSeek 无隶属关系。涉及 DSH 名称与标识的使用遵循上游品牌规范。
