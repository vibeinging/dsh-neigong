import { useState, type FormEvent } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { ArrowRight, CircleAlert, Download, ExternalLink, Info, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { EntMark } from "../components/ent-mark";
import { useAuth } from "../lib/auth";
import { isEmployeeAuthNext, safeAuthNext } from "../lib/auth-next";
import { api } from "../lib/api";
import { useApi } from "../lib/use-api";
import { Button, PasswordInput, Spinner } from "../components/ui";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";
import { DemoResetCountdown } from "../components/demo-reset";
import { useTranslation } from "react-i18next";
import "./login.css";

const field =
  "h-11 w-full rounded-xl border border-input bg-card px-3.5 text-sm text-foreground outline-none transition-[border-color,box-shadow,background-color] duration-150 focus:border-foreground/50 focus:ring-2 focus:ring-ring/40 dark:bg-[#2a2a2a]";
const label = "mb-2 block text-[13px] font-medium text-foreground";

export default function Login() {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const { user, loading, error: bootError, login, authorizeLogin } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = safeAuthNext(params.get("next"));
  const employeeAuth = isEmployeeAuthNext(next);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const methods = useApi(api.authMethods);
  const ldap = !!methods.data?.ldap;
  const sso = methods.data?.oidc ?? null;
  const demo = methods.data?.demo ?? null;
  const ssoError = params.get("oidc_error");
  const reauth = params.get("reauth") === "1";
  const manualLogin = params.get("manual") === "1";
  const hasExplicitNext = Boolean(params.get("next"));
  const demoSignedIn = Boolean(!loading && user && !reauth && demo && !employeeAuth);
  // 公开演示站根路径（无 ?next）始终展示体验门户（含微信领码二维码、三端下载与 NocoDB/Gitea 入口）；
  // 需等 authMethods 加载完毕再判定是否为演示站，避免已登录用户在首帧 methods.data 尚未返回时被提前跳回 /admin。
  if (!loading && !methods.loading && user && !reauth && (!user.auth_only || employeeAuth) && (!demo || employeeAuth || hasExplicitNext)) {
    return <Navigate to={next} replace />;
  }
  if (methods.loading && !methods.data && !employeeAuth) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background">
        <Spinner size={20} className="text-neutral-400" />
      </main>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (employeeAuth) {
        await authorizeLogin(username.trim(), password);
      } else {
        await login(username.trim(), password);
      }
      navigate(next, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const enterDemoAdmin = async () => {
    if (!demo || busy) return;
    if (demoSignedIn) {
      navigate(next, { replace: true });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(demo.username, demo.password);
      navigate(next, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (demo && !employeeAuth) {
    const systems = demo.systems && demo.systems.length > 0 ? demo.systems : [];
    const trialMode = !!demo.trial_code_required;
    return (
      <main className="demo-portal">
        <div className="demo-portal-inner">
          <header className="demo-portal-header">
            <div className="flex items-center gap-2.5">
              <EntMark size={28} className="text-[#f3f6f4]" />
              <span className="text-[19px] font-semibold tracking-tight text-[#f3f6f4]">{t("common.productName")}</span>
              <span className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-medium text-[#9aa6a0]">
                {isZh ? "在线实景体验站" : "Live Sandbox"}
              </span>
            </div>
            <div className="flex items-center gap-3 text-xs text-[#9aa6a0]">
              <a href="https://vibeinging.github.io/dsh-neigong/" target="_blank" rel="noopener noreferrer" className="hidden hover:text-white sm:inline-flex sm:items-center sm:gap-1">
                {isZh ? "项目官网" : "Website"} <ExternalLink size={12} />
              </a>
              <a href="https://github.com/vibeinging/dsh-neigong" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-white">
                GitHub <ExternalLink size={12} />
              </a>
              <LangSwitch />
            </div>
          </header>

          <div className="demo-portal-grid">
            <section className="space-y-6">
              <div className="demo-badge">
                <span className="demo-dot" aria-hidden />
                <span>
                  {demo.reset || demo.next_reset
                    ? isZh
                      ? `真实双老系统在线对接 · ${demo.reset || "定时"}自动重置`
                      : `Real Legacy Systems Connected · Resets ${demo.reset || "periodically"}`
                    : isZh
                      ? "双开源系统真实对接 · 在线实景体验"
                      : "Real Systems Connected · Live Sandbox"}
                </span>
                {demo.next_reset && (
                  <span className="text-[#9aa6a0]">
                    · <DemoResetCountdown at={demo.next_reset} />
                  </span>
                )}
              </div>

              <div className="space-y-3">
                <h1 className="text-[clamp(1.85rem,3.1vw,2.75rem)] leading-[1.18] font-bold tracking-tight text-[#f3f6f4]">
                  {isZh ? "不做浮在表面的聊天框，\n亲手验证老系统如何零改造接进 AI" : "Real systems, governed live"}
                </h1>
                <p className="max-w-xl text-[15px] leading-relaxed text-[#9aa6a0]">
                  {trialMode
                    ? isZh
                      ? "当前体验站已零改源码接入两套官方原版开源系统（NocoDB 企业业务台 + Gitea 1.22 研发库），密钥统一托管在服务端，写操作默认开启人工确认。点击右侧可直接进入管理后台，桌面客户端凭飞书群体验口令自动开通独立账号。"
                      : "Two unmodified open-source systems (NocoDB + Gitea 1.22) are wired live with server-held tokens and write approvals. Open the Admin Console on the right, or join our Feishu group to get the desktop passcode."
                    : isZh
                      ? "当前体验站已零改源码接入两套官方原版开源系统（NocoDB 企业业务台 + Gitea 1.22 研发库），所有令牌锁在服务端、写前强制人工确认，内置零成本流式演示模型与只增不改审计日志。"
                      : "Two unmodified open-source systems (NocoDB + Gitea 1.22) are wired live into this sandbox with server-held tokens, write confirmation locks, append-only audit logs, and a zero-cost streaming demo assistant."}
                </p>
              </div>

              {systems.length > 0 && (
                <div className="space-y-2.5">
                  <div className="text-xs font-medium tracking-wider text-[#6c7872] uppercase">
                    {isZh ? "已真实对接的业务系统（点击新窗口打开对照）" : "Connected Live Systems (Open Side by Side)"}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {systems.map((sys) => (
                      <a key={sys.url} href={sys.url} target="_blank" rel="noopener noreferrer" className="demo-sys-card">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-[#f3f6f4]">{sys.name}</span>
                            {sys.tag && (
                              <span className="rounded-full bg-[#10a37f]/15 px-2 py-0.5 text-[11px] font-medium text-[#2fd4a8]">{sys.tag}</span>
                            )}
                          </div>
                          {sys.desc && <p className="text-xs leading-5 text-[#9aa6a0]">{sys.desc}</p>}
                        </div>
                        <ExternalLink size={15} className="mt-0.5 shrink-0 text-[#6c7872]" />
                      </a>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium tracking-wider text-[#6c7872] uppercase">
                    {trialMode
                      ? isZh
                        ? "下载 Demo 桌面端（飞书群口令自动开通 · 内置 6 大实景工作台）"
                        : "Download Demo Desktop App (Feishu Passcode Auto-Start · 6 Live Workbenches)"
                      : isZh
                        ? "下载开箱免登录 Demo 桌面端（自动登录 · 内置 6 大实景工作台与原库内嵌）"
                        : "Download Demo Desktop App (Auto Sign-In · 6 Live Workbenches Built In)"}
                  </div>
                  <a
                    href="https://github.com/vibeinging/dsh-neigong/releases/latest"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[11px] font-medium text-[#2fd4a8] hover:underline"
                  >
                    {isZh ? "企业自部署标准版 ↗" : "Enterprise Standard Builds ↗"}
                  </a>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-3">
                  <a
                    href="https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-arm64.dmg"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="demo-sys-card !py-3 !px-3.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#f3f6f4]">macOS Apple Silicon</div>
                      <div className="mt-0.5 text-[11px] text-[#9aa6a0]">{trialMode ? "Demo 体验版 · M1–M4" : "Demo 免登版 · M1–M4"}</div>
                    </div>
                    <Download size={14} className="mt-0.5 shrink-0 text-[#2fd4a8]" />
                  </a>
                  <a
                    href="https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-mac-x64.dmg"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="demo-sys-card !py-3 !px-3.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#f3f6f4]">macOS Intel</div>
                      <div className="mt-0.5 text-[11px] text-[#9aa6a0]">{trialMode ? "Demo 体验版 · x86_64" : "Demo 免登版 · x86_64"}</div>
                    </div>
                    <Download size={14} className="mt-0.5 shrink-0 text-[#2fd4a8]" />
                  </a>
                  <a
                    href="https://github.com/vibeinging/dsh-neigong/releases/latest/download/DSH-Neigong-Demo-win-x64-setup.exe"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="demo-sys-card !py-3 !px-3.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#f3f6f4]">Windows x64</div>
                      <div className="mt-0.5 text-[11px] text-[#9aa6a0]">{trialMode ? "Demo 体验版 · .exe" : "Demo 免登版 · .exe"}</div>
                    </div>
                    <Download size={14} className="mt-0.5 shrink-0 text-[#2fd4a8]" />
                  </a>
                </div>
                <p className="text-[11px] leading-relaxed text-[#6c7872]">
                  {trialMode
                    ? isZh
                      ? "安装打开后输入飞书群公告里的体验口令即可自动开通独立账号并进入「我的工作台」（采购风控 NocoDB、研发值班 Gitea 1.22、跨 5 系统高管驾驶舱、差旅/IT/CRM）。开源未公证构建：macOS 首次请右键选「打开」；Windows 选「更多信息 → 仍要运行」。"
                      : "Enter the passcode pinned in our Feishu community group to auto-provision your isolated workbench account across NocoDB, Gitea 1.22, Executive 5-System Cockpit, Expense, ITSM & CRM. Unsigned build: macOS right-click → Open; Windows More info → Run anyway."
                    : isZh
                      ? "打开即自动登录直达「我的工作台」，内含采购风控（NocoDB）、研发值班（Gitea 1.22）、高管驾驶舱（跨 5 系统）、差旅/IT/CRM 六大场景。开源未公证构建：macOS 首次请右键选「打开」；Windows 选「更多信息 → 仍要运行」。"
                      : "Launches straight into the live Employee Workbench with NocoDB Procurement, Gitea 1.22 R&D Ops, Executive 5-System Cockpit, Expense, ITSM & CRM. Unsigned build: macOS right-click → Open; Windows More info → Run anyway."}
                </p>
              </div>

              <div className="flex flex-wrap gap-4 pt-1 text-xs text-[#9aa6a0]">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck size={14} className="text-[#2fd4a8]" />
                  {isZh ? "服务端集中托管密钥 · 全链路审计留痕" : "Server-held tokens · Full audit trail"}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles size={14} className="text-[#2fd4a8]" />
                  {isZh ? "进后台按 ⌘J 即可体验 AI 管理助手" : "Press ⌘J inside to try the AI admin assistant"}
                </span>
              </div>
            </section>

            <section className="demo-action-card space-y-5">
              <div>
                <h2 className="text-xl font-semibold text-[#f3f6f4]">
                  {isZh ? "体验管理后台" : "Explore Admin Console"}
                </h2>
                <p className="mt-1.5 text-sm leading-relaxed text-[#9aa6a0]">
                  {isZh
                    ? "免填密码一键进入，查看企业连接、接口回放、微应用编排、组织权限与审计日志，并可按 ⌘J 试用管理助手。"
                    : "One-click access to live connections, API replay, micro-apps, RBAC, audit logs, and the ⌘J admin assistant."}
                </p>
              </div>

              {(error ?? bootError ?? ssoError) && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/12 px-3.5 py-2.5 text-sm text-red-200">
                  <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
                  <span>{error ?? bootError ?? t("ssoLogin.failed", { error: ssoError })}</span>
                </div>
              )}

              <button type="button" onClick={enterDemoAdmin} disabled={busy} className="demo-enter-btn">
                {busy ? <Spinner size={16} /> : null}
                <span>
                  {busy
                    ? isZh
                      ? "正在进入管理后台…"
                      : "Entering…"
                    : demoSignedIn
                      ? isZh
                        ? "继续体验管理后台"
                        : "Continue to Admin Console"
                      : isZh
                        ? "一键进入管理后台"
                        : "Enter Admin Console"}
                </span>
                {!busy && <ArrowRight size={17} aria-hidden />}
              </button>

              {(demo.feishu_qr_url || demo.wechat_qr_url) && (
                <div className="demo-qr-card">
                  <div className="demo-qr-frame">
                    <img
                      src={demo.feishu_qr_url || demo.wechat_qr_url}
                      alt={
                        demo.feishu_qr_url
                          ? isZh
                            ? "飞书扫码加入开源交流群获取体验口令"
                            : "Scan Feishu QR to join community group for trial passcode"
                          : isZh
                            ? "扫码获取体验口令"
                            : "Scan QR for trial passcode"
                      }
                      className="size-[112px] rounded-md object-contain"
                    />
                    <div className="demo-qr-pop" aria-hidden="true">
                      <img src={demo.feishu_qr_url || demo.wechat_qr_url} alt="" />
                    </div>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[#f3f6f4]">
                        {demo.feishu_qr_url
                          ? isZh
                            ? "飞书扫码进群取体验口令"
                            : "Join Feishu Group for Passcode"
                          : isZh
                            ? "扫码加群获取体验口令"
                            : "Scan for Trial Passcode"}
                      </span>
                      <span className="rounded-full bg-[#10a37f]/20 px-2 py-0.5 text-[11px] font-medium text-[#2fd4a8]">
                        {isZh ? "永久群 · 公告直取" : "Permanent · Instant"}
                      </span>
                    </div>
                    <p className="text-xs leading-5 text-[#9aa6a0]">
                      {demo.feishu_qr_url
                        ? isZh
                          ? "飞书扫码直接加入开源交流群，查看群公告里的体验口令，在桌面客户端输入即可自动开通独立体验账号（悬停二维码可放大）。"
                          : "Scan with Feishu to join our community group directly—paste the pinned passcode into the desktop app to auto-start all 6 live workbenches (hover QR to enlarge)."
                        : isZh
                          ? "扫码进群查看群公告体验口令，在桌面客户端输入即可自动开通独立体验账号（悬停二维码可放大）。"
                          : "Scan to join the community group and paste the pinned passcode into the desktop app (hover QR to enlarge)."}
                    </p>
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-white/8 bg-black/25 px-4 py-3 text-xs leading-6 text-[#9aa6a0]">
                <div className="mb-1.5 flex items-center gap-1.5 font-medium text-[#f3f6f4]">
                  <Terminal size={13} className="text-[#2fd4a8]" />
                  <span>{isZh ? "推荐 1 分钟体验路线" : "1-Minute Walkthrough"}</span>
                </div>
                <ol className="list-inside list-decimal space-y-1">
                  {trialMode ? (
                    <>
                      <li>{isZh ? "飞书扫码直接入群，查看群公告置顶的桌面端体验口令" : "Scan the Feishu QR to join the group and grab the pinned passcode"}</li>
                      <li>{isZh ? "下载左侧 macOS / Windows 客户端，输入口令自动开通独立账号并直达 6 大工作台" : "Download the macOS or Windows app and enter the passcode to auto-start all 6 workbenches"}</li>
                      <li>{isZh ? "点击上方按钮进入管理后台，查看 NocoDB / Gitea 连接配置与审计日志，并按 ⌘J 试用管理助手" : "Click above to open the Admin Console, inspect NocoDB / Gitea connections & audit logs, and try ⌘J"}</li>
                    </>
                  ) : (
                    <>
                      <li>{isZh ? "下载左侧 macOS / Windows 客户端，打开点击「一键进入在线体验工作台」直接用全部微应用" : "Download the macOS or Windows desktop app and click 1-Click Demo Sign-In to run all apps"}</li>
                      <li>{isZh ? "进管理后台打开「企业连接」查看 NocoDB 与 Gitea 1.22，点「回放」实时拉取业务数据与 PR" : "Open Connections in the console to replay live NocoDB & Gitea 1.22 API calls"}</li>
                      <li>{isZh ? "按 ⌘J 唤出 AI 管理助手，输入「查看当前企业连接与部门」体验流式调真实工具" : "Press ⌘J to ask the AI assistant to inspect live connections & departments"}</li>
                    </>
                  )}
                </ol>
              </div>

              {demo.feishu_qr_url && demo.wechat_qr_url && (
                <details className="group border-t border-white/10 pt-3 text-xs text-[#9aa6a0]">
                  <summary className="cursor-pointer select-none hover:text-[#f3f6f4]">
                    {isZh ? "问题反馈、私有部署或商务合作（添加作者微信）" : "Feedback, Self-Hosting & Enterprise POC (WeChat)"}
                  </summary>
                  <div className="mt-3 flex items-center gap-3.5 rounded-xl border border-white/10 bg-black/25 p-3">
                    <div className="demo-qr-frame !p-1.5">
                      <img
                        src={demo.wechat_qr_url}
                        alt={isZh ? "微信扫码反馈与商务联系" : "WeChat QR for feedback and commercial inquiries"}
                        className="size-[84px] rounded object-contain"
                      />
                      <div className="demo-qr-pop" aria-hidden="true">
                        <img src={demo.wechat_qr_url} alt="" />
                      </div>
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="font-medium text-[#f3f6f4]">{isZh ? "产品反馈与企业交付联系" : "Product Feedback & Enterprise POC"}</div>
                      <p className="leading-5 text-[#9aa6a0]">
                        {isZh
                          ? "体验中遇到 Bug、有功能建议，或需要私有化部署、老系统定制接入与商业授权，欢迎微信扫码备注「内功台」直接沟通（悬停二维码可放大）。"
                          : "Scan on WeChat with note \"Neigong\" for product feedback, bug reports, enterprise POCs, or commercial licensing (hover QR to enlarge)."}
                      </p>
                    </div>
                  </div>
                </details>
              )}

              {(!trialMode || manualLogin) && (
                <details className="group border-t border-white/10 pt-3 text-xs text-[#9aa6a0]" open={manualLogin}>
                  <summary className="cursor-pointer select-none hover:text-[#f3f6f4]">
                    {trialMode
                      ? isZh
                        ? "使用其他账号登录"
                        : "Sign in with another account"
                      : isZh
                        ? `手动输入账号登录（默认体验账号：${demo.username} / ${demo.password}）`
                        : `Manual sign-in (${demo.username} / ${demo.password})`}
                  </summary>
                  <form onSubmit={submit} className="mt-4 space-y-3">
                    <div>
                      <label htmlFor="login-username" className="mb-1.5 block text-xs font-medium text-[#d1d8d4]">{t("login.username")}</label>
                      <input id="login-username" className="h-10 w-full rounded-lg border border-white/15 bg-black/40 px-3 text-sm text-white outline-none focus:border-[#2fd4a8]" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="login-password" className="mb-1.5 block text-xs font-medium text-[#d1d8d4]">{t("login.password")}</label>
                      <PasswordInput id="login-password" label={t("login.password")} className="h-10 w-full rounded-lg border border-white/15 bg-black/40 px-3 text-sm text-white outline-none focus:border-[#2fd4a8]" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
                    </div>
                    <button type="submit" disabled={busy || !username || !password} className="h-10 w-full rounded-lg border border-white/15 bg-white/10 text-sm font-medium text-white hover:bg-white/15 disabled:opacity-40">
                      {t("login.submit")}
                    </button>
                  </form>
                </details>
              )}
            </section>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="login-page">
      <header className="login-header">
        <div className="flex items-center gap-2.5">
          <EntMark size={30} className="text-foreground" />
          <span className="text-[20px] leading-none font-semibold tracking-tight text-foreground">{t("common.productName")}</span>
        </div>
        <div className="flex items-center gap-2">
          <LangSwitch />
          <ThemeToggle className="size-9" />
        </div>
      </header>

      <div className="login-art" aria-hidden="true">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-2 font-medium text-foreground">
            <EntMark size={20} className="text-foreground" />
            {t("common.productName")}
          </span>
          <span>{isZh ? "基于 DSH" : "Based on DSH"}</span>
        </div>

        <div className="my-auto py-8">
          <div className="mb-7 max-w-md space-y-2.5">
            <h2 className="text-[clamp(1.5rem,2.4vw,2rem)] leading-snug font-semibold tracking-tight text-foreground">
              {isZh ? "企业自己的 AI 工作台" : "Your company's AI workbench"}
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {isZh
                ? "推理与工具调用在员工本机执行，模型网关、企业连接与访问治理统一由服务端托管。"
                : "Reasoning and tools run locally on employee machines, while model gateways, internal connections, and governance stay on your server."}
            </p>
          </div>

          <div className="login-art-card space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 items-center justify-center rounded-lg bg-neutral-100 text-foreground dark:bg-[#323232]">
                  <EntMark size={18} />
                </span>
                <div>
                  <div className="text-sm font-medium text-foreground">{isZh ? "端云协同控制平面" : "Local-first control plane"}</div>
                  <div className="text-xs text-muted-foreground">{isZh ? "支持私有与完全离线部署" : "Self-hosted & offline ready"}</div>
                </div>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-2.5 py-1 text-xs font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-300">
                <span className="size-1.5 rounded-full bg-brand-500" />
                {isZh ? "受治理" : "Governed"}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-center">
              <div className="login-art-chip">
                <div className="text-xs font-medium text-foreground">{isZh ? "模型网关" : "Model Gateway"}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">/v1</div>
              </div>
              <div className="login-art-chip">
                <div className="text-xs font-medium text-foreground">{isZh ? "企业连接" : "MCP Gateway"}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">/mcp</div>
              </div>
              <div className="login-art-chip">
                <div className="text-xs font-medium text-foreground">{isZh ? "身份审计" : "RBAC & Audit"}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">SSO / JWT</div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>dsh-neigong</span>
          <span>{isZh ? "本地推理 · 凭据不出服务端" : "Local execution · Server-held secrets"}</span>
        </div>
      </div>
      <div className="login-content">

        <form onSubmit={submit} className="w-full max-w-[380px]" aria-labelledby="login-title">
          <h1 id="login-title" className="text-[clamp(1.75rem,2.6vw,2.25rem)] leading-tight font-semibold tracking-tight text-foreground">
            {employeeAuth ? t("login.authorizeTitle") : t("login.title")}
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
            {employeeAuth ? (next.startsWith("/device") ? t("login.deviceSubtitle") : t("login.confirmSubtitle")) : t("login.subtitle")}
          </p>

          {reauth && (
            <div role="status" className="mt-4 flex items-start gap-2 rounded-xl border border-brand-500/25 bg-brand-50/70 px-3.5 py-2.5 text-xs leading-relaxed text-brand-800 dark:bg-brand-500/12 dark:text-brand-200">
              <Info size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span>{t("login.reauth")}</span>
            </div>
          )}

          {demo && (
            <div className="mt-4 rounded-xl border border-border bg-secondary px-4 py-3 text-sm text-muted-foreground">
              <p className="font-medium text-foreground">{t("login.demo.title")}</p>
              <p className="mt-1 font-mono text-[12px] text-brand-700 dark:text-brand-300">{t("login.demo.account", { username: demo.username, password: demo.password })}</p>
              {demo.reset && <p className="mt-1 text-muted-foreground">{t("login.demo.reset", { reset: demo.reset })}</p>}
              {demo.next_reset && <p className="mt-1"><DemoResetCountdown at={demo.next_reset} /></p>}
              <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => { setUsername(demo.username); setPassword(demo.password); }}>
                {t("login.demo.fill")}
              </Button>
            </div>
          )}

          {sso && (
            <>
              <a href={`/api/auth/oidc/start?next=${encodeURIComponent(next)}`}
                 className="mt-6 flex h-11 w-full items-center justify-center rounded-xl border border-border bg-card text-sm font-medium text-foreground shadow-control transition-[background-color,border-color,transform] duration-150 hover:bg-neutral-100 active:scale-[0.985] dark:hover:bg-[#323232]">
                {t("ssoLogin.button", { name: sso.name })}
              </a>
              <div className="mt-5 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                {t("ssoLogin.or")}
                <span className="h-px flex-1 bg-border" />
              </div>
            </>
          )}

          <div className={sso ? "mt-5 space-y-4" : "mt-7 space-y-4"}>
            <div>
              <label htmlFor="login-username" className={label}>{t("login.username")}</label>
              <input id="login-username" className={field} autoComplete="username" autoFocus required value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div>
              <label htmlFor="login-password" className={label}>{t("login.password")}</label>
              <PasswordInput id="login-password" label={t("login.password")} className={field} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          </div>

          {(error ?? bootError ?? ssoError) && (
            <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-500/12 dark:text-red-300">
              <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
              <span>{error ?? bootError ?? t("ssoLogin.failed", { error: ssoError })}</span>
            </div>
          )}

          <button type="submit" disabled={busy || !username || !password}
                  className="mt-6 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-primary transition-[opacity,transform,background-color] duration-150 enabled:hover:opacity-90 enabled:active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-40">
            {busy && <Spinner />}
            {busy ? t("login.submitting") : t("login.submit")}
            {!busy && <ArrowRight size={16} aria-hidden />}
          </button>

          <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">
            {ldap ? t("login.ldapForgot") : t("login.forgot")}
          </p>
        </form>
      </div>
    </main>
  );
}
