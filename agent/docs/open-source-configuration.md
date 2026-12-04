# Open-source configuration

Reference for configuring this distribution without a company deployment.

## Enterprise server

Set `ENT_SERVER_URL` to the server's HTTP(S) base URL before launching the client. The app index is derived as `<ENT_SERVER_URL>/index/dsh-index.json`. Without this variable the app index is empty; use the desktop login page's server settings action to save a server address before signing in. A saved server address is local to the user and is never part of the source distribution. A custom app index can also be supplied through a plugin configuration overlay.

## Feedback and telemetry

The account settings plugin's `contactFormUrl` defaults to empty, which hides feedback and prevents collection of feedback context. Configure an HTTPS form explicitly to enable it. The session telemetry plugin is disabled unless `DSH_TELEMETRY_OTLP_URL` is set. Desktop product telemetry and analytics are disabled unless `DSH_PRODUCT_ANALYTICS_OTLP_URL` is set. These services are separate from the enterprise server; review their destinations before enabling them.

## Builds and releases

Source directories can be built without Git metadata. Their client revision is shown as `source`; a Git checkout uses its commit hash, and release builders can supply `DSH_CLIENT_COMMIT_HASH` explicitly.

Provide your own download origin through `AGENT_DOWNLOAD_ORIGIN` and your own signing and publishing credentials through local configuration or CI secrets. Keep credentials, signing files, database exports, user data and release archives outside the source package. Upstream workflows are retained as inactive templates until this project's release destinations and repository settings are configured. Package scopes and protocol identifiers remain compatible with DSH.
