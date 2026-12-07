import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileArchive,
  FileJson,
  FileUp,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  WifiOff,
} from "lucide-react";
import {
  api,
  formatBytes,
  type AppImportCheck,
  type FeedPlugin,
  type ImportReport,
  type ImportResult,
  type LocalizedText,
  type MarketIndustry,
  type MarketPack,
  type PackageCheck,
  type SyncJob,
} from "../lib/api";
import type { PluginStatus } from "../lib/types";
import { useAuth } from "../lib/auth";
import { categoryLabel } from "../lib/catalog";
import { org } from "../lib/organization";
import { useStore } from "../lib/store";
import { useAction, useApi } from "../lib/use-api";
import { ErrorNote, LoadState } from "./api-ui";
import { OwnerDepartmentField, ownerDepartment } from "./department-fields";
import { Drawer } from "./drawer";
import { ScanList } from "./scan-list";
import { StatusBadge } from "./status";
import { Badge, Button, Card, Empty, Field, Notice, Segmented, Spinner, Toggle, cx, inputCls } from "./ui";

const depTone = { created: "green", reused: "slate", missing: "amber", skipped: "slate" } as const;
const packageNameRe = /^(@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9_][A-Za-z0-9._~-]*$/;

function isValidPkgName(name: string) {
  return packageNameRe.test(name) && !name.includes("..");
}

function SyncJobPanel({ job }: { job: SyncJob }) {
  const { t } = useTranslation();
  const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
  const running = job.status === "running";
  const tone = { running: "brand", succeeded: "green", partial: "amber", failed: "red", interrupted: "slate" } as const;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2.5 text-sm">
        {running && <Loader2 size={15} className="animate-spin text-brand-500" />}
        <span className="font-medium text-foreground">{t(`registry.jobs.kind.${job.kind}`)}</span>
        <Badge tone={tone[job.status]}>{t(`registry.jobs.status.${job.status}`)}</Badge>
        <span className="text-xs text-muted-foreground tabular-nums">
          {job.done} / {job.total} · {formatBytes(job.bytes)}
        </span>
      </div>
      {running && (
        <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-brand-500 transition-all" style={{ width: `${Math.max(pct, 5)}%` }} />
        </div>
      )}
      {job.log && (
        <pre className="mt-3 max-h-48 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-5 whitespace-pre-wrap text-muted-foreground">
          {job.log}
        </pre>
      )}
    </Card>
  );
}

function useSyncJobPolling(onFinish?: () => void) {
  const [job, setJob] = useState<SyncJob | null>(null);
  const finishRef = useRef(onFinish);
  finishRef.current = onFinish;
  useEffect(() => {
    if (!job || job.status !== "running") return;
    const timer = setTimeout(() => {
      api.job(job.id).then(
        (next) => {
          setJob(next);
          if (next.status !== "running") finishRef.current?.();
        },
        () => {},
      );
    }, 1200);
    return () => clearTimeout(timer);
  }, [job]);
  return [job, setJob] as const;
}

type MarketSource = "neigong-market" | "official" | "dsh-market" | "dshfind" | "dsh-so" | "custom";

function pickLocaleText(txt: LocalizedText | undefined, lang: string): string {
  if (!txt) return "";
  return lang.toLowerCase().startsWith("zh") ? txt.zh || txt.en : txt.en || txt.zh;
}

