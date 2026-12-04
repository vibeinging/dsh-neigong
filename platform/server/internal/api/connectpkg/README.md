# 员工接入插件的分发文件

桌面内置插件和企业接入包都使用 `agent/packages/enterprise/connect`。Agent 构建一次 Host、浏览器页面、样式和图片，Server 按企业替换模块名、生成配置，再把同一份文件装入 npm 包。员工的凭据不进入安装包。

在两个项目相邻的工作目录执行 `cd platform/connect-plugin && npm run build` 会重新构建 Agent 并同步此目录。源码位于其他目录时可设置 `AGENT_ROOT`。只检出 Server 的构建机使用此目录随仓保存的快照，`node build.mjs --verify` 在 `platform/connect-plugin` 下核对每个分发文件的 SHA-256。同步时连同 `snapshot.json`、`client-manifest.json` 和 `assets/` 一起交付。

工作台的数据类型、表单和图表等纯函数维护在 Agent 的 `packages/enterprise/connect/src/workbench.ts`。构建会将编译后的 JavaScript 和类型写到 Server 的 `platform/connect-plugin/src/shared/`，供管理台和兼容测试使用。快照校验同时检查这两个文件，在有 Agent 源码时也核对源码摘要。

`platform/connect-plugin/src` 中的旧实现仍用于已有兼容测试。新功能在 Agent 插件维护，Server 打包只读取上述快照。当前 DSH 宿主支持能力中心和会话保留接口。旧宿主需要先升级到支持这些接口的 DSH 版本。
