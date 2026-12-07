# 内功台严选市场（`neigong-market`）

面向企业的 **DSH 严选插件与行业装机包目录** · 在线访问：**https://market.neigong.mediaprogram.cn** · 只读 npm 源：**`https://market.neigong.mediaprogram.cn/npm/`**。

上游社区市场（如 `dsh-market`）已收录 7,400+ 个社区插件，但混杂大量未声明兼容版本、纯娱乐主题，甚至暴露未鉴权本地 HTTP 路由或关闭沙箱的危险包。`neigong-market` 将社区生态与 DSH 原厂包作为原料，通过**自动化静态安检 + 人工行业选型 + 版本 SHA-256 锁定**，已精选 **42 个真实可验证插件**（7 个 L1 `@deepseek-ai/*` 原厂包 + 33 个 L2 社区严选包 + 2 个 L3 服务端内嵌官方包 `@dsh-neigong/legacy-probe` 与基于 MIT 加固改写的 `@dsh-neigong/remote-ssh`）、**4 套行业装机包**、**5 套微应用模板** 与 **6 套企业技能**。

## 四大行业装机包（Industry Packs）

| 行业包 | 适用企业形态 | 代表能力 |
| --- | --- | --- |
| **传统企业与办公** | 制造、商贸、集团型企业（老 ERP / 费控 / CRM + Windows C/S 软件） | 审批前风险问询、项目台账记忆、纯本地知识库检索、术语表翻译、老旧 Windows UIA 受控操作 |
| **视频与内容制作** | 影视、MCN、新媒体与创意工作室 | 19 步短视频生产流水线、多模态识图、生图网关、正版图库校验、默认仅存草稿的投稿助手 |
| **软件与研发团队** | 互联网与软件工程团队 | 逐块 Diff 审查、方案选区批注、测试失败精准定位、收尾自检哨兵、红队对抗评审、远程 SSH 加固接入、项目记忆 |
| **安全与基础底座** | 全行业默认推荐底盘 | 遥测敏感脱敏、验证回执、回合与文件就地回退、纯本地三段式记忆 |

## 安全分级（Trust Tiers）

- **`L1` 原厂底座**：DSH 官方原厂扩展包（`@deepseek-ai/*`）与内功台官方微应用模板（`.ent-app.json`）。
- **`L2` 严选通过**：已下载真实 npm tarball 并通过自动化静态安检（零密钥/敏感文件命中、零 `preinstall`/`install`/`postinstall` 脚本、零未鉴权 HTTP 路由提示、零沙箱绕过特征命中），锁定版本与 SHA-256。
- **`L3` 高权 / 服务端内嵌**：包含服务端二进制内嵌、支持纯离线安装的官方高权组件（`@dsh-neigong/legacy-probe` 与 MIT 开源加固 `@dsh-neigong/remote-ssh`）或涉及桌面 UIA / 外部投递的组件，建议管理员按岗位授权开启。

## 一键对接私有部署与多源架构

- **1 个系统自带读写源 + 多个外部只读源**：私有化内功台（`dsh-neigong`）自带 `/npm/` 读写源托管企业内部作用域（`@company` 等）；在严选市场点击**「对接到私有部署」**并输入企业服务器地址后，市场链接将私有端配置页面唤起并确认把 `https://market.neigong.mediaprogram.cn/npm/` **追加**为外部只读源之一，与企业原有 Nexus / Artifactory / `npmmirror` 并行按顺序回源，互不覆盖。
- **纯离线 / 零外呼**：企业也可保持「不绑定」零外呼模式，从严选市场下载 `.ent-app.json` / `.SKILL.md` / `.tar` 依赖闭包摆渡包，在管理后台通过「本地文件导入」审核上架。

## 本地重新运行安检与构建

```bash
node neigong-market/scripts/audit-build.mjs
```

脚本会实时拉取上游元数据与每个候选包的真实 npm `.tgz`，逐包执行解包安检并重新生成：
- [index.json](index.json) — 标准 Format-1 `dsh-index.json`（直接被 `platform` 消费）
- [packs.json](packs.json) — 行业装机包定义
- [audit-report.json](audit-report.json) — 上游基线统计与逐包 SHA-256 安检证据
