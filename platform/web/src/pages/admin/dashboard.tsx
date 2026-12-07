import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowUpRight, Boxes, ClipboardCheck, Cpu, FileText, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { kindOf } from "../../lib/catalog";
import { useStore } from "../../lib/store";
import { useAuth } from "../../lib/auth";
import type { Plugin } from "../../lib/types";
import { api, formatTime, formatTokens, toPlugin } from "../../lib/api";
import { useApi } from "../../lib/use-api";
import { auditAction, auditActor, auditTone } from "../../lib/audit";
import { DailyBars } from "../../components/charts";
import { pluginPath } from "../../components/plugin-card";
import { LoadState } from "../../components/api-ui";
import { OnboardingCard } from "../../components/onboarding-card";
import { Badge, Card, CardHeader, PageHeader, Segmented, buttonCls, cx } from "../../components/ui";
import { PageLink, useMenus } from "../../lib/menus";

const DAYS = 14;

function KpiCard({
  label,
  value,
  hint,
  icon,
  page,
  accent,
}: {
  label: string;
  value: ReactNode;
  hint: ReactNode;
  icon: ReactNode;
  page?: string;
  accent?: boolean;
}) {
  const { hasPage } = useMenus();
  const clickable = !!page && hasPage(page);
  const inner = (
    <div className="flex h-full flex-col justify-between gap-3 p-5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-neutral-500">{label}</span>
        <span className={cx("flex h-7 w-7 items-center justify-center rounded-lg", accent ? "bg-amber-50 text-amber-700" : "bg-neutral-100 text-neutral-500")}>
          {icon}
        </span>
      </div>
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-[26px] leading-8 font-semibold tracking-tight text-foreground tabular-nums">{value}</div>
          {clickable && <ArrowUpRight size={15} className="shrink-0 text-neutral-400 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground" />}
        </div>
        <div className="mt-1.5 truncate text-xs text-muted-foreground">{hint}</div>
      </div>
    </div>
  );

  if (clickable && page) {
    return (
      <PageLink
        page={page}
        className="group block rounded-xl border border-border bg-card shadow-[var(--app-shadow)] transition-[border-color,box-shadow] hover:border-neutral-300 dark:hover:border-white/[0.16]"
      >
        {inner}
      </PageLink>
    );
  }
  return <Card className="h-full">{inner}</Card>;
}

function UsageBarRow({ label, sub, value, pct }: { label: ReactNode; sub?: ReactNode; value: string; pct: number }) {
  return (
    <li className="space-y-1.5 border-t border-border/60 py-2.5 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="min-w-0 truncate text-foreground">
          {label}
          {sub && <span className="ml-2 text-xs text-muted-foreground">{sub}</span>}
        </span>
        <span className="shrink-0 font-medium text-foreground tabular-nums">{value}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-neutral-100">
        <div className="h-full rounded-full bg-brand-500 transition-[width] duration-300" style={{ width: `${Math.max(pct, 2)}%` }} />
      </div>
    </li>
  );
}

