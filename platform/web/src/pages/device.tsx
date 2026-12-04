import { CircleCheck, CircleSlash } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatTime, tokenScopeKey } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useAction, useApi } from "../lib/use-api";
import { ErrorNote, LoadState } from "../components/api-ui";
import { Badge, Button, Card, Empty, Field, Notice, inputCls } from "../components/ui";
import { EntMark } from "../components/ent-mark";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";

export default function DevicePage() {
  const [params, setParams] = useSearchParams();
  const code = params.get("code")?.trim() ?? "";
  return <DeviceAuthorization key={code} code={code} onCode={(value) => setParams({ code: value })} />;
}

function DeviceAuthorization({ code, onCode }: { code: string; onCode: (value: string) => void }) {
  const { t } = useTranslation();
  const { user, clear } = useAuth();
  const { pathname, search } = useLocation();
  const [manual, setManual] = useState("");
  const [error, setError] = useState("");
  const [decision, setDecision] = useState<"approved" | "denied">();
  const [connectionLink, setConnectionLink] = useState("");
  const [copied, setCopied] = useState(false);
  const { data, error: loadError, loading, reload } = useApi(() => code ? api.deviceInfo(code) : Promise.resolve(null));
  const { busy, run } = useAction();
  const done = decision ?? (data?.status === "approved" || data?.status === "denied" ? data.status : undefined);
  const link = connectionLink || data?.connection_link;
  const next = encodeURIComponent(pathname + search);

  const decide = async (approve: boolean) => {
    setError("");
    const result = await run(() => api.approveDevice(code, approve));
    if (result.ok) {
      setConnectionLink(result.value.connection_link ?? "");
      setDecision(approve ? "approved" : "denied");
    } else {
      setError(result.error);
    }
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      document.getElementById("device-connection-link")?.focus();
      (document.getElementById("device-connection-link") as HTMLInputElement | null)?.select();
    }
  };

  const switchAccount = async () => {
    setError("");
    const result = await run(api.logout);
    if (result.ok) clear();
    else setError(result.error);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (manual.trim()) onCode(manual.trim().toUpperCase());
  };

  return (
    <main className="auth-bg relative flex min-h-screen flex-col items-center justify-center gap-5 px-4 py-8">
      <Card className="auth-card relative w-full max-w-md space-y-5 p-5 sm:p-7">
        <header className="space-y-3">
          <EntMark size={30} />
          <h1 className="text-xl font-semibold text-neutral-900">{t("device.title")}</h1>
        </header>
        {done ? (
          done === "approved" && link ? (
            <div className="space-y-3">
              <a className="inline-flex min-h-10 items-center rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.985]" href={link}>{t("device.returnToAgent")}</a>
              <p className="text-sm text-neutral-600">{t("device.connectionHint")}</p>
              <div className="flex flex-wrap gap-2">
                <input id="device-connection-link" aria-label={t("device.connectionLink")} className={inputCls + " min-w-0 flex-1 font-mono"} value={link} readOnly onFocus={event => event.currentTarget.select()} />
                <Button variant="secondary" onClick={copyLink}>{t(copied ? "device.copied" : "device.copyConnection")}</Button>
              </div>
            </div>
          ) : <div role="status">
            <Empty icon={done === "approved" ? CircleCheck : CircleSlash} title={t(`device.${done}`)}>
              {t(`device.${done}Hint`)}
            </Empty>
          </div>
        ) : code ? (
          <LoadState loading={loading} error={loadError} onRetry={reload}>
            {data && <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-neutral-100 px-3 py-2 text-sm">
                <p className="min-w-0 break-words">{t("device.account", { name: user?.username })}</p>
                {user?.limited ? (
                  <Link className="font-medium text-neutral-900 underline underline-offset-4 hover:opacity-75" to={`/login?reauth=1&next=${next}`}>{t("device.reauthAction")}</Link>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={switchAccount}>{t("device.switchAccount")}</Button>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div className="min-w-0">
                  <dt className="text-neutral-500">{t("device.name")}</dt>
                  <dd className="break-words font-medium text-neutral-900">{data.client_name || "—"}</dd>
                </div>
                <div>
                  <dt className="text-neutral-500">{t("device.code")}</dt>
                  <dd className="font-mono font-semibold tracking-wide text-neutral-900">{data.user_code}</dd>
                </div>
              </dl>
              <p className="text-sm text-neutral-600">{t("device.authorizeDesc")}</p>
              <details className="rounded-lg border border-neutral-200 px-3 py-2.5 text-sm">
                <summary className="cursor-pointer font-medium">{t("device.details")}</summary>
                <dl className="mt-3 grid gap-2 break-words sm:grid-cols-2">
                  <div><dt className="text-neutral-500">{t("device.os")}</dt><dd>{data.client_os || "—"}</dd></div>
                  <div><dt className="text-neutral-500">{t("device.version")}</dt><dd>{data.client_version || "—"}</dd></div>
                  <div><dt className="text-neutral-500">{t("device.ip")}</dt><dd className="font-mono">{data.client_ip || "—"}</dd></div>
                  <div><dt className="text-neutral-500">{t("device.expires")}</dt><dd>{formatTime(data.expires_at)}</dd></div>
                </dl>
                <h2 className="mb-2 mt-3 font-medium">{t("device.scopes")}</h2>
                <div className="flex flex-wrap gap-2">{data.scopes.map((scope) => <Badge key={scope}>{t(`tokens.scopes.${tokenScopeKey(scope)}`)}</Badge>)}</div>
              </details>
              {data.replace_existing && <Notice tone="warn">{t("device.replaceNote")}</Notice>}
              {user?.limited && <Notice tone="warn">{t("device.reauthHint")}</Notice>}
              <ErrorNote>{error}</ErrorNote>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button variant="secondary" disabled={busy || user?.limited} onClick={() => decide(false)}>{t("device.deny")}</Button>
                <Button disabled={busy || user?.limited} onClick={() => decide(true)}>{t("device.approve")}</Button>
              </div>
            </>}
          </LoadState>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label={t("device.inputCode")} hint={t("device.inputHint")}>
              <input className={inputCls} required autoFocus autoComplete="off" value={manual} onChange={(event) => setManual(event.target.value)} placeholder="KQ7M-4XPD" />
            </Field>
            <Button type="submit" disabled={!manual.trim()}>{t("device.continue")}</Button>
          </form>
        )}
        {loadError && <Button size="sm" variant="secondary" onClick={() => onCode("")}>{t("device.useAnotherCode")}</Button>}
      </Card>
      <div className="relative flex items-center gap-3 text-neutral-500"><LangSwitch /><ThemeToggle /></div>
    </main>
  );
}
