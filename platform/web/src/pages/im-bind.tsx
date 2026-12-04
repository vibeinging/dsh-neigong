import { useState } from "react";
import { useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { CircleCheck, CircleSlash } from "lucide-react";
import { api, formatTime } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useAction, useApi } from "../lib/use-api";
import { ErrorNote, LoadState } from "../components/api-ui";
import { Badge, Button, Card, Empty } from "../components/ui";
import { EntMark } from "../components/ent-mark";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";

export default function IMBindPage() {
  const { code = "" } = useParams();
  const { t } = useTranslation();
  const { clear } = useAuth();
  const [done, setDone] = useState(false);
  const [err, setErr] = useState("");
  const { data, error, loading, reload } = useApi(() => (code ? api.imBindInfo(code) : Promise.resolve(null)));
  const act = useAction();

  const onConfirm = async () => {
    setErr("");
    const res = await act.run(() => api.confirmIMBind(code));
    if (res.ok) {
      setDone(true);
    } else {
      setErr(res.error);
    }
  };

  const onSwitchAccount = async () => {
    const res = await act.run(api.logout);
    if (res.ok) clear();
    else setErr(res.error);
  };

  const invalid = !code || data?.expired || data?.used;

  return (
    <main className="auth-bg relative flex min-h-screen flex-col items-center justify-center gap-5 px-4 py-8">
      <Card className="auth-card relative w-full max-w-md space-y-5 p-5 sm:p-7">
        <header className="space-y-3">
          <EntMark size={30} />
          <h1 className="text-xl font-semibold text-neutral-900">{t("im.bindPage.title")}</h1>
        </header>

        {done && data ? (
          <div role="status">
            <Empty icon={CircleCheck} title={t("im.bindPage.doneTitle")}>
              {t("im.bindPage.doneDesc", {
                platform: data.platform_label,
                name: data.account.display_name || data.account.username,
              })}
            </Empty>
          </div>
        ) : (
          <LoadState loading={loading} error={error} onRetry={reload}>
            {invalid ? (
              <Empty icon={CircleSlash} title={t("im.bindPage.expiredTitle")}>
                {t("im.bindPage.expiredDesc")}
              </Empty>
            ) : data ? (
              <>
                <p className="text-sm leading-6 text-neutral-600">
                  {t("im.bindPage.desc", { platform: data.platform_label })}
                </p>

                <dl className="space-y-2.5 rounded-lg border border-border bg-neutral-50/70 p-3.5 text-sm dark:bg-white/[0.03]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-neutral-500">{t("im.bindPage.channel")}</dt>
                    <dd className="flex items-center gap-1.5 font-medium text-neutral-900">
                      <Badge tone="brand">{data.platform_label}</Badge>
                      <span>{data.channel_name}</span>
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-neutral-500">{t("im.bindPage.externalId")}</dt>
                    <dd className="font-mono text-xs text-neutral-800 dark:text-neutral-200">
                      {data.external_name ? `${data.external_name} (${data.external_user_id})` : data.external_user_id}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-neutral-500">{t("im.bindPage.account")}</dt>
                    <dd className="font-medium text-neutral-900">
                      {data.account.display_name || data.account.username} ({data.account.username})
                      {data.account.department ? ` · ${data.account.department}` : ""}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-neutral-500">{t("im.bindPage.expires")}</dt>
                    <dd className="text-xs text-neutral-500 tabular-nums">{formatTime(data.expires_at)}</dd>
                  </div>
                </dl>

                {err && <ErrorNote>{err}</ErrorNote>}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <Button variant="ghost" size="sm" disabled={act.busy} onClick={() => void onSwitchAccount()}>
                    {t("im.bindPage.switchAccount")}
                  </Button>
                  <Button disabled={act.busy} onClick={() => void onConfirm()}>
                    {act.busy ? t("common.submitting") : t("im.bindPage.confirmBtn")}
                  </Button>
                </div>
              </>
            ) : null}
          </LoadState>
        )}
      </Card>
      <div className="flex items-center gap-2">
        <LangSwitch />
        <ThemeToggle />
      </div>
    </main>
  );
}
