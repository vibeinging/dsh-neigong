---
kind: upgrade-guide
description: "Configure your own enterprise server address, feedback link, telemetry destinations, and release origins after open-source default removal."
---

# Configure open-source defaults

English | [中文](guide.zh.md)

## Change

This distribution no longer presets a company enterprise server, app market index, feedback contact form, telemetry collector, or remote release destination. Feedback is hidden until the account settings plugin has a nonempty HTTPS `contactFormUrl`, and telemetry collectors remain disabled unless `DSH_TELEMETRY_OTLP_URL` or `DSH_PRODUCT_ANALYTICS_OTLP_URL` is configured. Upstream CI release jobs are disabled and the npm baseline script requires `--registry`.

## Migration

1. Provide your enterprise server address through `ENT_SERVER_URL` or desktop enterprise connection settings, and set an explicit plugin-market overlay if an index is required without the launch variable.
2. Configure `contactFormUrl`, `DSH_TELEMETRY_OTLP_URL`, or `DSH_PRODUCT_ANALYTICS_OTLP_URL` explicitly if feedback or telemetry is needed.
3. Configure your own release destinations, `--registry`, and test infrastructure before enabling remote publication or qualification jobs.
