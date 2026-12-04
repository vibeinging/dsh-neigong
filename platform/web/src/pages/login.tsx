import { useState, type FormEvent } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { ArrowRight, CircleAlert, Info } from "lucide-react";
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
  // 普通员工的短期授权会话（auth_only）只自动跳回 /device 或 /confirm/:id，留在管理后台登录页则允许切换管理员账号
  if (!loading && user && !reauth && (!user.auth_only || employeeAuth)) return <Navigate to={next} replace />;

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
