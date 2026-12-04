# 企业品牌（网页 logo 与名称）

> 2026-11-14 更新：服务端不再接管 Agent 终端（DSH）的外观样式（侧栏 logo / 名称、首屏标题、整套配色均已下线）。
> 只保留网页自己用的企业名称与 logo（登录页、管理台等 dsh-ent 网页展示）。在「系统设置 → 企业品牌」里改。

## 1. 还能配什么

| 位置 | 设置项 | 说明 |
|---|---|---|
| 企业名称 | `brand.name`（≤ 24 字） | 网页上展示的企业名；目录里也随 `brand.name` 下发给接入插件做兜底显示 |
| 网页 logo | logo 上传（`PUT /api/admin/brand/logo`，公开读 `GET /api/agent/brand/logo`） | PNG / SVG，≤ 256 KB，位图会引导裁成方形 |
| logo 外形 | `brand.logoShape` | `circle` 圆形 / `rounded` 圆角方形 / `plain` 原样，只影响网页上的展示 |

- 名称不能用「DeepSeek Harness」全名（上游品牌规范）。
- `brand.enabled` 关掉后目录里不下发 `logo_url` / `logo_shape`，网页回退到默认样式。
- 品牌数据随 `/api/agent/catalog` 的 `brand` 段下发（`enabled`、`name`、`logo_url`、`revision`、`logo_shape`），改动会让目录 ETag 变化。
- logo 只能在网页上传（`brand.logoRev` 不能经 Agent 修改）。

## 2. 让 Agent 调

管理模式下用 `ent_settings` 的 put 动作，`changes` 按设置层级写，例如：

```json
{ "brand": { "enabled": true, "name": "星河科技", "logoShape": "rounded" } }
```

## 3. 验证

- Go：`TestBrandLook`（名称与外形的校验、目录下发、关闭品牌）、`TestBrandCatalogRevision`（logo 轮换与 ETag）、`TestBrandUploadValidation`（上传校验）。
- Agent 终端的外观（logo / 名称 / 首屏标题 / 配色）不再由 dsh-ent 管理，需要个性化的员工请自行使用 DSH 的个人品牌插件。
