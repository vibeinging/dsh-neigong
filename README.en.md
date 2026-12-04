<div align="center">

<img src="docs/assets/logo.svg" alt="DSH Neigong (内功台)" width="64" height="64" />

# DSH Neigong (内功台)

**Enterprise Private AI Agent System — Connect existing systems. Build any new AI app.**

*Open-source & self-hosted, without costly custom dev: connect existing ERP, Finance & CRM to add AI capabilities in place, and launch new workflows for invoice audit, procurement quote comparison, video review & R&D troubleshooting in minutes—keeping data, secrets, permissions & spend inside your intranet.*

**Single-binary self-hosting · 4 industry starter packs · Zero legacy rewrite · Air-gapped ready**

<p>
  <a href="README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="https://vibeinging.github.io/dsh-neigong/">Live Website</a> ·
  <a href="https://neigong.mediaprogram.cn">Live Demo</a> ·
  <a href="https://github.com/vibeinging/dsh-neigong/releases/latest">Desktop App (Mac / Win)</a> ·
  <a href="#company-scenarios-one-foundation-every-industry">Scenarios</a> ·
  <a href="#how-it-works-how-6-traditional-apis-become-a-live-ai-app">How It Works</a> ·
  <a href="#enterprise-security-data-stays-in-workflows-stay-governed">Security</a> ·
  <a href="#control-plane-built-to-stay-governed-after-rollout">Product</a> ·
  <a href="#self-host-in-3-minutes">Deploy in 3 Minutes</a> ·
  <a href="#community--contact">Community</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-DSH%20Neigong%20(Apache--2.0%2B)-10A37F?style=flat-square&labelColor=171A19" alt="License: DSH Neigong Open Source License (Apache-2.0 with Additional Conditions)" height="20" /></a>
  <a href="platform/README.md"><img src="https://img.shields.io/badge/Server-Go%201.27%20%2B%20PostgreSQL-2B302E?style=flat-square&labelColor=171A19" alt="Server: Go 1.27 + PostgreSQL" width="182" height="20" /></a>
  <a href="agent/README.md"><img src="https://img.shields.io/badge/Client-DSH%20Compatible-2B302E?style=flat-square&labelColor=171A19" alt="Client: DSH Compatible" width="142" height="20" /></a>
  <a href="platform/deploy/README.md"><img src="https://img.shields.io/badge/Deploy-Single%20Binary%20%2F%20Air--Gapped-10A37F?style=flat-square&labelColor=171A19" alt="Deploy: Single Binary & Air-Gapped" width="208" height="20" /></a>
</p>

<br />

<img src="docs/assets/hero-demo.gif" alt="DSH Neigong dual-layer 3D showcase: Admin Console MCP gateway hosting SM3 signing, body_lock, and write confirmation alongside live ERP Procurement, Finance Expense Audit, and CRM Renewal employee workbenches" width="100%" />

<sub><b>Dual-Layer Live Product Demo</b>: The back layer (<code>platform/</code> Admin Console &amp; MCP Gateway) hosts encrypted credentials, SM3 signing, <code>body_lock</code> data scoping, and server-side write locks; the front layer (<code>agent/</code> Employee Live Workbench) reads local Excel quotes, PDF invoices, and meeting notes alongside live legacy ERP, Finance, and CRM panels.</sub>

</div>

---

## Why DSH Neigong?

> **Why "Neigong" (内功)?**  
> Another standalone chat box won't fix how a company actually runs. Real operational leverage lives in the legacy corners nobody can rewrite or throw away—old ERPs, expense portals, CRMs, undocumented desktop tools, local spreadsheets, and siloed IM apps. *Neigong* means internal strength: instead of adding a flashy surface layer, DSH Neigong wires every corner of your existing stack into one governed AI foundation so permissions, secrets, data, and workflows actually connect from the inside out (see [VISION.md](VISION.md)).

Enterprise AI stalls on two realities: confidential invoices, vendor quotes, and source code cannot be sent to public cloud AI, while commissioning custom AI middleware on top of existing **ERP, Expense, CRM, OA, and MES** systems routinely costs **hundreds of thousands of dollars and 3–12 months** per integration.

**DSH Neigong** solves both tracks with one self-hosted dual-layer system — **upgrading existing traditional systems in place with zero source-code edits, and assembling new department AI apps in minutes**:

