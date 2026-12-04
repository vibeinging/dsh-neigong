# Contributing to DSH Neigong (`dsh-neigong`)

欢迎通过 Issue、Discussion 和 Pull Request 参与 **内功台（DSH Neigong）** 的共建。

## 目录与分支约定

- `platform/`：企业服务端控制平面（Go + React + PostgreSQL，详见 [platform/AGENTS.md](platform/AGENTS.md)）
- `agent/`：员工端 Agent 与桌面/Web 客户端（TypeScript monorepo，对上游的偏离记录在 [agent/ENTERPRISE-CHANGES.md](agent/ENTERPRISE-CHANGES.md)）

## 本地开发与验证

### 服务端（`platform/`）

```bash
cd platform
make build      # 前端构建 + 内嵌插件校验 + 编译 Go 单文件
make test       # go vet + go test（需先设置 DSH_NEIGONG_TEST_DSN 指向测试库）
```

开发注意：
- 修改接口时先同步 `platform/server/internal/api/routes.go`，网页端与 Agent 工具共用同一套 handler。
- 数据库迁移文件位于 `platform/server/internal/store/migrations/`，只增不改，禁止修改已合并的迁移文件。
- 如果修改了 `agent/packages/enterprise/connect/`，需在 `platform/connect-plugin/` 下执行 `npm run build`，重新构建并同步更新服务端内嵌插件快照 `platform/server/internal/api/connectpkg/`。

### 客户端（`agent/`）

```bash
cd agent
pnpm install
pnpm run build:check   # 宿主与客户端聚合类型检查
pnpm run build         # 完整构建
```

开发注意：
- 尽量将产品定制放在 `agent/packages/enterprise/` 插件层（如 `connect/` 与 `brand/`），减少对上游核心文件的改动，便于后续合并上游更新。
- 保留 `@deepseek-ai/*` 内部包名、`engines.dsh`、`~/.dsh` 等协议级兼容标识。
- 修改成对维护的中英文文档后，请运行 `pnpm run verify-translation-pairing --write <doc>` 同步 `.i18n.yaml`。

## 提交规范

- 请确保提交中不包含任何 `.env`、真实服务器地址、公司内部信息、私钥、令牌、Cookie 或个人本机路径。
- 遵循本项目的 [DSH Neigong Open Source License](LICENSE)（Apache-2.0 附加商业限制条款；`agent/` 上游基础代码保留 MIT 许可），保留上游版权与 `NOTICE` 归属声明。
