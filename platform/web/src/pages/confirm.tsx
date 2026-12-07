import { useMemo } from "react";
import { Link, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Bell, Check, ShieldAlert, X } from "lucide-react";
import { formatTime } from "../lib/api";
import { useAuth } from "../lib/auth";
import { extApi, type WriteConfirmation } from "../lib/ext-api";
import { useAction, useApi } from "../lib/use-api";
import { useStore } from "../lib/store";
import { LoadState } from "../components/api-ui";
import { Badge, Button, Card, CardHeader, Notice, PageHeader, type Tone } from "../components/ui";
import { EntMark } from "../components/ent-mark";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";

const statusTone: Record<WriteConfirmation["status"], Tone> = { pending: "amber", approved: "green", rejected: "red", used: "slate" };

/** 参数按 JSON 排版；解析不了就原样显示。 */
function prettyArgs(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** 工具名去掉端侧扩展的前缀（local:作者/名字/工具 → 工具）。 */
function toolName(c: WriteConfirmation) {
  if (c.tool.startsWith("local:")) return c.tool.slice(c.tool.lastIndexOf("/") + 1);
  return c.tool;
}

/**
 * /confirm/:id：写操作的服务端确认（docs/plugins.md §7.5、§8）。
 * 不是终端里的 Agent（或端侧扩展）要改企业系统里的数据时，dsh-neigong 先返回这个链接；员工本人在这里核对参数、同意之后，
 * Agent 用完全相同的参数再调一次才会执行。
 */
export default function ConfirmPage() {
  const { id = "" } = useParams();
  return <ConfirmDetail key={id} id={id} />;
}

function ConfirmDetail({ id }: { id: string }) {
  const num = Number(id);
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const { notify } = useStore();
  const { busy, run } = useAction();
  const item = useApi(() => extApi.confirmation(num));
  const all = useApi(extApi.myConfirmations);
  const others = useMemo(() => (all.data ?? []).filter((c) => c.id !== num && c.status === "pending" && !c.expired), [all.data, num]);

  const decide = async (approve: boolean) => {
    const r = await run(() => extApi.decideConfirmation(num, approve));
    if (!r.ok) return notify(r.error);
    notify(approve ? t("confirmPage.approvedToast") : t("confirmPage.rejectedToast"));
    item.reload();
    all.reload();
  };

  const c = item.data;
  const local = c?.tool.startsWith("local:");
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
            <Link
              to="/inbox"
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Bell size={13} aria-hidden />
              {t("inbox.navTitle")}
            </Link>
          </div>
          <div className="flex items-center gap-2">
            {user && (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t("confirmPage.account", { name: user.display_name || user.username })}
              </span>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
              {t("confirmPage.switchAccount")}
            </Button>
            <LangSwitch />
            <ThemeToggle className="size-8" />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <PageHeader title={t("confirmPage.title")} desc={t("confirmPage.desc")} />
      {item.error && !c ? (
        <Notice tone="danger">{t("confirmPage.notFound")}</Notice>
      ) : (
        <LoadState loading={item.loading && !c} error={null} onRetry={item.reload}>
          {c && (
            <Card data-confirmation={c.id}>
              <CardHeader
                title={
                  <span className="flex items-center gap-2">
                    <ShieldAlert size={16} className="text-amber-600" aria-hidden />
                    {c.system || c.slug || "—"}
                  </span>
                }
                aside={<Badge tone={c.expired && c.status === "pending" ? "slate" : statusTone[c.status]}>{t(`confirmPage.status.${c.status}`)}</Badge>}
              />
              <div className="space-y-4 px-5 pb-5 text-sm">
                <dl className="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-2">
                  <dt className="text-muted-foreground">{t("confirmPage.tool")}</dt>
                  <dd>
                    <span className="font-mono text-foreground">{toolName(c)}</span>
                    {c.description && <span className="mt-0.5 block text-muted-foreground">{c.description}</span>}
                  </dd>
                  {c.client && (
                    <>
                      <dt className="text-muted-foreground">{t("confirmPage.client")}</dt>
                      <dd className="break-all text-foreground">{c.client}</dd>
                    </>
                  )}
                  <dt className="text-muted-foreground">{t("confirmPage.created")}</dt>
                  <dd>{formatTime(c.created_at)}</dd>
                  <dt className="text-muted-foreground">{t("confirmPage.expires")}</dt>
                  <dd>{formatTime(c.expires_at)}</dd>
                </dl>
                <div>
                  <div className="mb-1 text-muted-foreground">{t("confirmPage.args")}</div>
                  <pre className="max-h-96 overflow-auto rounded-lg border border-border bg-neutral-50 p-3 font-mono text-xs whitespace-pre-wrap break-all text-neutral-800 dark:bg-[#1c1c1c] dark:text-[#ececec]">
                    {prettyArgs(c.args)}
                  </pre>
                </div>
                {local && <Notice>{t("confirmPage.local")}</Notice>}
                {c.status === "pending" && c.expired && <Notice tone="warn">{t("confirmPage.expired")}</Notice>}
                {c.status === "approved" && <Notice tone="success">{c.expired ? t("confirmPage.expired") : t("confirmPage.approvedNote")}</Notice>}
                {c.status === "rejected" && <Notice tone="warn">{t("confirmPage.rejectedNote")}</Notice>}
                {c.status === "used" && <Notice>{t("confirmPage.usedNote")}</Notice>}
                {c.status === "pending" && !c.expired && (
                  <>
                    <p className="text-xs text-muted-foreground">{t("confirmPage.readOnlyNote")}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button disabled={busy} onClick={() => void decide(true)}>
                        <Check size={15} /> {t("confirmPage.approve")}
                      </Button>
                      <Button variant="secondary" disabled={busy} onClick={() => void decide(false)}>
                        <X size={15} /> {t("confirmPage.reject")}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </Card>
          )}
        </LoadState>
      )}

      <Card className="mt-6">
        <CardHeader title={t("confirmPage.others")} />
        <div className="px-5 pb-5 text-sm">
          {others.length === 0 ? (
            <p className="text-muted-foreground">{t("confirmPage.none")}</p>
          ) : (
            <ul className="divide-y divide-border">
              {others.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center gap-2 py-2">
                  <Link to={`/confirm/${o.id}`} className="font-medium text-brand-700 hover:underline dark:text-brand-400">
                    {o.system || o.slug}
                  </Link>
                  <span className="font-mono text-xs text-muted-foreground">{toolName(o)}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{formatTime(o.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
      </main>
    </div>
  );
}
