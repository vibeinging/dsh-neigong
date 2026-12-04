import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, KeyRound, ShieldCheck } from "lucide-react";
import { api, type MyConnectionItem } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useApi } from "../lib/use-api";
import { useStore } from "../lib/store";
import { LoadState } from "../components/api-ui";
import { MyCredentialCard } from "../components/connection-identity";
import { Badge, Button, Card, CardHeader, Notice, PageHeader } from "../components/ui";
import { EntMark } from "../components/ent-mark";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";

function needsPersonalAction(c: MyConnectionItem): boolean {
  return c.credential?.mode === "user_secret" || c.credential?.mode === "oauth";
}

/**
 * /credentials 与 /credentials/:id：普通员工在浏览器内填写个人凭据（user_secret）或完成 OAuth 授权的独立页面。
 * 允许 auth_only 短期员工授权会话（emp.）访问，不暴露管理后台菜单与管理路由。
 */
export default function CredentialsPage() {
  const { id } = useParams();
  const targetId = id ? Number(id) : 0;
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const { notify } = useStore();
  const [params, setParams] = useSearchParams();
  const [oauthBanner, setOauthBanner] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  useEffect(() => {
    const ok = params.get("oauth");
    const bad = params.get("oauth_error");
    if (!ok && !bad) return;
    const text = bad ? t("identityOAuth.failed", { error: bad }) : t("identityOAuth.ok");
    setOauthBanner({ tone: bad ? "danger" : "success", text });
    notify(text);
    setParams({}, { replace: true });
  }, [params, setParams, notify, t]);

  const list = useApi(api.myConnections);
  const items = list.data ?? [];
  const current = useMemo(() => (targetId > 0 ? items.find((c) => c.id === targetId) ?? null : null), [items, targetId]);
  const personalList = useMemo(() => items.filter((c) => needsPersonalAction(c) && c.id !== targetId), [items, targetId]);

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card/80 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <EntMark size={24} className="text-foreground" />
            <span className="text-sm font-semibold text-foreground">{t("common.productName")}</span>
            {!user?.auth_only && (
              <Link
                to="/go"
                className="ml-2 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ArrowLeft size={13} aria-hidden />
                {t("confirmPage.backToAdmin")}
              </Link>
            )}
          </div>
          <div className="flex items-center gap-2">
            {user && (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t("confirmPage.account", { name: user.display_name || user.username })}
              </span>
            )}
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("confirmPage.switchAccount")}
            </Button>
            <LangSwitch />
            <ThemeToggle className="size-8" />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <PageHeader title={t("credentialsPage.title")} desc={t("credentialsPage.desc")} />

        {oauthBanner && (
          <div className="mb-5">
            <Notice tone={oauthBanner.tone}>{oauthBanner.text}</Notice>
          </div>
        )}

        <LoadState loading={list.loading && !list.data} error={list.error} onRetry={list.reload}>
          {targetId > 0 && (
            <div className="space-y-4">
              {!current ? (
                <Notice tone="danger">{t("credentialsPage.notFound")}</Notice>
              ) : (
                <>
                  <Card>
                    <CardHeader
                      title={
                        <span className="flex items-center gap-2">
                          {current.credential?.mode === "oauth" ? (
                            <ShieldCheck size={16} className="text-brand-600" aria-hidden />
                          ) : (
                            <KeyRound size={16} className="text-brand-600" aria-hidden />
                          )}
                          {current.title || current.slug}
                        </span>
                      }
                      aside={
                        !user?.auth_only ? (
                          <Link
                            to={`/assets/${current.id}`}
                            className="text-xs font-medium text-brand-700 hover:underline dark:text-brand-400"
                          >
                            {t("credentialsPage.viewAsset")}
                          </Link>
                        ) : undefined
                      }
                    />
                    {current.description && <p className="px-5 pb-5 text-sm text-muted-foreground">{current.description}</p>}
                  </Card>

                  {current.credential ? (
                    <MyCredentialCard assetId={current.id} cred={current.credential} reload={list.reload} />
                  ) : (
                    <Notice>{t("credentialsPage.noPersonalNeeded")}</Notice>
                  )}

                  <p className="text-xs text-muted-foreground">{t("credentialsPage.backHint")}</p>
                </>
              )}
            </div>
          )}

          <Card className={targetId > 0 ? "mt-6" : ""}>
            <CardHeader title={t("credentialsPage.allMine")} />
            <div className="px-5 pb-5 text-sm">
              {personalList.length === 0 ? (
                <p className="text-muted-foreground">{t("credentialsPage.empty")}</p>
              ) : (
                <ul className="divide-y divide-border">
                  {personalList.map((c) => {
                    const isOAuth = c.credential?.mode === "oauth";
                    const filled = Boolean(c.credential?.filled);
                    return (
                      <li key={c.id} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="min-w-0">
                          <Link to={`/credentials/${c.id}`} className="font-medium text-brand-700 hover:underline dark:text-brand-400">
                            {c.title || c.slug}
                          </Link>
                          {c.description && <p className="truncate text-xs text-muted-foreground">{c.description}</p>}
                        </div>
                        <Badge tone={filled ? "green" : "amber"}>
                          {isOAuth
                            ? filled
                              ? t("identityOAuth.authorized")
                              : t("identityOAuth.notAuthorized")
                            : filled
                              ? t("identity.filled", { tail: c.credential?.tail ?? "" })
                              : t("identity.notFilled")}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </Card>
        </LoadState>
      </main>
    </div>
  );
}