export default function AdminDashboard() {
  const { t } = useTranslation();
  const { settings, pendingCount } = useStore();
  const { can } = useAuth();
  const canAudit = can("audit.view");
  const [usageGroup, setUsageGroup] = useState<"model" | "token">("model");

  const stats = useApi(() => api.stats(DAYS, "token"));
  const audit = useApi(() => (canAudit ? api.audit({ limit: 6 }) : Promise.resolve([])));
  const packages = useApi(api.adminPackages);

  const s = stats.data;
  const plugins = (packages.data ?? []).map(toPlugin);
  const approved = plugins.filter((p) => p.status === "published");
  const internal = approved.filter((p) => p.origin === "internal").length;
  const pendingPkgVersions = (packages.data ?? []).reduce((n, p) => n + p.pending, 0);
  const totalPending = Math.max(pendingCount, pendingPkgVersions);

  const dates = s?.daily.map((d) => d.date) ?? [];
  const errPct = s && s.totals.calls > 0 ? ((s.totals.call_errors / s.totals.calls) * 100).toFixed(1) : "0";

  const topModels = (s?.top_models ?? []).slice(0, 6);
  const maxModelTokens = Math.max(...topModels.map((m) => m.tokens), 1);
  const tokenStats = (s?.token_stats ?? []).slice(0, 6);
  const maxTokenUsage = Math.max(...tokenStats.map((tk) => tk.tokens), 1);

  return (
    <div className="space-y-5">
      <PageHeader
        title={t("dashboard.title")}
        desc={[settings.orgName, t("dashboard.desc")].filter(Boolean).join(" · ")}
        actions={
          <Link to="/report/monthly" target="_blank" className={buttonCls("secondary")}>
            <FileText size={15} /> {t("report.export")}
          </Link>
        }
      />

      <OnboardingCard />

      {/* Row 1: 4 Actionable KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label={t("dashboard.pendingReview")}
          value={totalPending.toLocaleString()}
          hint={totalPending > 0 ? t("dashboard.pendingSummary") : t("dashboard.allClear")}
          icon={<ClipboardCheck size={15} />}
          page="admin-review"
          accent={totalPending > 0}
        />
        <KpiCard
          label={t("dashboard.endpoints")}
          value={s ? s.totals.active_users.toLocaleString() : "—"}
          hint={s ? t("dashboard.activeRatio", { users: s.totals.users.toLocaleString() }) : t("common.loading")}
          icon={<Users size={15} />}
          page="admin-users"
        />
        <KpiCard
          label={t("dashboard.dailyCalls")}
          value={s ? s.totals.calls.toLocaleString() : "—"}
          hint={s ? `${formatTokens(s.totals.tokens)} Token · ${t("dashboard.failedRate", { errors: s.totals.call_errors.toLocaleString(), pct: errPct })}` : t("common.loading")}
          icon={<Cpu size={15} />}
          page="admin-stats"
        />
        <KpiCard
          label={t("dashboard.assets")}
          value={packages.data ? approved.length.toLocaleString() : "—"}
          hint={packages.data ? t("dashboard.assetsNote", { internal, upstream: approved.length - internal }) : t("common.loading")}
          icon={<Boxes size={15} />}
          page="admin-plugins"
        />
      </div>

      {/* Row 2: Daily Model Calls Trend + Model / Token Usage Ranking */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title={t("dashboard.dailyCalls")}
            aside={
              <PageLink page="admin-stats" className="text-xs font-medium text-brand-600 hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300">
                {t("dashboard.last14")} →
              </PageLink>
            }
          />
          <div className="px-5 pb-5">
            <LoadState loading={stats.loading && !s} error={s ? null : stats.error} onRetry={stats.reload}>
              {s && (
                <>
                  <p className="mb-5 text-sm text-muted-foreground">
                    {t("dashboard.callsSummary", {
                      calls: s.totals.calls.toLocaleString(),
                      tokens: formatTokens(s.totals.tokens),
                      errors: s.totals.call_errors.toLocaleString(),
                    })}
                  </p>
                  <DailyBars values={s.daily.map((d) => d.calls)} dates={dates} unit={t("dashboard.callsUnit")} height="h-44" />
                </>
              )}
            </LoadState>
          </div>
        </Card>

        <Card>
          <CardHeader
            title={t("dashboard.tokenUsage")}
            aside={
              <Segmented
                value={usageGroup}
                onChange={setUsageGroup}
                options={[
                  { value: "model", label: t("dashboard.byModel") },
                  { value: "token", label: t("dashboard.byToken") },
                ]}
              />
            }
          />
          <div className="px-5 pb-5">
            <LoadState loading={stats.loading && !s} error={s ? null : stats.error} onRetry={stats.reload}>
              {usageGroup === "model" ? (
                topModels.length === 0 ? (
                  <p className="py-4 text-sm text-muted-foreground">{t("dashboard.noUsage")}</p>
                ) : (
                  <ul>
                    {topModels.map((m) => (
                      <UsageBarRow
                        key={m.model}
                        label={<span className="font-mono text-[13px]">{m.model}</span>}
                        sub={`${m.calls.toLocaleString()} ${t("dashboard.callsUnit")}`}
                        value={formatTokens(m.tokens)}
                        pct={(m.tokens / maxModelTokens) * 100}
                      />
                    ))}
                  </ul>
                )
              ) : tokenStats.length === 0 ? (
                <p className="py-4 text-sm text-muted-foreground">{t("dashboard.noUsage")}</p>
              ) : (
                <ul>
                  {tokenStats.map((token) => (
                    <UsageBarRow
                      key={token.id}
                      label={
                        <span className="inline-flex items-center gap-1.5">
                          <span>{token.name}</span>
                          {token.account_type === "bot" && <Badge>{t("users.bot")}</Badge>}
                        </span>
                      }
                      sub={token.username}
                      value={formatTokens(token.tokens)}
                      pct={(token.tokens / maxTokenUsage) * 100}
                    />
                  ))}
                </ul>
              )}
            </LoadState>
          </div>
        </Card>
      </div>

      {/* Row 3: Pending Review Queue + Recent Audit Activity (or Popular Capabilities fallback) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <PendingCard plugins={plugins} total={totalPending} />

        {canAudit ? (
          <Card>
            <CardHeader
              title={t("dashboard.auditLog")}
              aside={
                <PageLink page="admin-audit" className="text-xs font-medium text-brand-600 hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300">
                  {t("dashboard.allAudit")} →
                </PageLink>
              }
            />
            <div className="px-5 pb-4">
              <LoadState loading={audit.loading && !audit.data} error={audit.data ? null : audit.error} onRetry={audit.reload}>
                <ul>
                  {audit.data?.length === 0 && <li className="py-3 text-sm text-muted-foreground">{t("dashboard.noAudit")}</li>}
                  {audit.data?.map((e) => (
                    <li key={e.id} className="flex items-center gap-3 border-t border-border/60 py-2.5 first:border-t-0 first:pt-0">
                      <div className="min-w-0 flex-1 text-sm">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-foreground">
                            {auditActor(t, e)}
                            {e.target && ` · ${e.target}`}
                          </span>
                          <span className="ml-auto shrink-0">
                            <Badge tone={auditTone(e.action)}>{auditAction(t, e.action)}</Badge>
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">{formatTime(e.created_at)}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </LoadState>
            </div>
          </Card>
        ) : (
          <Card>
            <CardHeader
              title={t("dashboard.topPlugins")}
              aside={
                <PageLink page="admin-stats" className="text-xs font-medium text-brand-600 hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300">
                  {t("dashboard.last14")} →
                </PageLink>
              }
            />
            {s && s.top_plugins.length === 0 ? (
              <p className="px-5 pb-5 text-sm text-muted-foreground">{t("dashboard.noInstalls")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th className="px-5 py-2">{t("dashboard.colName")}</th>
                      <th className="px-5 py-2 text-right">{t("dashboard.colInstalls")}</th>
                      <th className="px-5 py-2 text-right">{t("dashboard.colUsers")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(s?.top_plugins ?? []).slice(0, 6).map((p) => (
                      <tr key={p.name}>
                        <td className="px-5 py-2.5">
                          <Link to={pluginPath(p.name)} className="font-medium text-foreground hover:underline">
                            {p.title}
                          </Link>
                          <div className="font-mono text-xs text-muted-foreground">{p.name}</div>
                        </td>
                        <td className="px-5 py-2.5 text-right text-foreground tabular-nums">{p.installs.toLocaleString()}</td>
                        <td className="px-5 py-2.5 text-right text-foreground tabular-nums">{p.users.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}

/** 等待审核的能力与队列摘要。 */
function PendingCard({ plugins, total }: { plugins: Plugin[]; total: number }) {
  const { t } = useTranslation();
  const pending = plugins.filter((p) => (p.pending ?? 0) > 0);
  return (
    <Card>
      <CardHeader
        title={t("dashboard.pendingReview")}
        aside={
          <PageLink page="admin-review" className="text-xs font-medium text-brand-600 hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300">
            {total > 0 ? `${t("dashboard.pendingCount", { count: total })} →` : `${t("dashboard.goReview")} →`}
          </PageLink>
        }
      />
      <div className="px-5 pb-4">
        <ul>
          {pending.length === 0 && (
            <li className="py-3 text-sm text-muted-foreground">
              {total > 0 ? t("dashboard.pendingSummary") : t("dashboard.noPending")}
            </li>
          )}
          {pending.slice(0, 5).map((p) => (
            <li key={p.name} className="border-t border-border/60 py-2.5 first:border-t-0 first:pt-0">
              <div className="flex items-center gap-2 text-sm">
                <Link to={pluginPath(p.name)} className="truncate font-medium text-foreground hover:underline">
                  {p.title}
                </Link>
                <span className="ml-auto shrink-0">
                  <Badge tone={p.origin === "internal" ? "brand" : "slate"}>
                    {p.origin === "internal" ? t("dashboard.colleagueSubmission") : t("dashboard.upstreamVersion")}
                  </Badge>
                </span>
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {p.origin === "internal" ? `${p.author}${p.department ? ` · ${p.department}` : ""}` : t("dashboard.upstreamMeta", { version: p.version })} · {t(`kinds.${kindOf(p)}`)}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}
