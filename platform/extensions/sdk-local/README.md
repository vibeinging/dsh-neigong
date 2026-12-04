# @dsh-neigong/extension-local：端侧扩展 SDK

端侧扩展是跑在**员工自己电脑上**的扩展（[docs/plugins.md](../../docs/plugins.md) §8）：一个 npm 包，起一个本机 MCP 服务，Agent（员工终端、Claude Code、Codex）直接调它，用员工自己的登录态访问没有接口、只在内网、只认员工身份的老系统。dsh-neigong 服务端不运行它。

复制 [official/legacy-local](../official/legacy-local) 就能开始。

```ts
import { defineExtension, ExtError } from "@dsh-neigong/extension-local";

export default defineExtension({
  id: "acme/legacy-oa",
  version: "0.1.0",
  name: { zh: "老 OA", en: "Legacy OA" },
  package: "@acme/legacy-oa-local",
  tools: [
    { name: "list_forms", description: "列出待办", readOnly: true, handler: async () => [...] },
    // 没标 readOnly：执行前先经 dsh-neigong 让员工在网页上确认
    { name: "submit_leave", description: "提交请假单", params: [{ name: "days", type: "number", required: true }], handler: async (args) => "已提交" },
  ],
});
```

入口里 `extension.serveStdio()`，Agent 的 MCP 配置写 `{"command": "npx", "args": ["-y", "@acme/legacy-oa-local"]}`。

## SDK 替你做的

- **MCP 服务**（stdio）：`initialize`、`ping`、`tools/list`、`tools/call`。
- **写操作确认**：没标 `readOnly` 的工具执行前调 dsh-neigong 的 `POST /api/local/confirm`，员工在网页上同意、同样的参数再调一次才执行；没配 dsh-neigong 或连不上就不执行。
- **审计回报**：每次调用后把扩展、版本、工具、耗时、成败报给 `POST /api/local/audit`，不带参数和返回内容。
- **错误码**：`throw new ExtError("authorize" | "forbidden" | "unavailable" | "invalid" | …, "说明")`，SDK 变成带 `code` 的工具结果。内部异常不把堆栈交给模型。
- **webSignIn**：弹出系统自己的登录页，员工照常登录，等指定的 cookie 出现后存在本机（`~/.dsh-ent/local/<扩展>/cookies.json`，权限 600），之后用 `cookieHeader(store.load(), url)` 带上。浏览器用 Playwright（可选依赖），`channel: "chrome"` 可以用本机装的 Chrome。

协议见 [docs/extension-protocol.md](../../docs/extension-protocol.md) §9。

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_NEIGONG_URL` | dsh-neigong 的地址 |
| `DSH_NEIGONG_TOKEN` | 员工的接入令牌（dsh-neigong「我的令牌」里建） |
| `DSH_NEIGONG_HARNESS` | 调用方：员工终端（`dsh`）/ `claude-code` / `codex`。员工终端自己有审批卡，默认设置下不再要服务端确认 |
| `DSH_NEIGONG_LOCAL_HOME` | cookie 存在哪，默认 `~/.dsh-ent/local` |

## 命令

```
dsh-ent-local manifest dist/extension.js -o dsh-extension.json   # 生成清单，再用 dsh-neigong extension check 检查
dsh-ent-local tools dist/extension.js                               # 列出工具
dsh-ent-local call dist/extension.js list_forms '{"status":"pending"}'
```

开发时用 `node --watch dist/index.js` 改了就重启。

## 这是弱保证

本机进程可以不问、不报（[docs/plugins.md](../../docs/plugins.md) §13 待定 2）。SDK 让正常写出来的扩展默认就问、就报；要求所有调用都经过服务端的企业，只用声明式和服务扩展。
