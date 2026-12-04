import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  AppWindow,
  ArrowUpRight,
  Boxes,
  ChevronRight,
  Eye,
  History,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  SearchX,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { api, formatTime } from "../lib/api";
import { appMarket, type MarketRow } from "../lib/app-market";
import { org, departmentOptions, type Directory } from "../lib/organization";
import { scopeSummary } from "../lib/hub";
import { useAuth } from "../lib/auth";
import { PageLink, useMenus } from "../lib/menus";
import { ADMIN_MUTATED_EVENT, useApi, useAction } from "../lib/use-api";
import { useStore } from "../lib/store";
import {
  Badge,
  Button,
  buttonCls,
  Card,
  CardHeader,
  cx,
  Empty,
  Field,
  inputBase,
  inputCls,
  PageHeader,
  PluginIcon,
  Segmented,
  Spinner,
  Stat,
  StatStrip,
  type Tone,
} from "./ui";
import { ErrorNote, LoadState } from "./api-ui";
import { DataTable, columnHelper, type DataColumn } from "./data-table";
import { Drawer } from "./drawer";
import { ScopeDialog } from "./scope-dialog";
import { ImportAppButton } from "./app-import";
import { PackageVersions } from "./market-package-versions";
import { SharingTargets } from "./department-fields";
import { pluginPath } from "./plugin-card";

const statusLabels = {
  published: "organization.market.publishedState",
  pending: "organization.market.pending",
  draft: "organization.market.draft",
  rejected: "organization.market.rejected",
  unpublished: "organization.market.unpublished",
} as const;

const statusTones: Record<string, Tone> = {
  published: "green",
  pending: "amber",
  draft: "slate",
  rejected: "red",
  unpublished: "red",
};

const eventLabels: Record<
  string,
  | "organization.market.reviewApproved"
  | "organization.market.reviewRejected"
  | "organization.market.unpublish"
  | "organization.market.restore"
  | "organization.market.submitted"
  | "auditLog.actions.app.handoff"
> = {
  "review.approve": "organization.market.reviewApproved",
  "review.reject": "organization.market.reviewRejected",
  "app.unpublish": "organization.market.unpublish",
  "app.handoff": "auditLog.actions.app.handoff",
  "app.restore": "organization.market.restore",
  "asset.version": "organization.market.submitted",
};

const eventTones: Record<string, Tone> = {
  "review.approve": "green",
  "review.reject": "red",
  "app.unpublish": "red",
  "app.restore": "green",
  "app.handoff": "brand",
  "asset.version": "amber",
};

interface EnrichedMarketRow {
  key: string;
  item: MarketRow;
  owner: string;
  scope: string;
}

function rowKey(item: Pick<MarketRow, "kind" | "name">) {
  return `${item.kind}:${item.name}`;
}

function scopeText(
  t: TFunction,
  item: MarketRow,
  directory: Directory,
  suppliedPaths?: Map<number, string>,
) {
  if (!item.scope.department_rules?.length) {
    return scopeSummary(
      t,
      item.scope,
      (id) => directory.roles.find((r) => r.id === id)?.name ?? String(id),
    );
  }
  const paths =
    suppliedPaths ??
    new Map(departmentOptions(directory.departments).map((d) => [d.id, d.path]));
  return item.scope.department_rules
    .map((r) => {
      const dept = r.project_id
        ? directory.projects?.find((p) => p.id === r.project_id)?.name ??
          `${t("organization.team.projects")} #${r.project_id}`
        : paths.get(r.department_id) ?? `#${r.department_id}`;
      const labels = [
        ...(r.role_ids ?? []).map(
          (id) => directory.roles.find((v) => v.id === id)?.name ?? String(id),
        ),
        ...(r.permissions ?? []).map(
          (code) =>
            directory.permissions.find((p) => p.code === code)?.name ?? code,
        ),
      ];
      return [
        dept,
        r.include_descendants ? t("organization.descendants") : "",
        labels.join(" / ") || t("organization.market.allMembers"),
      ]
        .filter(Boolean)
        .join(" · ");
    })
    .join("；");
}