| Dimension | Custom Enterprise Rewrite | Cloud Chatbot / Workflow Platforms | **DSH Neigong** |
| --- | --- | --- | --- |
| **Legacy System Integration** | Heavy middleware & UI rewrite, 3–12 months | Basic webhooks; complex auth needs custom glue | **Zero legacy rewrite**: expose a handful of existing APIs with native OpenAPI / MCP / AK-SK & SM3/SHA256 signing |
| **Data & Write Safety** | Bespoke RBAC & approval plumbing per system | Shared workspace keys, data leaves intranet, risky writes | **Intranet-only · Zero client secrets**: `body_lock` + `ee_jwt` enforce org scope; **writes pause for human confirmation** |
| **Local File & Desktop Fusion** | Requires building & maintaining a desktop app | Browser-only; cannot read local sheets or contracts | **Local-first execution**: reads local Excel / PDF / code / notes and fuses them with live ERP / CRM data |
| **New Department Apps** | Slow backlog & fragile cross-env upgrades | Plain chat box; staff still copy-paste into old UIs | **Skill-assembled `.ent-app.json` micro-apps** (Agent Chat + Live Panels + Write Confirm Card) rolled out in 3 minutes |
| **Industry Fit & Plugin Safety** | No unified ecosystem; heavy intranet ops | Unvetted public plugin sprawl & security risks | **4 one-click industry packs** (Enterprise / Video / Engineering / Gov Air-Gap) + `neigong-market` **L2/L3 static scan & `.tar` ferry** |

---

## Company Scenarios: One Foundation, Every Industry

Like an open-source OS for enterprise AI, one pluggable DSH Neigong foundation shapes into the exact system each company needs — resolving each industry's toughest **5-minute real-world pain point** (interactive video theater available on the [live website](https://vibeinging.github.io/dsh-neigong/)):

| Company Type | Core Pain Point | Live Scenario Demos (HD MP4) |
| --- | --- | --- |
| **Manufacturing / Trading (5 Eps)** | Legacy Expense / ERP / CRM portals — manual forms, dedup & quote diff | [▶ Employee Expense · Fri 18:25](website/assets/videos/promo-expense.mp4) · [▶ Finance Audit · Fri 18:27](website/assets/videos/promo-finance.mp4) · [▶ ERP Quotes · Wed 10:55](website/assets/videos/promo-erp.mp4) · [▶ CRM Renewal · Thu 13:55](website/assets/videos/promo-crm.mp4) · [▶ Mobile IM · Fri 18:25](website/assets/videos/promo-im.mp4) |
| **Video / MCN Studios** | 5 mins to prime-time drop — copyright traps & accidental public publish | [▶ Prime-Time Drop (19-Step Pipeline + Visual Check + Publish Gate)](website/assets/videos/promo-video-mcn.mp4) |
| **Software Engineering Teams** | 5 mins to release freeze — private code stays intranet, zero blind AI edits | [▶ Pre-Freeze P0 Fix (Intranet Code + Hunk Diff Review)](website/assets/videos/promo-software.mp4) |
| **Gov / Finance Air-Gapped** | Physical air-gap + 2008 Win32 client with no API, zero-leak filing | [▶ Air-Gapped Win32 Filing (Offline `.tar` Ferry + Redacted Fill)](website/assets/videos/promo-gov-offline.mp4) |

---

## How It Works: How 6 Traditional APIs Become a Live AI App

Take a classic **Legacy ERP V4.2 (Inventory & Procurement — custom dev quote ¥380k / 3 months)**. DSH Neigong turns 6 existing APIs into a full-resolution desktop AI workbench in 3 minutes with zero edits to legacy source code:

### ① Expose 6 Existing Legacy APIs (5 Read · 1 Write · 0 Rewrites)

| Legacy ERP Endpoint | Wrapped MCP Tool | Generated Workbench Widget | Security Guard |
| --- | --- | --- | --- |
| `GET /erp/low-stock` | `mcp__ee__erp_low_stock` | **Low-Stock Alert Table** (one-click AI quote comparison) | Read-Only · Zero Secrets |
| `GET /erp/po-in-transit` | `mcp__ee__erp_po_in_transit` | **Top Spend & PO KPIs** (18 active POs / ¥2.86M spend) | Read-Only · `body_lock` Dept Scoped |
| `GET /erp/price-history` | `mcp__ee__erp_price_history` | **6-Month Spend Trend & Avg Price Baseline** (¥1,820/unit) | Read-Only · SM3 Server Signed |
| `GET /erp/suppliers` | `mcp__ee__erp_suppliers` | **Vendor Comparison & Overprice Flag** (saves ¥9,650, flags +8.4%) | Read-Only · Policy Auto-Check |
| `GET /erp/pr-status` | `mcp__ee__erp_pr_status` | **Pending Purchase Requests Counter** (real-time queue sync) | Read-Only · User Scoped |
| `POST /erp/pr-draft` | `mcp__ee__erp_pr_draft` | **AI Draft Purchase Request (Sole Write API)** | **Write Gated · Held at Server Lock for Human Sign-Off** |

