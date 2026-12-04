---
description: "内功台（DSH Neigong）产品视觉标识的统一插件：单色纯矢量标识、独立设计的亮暗双主题和新会话页头。"
kind: "reference"
---

# @deepseek-ai/dsh-enterprise-brand

[English](README.md) | 中文

## Summary

本插件应用内功台（DSH Neigong）的视觉标识。侧栏隐藏品牌行并保留原生展开收起按钮。新会话在任务提问上方显示单色纯矢量标识。亮暗双主题独立设计，采用中性层次表面与克制触感控件。窗口标题按语言使用 `内功台` 或 `DSH Neigong`。上游 UI 保持原样。

标识内芯以舒缓节律微弱呼吸；启用系统「减少动态效果」后显示静态标识。

## Model Experience

### 模型看到的内容不变

#### 模型看到什么

不贡献任何提示词、工具或模型路由。本插件只渲染品牌元素与主题令牌。

#### 它是做什么的

把内功台（DSH Neigong）的视觉标识从 fork 的核心文件里挪出来，让上游 UI 组件干净合并。令牌名沿用企业服务端品牌配置的词汇，服务端品牌下发与本内建层说同一种语言。

## Known Limitations and Deferred Work

- 任务提问按渲染时的本地时间选取。
- 不支持 `:has()` 的浏览器会同时显示任务提问与上游标题。
