# Ent enterprise connect

English | [中文](README.zh.md)

The desktop plugin connects the employee's Ent account to the enterprise capability catalog, dedicated app sessions, skills, workbench and tools. The Server distribution embeds the same desktop and browser bundles.

Employees can sign in with their enterprise username and password or register with an invitation code directly in the workbench. Selecting the server address below the form opens its field in enterprise connection settings. The desktop saves the device grant after authentication.

Employees search one app catalog and see enabled entries under installed apps. Creators choose how an app opens. Dedicated chats pin the role and instructions to the published version at launch.

The enterprise catalog pins the approved version of each required plugin. If automatic upgrades are enabled, the terminal follows the published catalog while it runs. For signed versions, the terminal verifies the signature and the package manager checks the exact tarball integrity before activation. Strict installation requires a Host that supports the integrity check. The local diagnostic reports required versions the terminal could not verify or install.

When no server is configured, the login form offers server settings before sign-in. Set `ENT_SERVER_URL` at launch or save an address locally; an empty configuration does not send enterprise requests or bind existing credentials to a new server.

## Personal meetings

An administrator selects Feishu Minutes or Tencent Meeting recordings in the app editor and publishes the app. An employee can connect a personal account in the connector directory or paste a recording link in the app's task dialog. Plain meeting notes can be used immediately. For an existing conversation, open the app name, complete authorization and choose **继续复盘** to resume that conversation.

Install the platform's official CLI on the desktop host. The plugin uses Feishu's `lark-cli minutes +detail --transcript` with a user identity and Tencent's `tmeet record content --action transcript --share-url`. The first Feishu connection requires confirmation of the employee's CLI application and the two Minutes read scopes. Company and employee identity determine each CLI's credentials directory. [Feishu CLI](https://github.com/larksuite/cli) · [Tencent Meeting CLI](https://meeting.tencent.com/meeting-cli/index.html)

## Model Experience

An app configured for personal meetings can call `read_meeting_transcript` with a post-meeting link. The plugin checks the current enterprise permissions and returns the transcript to the conversation's configured model. A source that requires authorization returns instructions for continuing in the same session.

## Known Limitations and Deferred Work

Transcript access requires platform permission and an available recording. The tool accepts up to 128 KiB of transcript per meeting. Live attendance and unattended processing with the desktop offline would require additional capabilities.

## Personal documents

Administrators publish **飞书文档** and **腾讯文档** separately as desktop document connectors. Each connector has its own audience and delivery setting. Employees open **能力中心 → 连接器**, authorize each platform on their PC, then paste a link into an ordinary conversation. Apps can reference the published connectors and reuse the same employee grants. The desktop requests Feishu's `docx:document:readonly` scope in the employee's Feishu profile. For Tencent Docs, **去腾讯授权** opens the system browser. The desktop requests only `docs:read`, receives the authorization code on loopback, exchanges it using PKCE, and saves the verified grant in the employee’s desktop credential store. Existing manual connections continue to work. The connector can renew an expired access token when Tencent issues a refresh token.

The `read_shared_document` tool accepts Feishu Docx and Wiki text pages and Tencent Docs Word and SmartCanvas share links. It reads documents linked by the signed-in employee in the current ordinary or configured dedicated app conversation. In a running dedicated app conversation, **去腾讯授权并继续任务** resumes that same session once its own grant succeeds. Authorization from the connector directory connects the account, and an unsent task stays in the editor. Each read checks connector availability and the employee identity before and after the provider call. Dedicated app sessions also check the app configuration. The document body is available to the model selected for that conversation.