### ② DSH Neigong Dual-Layer Engine (Zero-Rewrite Architecture)

1. **Server Protocol Wrap (`platform`)**: Upload legacy OpenAPI / API sample → auto-wrap into standard MCP AI tools → verify live with `replay`.
2. **3 Server Security Valves (0 Client Keys)**: **SM3 Key Vault** (tokens & signing stay server-side) + **`body_lock` + `ee_jwt`** (hard-locks employee & department scope) + **Human Write Lock** (reads flow automatically; writes pause for an explicit human click).
3. **Skill App Assembly (Zero Frontend Code)**: Combines MCP live ERP tools + local Excel quotes & SOP rules + private `/v1` model gateway with quota guards into a credential-free `.ent-app.json` micro-app (Agent Chat + Live Panels + Confirm Card), ready for dry-run preflight, in-place v2 upgrades, and desk-wide rollout after approval.

```mermaid
flowchart LR
    subgraph Upstream["Legacy Systems & External Ecosystem"]
        ERP["Traditional Business APIs<br/>ERP · Expense · CRM · OA · MES<br/>(REST / OpenAPI / MCP)"]
        LLM["Model Providers<br/>Self-Hosted / Commercial<br/>(OpenAI-Compatible)"]
        MKT["neigong-market Curated & DSH Ecosystem<br/>4 Industry Packs · L2/L3 Tiers<br/>Official Bundles · dsh-market · Custom Index"]
        IDP["Identity & Outbound IM<br/>Feishu · DingTalk · WeCom (0 Public Ports)<br/>LDAP · OIDC"]
    end

    subgraph Server["DSH Neigong Control Plane platform/ (Single Go Binary + PostgreSQL)"]
        MCP["Enterprise Connections & MCP Gateway /mcp<br/>SM3/SHA256 Signing · Named Credentials<br/>body_lock Scope · ee_jwt · Write Lock"]
        GW["Unified Model Gateway /v1<br/>Multi-Upstream Failover · Dept/User Quotas"]
        HUB["App Marketplace & Private npm Registry<br/>.ent-app.json Preflight & Upgrade · L2/L3 Scan<br/>Review Queue · /index/dsh-index.json"]
        AIA["AI Admin Assistant ⌘J & Audit<br/>Chat Ops · Approval Cards · Append-Only Logs<br/>Multi-Tier Org RBAC · Role Preview"]
    end

    subgraph Client["Employee AI Workbench agent/ (Desktop / Web / CLI)"]
        APP["Role-Tailored AI Micro-Apps<br/>Center: Local Agent + Desktop Files<br/>Right: Live Legacy Panels & Write Confirm Card"]
        PLUG["Approved Enterprise Plugins & Capabilities<br/>Local Execution · Zero Client Secrets<br/>One-Line Onboarding"]
    end

    ERP --> MCP
    LLM --> GW
    MKT --> HUB
    IDP --> AIA

    MCP --> APP
    GW --> APP
    HUB --> PLUG
    AIA -.->|"Policies & Audit"| MCP
    AIA -.->|"Scoped Rollout"| HUB
```

### ③ Live Employee Desktop Workbenches (1:1 Real Screens)

<img src="docs/assets/stage-workbenches.png" alt="Local-first Finance Expense Audit AI Workbench layered with Employee Capability Center" width="100%" />

<details>
<summary><strong>Expand Full 1:1 Original Workbench Screenshots (ERP Procurement · Finance Audit · CRM Renewal · Capability Center)</strong></summary>

<br />

**ERP Procurement &amp; Safety Stock Workbench**

<img src="website/assets/agent-erp-procurement-workbench.png" alt="ERP Procurement Employee Workbench" width="100%" />

<br />

**Finance &amp; Travel Expense Policy Audit Workbench**

<img src="website/assets/agent-expense-workbench.png" alt="Finance Expense Audit Employee Workbench" width="100%" />

<br />

**Sales CRM · Customer Visit Brief &amp; 60-Day Renewal Risk Workbench**

<img src="website/assets/agent-crm-workbench.png" alt="Sales CRM Employee Workbench" width="100%" />

<br />

**Employee Capability Center: Scoped Directory of Approved Micro-Apps &amp; Skills**

<img src="website/assets/agent-capability-center.png" alt="Employee Agent Capability Center" width="100%" />

</details>

---

## Enterprise Security: Data Stays In, Workflows Stay Governed

Both executive fears — **data leaks** and **rogue AI actions** — are enforced at the architecture layer and verifiable directly in the Admin Console:

| Pillar | Security Control | Enforcement Mechanism |
| --- | --- | --- |
| **Data Security**<br>*(Intranet-Only · Zero Client Secrets)* | **1. 100% Private & Air-Gap Ready** | Single Go binary or Docker on your own intranet with telemetry off by default; invoices, quotes & source code never leave your network |
| | **2. Server-Hosted Secrets & SM3 Signing** | All ERP, Finance & CRM tokens, AK/SK & SM3/SHA256 signing stay locked inside `platform/`; employee laptops hold zero secrets and revoke instantly on offboarding |
| | **3. Hard Data Isolation (`body_lock` + `ee_jwt`)** | Employee identity and department scope are injected server-side before forwarding; AI cannot query across departments or forge requester fields |
| | **4. Zero Public Ports for IM Channels** | Feishu, DingTalk & WeCom connect via outbound WebSockets / Stream from your intranet — zero inbound firewall holes required |
| **Process Security**<br>*(Confirm Writes · Review Releases)* | **5. Read/Write Split & Human Confirmation** | Read APIs power live analytics automatically; every write action (expense submit, PR draft, code patch, publish) pauses for an explicit human confirmation card |
| | **6. App Review Queue & Role Simulation** | Department apps require admin approval with strict org/role audience scopes; preview exact staff visibility via Simulated Role before release |
| | **7. L2 / L3 Supply-Chain Static Scan** | Curated industry packs & custom skills pass automated script/secret/route scanning before registry import, with offline `.tar` ferry for air-gapped networks |
| | **8. Append-Only Audit & Token Governance** | Every AI chat, legacy API call, write sign-off & admin change is logged immutably, paired with department token budgets and monthly spend reports |

<img src="docs/assets/stage-connections.png" alt="Enterprise Connections & MCP Gateway with OpenAPI/MCP translation, SM3 signing, and body_lock scope enforcement" width="100%" />

---

## Control Plane: Built to Stay Governed After Rollout

The embedded Admin Console unifies **App Management & Rollout**, **Curated Industry Market (`neigong-market`)**, and **Connectors, Spend & Audit** — paired with a human-in-the-loop **`⌘J` AI Admin Assistant** whose mutating actions also require approval cards and write to immutable audit logs:

### 1. App Management & Role-Scoped Rollout (Review Queue · Simulated Role · Capability Center)

<img src="docs/assets/stage-governance.png" alt="Enterprise App Marketplace governance, simulated role visibility preview, and ⌘J AI Admin Assistant" width="100%" />

### 2. Curated Industry Market & Supply-Chain Security (`neigong-market` · 4 Starter Packs)

Because public DSH registries already host **7,424+ unvetted packages** (our live audit measured **240** unauthenticated local HTTP route warnings, **4,355** missing `engines` declarations, and **1,165+** themes/toys), we maintain **[`neigong-market/`](neigong-market/README.md)** directly in this repository as **default Tab #1** in the Admin Console:

- **4 Industry Starter Packs (23 audited real npm plugins)**: Enterprise & Office, Video & Creative, Software Engineering, and Security & Core — each tagged `L2 Audited` or `L3 Elevated · Review` plus intranet-readiness badges.
- **4 Supply-Chain Security Gates**: ① [`audit-build.mjs`](neigong-market/scripts/audit-build.mjs) upstream tarball static scan & **SHA-256** pin → ② private registry re-scan & manual approval queue → ③ air-gapped `.tar` dependency closure ferry (SHA-512 verified) & `.ent-app.json` dry-run upgrades → ④ runtime least-privilege isolation & human write locks.

<img src="docs/assets/stage-dsh-market.png" alt="neigong-market Curated Industry Packs, L2/L3 Static Auditing, and Air-Gapped Ferry" width="100%" />

### 3. Connectors, Token Spend, Multi-Tier Org, Outbound IM & Audit (All 9 Console Views)

<details>
<summary><strong>Expand All 9 Full-Resolution Control Plane Views (Marketplace · Review Queue · Curated Market · Token Usage · Audit Logs · Connections · Org Tree · Outbound IM · Capabilities)</strong></summary>

<br />

**App Marketplace &amp; Simulated Role Preview**

<img src="website/assets/console-apps-market.png" alt="Admin Console App Marketplace and Simulated Role Preview" width="100%" />

<br />

**Department App Review Queue &amp; Audience Scope**

<img src="website/assets/console-review.png" alt="Admin Console Department App Review Queue" width="100%" />

<br />

**Neigong Curated Market (`neigong-market` · L2/L3 Static Scan)**

<img src="website/assets/console-dsh-market-import.png" alt="Admin Console neigong-market Starter Packs and L2/L3 Audit" width="100%" />

<br />

