---
kind: upgrade-guide
description: "移除内置默认目的地后，按需配置企业服务器地址、反馈链接、遥测端点和发布源。"
---

# 配置开源默认值

[English](guide.md) | 中文

## 变更

本发行版不再预设企业服务器、应用市场索引、反馈表单、遥测采集端或远端发布目标。账号设置插件的 `contactFormUrl` 为空时隐藏反馈入口；未配置 `DSH_TELEMETRY_OTLP_URL` 或 `DSH_PRODUCT_ANALYTICS_OTLP_URL` 时，对应采集服务保持禁用。上游 CI 发布任务已停用，npm 基线打包与发布脚本要求显式传入 `--registry`。

## 迁移

1. 通过 `ENT_SERVER_URL` 或桌面企业连接设置提供企业服务器地址；如需在不设置启动变量的情况下使用插件索引，请显式覆盖插件市场配置。
2. 如需启用反馈或遥测，请显式配置 `contactFormUrl`、`DSH_TELEMETRY_OTLP_URL` 或 `DSH_PRODUCT_ANALYTICS_OTLP_URL`。
3. 启用远端发布或安装更新验收任务前，请先配置自己的发布目标、`--registry` 与测试环境。