/** Tab 1：引入 neigong-market 严选 / DSH 官方包 / dsh-market / dshfind / dsh.so / 自定义 Format-1 索引源 / 按 npm 包名在线同步。 */
function OfficialCatalogTab({ onDone }: { onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const { settings, notify, reloadPending, reloadPlugins } = useStore();
  const { can } = useAuth();
  const [marketSource, setMarketSource] = useState<MarketSource>("neigong-market");
  const [curatedKind, setCuratedKind] = useState<"plugins" | "templates" | "skills">("plugins");
  const [industry, setIndustry] = useState<string>("all");
  const [customUrlDraft, setCustomUrlDraft] = useState("");
  const [appliedCustomUrl, setAppliedCustomUrl] = useState("");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Map<string, FeedPlugin>>(new Map());
  const [manualName, setManualName] = useState("");
  const [manualVersion, setManualVersion] = useState("");
  const [publish, setPublish] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();

  const [officialList, setOfficialList] = useState<FeedPlugin[]>([]);
  const mountedSourceRef = useRef(false);

  const marketCatalog = useApi(() =>
    marketSource === "neigong-market" ? api.marketBindingCatalog() : Promise.resolve(null),
  );
  const dir = useApi(() => (marketSource === "neigong-market" ? org.directory() : Promise.resolve(null)));
  const [importDeptId, setImportDeptId] = useState(0);
  useEffect(() => {
    if (dir.data) {
      setImportDeptId((cur) => ownerDepartment(dir.data!, cur, can("plugins.manage")));
    }
  }, [dir.data, can]);

  // 根据当前选中的市场源拉取目录；选中「DSH 官方包」时复用最近一次返回的 official 清单
  const apiSource = marketSource === "official" ? "neigong-market" : marketSource === "custom" ? undefined : marketSource;
  const apiIndexUrl = marketSource === "custom" ? appliedCustomUrl : undefined;
  const feed = useApi(() => {
    if (marketSource === "custom" && !appliedCustomUrl) {
      return Promise.resolve({ source: "custom", plugins: [] as FeedPlugin[], official: [] as FeedPlugin[] });
    }
    return api.upstreamFeed(false, { source: apiSource, indexUrl: apiIndexUrl });
  });

  useEffect(() => {
    if (feed.data?.official && feed.data.official.length > 0) {
      setOfficialList(feed.data.official);
    }
  }, [feed.data?.official]);

  useEffect(() => {
    if (!mountedSourceRef.current) {
      mountedSourceRef.current = true;
      return;
    }
    if (marketSource === "official" && officialList.length > 0) return;
    feed.reload();
    if (marketSource === "neigong-market") marketCatalog.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketSource, appliedCustomUrl]);

  const [job, setJob] = useSyncJobPolling(() => {
    feed.reload();
    reloadPending();
    reloadPlugins();
    onDone();
  });

  const activeItems = useMemo(() => {
    if (marketSource === "official") {
      return officialList.map((p) => ({ ...p, official: true }));
    }
    return feed.data?.plugins ?? [];
  }, [feed.data, marketSource, officialList]);

  const industries: MarketIndustry[] = useMemo(
    () => (marketSource === "neigong-market" ? (feed.data?.industries ?? []) : []),
    [feed.data?.industries, marketSource],
  );
  const packs: MarketPack[] = useMemo(
    () => (marketSource === "neigong-market" ? (feed.data?.packs ?? []) : []),
    [feed.data?.packs, marketSource],
  );
  const visiblePacks = useMemo(
    () => (industry === "all" ? packs : packs.filter((pk) => pk.industry === industry)),
    [packs, industry],
  );

  const officialCount = officialList.length;
  const isPublicCommunity = marketSource === "dsh-market" || marketSource === "dshfind" || marketSource === "dsh-so";

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return [...activeItems]
      .filter((c) => {
        if (marketSource === "neigong-market" && industry !== "all") {
          if (!c.industries?.includes(industry)) return false;
        }
        if (!needle) return true;
        const rationaleText = pickLocaleText(c.rationale, i18n.language).toLowerCase();
        return (
          c.name.toLowerCase().includes(needle) ||
          (c.title ?? "").toLowerCase().includes(needle) ||
          (c.description ?? "").toLowerCase().includes(needle) ||
          rationaleText.includes(needle) ||
          (c.author ?? "").toLowerCase().includes(needle)
        );
      })
      .sort((a, b) => {
        if (Boolean(a.official) !== Boolean(b.official)) return a.official ? -1 : 1;
        if (Boolean(a.featured) !== Boolean(b.featured)) return a.featured ? -1 : 1;
        return (b.score ?? b.stars ?? 0) - (a.score ?? a.stars ?? 0);
      });
  }, [activeItems, q, marketSource, industry, i18n.language]);

  const toggle = (item: FeedPlugin) =>
    setPicked((prev) => {
      const next = new Map(prev);
      if (next.has(item.name)) next.delete(item.name);
      else next.set(item.name, item);
      return next;
    });

  const togglePack = (pack: MarketPack) => {
    setPicked((prev) => {
      const next = new Map(prev);
      const allSelected = pack.plugins.length > 0 && pack.plugins.every((name) => next.has(name));
      if (allSelected) {
        for (const name of pack.plugins) next.delete(name);
      } else {
        for (const name of pack.plugins) {
          const item = activeItems.find(row => row.name === name);
          if (item) next.set(name, item);
        }
      }
      return next;
    });
  };

  const manualList = useMemo(
    () =>
      Array.from(
        new Set(
          manualName
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ),
    [manualName],
  );
  const validManual = useMemo(() => manualList.filter(isValidPkgName), [manualList]);
  const invalidManualCount = manualList.length - validManual.length;
  const syncTargets = useMemo(() => Array.from(new Set([...picked.keys(), ...validManual])), [picked, validManual]);
  const canSpecifyVersion = syncTargets.length === 1 && manualVersion.trim() !== "";

  const startSync = async () => {
    setError(null);
    if (syncTargets.length === 0) return;
    if (syncTargets.length > 500) {
      setError(t("upstreamAdmin.tooMany"));
      return;
    }
    const ver = canSpecifyVersion ? manualVersion.trim() : undefined;
    const syncOpts =
      marketSource === "custom"
        ? { indexUrl: appliedCustomUrl || undefined }
        : marketSource === "official"
          ? undefined
          : { source: marketSource };
    const curatedPins = Object.fromEntries(
      [...picked.values()].filter(item => item.feed_source === "neigong-market")
        .map(item => [item.name, { version: item.version ?? "", sha256: item.audit_sha256 ?? "" }]),
    );
    const r = await run(() => api.syncUpstream(syncTargets, publish, ver, { ...syncOpts, curatedPins }));
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setJob(r.value);
    setPicked(new Map());
    setManualName("");
    setManualVersion("");
  };

  const refreshFeed = () => {
    if (marketSource === "custom" && !appliedCustomUrl) return;
    api
      .upstreamFeed(true, { source: apiSource, indexUrl: apiIndexUrl })
      .then(() => {
        feed.reload();
        if (marketSource === "neigong-market") marketCatalog.reload();
      }, (e) => notify(String(e)));
  };

  const revocationWarnings = feed.data?.revocation_warnings ?? marketCatalog.data?.affected_installed ?? [];
  const bindingView = marketCatalog.data?.binding;
  const boundRemote = Boolean(marketCatalog.data?.bound);
  const filteredTemplates = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (marketCatalog.data?.templates ?? []).filter((tpl) => {
      if (industry !== "all" && !tpl.industries?.includes(industry)) return false;
      if (!needle) return true;
      return (
        tpl.slug.toLowerCase().includes(needle) ||
        pickLocaleText(tpl.title, i18n.language).toLowerCase().includes(needle) ||
        pickLocaleText(tpl.description, i18n.language).toLowerCase().includes(needle)
      );
    });
  }, [marketCatalog.data?.templates, industry, q, i18n.language]);
  const filteredSkills = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (marketCatalog.data?.skills ?? []).filter((sk) => {
      if (industry !== "all" && !sk.industries?.includes(industry)) return false;
      if (!needle) return true;
      return (
        sk.slug.toLowerCase().includes(needle) ||
        pickLocaleText(sk.title, i18n.language).toLowerCase().includes(needle) ||
        pickLocaleText(sk.description, i18n.language).toLowerCase().includes(needle)
      );
    });
  }, [marketCatalog.data?.skills, industry, q, i18n.language]);

  const handleImportTemplate = async (slug: string) => {
    setError(null);
    const r = await run(() =>
      api.importMarketTemplate({
        slug,
        owner_department_id: importDeptId,
        submit: true,
      }),
    );
    if (!r.ok) {
      setError(r.error);
      return;
    }
    notify(t("studio.importDrawer.templateImported", { slug: r.value.asset.slug }));
    onDone();
  };

  const handleImportSkill = async (slug: string) => {
    setError(null);
    const r = await run(() =>
      api.importMarketSkill({
        slug,
        owner_department_id: importDeptId || undefined,
      }),
    );
    if (!r.ok) {
      setError(r.error);
      return;
    }
    notify(
      r.value.status === "existing"
        ? t("studio.importDrawer.skillExisting", { slug: r.value.asset.slug })
        : t("studio.importDrawer.skillImported", { slug: r.value.asset.slug }),
    );
    onDone();
  };

  return (
    <div className="space-y-3.5">
      {(feed.data?.disabled || settings.upstream.mode === "offline") &&
        marketSource !== "official" &&
        marketSource !== "neigong-market" && (
          <Notice tone="warn">{t("studio.importDrawer.offlineNotice")}</Notice>
        )}
      {feed.data?.error && marketSource !== "official" && (
        <Notice tone="warn">{t("registry.upstream.feedError", { msg: feed.data.error })}</Notice>
      )}
      {isPublicCommunity && <Notice tone="warn">{t("studio.importDrawer.communityWarn")}</Notice>}
      {marketSource === "neigong-market" && revocationWarnings.length > 0 && (
        <Notice tone="danger">
          {t("studio.importDrawer.revocationWarnBanner", {
            count: revocationWarnings.length,
            names: revocationWarnings.map((w) => w.slug).join(", "),
          })}
        </Notice>
      )}

      {job && <SyncJobPanel job={job} />}
      <ErrorNote>{error}</ErrorNote>

      {/* 上游市场源切换（内功台严选排第一） */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            value={marketSource}
            onChange={(v) => {
              setMarketSource(v);
              setError(null);
            }}
            options={[
              { value: "neigong-market", label: t("studio.importDrawer.filterNeigongMarket") },
              {
                value: "official",
                label: officialCount > 0 ? `${t("studio.importDrawer.filterOfficial")} (${officialCount})` : t("studio.importDrawer.filterOfficial"),
              },
              { value: "dsh-market", label: t("studio.importDrawer.filterDshMarket") },
              { value: "dshfind", label: t("studio.importDrawer.filterDshfind") },
              { value: "dsh-so", label: t("studio.importDrawer.filterDshSo") },
              { value: "custom", label: t("studio.importDrawer.filterCustom") },
            ]}
          />
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {rows.length > 0 && (
              <span className="tabular-nums">{t("studio.importDrawer.sourceCount", { count: rows.length })}</span>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={feed.loading || (marketSource === "custom" && !appliedCustomUrl)}
              onClick={refreshFeed}
              title={t("registry.upstream.refreshFeed")}
            >
              <RefreshCw size={13} className={feed.loading ? "animate-spin" : ""} />
            </Button>
          </div>
        </div>

        {/* 内功台严选：绑定状态条 + 能力类型切换 + 行业筛选 + 一键勾选行业装机包 */}
        {marketSource === "neigong-market" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
            <span className="truncate text-muted-foreground">
              {boundRemote
                ? t("studio.importDrawer.bindingStatusBound", { url: bindingView?.effective_url || marketCatalog.data?.source_url || "" })
                : t("studio.importDrawer.bindingStatusUnbound")}
            </span>
            <Link to="/admin/distribution#market-binding" className="shrink-0 font-medium text-primary hover:underline">
              {t("studio.importDrawer.configureBinding")}
            </Link>
          </div>
        )}

        {marketSource === "neigong-market" && (
          <Segmented
            value={curatedKind}
            onChange={setCuratedKind}
            options={[
              { value: "plugins", label: `${t("studio.importDrawer.subTabPlugins")} (${activeItems.length})` },
              {
                value: "templates",
                label: boundRemote
                  ? `${t("studio.importDrawer.subTabTemplates")} (${marketCatalog.data?.templates.length ?? 0})`
                  : t("studio.importDrawer.subTabTemplates"),
              },
              {
                value: "skills",
                label: boundRemote
                  ? `${t("studio.importDrawer.subTabSkills")} (${marketCatalog.data?.skills.length ?? 0})`
                  : t("studio.importDrawer.subTabSkills"),
              },
            ]}
          />
        )}

        {marketSource === "neigong-market" && industries.length > 0 && (
          <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setIndustry("all")}
                className={cx(
                  "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                  industry === "all"
                    ? "bg-primary text-primary-foreground"
                    : "border border-border bg-card text-muted-foreground hover:text-foreground",
                )}
              >
                {t("studio.importDrawer.industryAll")} ({activeItems.length})
              </button>
              {industries.map((ind) => {
                const count = activeItems.filter((p) => p.industries?.includes(ind.id)).length;
                const active = industry === ind.id;
                return (
                  <button
                    key={ind.id}
                    type="button"
                    onClick={() => setIndustry(ind.id)}
                    className={cx(
                      "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                      active
                        ? "bg-primary text-primary-foreground"
                        : "border border-border bg-card text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {pickLocaleText(ind.label, i18n.language)} ({count})
                  </button>
                );
              })}
            </div>

            {curatedKind === "plugins" && visiblePacks.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    <Layers size={12} className="text-emerald-500" />
                    {t("studio.importDrawer.packsHeading")}
                  </span>
                  <span className="truncate">{t("studio.importDrawer.packsHint")}</span>
                </div>
                <div className={cx("grid gap-2", visiblePacks.length > 1 ? "sm:grid-cols-2" : "grid-cols-1")}>
                  {visiblePacks.map((pk) => {
                    const selectedInPack = pk.plugins.filter((name) => picked.has(name)).length;
                    const allSelected = pk.plugins.length > 0 && selectedInPack === pk.plugins.length;
                    return (
                      <button
                        key={pk.id}
                        type="button"
                        onClick={() => togglePack(pk)}
                        className={cx(
                          "group flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors",
                          allSelected
                            ? "border-emerald-500/60 bg-emerald-500/10"
                            : "border-border bg-card hover:border-emerald-500/40 hover:bg-muted/40",
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {pickLocaleText(pk.title, i18n.language)}
                          </span>
                          <Badge tone={allSelected ? "green" : selectedInPack > 0 ? "brand" : "slate"}>
                            {allSelected && <Check size={10} />}
                            {selectedInPack > 0
                              ? t("studio.importDrawer.packSelected", { selected: selectedInPack, total: pk.plugins.length })
                              : t("studio.importDrawer.packCount", { count: pk.plugins.length })}
                          </Badge>
                        </div>
                        <p className="mt-1 line-clamp-1 text-[11px] text-muted-foreground">
                          {pickLocaleText(pk.summary, i18n.language)}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 自定义 Format-1 dsh-index.json 地址输入 */}
        {marketSource === "custom" && (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedCustomUrl(customUrlDraft.trim());
            }}
          >
            <input
              aria-label={t("studio.importDrawer.customUrlPlaceholder")}
              className={cx(inputCls, "h-9 flex-1 font-mono text-xs")}
              value={customUrlDraft}
              onChange={(e) => setCustomUrlDraft(e.target.value)}
              placeholder={t("studio.importDrawer.customUrlPlaceholder")}
            />
            <Button size="sm" type="submit" disabled={!customUrlDraft.trim() || feed.loading}>
              {t("studio.importDrawer.loadCustomUrl")}
            </Button>
          </form>
        )}

        {/* 搜索框 + 当前实际拉取地址 */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              aria-label={t("studio.importDrawer.searchPlaceholder")}
              className={cx(inputCls, "h-9 pl-8 text-xs")}
              placeholder={t("studio.importDrawer.searchPlaceholder")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          {marketSource !== "official" && feed.data?.source_url && (
            <span className="max-w-[260px] truncate font-mono text-[11px] text-muted-foreground" title={feed.data.source_url}>
              {feed.data.source_url.replace(/^https?:\/\//, "")}
            </span>
          )}
        </div>
      </div>

      {/* 严选市场中的微应用模板 / 企业技能直导区 */}
      {marketSource === "neigong-market" && curatedKind !== "plugins" ? (
        <div className="space-y-3">
          {!boundRemote ? (
            <Notice tone="info">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{t("studio.importDrawer.unboundAssetsHint")}</span>
                <Link to="/admin/distribution#market-binding" className="font-medium text-primary hover:underline">
                  {t("studio.importDrawer.configureBinding")}
                </Link>
              </div>
            </Notice>
          ) : (
            <>
              {dir.data && (
                <Card className="p-3">
                  <OwnerDepartmentField
                    directory={dir.data}
                    value={importDeptId}
                    onChange={setImportDeptId}
                    allowAll={can("plugins.manage")}
                  />
                </Card>
              )}
              {curatedKind === "templates" ? (
                filteredTemplates.length === 0 ? (
                  <Card>
                    <Empty compact icon={Package}>{t("organization.market.noMatchTitle")}</Empty>
                  </Card>
                ) : (
                  <div className="max-h-[calc(100vh-440px)] divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card">
                    {filteredTemplates.map((tpl) => (
                      <div key={tpl.slug} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">
                              {pickLocaleText(tpl.title, i18n.language)}
                            </span>
                            <Badge tone={tpl.trust === "L3" ? "amber" : "green"}>{tpl.trust}</Badge>
                            {tpl.tier !== "free" && <Badge tone="brand">{tpl.tier.toUpperCase()}</Badge>}
                            <span className="font-mono text-[11px] text-muted-foreground">v{tpl.version}</span>
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                            {pickLocaleText(tpl.description, i18n.language)}
                          </p>
                        </div>
                        <Button
                          size="sm"
                          disabled={busy || tpl.locked || importDeptId === 0}
                          onClick={() => handleImportTemplate(tpl.slug)}
                        >
                          {tpl.locked
                            ? t("studio.importDrawer.lockedByTier", { tier: tpl.tier.toUpperCase() })
                            : t("studio.importDrawer.importTemplateBtn")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )
              ) : filteredSkills.length === 0 ? (
                <Card>
                  <Empty compact icon={Package}>{t("organization.market.noMatchTitle")}</Empty>
                </Card>
              ) : (
                <div className="max-h-[calc(100vh-440px)] divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card">
                  {filteredSkills.map((sk) => (
                    <div key={sk.slug} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">
                            {pickLocaleText(sk.title, i18n.language)}
                          </span>
                          <Badge tone={sk.trust === "L3" ? "amber" : "green"}>{sk.trust}</Badge>
                          {sk.tier !== "free" && <Badge tone="brand">{sk.tier.toUpperCase()}</Badge>}
                          <span className="font-mono text-[11px] text-muted-foreground">v{sk.version}</span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                          {pickLocaleText(sk.description, i18n.language)}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        disabled={busy || sk.locked}
                        onClick={() => handleImportSkill(sk.slug)}
                      >
                        {sk.locked
                          ? t("studio.importDrawer.lockedByTier", { tier: sk.tier.toUpperCase() })
                          : t("studio.importDrawer.importSkillBtn")}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          {/* 官方包与市场目录列表 */}
          <LoadState loading={feed.loading && marketSource !== "official"} error={feed.error} onRetry={feed.reload}>
        {rows.length === 0 ? (
          <Card>
            <Empty compact icon={Package}>
              {marketSource === "custom" && !appliedCustomUrl
                ? t("studio.importDrawer.customUrlPlaceholder")
                : t("organization.market.noMatchTitle")}
            </Empty>
          </Card>
        ) : (
          <div className="min-h-[240px] max-h-[calc(100vh-440px)] divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card">
            {rows.slice(0, 120).map((c) => {
              const checked = picked.has(c.name);
              const gitOnly = c.source_type === "git";
              const rationaleText = pickLocaleText(c.rationale, i18n.language);
              return (
                <label
                  key={c.name}
                  title={gitOnly ? t("studio.importDrawer.gitOnlyHint") : undefined}
                  className={cx(
                    "flex items-start gap-3 px-4 py-3 transition-colors",
                    gitOnly ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted/40",
                    checked && "bg-brand-50/40 dark:bg-brand-500/10",
                  )}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={gitOnly}
                    onChange={() => !gitOnly && toggle(c)}
                    className="mt-1 h-4 w-4 shrink-0 accent-primary"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">{c.title || c.name}</span>
                      {c.trust === "L2" && (
                        <Badge tone="green">
                          <ShieldCheck size={10} /> {t("studio.importDrawer.trustL2")}
                        </Badge>
                      )}
                      {c.trust === "L3" && (
                        <Badge tone="amber">
                          <ShieldAlert size={10} /> {t("studio.importDrawer.trustL3")}
                        </Badge>
                      )}
                      {c.curated_offline && (
                        <Badge tone="slate">{t("studio.importDrawer.curatedOfflineBadge")}</Badge>
                      )}
                      {c.official && (
                        <Badge tone="brand">
                          <Sparkles size={10} /> {t("studio.importDrawer.officialBadge")}
                        </Badge>
                      )}
                      {gitOnly && <Badge tone="amber">{t("studio.importDrawer.gitOnlyBadge")}</Badge>}
                      {c.category && categoryLabel(c.category) && <Badge>{categoryLabel(c.category)}</Badge>}
                      {c.local_status ? (
                        <>
                          <StatusBadge status={c.local_status} />
                          {c.newer && (
                            <Badge tone="amber">
                              {t("registry.upstream.newer", { version: c.upstream_latest || c.version || "" })}
                            </Badge>
                          )}
                        </>
                      ) : (
                        <Badge tone="slate">{t("upstreamAdmin.notMirrored")}</Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                      <span className="truncate">{c.name}</span>
                      {(c.local_version || c.version) && <span>@{c.local_version || c.version}</span>}
                      {c.audit_sha256 && <span title={c.audit_sha256}>· sha256:{c.audit_sha256.slice(0, 8)}</span>}
                      {c.dep_count !== null && (
                        <span>
                          · {t("upstreamAdmin.depsValue", { count: c.dep_count, size: formatBytes(c.closure_size ?? 0) })}
                        </span>
                      )}
                      {c.offline_ready === false && (
                        <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
                          <WifiOff size={10} /> {t("upstreamAdmin.needsInternet")}
                        </span>
                      )}
                    </div>
                    {(rationaleText || c.description) && (
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{rationaleText || c.description}</p>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </LoadState>

      {/* 按包名/精确版本直引（高级直引区） */}
      <Card className="space-y-2 p-3">
        <div className="text-[11px] font-medium text-muted-foreground">{t("studio.importDrawer.manualLabel")}</div>
        <div className="grid gap-2 sm:grid-cols-[1fr_160px]">
          <input
            aria-label={t("studio.importDrawer.manualLabel")}
            className={cx(inputCls, "h-8 font-mono text-xs")}
            value={manualName}
            onChange={(e) => setManualName(e.target.value)}
            placeholder={t("studio.importDrawer.manualPlaceholder")}
          />
          <input
            aria-label={t("studio.importDrawer.versionPlaceholder")}
            className={cx(inputCls, "h-8 font-mono text-xs")}
            value={manualVersion}
            disabled={syncTargets.length > 1}
            onChange={(e) => setManualVersion(e.target.value)}
            placeholder={t("studio.importDrawer.versionPlaceholder")}
          />
        </div>
        {invalidManualCount > 0 && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {t("upstreamAdmin.manualInvalid", { count: invalidManualCount })}
          </p>
        )}
      </Card>

      {/* 底部提交栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3">
        <div className="flex items-center gap-2.5 text-xs text-foreground">
          <Toggle checked={publish} onChange={setPublish} />
          <span>{t("studio.importDrawer.publishNow")}</span>
        </div>
        <div className="flex items-center gap-3">
          {syncTargets.length > 0 && (
            <span className="text-xs font-medium text-muted-foreground">
              {t("studio.importDrawer.selectedCount", { count: syncTargets.length })}
            </span>
          )}
          <Button disabled={syncTargets.length === 0 || busy || job?.status === "running"} onClick={startSync}>
            {busy || job?.status === "running" ? <Spinner size={14} /> : <FileUp size={14} />}
            {busy || job?.status === "running" ? t("studio.importDrawer.syncing") : t("studio.importDrawer.startSync")}
          </Button>
        </div>
      </div>
        </>
      )}
    </div>
  );
}

type StagedFile =
  | { kind: "app-json"; file: File; raw: unknown; check: AppImportCheck }
  | { kind: "tgz"; file: File; check: PackageCheck }
  | { kind: "tar"; file: File };

type CompletedImport =
  | { kind: "app-json"; report: ImportReport }
  | { kind: "tgz"; res: { name: string; version: string; status: PluginStatus; created: boolean } }
  | { kind: "tar"; result?: ImportResult; job: SyncJob };

/** Tab 2：本地文件拖拽/选择导入（自动识别 .ent-app.json / .tgz / .tar 并执行预检）。 */
function FileImportTab({
  onDone,
  onClose,
}: {
  onDone: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { can } = useAuth();
  const { settings, notify, reloadPending, reloadPlugins } = useStore();
  const fileRef = useRef<HTMLInputElement>(null);
  const directory = useApi(org.directory);
  const canManage = can("plugins.manage");
  const canUpstream = can("upstream.manage");
  const { busy, run } = useAction();

  const [dragOver, setDragOver] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staged, setStaged] = useState<StagedFile | null>(null);
  const [completed, setCompleted] = useState<CompletedImport | null>(null);

  // .ent-app.json 表单状态
  const [department, setDepartment] = useState(0);
  const [mode, setMode] = useState<"create" | "upgrade">("create");
  const [slug, setSlug] = useState("");
  const [submitReview, setSubmitReview] = useState(false);

  // .tgz 表单状态
  const [publishTgz, setPublishTgz] = useState(false);
  const [depJob, setDepJob] = useSyncJobPolling(() => {
    reloadPlugins();
    if (staged?.kind === "tgz") {
      void inspectFile(staged.file);
    }
  });

  const owner = ownerDepartment(directory.data, department, canManage);

  const reset = () => {
    setStaged(null);
    setCompleted(null);
    setError(null);
    setSubmitReview(false);
    setPublishTgz(false);
  };

  const inspectFile = useCallback(
    async (f: File) => {
      setError(null);
      setCompleted(null);
      const lower = f.name.toLowerCase();

      // 1. .tar 离线摆渡包
      if (lower.endsWith(".tar")) {
        if (!canUpstream) {
          setError(t("studio.importBadFile"));
          return;
        }
        setStaged({ kind: "tar", file: f });
        return;
      }

      // 2. .tgz / .tar.gz 插件或 DSH 官方包
      if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) {
        setChecking(true);
        try {
          const check = await api.checkPackage(f, { allowExternal: canManage, publish: publishTgz });
          setStaged({ kind: "tgz", file: f, check });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setChecking(false);
        }
        return;
      }

      // 3. .json 部门应用导出文件
      if (lower.endsWith(".json")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(await f.text());
        } catch {
          setError(t("studio.importBadFile"));
          return;
        }
        setChecking(true);
        try {
          const check = await api.checkImportApp(parsed);
          setStaged({ kind: "app-json", file: f, raw: parsed, check });
          setMode(check.can_upgrade ? "upgrade" : "create");
          setSlug(check.can_upgrade ? check.app.slug : check.suggested_slug);
          setSubmitReview(false);
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setChecking(false);
        }
        return;
      }

      setError(t("studio.importBadFile"));
    },
    [canManage, canUpstream, publishTgz, t],
  );

  const confirmAppJson = async () => {
    if (staged?.kind !== "app-json") return;
    setError(null);
    const targetSlug = mode === "upgrade" ? staged.check.app.slug : slug.trim() || staged.check.suggested_slug;
    const effectiveSubmit = mode === "upgrade" && (staged.check.existing_app?.pending ?? 0) > 0 ? false : submitReview;
    const r = await run(() =>
      api.importApp(staged.raw, targetSlug, mode === "create" ? owner : undefined, {
        mode,
        submit: effectiveSubmit,
      }),
    );
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setCompleted({ kind: "app-json", report: r.value });
    reloadPending();
    onDone();
  };

  const confirmTgz = async () => {
    if (staged?.kind !== "tgz") return;
    setError(null);
    const r = await run(() =>
      api.uploadPackage(staged.file, undefined, { allowExternal: canManage, publish: publishTgz }),
    );
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setCompleted({ kind: "tgz", res: r.value });
    reloadPending();
    reloadPlugins();
    onDone();
  };

  const syncMissingDeps = async (deps: string[]) => {
    setError(null);
    const r = await run(() => api.syncUpstream(deps, false));
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setDepJob(r.value);
    notify(t("studio.importDrawer.syncing"));
  };

  const confirmTar = async () => {
    if (staged?.kind !== "tar") return;
    setError(null);
    const r = await run(() => api.importBundle(staged.file));
    if (!r.ok) {
      setError(r.error);
      return;
    }
    if (r.value.error) setError(r.value.error);
    setCompleted({ kind: "tar", result: r.value.result, job: r.value.job });
    reloadPending();
    reloadPlugins();
    onDone();
  };

  // ---- 完成结果视图 ----
  if (completed) {
    if (completed.kind === "app-json") {
      const rep = completed.report;
      const upgraded = rep.mode === "upgrade";
      return (
        <div className="space-y-4" data-import-report>
          <Card className="space-y-3 p-5">
            <div className="flex items-start gap-3">
              <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-emerald-500" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-foreground">
                    {upgraded
                      ? t("studio.importUpgraded", { slug: rep.asset.slug, version: rep.version ?? 2 })
                      : t("studio.importDone", { slug: rep.asset.slug })}
                  </span>
                  {rep.status === "pending" ? (
                    <Badge tone="amber">{t("organization.market.pending")}</Badge>
                  ) : (
                    <Badge tone="slate">{t("organization.draft")}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {rep.status === "pending" ? t("organization.submitted") : t("organization.importDraft")}
                </p>
              </div>
            </div>

            {rep.report.length > 0 ? (
              <ul className="space-y-1.5 border-t border-border pt-3 text-sm">
                {rep.report.map((it) => (
                  <li key={it.kind + it.slug} className="flex flex-wrap items-center gap-2">
                    <Badge>{t(`requests.kinds.${it.kind}`, { defaultValue: it.kind })}</Badge>
                    <span className="font-medium text-foreground">{it.title || it.slug}</span>
                    <Badge tone={depTone[it.result]}>{t(`studio.importResult.${it.result}`)}</Badge>
                    {it.note && <span className="w-full pl-1 text-xs text-muted-foreground">{it.note}</span>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="border-t border-border pt-3 text-xs text-muted-foreground">{t("studio.importNoDeps")}</p>
            )}

            {rep.removed_widgets > 0 && (
              <Notice tone="warn">{t("studio.importRemoved", { count: rep.removed_widgets })}</Notice>
            )}
          </Card>

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={reset}>
              {t("studio.importDrawer.importAnother")}
            </Button>
            <Button
              onClick={() => {
                onClose();
                navigate(`/assets/${rep.asset.id}`);
              }}
            >
              {t("studio.openImported")}
            </Button>
          </div>
        </div>
      );
    }

    if (completed.kind === "tgz") {
      const res = completed.res;
      return (
        <div className="space-y-4" data-import-report>
          <Card className="space-y-2 p-5">
            <div className="flex items-center gap-2.5">
              <CheckCircle2 size={20} className="shrink-0 text-emerald-500" />
              <div className="text-base font-semibold text-foreground">
                {t("studio.importDrawer.tgzUploaded", { name: res.name, version: res.version })}
              </div>
              <StatusBadge status={res.status} />
            </div>
          </Card>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={reset}>
              {t("studio.importDrawer.importAnother")}
            </Button>
            <Button
              onClick={() => {
                onClose();
                navigate(`/plugins/${encodeURIComponent(res.name)}`);
              }}
            >
              {t("studio.importDrawer.openPlugin")}
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-4" data-import-report>
        <ErrorNote>{error}</ErrorNote>
        {completed.result && (
          <Notice>
            {t("studio.importDrawer.tarDone", {
              added: completed.result.added,
              pending: completed.result.pending,
              existing: completed.result.existing,
              skipped: completed.result.skipped.length,
            })}
          </Notice>
        )}
        <SyncJobPanel job={completed.job} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={reset}>
            {t("studio.importDrawer.importAnother")}
          </Button>
          <Button onClick={onClose}>{t("studio.close")}</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileRef}
        type="file"
        accept={canUpstream ? ".json,.tgz,.tar.gz,.tar,application/json,application/gzip,application/x-tar" : ".json,.tgz,.tar.gz,application/json,application/gzip"}
        className="hidden"
        aria-label={t("studio.import")}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void inspectFile(f);
          e.target.value = "";
        }}
      />

      {/* 未选文件时：统一拖拽上传区 */}
      {!staged && (
        <div
          onClick={() => !checking && fileRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f && !checking) void inspectFile(f);
          }}
          className={cx(
            "flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-12 text-center transition-colors",
            dragOver
              ? "border-brand-500 bg-brand-50/40 dark:bg-brand-500/10"
              : "border-border bg-muted/20 hover:border-foreground/30 hover:bg-muted/35",
          )}
        >
          {checking ? (
            <>
              <Spinner size={24} />
              <p className="mt-3 text-sm font-medium text-foreground">{t("studio.importDrawer.checking")}</p>
            </>
          ) : (
            <>
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-muted text-foreground">
                <Upload size={22} />
              </div>
              <p className="mt-3 text-sm font-medium text-foreground">{t("studio.importDrawer.dropTitle")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("studio.importDrawer.dropSub")}</p>
              <div className="mt-5 flex flex-wrap justify-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground">
                  <FileJson size={12} className="text-brand-500" />
                  {t("studio.importDrawer.fmtApp")}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground">
                  <Package size={12} className="text-emerald-500" />
                  {t("studio.importDrawer.fmtTgz")}
                </span>
                {canUpstream && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground">
                    <FileArchive size={12} className="text-amber-500" />
                    {t("studio.importDrawer.fmtTar")}
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* 预检视图 1：.ent-app.json 部门应用 */}
      {staged?.kind === "app-json" && (
        <div className="space-y-4">
          <Card className="space-y-3 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-lg">
                  {staged.check.app.icon || <FileJson size={18} className="text-brand-500" />}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{staged.check.app.title}</span>
                    <Badge>{t("organization.market.departmentApp")}</Badge>
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                    {staged.file.name} · {formatBytes(staged.file.size)}
                  </div>
                  {staged.check.app.description && (
                    <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{staged.check.app.description}</p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {staged.check.app.has_workbench && <Badge tone="slate">{t("studio.importDrawer.hasWorkbench")}</Badge>}
                    {staged.check.app.has_web && <Badge tone="slate">{t("studio.importDrawer.hasWeb")}</Badge>}
                    {staged.check.app.table_count > 0 && (
                      <Badge tone="slate">{t("studio.importDrawer.tableCount", { count: staged.check.app.table_count })}</Badge>
                    )}
                  </div>
                </div>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
                {t("studio.importDrawer.reselect")}
              </Button>
            </div>
          </Card>

          {staged.check.spec_error && <Notice tone="danger">{staged.check.spec_error}</Notice>}

          {/* 同名应用检测与升级/新建选择 */}
          <Card className="space-y-4 p-4">
            {staged.check.existing_app && (
              <div className="space-y-2.5">
                <Notice tone="warn">
                  {t("studio.importDrawer.existingNotice", {
                    title: staged.check.existing_app.title,
                    live: staged.check.existing_app.live_version,
                  })}
                </Notice>
                {staged.check.can_upgrade && (
                  <Segmented
                    value={mode}
                    onChange={(v) => {
                      setMode(v);
                      setSlug(v === "upgrade" ? staged.check.app.slug : staged.check.suggested_slug);
                      if (v === "upgrade" && (staged.check.existing_app?.pending ?? 0) > 0) setSubmitReview(false);
                    }}
                    options={[
                      { value: "upgrade", label: t("studio.importDrawer.modeUpgrade") },
                      { value: "create", label: t("studio.importDrawer.modeCreate") },
                    ]}
                  />
                )}
              </div>
            )}

            {mode === "create" && (
              <>
                <Field label={t("studio.importDrawer.targetSlug")}>
                  <input
                    className={cx(inputCls, "font-mono text-xs")}
                    value={slug}
                    onChange={(e) => setSlug(e.target.value.toLowerCase())}
                  />
                </Field>
                <LoadState loading={directory.loading} error={directory.error} onRetry={directory.reload}>
                  {directory.data && (
                    <div className="space-y-2">
                      <OwnerDepartmentField
                        directory={directory.data}
                        value={owner}
                        onChange={setDepartment}
                        allowAll={canManage}
                      />
                      {canManage && directory.data.departments.length === 0 && (
                        <Link
                          to="/admin/departments"
                          onClick={onClose}
                          className="inline-block text-xs font-medium text-brand-600 hover:underline dark:text-brand-400"
                        >
                          {t("studio.importDrawer.goCreateDept")} →
                        </Link>
                      )}
                    </div>
                  )}
                </LoadState>
              </>
            )}

            <div className="flex items-start justify-between gap-3 border-t border-border pt-3">
              <div>
                <div className="text-sm font-medium text-foreground">{t("studio.importDrawer.submitAfterImport")}</div>
                <div className="text-xs text-muted-foreground">{t("studio.importDrawer.submitAfterImportHint")}</div>
              </div>
              <Toggle
                checked={submitReview}
                disabled={mode === "upgrade" && (staged.check.existing_app?.pending ?? 0) > 0}
                onChange={setSubmitReview}
              />
            </div>
          </Card>

          {/* 依赖与工作台裁剪预检 */}
          {(staged.check.report.length > 0 || staged.check.will_remove_widgets > 0) && (
            <Card className="space-y-2.5 p-4">
              <div className="text-xs font-semibold text-foreground">
                {t("studio.importDrawer.depsHeading", { count: staged.check.report.length })}
              </div>
              {staged.check.report.length > 0 && (
                <ul className="space-y-1.5 text-xs">
                  {staged.check.report.map((it) => (
                    <li key={it.kind + it.slug} className="flex flex-wrap items-center gap-2">
                      <Badge>{t(`requests.kinds.${it.kind}`, { defaultValue: it.kind })}</Badge>
                      <span className="font-medium text-foreground">{it.title || it.slug}</span>
                      <Badge tone={depTone[it.result]}>{t(`studio.importResult.${it.result}`)}</Badge>
                      {it.note && <span className="w-full pl-1 text-muted-foreground">{it.note}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {staged.check.will_remove_widgets > 0 && (
                <Notice tone="warn">
                  {t("studio.importWillRemove", { count: staged.check.will_remove_widgets })}
                </Notice>
              )}
            </Card>
          )}

          <ErrorNote>{error}</ErrorNote>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={reset}>
              {t("studio.importDrawer.reselect")}
            </Button>
            <Button
              disabled={busy || Boolean(staged.check.spec_error) || (mode === "create" && !owner)}
              onClick={confirmAppJson}
            >
              {busy ? <Spinner size={14} /> : <FileUp size={14} />}
              {busy
                ? t("studio.importDrawer.importing")
                : mode === "upgrade"
                  ? t("studio.importDrawer.confirmUpgradeApp")
                  : t("studio.importDrawer.confirmImportApp")}
            </Button>
          </div>
        </div>
      )}

      {/* 预检视图 2：.tgz 插件包 / DSH 官方包 */}
      {staged?.kind === "tgz" && (
        <div className="space-y-4">
          <Card className="space-y-2 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {staged.check.title || staged.check.name}
                  </span>
                  {staged.check.is_official_dsh && (
                    <Badge tone="brand">
                      <Sparkles size={10} /> {t("studio.importDrawer.officialBadge")}
                    </Badge>
                  )}
                  {staged.check.is_plugin && <Badge tone="green">{t("studio.importDrawer.tgzBadge")}</Badge>}
                </div>
                <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                  {staged.check.name}@{staged.check.version} · {formatBytes(staged.file.size)}
                </div>
                {staged.check.description && (
                  <p className="mt-1.5 text-xs text-muted-foreground">{staged.check.description}</p>
                )}
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
                {t("studio.importDrawer.reselect")}
              </Button>
            </div>
            {!staged.check.is_plugin && <Notice tone="warn">{t("studio.importDrawer.tgzNonPluginWarn")}</Notice>}
          </Card>

          {staged.check.conflicts.length > 0 && (
            <Notice tone="danger">
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {staged.check.conflicts.map((c, idx) => (
                  <li key={`${c.key}-${idx}`}>
                    {String((t as unknown as (k: string, o?: Record<string, unknown>) => string)(`distribution.conflict.${c.key}`, {
                      ...(c.params ?? {}),
                      defaultValue: c.key,
                    }))}
                  </li>
                ))}
              </ul>
            </Notice>
          )}

          {(staged.check.missing_deps?.length ?? 0) > 0 && (
            <Card className="space-y-2.5 border-amber-300/60 bg-amber-50/40 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
              <div className="flex items-center gap-2 text-xs font-medium text-amber-800 dark:text-amber-300">
                <AlertTriangle size={14} className="shrink-0" />
                <span>{t("studio.importDrawer.tgzMissingDeps", { count: staged.check.missing_deps!.length })}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {staged.check.missing_deps!.map((dep) => (
                  <code key={dep} className="rounded bg-background/80 px-2 py-0.5 font-mono text-[11px] text-foreground">
                    {dep}
                  </code>
                ))}
              </div>
              {canUpstream && settings.upstream.mode !== "offline" && (
                <div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || depJob?.status === "running"}
                    onClick={() => syncMissingDeps(staged.check.missing_deps!)}
                  >
                    {depJob?.status === "running" ? <Spinner size={12} /> : <RefreshCw size={12} />}
                    {t("studio.importDrawer.tgzSyncMissing")}
                  </Button>
                </div>
              )}
            </Card>
          )}

          {depJob && <SyncJobPanel job={depJob} />}

          <ScanList items={staged.check.scan} />

          {canManage && staged.check.can_submit && (
            <Card className="flex items-start justify-between gap-3 p-4">
              <div>
                <div className="text-sm font-medium text-foreground">{t("studio.importDrawer.tgzPublishNow")}</div>
                <div className="text-xs text-muted-foreground">{t("studio.importDrawer.tgzPublishNowHint")}</div>
              </div>
              <Toggle checked={publishTgz} onChange={setPublishTgz} />
            </Card>
          )}

          <ErrorNote>{error}</ErrorNote>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={reset}>
              {t("studio.importDrawer.reselect")}
            </Button>
            <Button disabled={busy || !staged.check.can_submit} onClick={confirmTgz}>
              {busy ? <Spinner size={14} /> : <FileUp size={14} />}
              {busy ? t("studio.importDrawer.importing") : t("studio.importDrawer.tgzConfirmUpload")}
            </Button>
          </div>
        </div>
      )}

      {/* 预检视图 3：.tar 离线同步摆渡包 */}
      {staged?.kind === "tar" && (
        <div className="space-y-4">
          <Card className="space-y-2 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-amber-500">
                  <FileArchive size={20} />
                </div>
                <div>
                  <div className="text-sm font-semibold text-foreground">{t("studio.importDrawer.tarTitle")}</div>
                  <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                    {staged.file.name} · {formatBytes(staged.file.size)}
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{t("studio.importDrawer.tarDesc")}</p>
                </div>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
                {t("studio.importDrawer.reselect")}
              </Button>
            </div>
          </Card>

          <ErrorNote>{error}</ErrorNote>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={reset}>
              {t("studio.importDrawer.reselect")}
            </Button>
            <Button disabled={busy} onClick={confirmTar}>
              {busy ? <Spinner size={14} /> : <FileArchive size={14} />}
              {busy ? t("registry.upstream.importing") : t("studio.importDrawer.tarConfirm")}
            </Button>
          </div>
        </div>
      )}

      {!staged && <ErrorNote>{error}</ErrorNote>}
    </div>
  );
}

/**
 * 统一「导入应用」按钮与右侧抽屉：
 * - DSH 官方 / 生态包在线引入（含 13 个内置官方可选组合包、dshfind 目录、按包名/精确版本同步）
 * - 本地文件导入（拖拽自动识别 .ent-app.json / .tgz / .tar，先预检后落库，支持覆盖升级与管理员跨部门归属）
 */
export function ImportAppButton({
  onDone,
  variant = "secondary",
}: {
  onDone: () => void;
  variant?: "primary" | "secondary";
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canUpstream = can("upstream.manage");
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"official" | "file">(canUpstream ? "official" : "file");

  return (
    <>
      <Button
        variant={variant}
        onClick={() => {
          setTab(canUpstream ? "official" : "file");
          setOpen(true);
        }}
      >
        <FileUp size={15} /> {t("studio.import")}
      </Button>
      <Drawer open={open} onOpenChange={setOpen} title={t("studio.import")} wide>
        <div className="space-y-5">
          {canUpstream && (
            <Segmented
              value={tab}
              onChange={setTab}
              options={[
                { value: "official", label: t("studio.importDrawer.tabOfficial") },
                { value: "file", label: t("studio.importDrawer.tabFile") },
              ]}
            />
          )}
          {tab === "official" && canUpstream ? (
            <OfficialCatalogTab onDone={onDone} />
          ) : (
            <FileImportTab onDone={onDone} onClose={() => setOpen(false)} />
          )}
        </div>
      </Drawer>
    </>
  );
}