**Model Usage, Daily Token Trends &amp; Monthly Reports**

<img src="website/assets/console-model-usage.png" alt="Admin Console Model Usage and Monthly Token Reports" width="100%" />

<br />

**Append-Only Operation &amp; AI Chat Audit Logs**

<img src="website/assets/console-audit-logs.png" alt="Admin Console Append-Only Audit Logs" width="100%" />

<br />

**Enterprise Connections &amp; MCP Gateway (OpenAPI / SM3 Vault)**

<img src="website/assets/console-connections.png" alt="Admin Console Enterprise Connections and MCP Gateway" width="100%" />

<br />

**Multi-Tier Org Tree, Appointments &amp; Handover Logs**

<img src="website/assets/console-departments.png" alt="Admin Console Multi-Tier Departments and Appointments" width="100%" />

<br />

**Zero-Public-Port Feishu / DingTalk / WeCom IM Channels**

<img src="website/assets/console-im-channels.png" alt="Admin Console Feishu, DingTalk, and WeCom Outbound IM Channels" width="100%" />

</details>

---

## Verified Legacy System Integrations & High-Intensity Red-Team Stress Tests

Beyond the built-in zero-dependency demo, we validated DSH Neigong across **unmodified official Docker containers of real open-source legacy systems** and **high-fidelity enterprise targets** (HMAC-SHA256/SM3 signed ERP, RS256 JWKS `ee_jwt` HR, undocumented legacy OA, and 30-way streaming LLM upstreams) through two multi-persona adversarial test rounds (business staff, red-team adversaries, supply-chain fuzzing, chaos disconnects, and 16-route live browser regression). See the full [**Real-Scenario & High-Intensity Red-Team Verification Report**](docs/reports/2026-12-03_real-scenario-stress-test.md):

| Tested Scenario / Target | Legacy Changes & Auth Path | Verified Stress & Security Metrics | Reusable Adapter / Repro |
|---|---|---|---|
| **[Redmine 6](integrations/redmine/README.md)** (Official Docker) | **0 lines** changed; `ee_jwt` → 3-tier alignment → `X-Redmine-Switch-User` + `user_secret` API key | 5-role isolation (R&D/Finance/Manager/Read-only Auditor/Locked Offboarded); private-issue IDOR **100% `HTTP 403`**, locked user **`HTTP 401`**, writes attributed to real employee | ✅ **12/12 Passed** (`node integrations/redmine/verify.mjs`) · [`redmine-adapter`](platform/extensions/official/redmine-adapter) |
| **[Gitea 1.22](integrations/gitea/README.md)** (Official Docker) | **0 lines** changed; **Inbound** OIDC IdP + **Outbound** `ee_jwt` → `Sudo` / personal PAT | Strict private-repo isolation; empty args, `../../etc/passwd`, and URL-encoded `%2e%2e%2f` traversal **blocked before confirmation cards spawn** (`0` cards created) | ✅ **10/10 Passed** (`node integrations/gitea/verify.mjs`) · [`legacy-http-proxy`](platform/extensions/official/legacy-http-proxy) |
| **Signed Finance ERP** (`HMAC-SHA256`/SM3 + `body_lock` + SSE + Chaos) | Dynamic request signing + dual Query & Body `body_lock` + `x-sse` streaming BI | 15-way concurrent Query/Body spoofing **0 cross-dept leaks**; **20-way write-confirm dedup = 1 card**, **10-way approval = `1×200 / 9×409`**, **10-way replay = strictly `1/10` upstream execution**; mid-write `io.EOF` returns non-retry warning with `127.0.0.1` scrubbed; 500KB payload truncated to 64KiB in **13ms** | Declarative OpenAPI + dynamic signer & write-confirm gateway |
| **HR & Payroll Service** (RS256 JWKS `ee_jwt`) | Upstream verifies 5-min `ee_jwt` directly against `/.well-known/jwks.json` | **12-way concurrent RS256 0 identity mixups**; forged RSA / `alg:none` / HS256 confusion all rejected **`401`**; live dual-key JWKS rotation with zero downtime | Built-in `ee_jwt` RS256 issuer & live key rotation |
| **Undocumented Legacy OA** ([`@dsh-neigong/legacy-probe`](platform/extensions/official/legacy-probe)) | Default-off per-session safety gate + read-only HAR sanitizer + 2-layer reverse-tool blocking | **5.62MB / 2,000-entry HAR sanitized in 81.65ms** (triple URL-encoded redirects, query OAuth `code`, `multipart`, Base64 response bodies, truncated JSON, PII); `realpathSync` blocks symlink escape; blocks `frida`/`ghidra`/`mitmproxy`/`r2_`/`objdump`/`ida_pro` | ✅ **21/21 Unit Tests** (`cd platform/extensions/official/legacy-probe && npm test`) |
| **30-Way Quota Storm, Hot-Offboarding & 14-Vector Supply-Chain Red-Team** | In-flight token reservation + revoked-actor audit + 14-vector tarball scanner + dept micro-apps | **30-way mixed SSE/non-streaming vs `15,000` limit → `4×200 + 26×429` (`12,000` exact spend, 0 overshoot)**; 5xx reservations 100% released; **hot-offboarding `401` in 2.6ms–4.6ms** across all endpoints; Tar-Slip / 520MB gzip bomb (**4.9ms**) / all 10 npm lifecycle scripts / NUL-byte secret bypass / multi-root tarballs **14/14 caught**; 20-way concurrent app-data writes in 34–45ms with CSV formula injection neutralized | Full metrics in [2026-12-03 Stress-Test Report](docs/reports/2026-12-03_real-scenario-stress-test.md) |

