# Configure open-source defaults

Existing deployments should provide their own enterprise address through `ENT_SERVER_URL` or desktop enterprise connection settings. This distribution no longer supplies a company server or app index. Set an explicit plugin-market overlay if an index is required without the launch variable.

Feedback is hidden until the account settings plugin has a nonempty HTTPS `contactFormUrl`. Session telemetry requires `DSH_TELEMETRY_OTLP_URL`; desktop analytics and product telemetry require `DSH_PRODUCT_ANALYTICS_OTLP_URL`. Without these destinations the corresponding collectors are disabled.

Upstream CI jobs are disabled. Configure this project's release destinations and credentials before enabling them. The npm baseline pack/release script requires `--registry`. Installed-update qualification fixtures use example destinations; configure and review your own test infrastructure before running remote publication.
