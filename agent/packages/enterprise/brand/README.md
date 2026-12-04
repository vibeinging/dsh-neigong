---
description: "The DSH Neigong product identity as one plugin: monochrome vector mark, independently crafted light and dark themes, and new conversation header."
kind: "reference"
---

# @deepseek-ai/dsh-enterprise-brand

English | [中文](README.zh.md)

## Summary

This plugin applies the DSH Neigong visual identity. The sidebar hides its brand row while keeping the native toggle. Empty conversations show the monochrome vector mark above the task question. Light and dark themes are crafted separately with neutral surfaces and tactile controls. Window titles use `内功台` or `DSH Neigong`. Upstream UI stays unchanged.

The mark's inner axis breathes subtly in a calm cycle; reduced-motion users see the static mark.

## Model Experience

### Nothing the model sees changes

#### What the model sees

No prompt text, tools, or model routes are contributed. This plugin only renders brand art and theme tokens.

#### What it is for

Keeping the DSH Neigong visual identity out of the fork's core files, so upstream UI components merge cleanly. Token names follow the enterprise server's brand-theme vocabulary, so a server-side brand configuration and this built-in layer speak the same language.

## Known Limitations and Deferred Work

- The task question reflects the local hour at render time.
- Browsers without `:has()` support show both the task question and the upstream headline.