**Live Console Verification: Multi-System Connections (Redmine 6 · Gitea 1.22 · Signed ERP · RS256 `ee_jwt` HR)**

<img src="docs/assets/qa-connections-real-systems.png" alt="Admin Console verified legacy system connections and ee_jwt JWKS signing key management" width="100%" />

<br />

<details>
<summary><strong>More Verification Captures: Unified Hot-Offboarding &amp; Write-Confirm Audit · Supply-Chain Review Queue · Dark-Mode IM Channels + AI Assistant</strong></summary>

<br />

**Unified Audit Trail: Instant Hot-Offboarding Attribution (`mcp.auth_denied`), Disabled-Tool Denial &amp; Write-Confirm SHA-256 Logs**

<img src="docs/assets/qa-audit-unified-mcp.png" alt="Admin Console unified audit trail with hot-offboarding attribution and write confirmations" width="100%" />

<br />

**Private Registry Review Queue: Blocking Malicious Tarballs (`prepare` RCE Script, NUL-Byte Disguised Keys, Multi-Root Secret Leaks &amp; Missing `main`)**

<img src="docs/assets/qa-review-supply-chain.png" alt="Admin Console supply-chain security review queue catching malicious packages" width="100%" />

<br />

**Dark-Mode Zero-Public-Port IM Channels + Open AI Assistant (`⌘J`) Split View (16 Routes · 0 Console Errors · 0 Overflow)**

<img src="docs/assets/qa-im-dark-assistant.png" alt="Admin Console dark-mode IM channels with AI Assistant split view" width="100%" />

</details>

See [Verified Legacy Integrations](integrations/README.md), [Official Extension Adapters](platform/extensions/README.md), and the full [Real-Scenario & Red-Team Verification Report](docs/reports/2026-12-03_real-scenario-stress-test.md) for all 5 reusable adapter paradigms and reproduction scripts.

---

## Self-Host in 3 Minutes

