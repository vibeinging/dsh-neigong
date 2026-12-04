# DSH Neigong

English | [中文](README.zh.md)

**DSH Neigong Agent** (`dsh-neigong`, `agent/`) is the employee-side desktop agent for the [DSH Neigong server](../platform/README.md) (`platform/`). It is based on [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness); reasoning and tool calls run locally on each employee's machine.

- Product vision: [VISION.md](../VISION.md)
- Server side: [DSH Neigong server](../platform/README.md) (model gateway, capability center, MCP gateway, audit)
- Deviations from upstream are tracked in [ENTERPRISE-CHANGES.md](ENTERPRISE-CHANGES.md)

## Build & development

```bash
pnpm install          # Node >= 24.9, pnpm 11.x
pnpm run build
pnpm -C apps/desktop build
```

The desktop app is packaged by electron-builder; the update origin must be provided at build time via `AGENT_DOWNLOAD_ORIGIN` (there is no default upstream).

Set `ENT_SERVER_URL` when launching to configure the enterprise server and app index, or enter the server address from the desktop login page. No company server is configured by default. Telemetry and external feedback are disabled until explicitly configured; see [open-source configuration](docs/open-source-configuration.md).

## Open-source notice

Upstream DSH code in `agent/` retains its [MIT License](LICENSE); DSH Neigong's enterprise additions and the combined distribution are licensed under the root [DSH Neigong Open Source License](../LICENSE) (Apache-2.0 with Additional Conditions). Thank you to DSH and [dsh-ee](https://github.com/hikariming/dsh-ee) for the foundations of the client and enterprise server:

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (MIT) — the base implementation; its license and third-party notices are retained
- Internal packages keep their upstream `@deepseek-ai/*` names for third-party plugin compatibility

DSH Neigong is an independent product, not affiliated with DeepSeek. Upstream brand guidelines apply to any use of DSH names and marks.