function PublicationHistory({ id, before }: { id: number; before?: number }) {
  const { t } = useTranslation();
  const data = useApi(() => appMarket.history(id, before));
  const [more, setMore] = useState(false);
  const entries = data.data?.items ?? [];
  return (
    <LoadState loading={data.loading} onRetry={data.reload} error={data.error}>
      {entries.length ? (
        <ul className="divide-y divide-border/70 text-sm">
          {entries.map((e) => (
            <li key={e.id} className="space-y-1 py-3 first:pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={eventTones[e.action] ?? "slate"}>
                  {eventLabels[e.action] ? t(eventLabels[e.action]) : e.action}
                </Badge>
                {e.version != null && (
                  <span className="font-mono text-xs text-muted-foreground">
                    v{e.version}
                  </span>
                )}
                <span className="text-xs font-medium text-foreground">{e.actor}</span>
                <time className="ml-auto text-xs text-muted-foreground tabular-nums">
                  {formatTime(e.created_at)}
                </time>
              </div>
              {e.source_department && e.target_department && (
                <div className="text-xs text-muted-foreground">
                  {e.source_department.path} → {e.target_department.path}
                </div>
              )}
              {e.note && (
                <p className="text-xs leading-5 text-muted-foreground">{e.note}</p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <Empty compact icon={History}>
          {t("organization.market.noHistory")}
        </Empty>
      )}
      {entries.length === 50 &&
        (more ? (
          <PublicationHistory id={id} before={entries[entries.length - 1].id} />
        ) : (
          <div className="pt-2">
            <Button variant="secondary" size="sm" onClick={() => setMore(true)}>
              {t("organization.market.more")}
            </Button>
          </div>
        ))}
    </LoadState>
  );
}

function MarketDetailDrawer({
  entry,
  directory,
  onClose,
  onChanged,
}: {
  entry: EnrichedMarketRow;
  directory: Directory;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const { notify, reloadPending, reloadPlugins } = useStore();
  const { busy, run } = useAction();
  const [error, setError] = useState("");
  const [scopeOpen, setScopeOpen] = useState(false);
  const [decision, setDecision] = useState<{
    action: "restore" | "unpublish";
    version: string;
  } | null>(null);
  const [note, setNote] = useState("");
  const [rev, setRev] = useState(0);

  const { item, owner, scope } = entry;
  const isApp = item.kind === "app";
  const canToggleAvailability = !isApp || item.can_review;
  const statusKey =
    statusLabels[item.status as keyof typeof statusLabels] ??
    "organization.market.draft";

  const start = (action: "restore" | "unpublish", version: string) => {
    setDecision({ action, version });
    setNote("");
    setError("");
  };

  async function act() {
    if (!decision) return;
    const r = await run(async () => {
      await (isApp
        ? appMarket.availability(
            item.id!,
            decision.action,
            Number(decision.version),
            note.trim(),
            decision.action === "restore"
              ? item.scope.department_rules
              : undefined,
          )
        : api.review({
            name: item.name,
            version: decision.version,
            action: decision.action,
            note: note.trim(),
          }));
    });
    if (!r.ok) {
      setError(r.error);
      return;
    }
    notify(
      t(
        decision.action === "restore"
          ? "pluginsAdmin.restored"
          : "pluginsAdmin.yanked",
        { name: item.title },
      ),
    );
    setDecision(null);
    setRev((n) => n + 1);
    onChanged();
    reloadPlugins();
    reloadPending();
  }

  return (
    <Drawer open onOpenChange={(open) => !open && onClose()} title={item.title} wide>
      <div className="space-y-5">
        <div className="flex items-start gap-3.5">
          {isApp ? (
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground/80 ring-1 ring-border ring-inset">
              <AppWindow size={20} strokeWidth={1.6} />
            </span>
          ) : (
            <PluginIcon
              name={item.name}
              icon={item.package?.icon || null}
              size={44}
              className="rounded-xl"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-base font-semibold text-foreground">
                {item.title}
              </h3>
              <Badge tone={statusTones[item.status] ?? "slate"}>
                {t(statusKey)}
              </Badge>
              {item.status !== "pending" && item.pending > 0 && (
                <Badge tone="amber">
                  +{item.pending} {t("organization.market.pending")}
                </Badge>
              )}
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {item.name}
            </div>
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-3 rounded-xl border border-border bg-muted/30 p-3.5 text-sm sm:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">
              {t("organization.market.type")}
            </dt>
            <dd className="mt-1 font-medium text-foreground">
              {t(
                isApp
                  ? "organization.market.departmentApp"
                  : "organization.market.plugin",
              )}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">
              {t("organization.market.owner")}
            </dt>
            <dd className="mt-1 truncate font-medium text-foreground" title={owner}>
              {owner || "—"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">
              {t("organization.market.published")}
            </dt>
            <dd className="mt-1 font-mono font-medium text-foreground">
              {item.version ? (isApp ? `v${item.version}` : item.version) : "—"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">
              {t("organization.market.delivery")}
            </dt>
            <dd className="mt-1">
              <Badge tone={item.delivery === "auto" ? "brand" : "slate"}>
                {t(
                  item.delivery === "auto"
                    ? "organization.market.auto"
                    : "organization.market.optional",
                )}
              </Badge>
            </dd>
          </div>
          <div className="col-span-2 border-t border-border/70 pt-2.5 sm:col-span-4">
            <dt className="text-xs text-muted-foreground">
              {t("organization.scope")}
            </dt>
            <dd className="mt-1 text-sm text-foreground">{scope || "—"}</dd>
          </div>
        </dl>

        <div className="flex flex-wrap items-center gap-2">
          {isApp && item.can_review && item.id && (
            <Link
              to={`/assets/${item.id}`}
              className={buttonCls("secondary", "sm")}
            >
              <ArrowUpRight size={14} />
              {t("organization.market.openDetail")}
            </Link>
          )}
          {!isApp && item.status === "published" && (
            <Link
              to={pluginPath(item.name)}
              className={buttonCls("secondary", "sm")}
            >
              <ArrowUpRight size={14} />
              {t("organization.market.openMarketPage")}
            </Link>
          )}
          {!isApp && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setScopeOpen(true)}
            >
              <SlidersHorizontal size={14} />
              {t("organization.market.editScopePolicy")}
            </Button>
          )}
          {canToggleAvailability && item.status === "published" && (
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() => start("unpublish", isApp ? item.version : "")}
            >
              {t("organization.market.unpublish")}
            </Button>
          )}
          {canToggleAvailability && item.status === "unpublished" && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => start("restore", isApp ? item.version : "")}
            >
              {t("organization.market.restore")}
            </Button>
          )}
        </div>

        {decision && (
          <div className="space-y-3 rounded-xl border border-border bg-muted/40 p-4">
            {decision.action === "unpublish" ? (
              <Field label={t("organization.market.unpublishNote")}>
                <input
                  className={inputCls}
                  autoFocus
                  value={note}
                  maxLength={1000}
                  onChange={(e) => setNote(e.target.value)}
                />
              </Field>
            ) : (
              <div className="space-y-1 text-sm">
                <div className="font-medium text-foreground">
                  {t("organization.market.confirmVersion")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {decision.version
                    ? isApp
                      ? `v${decision.version}`
                      : decision.version
                    : item.name}{" "}
                  · {scope}
                </div>
              </div>
            )}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant={decision.action === "unpublish" ? "danger" : "primary"}
                disabled={
                  busy || (decision.action === "unpublish" && !note.trim())
                }
                onClick={act}
              >
                {t(
                  decision.action === "restore"
                    ? "organization.market.restore"
                    : "organization.market.unpublish",
                )}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDecision(null)}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}

        {error && <ErrorNote>{error}</ErrorNote>}

        {isApp && item.id && (
          <section className="space-y-2 border-t border-border pt-4">
            <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <History size={14} className="text-muted-foreground" />
              {t("organization.market.history")}
            </h4>
            <PublicationHistory key={rev} id={item.id} />
          </section>
        )}

        {!isApp && item.package && (
          <section className="space-y-2 border-t border-border pt-4">
            <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <Package size={14} className="text-muted-foreground" />
              {t("organization.market.versionsTitle")}
            </h4>
            <PackageVersions
              key={rev}
              plugin={item.package}
              busy={busy}
              onYank={(v) => start("unpublish", v)}
              onRestore={(v) => start("restore", v)}
            />
          </section>
        )}

        {!isApp && scopeOpen && (
          <ScopeDialog
            open
            onOpenChange={setScopeOpen}
            title={t("pluginPolicy.title", { name: item.name })}
            scope={item.scope}
            delivery={item.delivery}
            canDelivery
            labels={{
              auto: t("pluginPolicy.auto"),
              optional: t("pluginPolicy.optional"),
              autoHint: t("pluginPolicy.autoHint"),
              optionalHint: t("pluginPolicy.optionalHint"),
            }}
            onSave={async (nextScope, delivery) => {
              await api.setPluginPolicy(item.name, {
                scope: nextScope,
                delivery,
              });
              onChanged();
              reloadPlugins();
            }}
          />
        )}
      </div>
    </Drawer>
  );
}

export function DepartmentAppList() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { hasPage } = useMenus();
  const directory = useApi(org.directory);

  const [rows, setRows] = useState<MarketRow[] | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const seq = useRef(0);

  const [rev, setRev] = useState(0);
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState("");
  const [role, setRole] = useState("");
  const [permission, setPermission] = useState("");
  const [kind, setKind] = useState<"" | "app" | "plugin">("");
  const [status, setStatus] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const reloadMarket = useCallback(() => setRev((x) => x + 1), []);

  useEffect(() => {
    const onMutated = () => setRev((x) => x + 1);
    window.addEventListener(ADMIN_MUTATED_EVENT, onMutated);
    return () => window.removeEventListener(ADMIN_MUTATED_EVENT, onMutated);
  }, []);

  useEffect(() => {
    const id = ++seq.current;
    if (rows === null) setListLoading(true);
    else setRefreshing(true);
    appMarket
      .list(target, role, permission)
      .then((res) => {
        if (seq.current !== id) return;
        setRows(res.items ?? []);
        setListError(null);
      })
      .catch((e: unknown) => {
        if (seq.current !== id) return;
        setListError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (seq.current !== id) return;
        setListLoading(false);
        setRefreshing(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, role, permission, rev]);

  const deptList = useMemo(
    () => departmentOptions(directory.data?.departments ?? []),
    [directory.data?.departments],
  );
  const paths = useMemo(
    () => new Map(deptList.map((d) => [d.id, d.path])),
    [deptList],
  );

  const allItems = useMemo<EnrichedMarketRow[]>(() => {
    if (!directory.data || !rows) return [];
    return rows
      .map((item) => ({
        key: rowKey(item),
        item,
        owner: paths.get(item.department_id ?? 0) || item.owner,
        scope: scopeText(t, item, directory.data!, paths),
      }))
      .sort((a, b) => a.item.title.localeCompare(b.item.title));
  }, [rows, directory.data, paths, t]);

  const stats = useMemo(() => {
    let apps = 0;
    let plugins = 0;
    let published = 0;
    let pending = 0;
    let draft = 0;
    let unpublished = 0;
    let rejected = 0;
    for (const { item } of allItems) {
      if (item.kind === "app") apps++;
      else plugins++;
      if (item.status === "published") published++;
      if (item.status === "pending" || item.pending > 0) pending++;
      if (item.status === "draft") draft++;
      if (item.status === "unpublished") unpublished++;
      if (item.status === "rejected") rejected++;
    }
    return {
      total: allItems.length,
      apps,
      plugins,
      published,
      pending,
      draft,
      unpublished,
      inactive: draft + unpublished + rejected,
    };
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter(
      ({ item, owner, scope }) =>
        (!kind || item.kind === kind) &&
        (!status ||
          item.status === status ||
          (status === "pending" && item.pending > 0)) &&
        (!q ||
          [item.title, item.name, owner, scope]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
  }, [allItems, kind, status, search]);

  const selectedEntry = useMemo(
    () =>
      selectedKey ? allItems.find((e) => e.key === selectedKey) ?? null : null,
    [allItems, selectedKey],
  );

  const hasFilters = !!(search.trim() || kind || status || target);
  const resetFilters = () => {
    setSearch("");
    setKind("");
    setStatus("");
    setTarget("");
    setRole("");
    setPermission("");
  };

  const targetLabel = useMemo(() => {
    if (!target || !directory.data) return "";
    if (target.startsWith("project-")) {
      const pid = Number(target.slice(8));
      return (
        directory.data.projects?.find((p) => p.id === pid)?.name ?? target
      );
    }
    return paths.get(Number(target)) ?? target;
  }, [target, directory.data, paths]);

  const col = columnHelper<EnrichedMarketRow>();
  const columns: DataColumn<EnrichedMarketRow>[] = [
    col.accessor((r) => r.item.title, {
      id: "app",
      header: () => t("organization.applications"),
      cell: ({ row: { original: r } }) => {
        const isApp = r.item.kind === "app";
        return (
          <div className="flex min-w-52 items-center gap-3">
            {isApp ? (
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/80 ring-1 ring-border ring-inset">
                <AppWindow size={17} strokeWidth={1.6} />
              </span>
            ) : (
              <PluginIcon
                name={r.item.name}
                icon={r.item.package?.icon || null}
                size={36}
                className="rounded-lg"
              />
            )}
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => setSelectedKey(r.key)}
                className="block max-w-60 truncate text-left font-medium text-foreground hover:underline"
              >
                {r.item.title}
              </button>
              <div className="max-w-60 truncate font-mono text-xs text-muted-foreground">
                {r.item.name}
              </div>
            </div>
          </div>
        );
      },
    }),
    col.accessor((r) => r.item.kind, {
      id: "type",
      header: () => t("organization.market.type"),
      cell: ({ row: { original: r } }) => (
        <Badge tone={r.item.kind === "app" ? "slate" : "brand"}>
          {t(
            r.item.kind === "app"
              ? "organization.market.departmentApp"
              : "organization.market.plugin",
          )}
        </Badge>
      ),
    }),
    col.accessor((r) => r.owner, {
      id: "owner",
      header: () => t("organization.market.owner"),
      cell: ({ row: { original: r } }) => (
        <span className="block max-w-44 truncate text-sm text-foreground/90" title={r.owner}>
          {r.owner || <span className="text-muted-foreground">—</span>}
        </span>
      ),
    }),
    col.accessor((r) => r.item.version, {
      id: "version",
      header: () => t("organization.market.versionAndDelivery"),
      cell: ({ row: { original: r } }) => (
        <div className="space-y-1">
          <div className="font-mono text-xs font-medium text-foreground">
            {r.item.version
              ? r.item.kind === "app"
                ? `v${r.item.version}`
                : r.item.version
              : "—"}
          </div>
          <div className="text-xs text-muted-foreground">
            {r.item.delivery === "auto" ? (
              <span className="font-medium text-brand-600 dark:text-brand-300">
                {t("organization.market.auto")}
              </span>
            ) : (
              t("organization.market.optional")
            )}
          </div>
        </div>
      ),
    }),
    col.accessor((r) => r.item.status, {
      id: "status",
      header: () => t("organization.market.status"),
      cell: ({ row: { original: r } }) => {
        const key =
          statusLabels[r.item.status as keyof typeof statusLabels] ??
          "organization.market.draft";
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={statusTones[r.item.status] ?? "slate"}>{t(key)}</Badge>
            {r.item.status !== "pending" && r.item.pending > 0 && (
              <Badge tone="amber">
                +{r.item.pending} {t("organization.market.pending")}
              </Badge>
            )}
          </div>
        );
      },
    }),
    col.accessor((r) => r.scope, {
      id: "scope",
      header: () => t("organization.scope"),
      cell: ({ row: { original: r } }) => (
        <span
          className="line-clamp-2 max-w-64 text-sm text-foreground/85"
          title={r.scope}
        >
          {r.scope || <span className="text-muted-foreground">—</span>}
        </span>
      ),
    }),
    col.display({
      id: "actions",
      header: () => <span className="sr-only">{t("organization.market.actions")}</span>,
      cell: ({ row: { original: r } }) => (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSelectedKey(r.key)}
          >
            {t("organization.market.manage")}
            <ChevronRight size={14} className="opacity-60" />
          </Button>
        </div>
      ),
    }),
  ];

  const initialLoading =
    (directory.loading && !directory.data) || (listLoading && rows === null);
  const loadError = directory.error ?? listError;

  return (
    <div className="space-y-5">
      <PageHeader
        title={t("organization.market.directoryTitle")}
        desc={t("pageDesc.admin-plugins")}
        actions={
          can("registry.publish") && (
            <ImportAppButton variant="primary" onDone={reloadMarket} />
          )
        }
      />

      <LoadState
        loading={initialLoading}
        error={loadError}
        onRetry={() => {
          directory.reload();
          reloadMarket();
        }}
      >
        {directory.data && (
          <>
            <StatStrip cols={4}>
              <Stat
                label={t("organization.market.statTotal")}
                value={stats.total}
                hint={t("organization.market.statTotalHint", {
                  apps: stats.apps,
                  plugins: stats.plugins,
                })}
              />
              <Stat
                label={t("organization.market.statPublished")}
                value={stats.published}
                hint={t("organization.market.statPublishedHint")}
              />
              <Stat
                label={t("organization.market.statPending")}
                value={stats.pending}
                hint={
                  stats.pending > 0 && hasPage("admin-review") ? (
                    <PageLink
                      page="admin-review"
                      className="inline-flex items-center gap-0.5 font-medium text-brand-600 hover:underline dark:text-brand-300"
                    >
                      {t("organization.market.statGoReview")} →
                    </PageLink>
                  ) : (
                    t("organization.market.statPendingHint")
                  )
                }
              />
              <Stat
                label={t("organization.market.statOther")}
                value={stats.inactive}
                hint={t("organization.market.statOtherHint", {
                  draft: stats.draft,
                  unpub: stats.unpublished,
                })}
              />
            </StatStrip>

            <Card>
              <CardHeader
                title={
                  <span className="inline-flex items-center gap-2">
                    {t("organization.market.catalogHeading")}
                    {refreshing && (
                      <Spinner size={14} className="text-muted-foreground" />
                    )}
                  </span>
                }
                aside={
                  <div className="flex items-center gap-2.5">
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t("organization.market.itemCount", {
                        count: filteredItems.length,
                      })}
                    </span>
                    {hasFilters && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={resetFilters}
                      >
                        <RotateCcw size={12} />
                        {t("organization.market.resetFilters")}
                      </Button>
                    )}
                    <button
                      type="button"
                      aria-label={t("common.refresh")}
                      onClick={reloadMarket}
                      className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <RefreshCw size={14} className={cx(refreshing && "animate-spin")} />
                    </button>
                  </div>
                }
              />

              <div className="space-y-2.5 px-5 pb-4">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="relative w-full sm:w-64">
                    <Search
                      size={14}
                      aria-hidden
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <input
                      className={cx(inputBase, "h-8 w-full pr-7 pl-8 text-[13px]")}
                      aria-label={t("organization.market.search")}
                      placeholder={t("organization.market.search")}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    {search && (
                      <button
                        type="button"
                        aria-label={t("common.close")}
                        onClick={() => setSearch("")}
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>

                  <Segmented<"" | "app" | "plugin">
                    value={kind}
                    onChange={setKind}
                    options={[
                      { value: "", label: t("organization.market.filterAll") },
                      {
                        value: "app",
                        label: t("organization.market.departmentApp"),
                      },
                      {
                        value: "plugin",
                        label: t("organization.market.plugin"),
                      },
                    ]}
                  />

                  <select
                    aria-label={t("organization.market.status")}
                    className={cx(inputBase, "h-8 min-w-28 text-[13px]")}
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                  >
                    <option value="">
                      {t("organization.market.allStatuses")}
                    </option>
                    {Object.entries(statusLabels).map(([id, label]) => (
                      <option key={id} value={id}>
                        {t(label)}
                      </option>
                    ))}
                  </select>

                  <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Eye size={14} aria-hidden />
                      <span className="hidden md:inline">
                        {t("organization.market.target")}
                      </span>
                    </span>
                    <select
                      aria-label={t("organization.market.target")}
                      className={cx(inputBase, "h-8 min-w-40 text-[13px]")}
                      value={target}
                      onChange={(e) => {
                        setTarget(e.target.value);
                        setRole("");
                        setPermission("");
                      }}
                    >
                      <option value="">
                        {t("organization.market.allDepartments")}
                      </option>
                      <SharingTargets
                        departments={deptList}
                        projects={directory.data.projects}
                      />
                    </select>
                  </div>
                </div>

                {target && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-brand-200/70 bg-brand-50/50 px-3 py-2 text-xs dark:border-brand-400/20 dark:bg-brand-500/10">
                    <span className="inline-flex items-center gap-1.5 font-medium text-brand-700 dark:text-brand-300">
                      <Eye size={13} aria-hidden />
                      {t("organization.market.previewingBanner")}：{targetLabel}
                    </span>
                    <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                      <select
                        aria-label={t("organization.roles")}
                        className={cx(inputBase, "h-7 min-w-32 text-xs")}
                        value={role}
                        onChange={(e) => setRole(e.target.value)}
                      >
                        <option value="">
                          {t("organization.market.anyRole")}
                        </option>
                        {directory.data.roles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={t("organization.permissions")}
                        className={cx(inputBase, "h-7 min-w-32 text-xs")}
                        value={permission}
                        onChange={(e) => setPermission(e.target.value)}
                      >
                        <option value="">
                          {t("organization.market.anyPerm")}
                        </option>
                        {directory.data.permissions.map((p) => (
                          <option key={p.code} value={p.code}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => {
                          setTarget("");
                          setRole("");
                          setPermission("");
                        }}
                      >
                        {t("organization.market.clearPreview")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {filteredItems.length === 0 ? (
                <div className="border-t border-border/70">
                  {allItems.length === 0 && !target ? (
                    <Empty
                      icon={Boxes}
                      title={t("organization.market.emptyTitle")}
                      action={
                        can("registry.publish") ? (
                          <ImportAppButton variant="primary" onDone={reloadMarket} />
                        ) : undefined
                      }
                    >
                      {t("organization.market.emptyDesc")}
                    </Empty>
                  ) : (
                    <Empty
                      icon={SearchX}
                      title={t("organization.market.noMatchTitle")}
                      action={
                        hasFilters ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={resetFilters}
                          >
                            <RotateCcw size={13} />
                            {t("organization.market.resetFilters")}
                          </Button>
                        ) : undefined
                      }
                    >
                      {t("organization.market.noMatchDesc")}
                    </Empty>
                  )}
                </div>
              ) : (
                <div className={cx("transition-opacity", refreshing && "opacity-60")}>
                  <DataTable
                    data={filteredItems}
                    getRowId={(r) => r.key}
                    columns={columns}
                    hideOnMobile={["owner", "scope"]}
                    emptyText={t("organization.emptyApps")}
                    initialSorting={[{ id: "app", desc: false }]}
                  />
                </div>
              )}
            </Card>
          </>
        )}
      </LoadState>

      {selectedEntry && directory.data && (
        <MarketDetailDrawer
          key={selectedEntry.key}
          entry={selectedEntry}
          directory={directory.data}
          onClose={() => setSelectedKey(null)}
          onChanged={reloadMarket}
        />
      )}
    </div>
  );
}