> **Want to try it first?** Open the public sandbox at **[https://neigong.mediaprogram.cn](https://neigong.mediaprogram.cn)** (1-click sign-in, live-wired to two real unmodified modern open-source systems — **official NocoDB** at `/demo-nocodb/` with live procurement/supplier/PR business tables and **official Gitea 1.22** at `/demo-gitea/xinghe-dev/erp-procurement-service` with 3 real codebases, live diff PRs & incident issues — plus an internal zero-cost `⌘J` demo LLM, anti-clash guards, and auto-reset every 2 hours; full stack in [`demo/`](demo/README.md)).

No preset remote servers and telemetry off by default — fully private from minute one.

### 1. Start the Control Plane (Admin Console & MCP Gateway)

**Option A · Prebuilt Docker Compose (Recommended · 30s start, no source clone or build)**

Prerequisites: Docker and Docker Compose v2 (multi-arch `linux/amd64` + `linux/arm64` image at `ghcr.io/vibeinging/dsh-neigong:latest`).

```bash
curl -fsSL https://github.com/vibeinging/dsh-neigong/releases/latest/download/dsh-neigong-deploy-compose.tar.gz | tar xz
cd dsh-neigong-deploy && ./install.sh pg
```

Open `http://localhost:8080`, sign in with the `admin` account and random password printed by the installer, and configure your private models, traditional system APIs, starter packs, and org directory.

**Option B · Prebuilt Single Go Binary (Zero Runtime Dependencies, Air-Gap Ready)**

Download directly from [GitHub Releases](https://github.com/vibeinging/dsh-neigong/releases/latest) (`linux-amd64` / `linux-arm64` / `darwin-arm64` / `darwin-amd64` + `SHA256SUMS.txt`):

```bash
curl -fsSL https://github.com/vibeinging/dsh-neigong/releases/latest/download/dsh-neigong-linux-amd64.tar.gz | tar xz
export DSH_NEIGONG_DSN='postgres://dsh_ent:password@127.0.0.1:5432/dsh_ent?sslmode=disable'
export DSH_NEIGONG_SECRET_KEY="$(openssl rand -base64 32)"
./dsh-neigong
```

The single Go binary embeds both the web Admin Console and the connect plugin with zero runtime dependencies. For external PostgreSQL, systemd, or fully offline bundles, see [platform/deploy/README.md](platform/deploy/README.md).

### 2. Download Desktop App (macOS / Windows · Auto-Login Demo + Clean Enterprise)

| Platform | Architecture | 🚀 Instant Demo Edition (Auto Sign-In) | 🏢 Standard Enterprise Edition (Self-Hosted) |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon (M1–M4) | [DSH-Neigong-Demo-mac-arm64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-arm64.dmg) | [DSH-Neigong-mac-arm64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-mac-arm64.dmg) |
| **macOS** | Intel (x86_64) | [DSH-Neigong-Demo-mac-x64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-x64.dmg) | [DSH-Neigong-mac-x64.dmg](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-mac-x64.dmg) |
| **Windows** | x64 Installer | [DSH-Neigong-Demo-win-x64-setup.exe](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-win-x64-setup.exe) | [DSH-Neigong-win-x64-setup.exe](https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-win-x64-setup.exe) |

- **🚀 Instant Demo Edition**: Automatically signs in to `https://neigong.mediaprogram.cn` on first launch and lands straight on the live **Employee Workbench** with pinned NocoDB & Gitea widgets and **6 curated live apps** (**Procurement Risk Workbench** with embedded NocoDB, **R&D On-Call & PR Ops** with embedded Gitea 1.22 & cross-system SOP checklist, **Executive 5-System Governance Cockpit**, **Travel Expense**, **IT Service Desk**, **Customer Brief**), complete with human-in-the-loop write approvals and live AI boards. Sign out anytime to point to your own server.
- **🏢 Standard Enterprise Edition**: Clean open-source defaults with no pre-filled demo URL — point directly to your self-hosted intranet server.

> First-launch note (unsigned community builds): on macOS right-click → **Open** (or run `xattr -cr /Applications/DSH-Neigong.app`); on Windows SmartScreen click **More info → Run anyway**.

### 3. Or Onboard CLI/Desktop to Your Self-Hosted Server in One Line

```bash
curl -sSL http://<server>/setup.sh | sh
```

Replace `<server>` with your intranet URL. Automatically completes device-code sign-in, model gateway, MCP gateway, and private plugin registry setup with **zero secrets on employee laptops**. Alternatively, enter your server URL on the desktop sign-in screen or launch with `ENT_SERVER_URL=http://<server>`. See [configuration guide](agent/docs/open-source-configuration.md).

<details>
<summary><strong>Build from Source (Server &amp; Client)</strong></summary>

- **Server** (requires Go 1.27, Node 22, corepack pnpm):
  ```bash
  cd platform
  make build          # builds web UI + embedded plugin + single binary dist/dsh-neigong
  ```
- **Client** (requires Node ≥ 24.9, pnpm 11.x):
  ```bash
  cd agent
  pnpm install
  pnpm run build      # builds host, client, desktop bundles, and web frontend
  ```
- Packaging desktop installers requires setting `AGENT_DOWNLOAD_ORIGIN` explicitly; see [agent/README.md](agent/README.md).

</details>

---

## Repository Layout & Documentation

| Path / Doc | Purpose | Stack / Notes | License |
| --- | --- | --- | --- |
| [platform/](platform/README.md) | Enterprise AI control plane (single binary + embedded admin UI) | Go 1.27, React 19, Tailwind 4, PostgreSQL | [DSH Neigong (Apache-2.0+)](platform/LICENSE) |
| [agent/](agent/README.md) | Employee desktop / web / CLI agent (local reasoning & tools) | TypeScript, Node ≥ 24.9, Electron, Python SDK | [MIT (upstream)](agent/LICENSE) / [DSH Neigong](LICENSE) |
| [neigong-market/](neigong-market/README.md) | Curated enterprise plugin market (4 industry packs + tarball auditor) | Format-1 `index.json`, `packs.json`, SHA-256 audit report | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [integrations/](integrations/README.md) | Verified legacy system integrations (Redmine 6 · Gitea 1.22) | Docker Compose + reproducible E2E permission suites (`verify.mjs`) | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [demo/](demo/README.md) | Dual modern open-source playground (official NocoDB + Gitea 1.22 + internal $0 Demo LLM) | Zero mock UIs, public Shared Base, hosted tokens & write-confirm, Compose & `manage.sh` | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [Real-Scenario Stress Report](docs/reports/2026-12-03_real-scenario-stress-test.md) | 6 real legacy scenarios & high-intensity red-team verification dossier | Dynamic signing, RS256 `ee_jwt`, 30-way quota, 14-vector supply-chain & `legacy-probe` | — |
| [website/index.html](website/index.html) | Interactive darkroom 3D website + 8 scenario videos (ZH / EN · [Live Site](https://vibeinging.github.io/dsh-neigong/)) | Self-contained static HTML/CSS/JS, zero CDN deps | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [deck/index.html](deck/index.html) | Executive product presentation deck (13 slides · [PDF export](deck/dsh-neigong-deck.pdf)) | Self-contained static HTML slides | [DSH Neigong (Apache-2.0+)](LICENSE) |
| [VISION.md](VISION.md) | Product philosophy & architecture direction | Local execution, centralized governance | — |
| [Deployment Guide](platform/deploy/README.md) | Docker Compose, systemd & air-gapped deployment | Single-binary & intranet rollout | — |
| [Access Control](platform/docs/access-control.md) | Enterprise RBAC, appointments & access rules | Departments, projects & dual review | — |
| [Identity Federation & SCIM 2.0](platform/docs/identity-federation.md) | Multi-IdP, SCIM 2.0, external account maps & transfer cleanup | Fail-Closed mapping, tool dept ACL, security tiers | — |
| [Workbench Panels](platform/docs/workbench-panels.md) | Interactive visual panels for legacy system apps | KPIs, tables, boards, forms | — |
| [Plugins & Extensions](platform/docs/plugins.md) | Declarative/service extensions, credentials & governance | OpenAPI, OAuth, named secrets, deps | — |
| [IM Channels (Zero Public Ports)](platform/docs/im-channels.md) | Feishu WebSocket / DingTalk Stream / WeCom Bot | Outbound connections, staff binding & write cards | — |
| [Feishu & Directory](platform/docs/feishu.md) | Feishu SSO, org sync & approval cards | Plus LDAP & OIDC support | — |

---

## Community & Contact

Join our open-source community for self-hosting help, legacy system integration tips, and plugin development, or reach out directly for enterprise delivery & commercial licensing (also open on [GitHub Discussions](https://github.com/vibeinging/dsh-neigong/discussions) & [Issues](https://github.com/vibeinging/dsh-neigong/issues)):

<table>
  <tr>
    <td align="center" width="320">
      <img src="docs/assets/feishu-group-qr.png" alt="DSH Neigong Feishu Open-Source Community QR" width="180" /><br />
      <b>Feishu Community Group (Permanent)</b><br />
      <sub>Scan with Feishu to join our topic-threaded Q&amp;A group directly</sub>
    </td>
    <td align="center" width="320">
      <img src="docs/assets/wechat-contact-qr.png" alt="Author WeChat QR" width="180" /><br />
      <b>WeChat (Group Invite / Commercial)</b><br />
      <sub>Scan on WeChat with note <code>Neigong</code> to join the WeChat group or inquire about commercial licensing</sub>
    </td>
  </tr>
</table>

---

## License & Acknowledgments

- **Privacy by default**: No preset external cloud or enterprise server URL, and telemetry/external feedback remain disabled unless explicitly configured; see [SECURITY.md](SECURITY.md) for vulnerability reporting and hardening notes.
- Contribution guidelines: [CONTRIBUTING.md](CONTRIBUTING.md).
- This project as a whole (root, `platform/`, `neigong-market/`, `integrations/`, official extensions, and enterprise integration layers) is licensed under the [DSH Neigong Open Source License](LICENSE) (Apache License 2.0 with Additional Conditions): **free for individual and internal enterprise use**, with no copyleft restriction on enterprise-built extensions or micro-apps; commercial multi-tenant/managed SaaS hosting and white-label/rebranded commercial resale require a separate Commercial License.
- Upstream compliance & attribution: upstream DSH code in `agent/` retains its [MIT License](agent/LICENSE) and [third-party notices](agent/THIRD_PARTY_NOTICES.md); upstream `dsh-ee` (Apache-2.0) attribution and modification disclosures are preserved in [platform/NOTICE](platform/NOTICE).
- Thank you to [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness) for the client foundation and plugin ecosystem, and to [dsh-ee](https://github.com/hikariming/dsh-ee) for the enterprise server foundation. Upstream licenses, copyright statements, and third-party notices are preserved in each directory. This project is independently maintained and has no affiliation with or endorsement from upstream authors.
