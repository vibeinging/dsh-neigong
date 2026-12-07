import { ArrowDown, ArrowUp, KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useStore } from "../../lib/store";
import { useAuth } from "../../lib/auth";
import type { ExternalReadOnlySource, Settings } from "../../lib/types";
import { api, formatBytes, formatTime, type RegistryCheckResult } from "../../lib/api";
import { useApi, useAction } from "../../lib/use-api";
import { useConfirm } from "../../lib/confirm";
import { LoadState } from "../../components/api-ui";
import { Badge, Button, Card, CardHeader, CopyBox, cx, Field, inputBase, inputCls, PageHeader, Segmented, Stat, StatStrip, Toggle, Empty } from "../../components/ui";
import { useTranslation } from "react-i18next";

const upstreamLabel: Record<Settings["upstream"]["registry"], string> = {
  npmmirror: "registry.npmmirror.com",
  npmjs: "registry.npmjs.org",
  "neigong-market": "market.neigong.mediaprogram.cn/npm",
  custom: "custom",
  none: "",
};

const normSourceUrl = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();

export default function AdminRegistry() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { settings: s, updateSettings, baseUrl, notify } = useStore();
  const overview = useApi(api.registryOverview);
  const { busy, run } = useAction();
  const [newScope, setNewScope] = useState("");
  const [roName, setRoName] = useState("");
  const [roUrl, setRoUrl] = useState("");
  const [roScopes, setRoScopes] = useState("");
  const [checkResults, setCheckResults] = useState<RegistryCheckResult[] | null>(null);

  const setReg = (patch: Partial<Settings["registry"]>) => updateSettings((c) => ({ ...c, registry: { ...c.registry, ...patch } }));
  const setUp = (patch: Partial<Settings["upstream"]>) => updateSettings((c) => ({ ...c, upstream: { ...c.upstream, ...patch } }));

  const registryUrl = `${baseUrl}/npm/`;
  const indexUrl = `${baseUrl}/index/dsh-index.json`;
  const scopes = [s.scope, ...s.registry.extraScopes];
  const offline = s.upstream.mode === "offline";
  const readOnlySources = s.upstream.readOnlySources ?? [];
  const enabledReadOnly = readOnlySources.filter((src) => src.enabled);
  const marketTargetUrl =
    overview.data?.upstreams?.find((u) => u.kind === "neigong-market")?.url || upstreamLabel["neigong-market"];

  const upstreamTarget =
    s.upstream.registry === "none"
      ? t("registryAdmin.noUpstream")
      : s.upstream.registry === "custom"
        ? s.upstream.customRegistry || t("registryAdmin.noAddress")
        : s.upstream.registry === "neigong-market"
          ? marketTargetUrl
          : upstreamLabel[s.upstream.registry];
  const st = overview.data?.stats;

  const scopedSources = enabledReadOnly.filter((src) => (src.scopes?.length ?? 0) > 0);
  const wildcardSources = enabledReadOnly.filter((src) => (src.scopes?.length ?? 0) === 0);
  const defaultDuplicate =
    s.upstream.registry !== "none" &&
    wildcardSources.some((src) => {
      const u = src.url || (src.kind === "neigong-market" ? marketTargetUrl : "");
      return normSourceUrl(u) !== "" && normSourceUrl(u) === normSourceUrl(upstreamTarget);
    });

  const routes: { key: string; match: string; target: string; tone: "brand" | "amber" | "slate"; rule: string; scope?: string }[] = [
    ...scopes.map((sc, i) => ({
      key: `company-${sc}`,
      match: `${sc}/*`,
      target: t("registryAdmin.hosted"),
      tone: "brand" as const,
      rule: t("registryAdmin.hostedRule"),
      scope: i === 0 ? undefined : sc,
    })),
    ...(offline
      ? [
          {
            key: "offline",
            match: t("registryAdmin.everythingElse"),
            target: t("registryAdmin.noUpstream"),
            tone: "amber" as const,
            rule: t("registryAdmin.offlineRule"),
          },
        ]
      : [
          ...scopedSources.map((src) => {
            const urlDisplay = src.url || marketTargetUrl;
            return {
              key: `scoped-${src.id}`,
              match: t("registryAdmin.scopedReadOnlyMatch", {
                scopes: (src.scopes ?? []).map((sc) => `${sc}/*`).join(", "),
              }),
              target: t("registryAdmin.readOnlyTarget", { name: src.name }),
              tone: "slate" as const,
              rule:
                s.registry.proxyMode === "cache"
                  ? t("registryAdmin.scopedReadOnlyRule", { url: urlDisplay })
                  : t("registryAdmin.priorityPreloadedRule", { url: urlDisplay }),
            };
          }),
          ...wildcardSources.map((src, idx) => {
            const urlDisplay = src.url || marketTargetUrl;
            return {
              key: `wildcard-${src.id}`,
              match: t("registryAdmin.priorityPackage", { order: idx + 1 }),
              target: t("registryAdmin.readOnlyTarget", { name: src.name }),
              tone: "slate" as const,
              rule:
                s.registry.proxyMode === "cache"
                  ? t("registryAdmin.priorityReadOnlyRule", { url: urlDisplay })
                  : t("registryAdmin.priorityPreloadedRule", { url: urlDisplay }),
            };
          }),
          ...(s.upstream.registry === "none"
            ? wildcardSources.length === 0
              ? [
                  {
                    key: "no-fallback",
                    match: t("registryAdmin.unmatchedNoFallback"),
                    target: t("registryAdmin.noUpstream"),
                    tone: "amber" as const,
                    rule: t("registryAdmin.noFallbackRule"),
                  },
                ]
              : []
            : defaultDuplicate
              ? []
              : [
                  {
                    key: "default-fallback",
                    match: t("registryAdmin.everythingElse"),
                    target: t("registryAdmin.readOnlyTarget", { name: upstreamTarget }),
                    tone: "slate" as const,
                    rule: s.registry.proxyMode === "cache" ? t("registryAdmin.cacheRule") : t("registryAdmin.preloadedRule"),
                  },
                ]),
        ]),
  ];

  const updateReadOnly = (next: ExternalReadOnlySource[]) => setUp({ readOnlySources: next });

  const addCustomReadOnly = () => {
    const cleanUrl = roUrl.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return notify(t("registryAdmin.invalidSourceUrl"));
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host || parsed.username || parsed.password) {
      return notify(t("registryAdmin.invalidSourceUrl"));
    }
    if (readOnlySources.some((src) => normSourceUrl(src.url) === normSourceUrl(cleanUrl))) {
      return notify(t("registryAdmin.duplicateSourceUrl"));
    }
    const parsedScopes = roScopes
      .split(/[\s,，]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const dedupScopes: string[] = [];
    for (const sc of parsedScopes) {
      if (!/^@[a-z0-9][a-z0-9-._~]*$/.test(sc)) return notify(t("registryAdmin.scopeFormat"));
      if (scopes.includes(sc)) return notify(t("registryAdmin.scopeConflictWithCompany", { scope: sc }));
      if (!dedupScopes.includes(sc)) dedupScopes.push(sc);
    }
    const displayName = roName.trim() || parsed.host;
    const baseId = `ro-${parsed.hostname.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
    let id = baseId;
    let seq = 2;
    while (readOnlySources.some((src) => src.id === id)) {
      id = `${baseId}-${seq++}`;
    }
    updateReadOnly([
      ...readOnlySources,
      {
        id,
        name: displayName,
        url: cleanUrl,
        kind: "npm",
        scopes: dedupScopes,
        enabled: true,
      },
    ]);
    setRoName("");
    setRoUrl("");
    setRoScopes("");
    notify(t("registryAdmin.readOnlySourceAdded", { name: displayName }));
  };

  const quickAddMarket = () => {
    const displayName = "内功台严选市场";
    updateReadOnly([
      {
        id: "neigong-market",
        name: displayName,
        url: "",
        kind: "neigong-market",
        scopes: [],
        enabled: true,
      },
      ...readOnlySources,
    ]);
    notify(t("registryAdmin.readOnlySourceAdded", { name: displayName }));
  };

  const moveReadOnly = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= readOnlySources.length) return;
    const next = [...readOnlySources];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    updateReadOnly(next);
  };

  const addScope = () => {
    const v = newScope.trim();
    if (!/^@[a-z0-9][a-z0-9-._~]*$/.test(v)) return notify(t("registryAdmin.scopeFormat"));
    if (scopes.includes(v)) return notify(t("registryAdmin.scopeExists", { scope: v }));
    setReg({ extraScopes: [...s.registry.extraScopes, v] });
    setNewScope("");
    notify(t("registryAdmin.scopeAdded", { scope: v }));
  };

  const npmrc = [`registry=${registryUrl}`, ...scopes.map((sc) => `${sc}:registry=${registryUrl}`), `${registryUrl.replace(/^https?:/, "")}:_authToken=\${DSH_NEIGONG_TOKEN}`].join("\n");

  return (
    <div className="max-w-5xl">
      <PageHeader
        title={t("registryAdmin.title")}
        desc={t("registryAdmin.desc", { url: registryUrl })}
        actions={
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={async () => {
              const r = await run(api.checkRegistry);
              if (!r.ok) return notify(r.error);
              const c = r.value;
              setCheckResults(c.results ?? null);
              notify(c.ok ? t("registry.admin.checkOk", { upstream: c.upstream, ms: c.latency_ms }) : t("registry.admin.checkFail", { msg: c.message ?? c.status }));
            }}
          >
            {t("registryAdmin.testConnectivity")}
          </Button>
        }
      />

      <LoadState loading={overview.loading && !overview.data} error={overview.error} onRetry={overview.reload}>
        <StatStrip cols={4}>
          <Stat label={t("registryAdmin.hostedPackages")} value={st?.hosted_packages ?? 0} hint={scopes.join(", ")} />
          <Stat label={t("registryAdmin.cachedPackages")} value={(st?.upstream_packages ?? 0).toLocaleString()} hint={t("registry.admin.upstreamPlugins", { count: st?.upstream_plugins ?? 0 })} />
          <Stat label={t("registryAdmin.storage")} value={formatBytes(st?.storage_bytes ?? 0)} hint={t("registry.admin.versions", { count: st?.versions ?? 0 })} />
          <Stat label={t("registry.admin.downloads30d")} value={(st?.downloads_30d ?? 0).toLocaleString()} hint={t("registry.admin.pending", { count: st?.pending ?? 0 })} />
        </StatStrip>
      </LoadState>

      {checkResults && (
        <Card className="mt-4 p-4">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h2 className="text-sm font-semibold text-neutral-900">{t("registryAdmin.checkResultsTitle")}</h2>
            <button type="button" className="text-xs text-neutral-500 hover:text-neutral-800" onClick={() => setCheckResults(null)}>
              {t("registryAdmin.checkResultsClose")}
            </button>
          </div>
          <div className="space-y-2">
            {checkResults.map((res) => (
              <div key={res.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-100 bg-neutral-50 px-3 py-2 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge tone={res.ok ? "brand" : "amber"}>{res.ok ? `HTTP ${res.status ?? 200}` : res.message || `HTTP ${res.status ?? "ERR"}`}</Badge>
                  <span className="font-medium text-neutral-900">{res.name}</span>
                  <span className="font-mono text-neutral-500 truncate">{res.url}</span>
                </div>
                <span className="font-mono text-neutral-600 tabular-nums">{res.latency_ms} ms</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/50 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 font-semibold text-emerald-900">
            <Badge tone="brand">{t("registryAdmin.builtinSourceLabel")}</Badge>
          </div>
          <p className="mt-1.5 text-emerald-800/90">
            {t("registryAdmin.builtinSourceDesc", { url: registryUrl, scopes: scopes.join(", ") })}
          </p>
        </div>
        <div className="rounded-xl border border-neutral-200 bg-neutral-50/70 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 font-semibold text-neutral-900">
            <Badge tone="slate">{t("registryAdmin.readOnlySourcesLabel")}</Badge>
          </div>
          <p className="mt-1.5 text-neutral-600">
            {t("registryAdmin.readOnlySourcesDesc", {
              count: enabledReadOnly.length + (!offline && s.upstream.registry !== "none" && !defaultDuplicate ? 1 : 0),
            })}
          </p>
        </div>
      </div>

      <PackageSigningCard editable={can("registry.manage")} />

      <Card className="mt-4">
        <CardHeader title={t("registryAdmin.routes")} aside={t("registryAdmin.routesOrder")} />
        <div className="overflow-x-auto">
          <table className="tbl max-sm:min-w-[36rem]">
            <thead>
              <tr>
                <th className="px-5 py-2">{t("registryAdmin.colPackage")}</th>
                <th className="px-5 py-2">{t("registryAdmin.colTarget")}</th>
                <th className="px-5 py-2">{t("registryAdmin.colRule")}</th>
                <th className="px-5 py-2" />
              </tr>
            </thead>
            <tbody>
              {routes.map((r) => (
                <tr key={r.key} className="border-t border-neutral-100">
                  <td className="px-5 py-3 font-mono whitespace-nowrap text-neutral-900">{r.match}</td>
                  <td className="px-5 py-3 whitespace-nowrap">
                    <Badge tone={r.tone}>{r.target}</Badge>
                  </td>
                  <td className="px-5 py-3 text-neutral-700">{r.rule}</td>
                  <td className="px-5 py-3 text-right">
                    {r.scope && (
                      <button
                        type="button"
                        className="text-sm text-neutral-600 hover:text-red-700"
                        onClick={() => setReg({ extraScopes: s.registry.extraScopes.filter((x) => x !== r.scope) })}
                      >
                        {t("registryAdmin.remove")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-neutral-100 px-5 py-4">
          <input
            aria-label={t("registryAdmin.newScope")}
            className={cx(inputBase, "w-48 font-mono")}
            placeholder="@acme-data"
            value={newScope}
            onChange={(e) => setNewScope(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addScope()}
          />
          <Button variant="secondary" size="sm" onClick={addScope}>
            {t("registryAdmin.addScope")}
          </Button>
          <span className="text-sm text-neutral-600">{t("registryAdmin.mainScope", { scope: s.scope })}</span>
        </div>
      </Card>

      <Card className="mt-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-neutral-900 text-[15px] leading-6 font-semibold">{t("registryAdmin.readOnlyCardTitle")}</h2>
            <p className="mt-0.5 text-xs text-neutral-600">{t("registryAdmin.readOnlyCardDesc")}</p>
          </div>
          {!offline && !readOnlySources.some((src) => src.kind === "neigong-market") && (
            <Button type="button" variant="secondary" size="sm" onClick={quickAddMarket}>
              {t("registryAdmin.quickAddNeigongMarket")}
            </Button>
          )}
        </div>

        <div className="mt-4 space-y-2.5">
          {readOnlySources.length === 0 ? (
            <div className="rounded-lg border border-dashed border-neutral-200 bg-neutral-50/70 px-4 py-3 text-xs text-neutral-600">
              {t("registryAdmin.readOnlyEmpty")}
            </div>
          ) : (
            readOnlySources.map((src, idx) => (
              <div key={src.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-200 bg-white px-4 py-3 text-xs">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-neutral-400">#{idx + 1}</span>
                    <span className="text-sm font-medium text-neutral-900">{src.name}</span>
                    <Badge tone={src.kind === "neigong-market" ? "brand" : "slate"}>
                      {src.kind === "neigong-market" ? t("registryAdmin.kindMarketBadge") : t("registryAdmin.kindNpmBadge")}
                    </Badge>
                    {(src.scopes?.length ?? 0) > 0 ? (
                      src.scopes!.map((sc) => (
                        <span key={sc} className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] text-neutral-700">
                          {sc}/*
                        </span>
                      ))
                    ) : (
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-600">
                        {t("registryAdmin.allNonCompanyScopes")}
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[11px] text-neutral-500 break-all">
                    {src.url || t("registryAdmin.neigongMarketAutoUrl")}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="secondary" size="sm" disabled={idx === 0} aria-label={t("registryAdmin.moveUp")} onClick={() => moveReadOnly(idx, -1)}>
                    <ArrowUp size={13} />
                  </Button>
                  <Button type="button" variant="secondary" size="sm" disabled={idx === readOnlySources.length - 1} aria-label={t("registryAdmin.moveDown")} onClick={() => moveReadOnly(idx, 1)}>
                    <ArrowDown size={13} />
                  </Button>
                  <Toggle
                    checked={src.enabled}
                    onChange={(enabled) => updateReadOnly(readOnlySources.map((item, i) => (i === idx ? { ...item, enabled } : item)))}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={t("registryAdmin.remove")}
                    onClick={() => updateReadOnly(readOnlySources.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={13} />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="mt-4 border-t border-neutral-100 pt-4">
          <div className="mb-2 text-xs font-medium text-neutral-700">{t("registryAdmin.addReadOnlyTitle")}</div>
          <div className="grid gap-2 sm:grid-cols-[1fr_1.4fr_1fr_auto]">
            <input
              className={inputCls}
              placeholder={t("registryAdmin.sourceNamePlaceholder")}
              value={roName}
              disabled={offline}
              onChange={(e) => setRoName(e.target.value)}
            />
            <input
              className={cx(inputCls, "font-mono")}
              placeholder={t("registryAdmin.sourceUrlPlaceholder")}
              value={roUrl}
              disabled={offline}
              onChange={(e) => setRoUrl(e.target.value)}
            />
            <input
              className={cx(inputCls, "font-mono")}
              placeholder={t("registryAdmin.sourceScopesPlaceholder")}
              value={roScopes}
              disabled={offline}
              onChange={(e) => setRoScopes(e.target.value)}
            />
            <Button type="button" variant="secondary" size="sm" disabled={offline} onClick={addCustomReadOnly}>
              <Plus size={14} /> {t("registryAdmin.addReadOnlyBtn")}
            </Button>
          </div>
        </div>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="text-neutral-900 text-[15px] leading-6 font-semibold">{t("registryAdmin.upstream")}</h2>
          <div className="mt-4 space-y-5">
            <Field label={t("registryAdmin.npmUpstream")} hint={offline ? t("registryAdmin.offlineHint") : undefined}>
              <div className="flex flex-col gap-2">
                <select
                  className={cx(inputBase, "w-72")}
                  value={s.upstream.registry}
                  disabled={offline}
                  onChange={(e) => setUp({ registry: e.target.value as Settings["upstream"]["registry"] })}
                >
                  <option value="npmmirror">{t("registryAdmin.npmmirror")}</option>
                  <option value="npmjs">registry.npmjs.org</option>
                  <option value="neigong-market">{t("registryAdmin.neigongMarket")}</option>
                  <option value="custom">{t("registryAdmin.customNexus")}</option>
                  <option value="none">{t("registryAdmin.noDefaultFallback")}</option>
                </select>
                {s.upstream.registry === "neigong-market" && (
                  <p className="text-xs leading-relaxed text-neutral-500">{t("registryAdmin.neigongMarketHint")}</p>
                )}
                {s.upstream.registry === "custom" && (
                  <input
                    className={cx(inputCls, "font-mono")}
                    placeholder="https://nexus.acme.internal/repository/npm/"
                    value={s.upstream.customRegistry}
                    disabled={offline}
                    onChange={(e) => setUp({ customRegistry: e.target.value })}
                  />
                )}
              </div>
            </Field>
            <Field label={t("registryAdmin.outsideScope")} hint={s.registry.proxyMode === "cache" ? t("registryAdmin.cacheHint") : t("registryAdmin.preloadedHint")}>
              <Segmented
                value={s.registry.proxyMode}
                onChange={(v) => setReg({ proxyMode: v })}
                options={[
                  { value: "preloaded", label: t("registryAdmin.preloadedOnly") },
                  { value: "cache", label: t("registryAdmin.cacheOnDemand") },
                ]}
              />
            </Field>
          </div>
        </Card>

        <Card className="p-5">
          <h2 className="text-neutral-900 text-[15px] leading-6 font-semibold">{t("registryAdmin.clientConfig")}</h2>
          <div className="mt-4 space-y-3">
            <CopyBox label="~/.npmrc" text={npmrc} />
            <CopyBox label={t("registry.admin.indexUrl")} text={indexUrl} />
          </div>
        </Card>
      </div>

      <TokensCard requireToken={s.registry.requireToken} onRequireToken={(v) => setReg({ requireToken: v })} />
    </div>
  );
}

export function PackageSigningCard({ editable }: { editable: boolean }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const signing = useApi(api.packageSigning);
  const { busy, run } = useAction();
  const apply = async (operation: typeof api.packageSigning) => {
    const result = await run(operation);
    if (!result.ok) return notify(result.error);
    signing.reload();
  };
  return (
    <Card className="mt-4">
      <CardHeader title={t("registryAdmin.signing")} aside={t("registryAdmin.signingMissing", { count: signing.data?.unsigned ?? 0 })} />
      <LoadState loading={signing.loading && !signing.data} error={signing.error} onRetry={signing.reload}>
        <div className="space-y-3 px-5 pb-5 text-sm">
          {signing.data?.error && <p className="text-red-700">{signing.data.error}</p>}
          {signing.data?.keys.map((key) => (
            <div key={key.key_id} className="flex flex-wrap items-center gap-3 border-b border-neutral-100 pb-2">
              <span className="font-mono">{key.key_id}</span>
              <Badge tone={key.state === "active" ? "brand" : "slate"}>{t(key.state === "active" ? "registryAdmin.signingActive" : "registryAdmin.signingRetired")}</Badge>
              <span className="text-neutral-600">{formatTime(key.created_at)}</span>
              {editable && <Button className="ml-auto" variant="secondary" size="sm" disabled={busy} onClick={async () => {
                if (await confirm({ kind: "revoke", description: t("registryAdmin.signingRevokeConfirm", { key: key.key_id }) })) {
                  await apply(() => api.revokePackageSigning(key.key_id));
                }
              }}>{t("registryAdmin.signingRevoke")}</Button>}
            </div>
          ))}
          {editable && <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={async () => {
              if (await confirm({ kind: "rotate", description: t("registryAdmin.signingRotateConfirm") })) await apply(api.rotatePackageSigning);
            }}>{t("registryAdmin.signingRotate")}</Button>
            <Button variant="secondary" size="sm" disabled={busy || !!signing.data?.error || !signing.data?.unsigned} onClick={() => void apply(api.resignPackages)}>{t("registryAdmin.signingResign")}</Button>
          </div>}
        </div>
      </LoadState>
    </Card>
  );
}

function TokensCard({ requireToken, onRequireToken }: { requireToken: boolean; onRequireToken: (v: boolean) => void }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const { data, loading, error, reload } = useApi(api.allNpmTokens);
  const { run } = useAction();
  return (
    <Card className="mt-4">
      <CardHeader title={t("registryAdmin.tokens")} aside={t("registry.admin.tokensCount", { count: data?.length ?? 0 })} />
      <div className="flex items-start justify-between gap-6 px-5 pb-4">
        <div>
          <div className="text-sm text-neutral-900">{t("registryAdmin.requireToken")}</div>
          <div className="mt-0.5 text-sm text-neutral-600">{t("registryAdmin.requireTokenHint")}</div>
        </div>
        <Toggle checked={requireToken} onChange={onRequireToken} />
      </div>
      <LoadState loading={loading && !data} error={error} onRetry={reload}>
        <div className="overflow-x-auto">
          <table className="tbl max-sm:min-w-[36rem]">
            <thead>
              <tr>
                <th className="px-5 py-2">{t("registryAdmin.colName")}</th>
                <th className="px-5 py-2">{t("registryAdmin.colOwner")}</th>
                <th className="px-5 py-2">{t("registryAdmin.colAccess")}</th>
                <th className="px-5 py-2 text-right">{t("registryAdmin.colCreated")}</th>
                <th className="px-5 py-2 text-right">{t("registryAdmin.colLastUsed")}</th>
                <th className="px-5 py-2" />
              </tr>
            </thead>
            <tbody>
              {(data ?? []).length === 0 && (
                <tr className="border-t border-neutral-100">
                  <td colSpan={6}>
                    <div className="tbl-empty"><Empty compact icon={KeyRound}>{t("registry.admin.noTokens")}</Empty></div>
                  </td>
                </tr>
              )}
              {(data ?? []).map((tk) => (
                <tr key={tk.id} className="border-t border-neutral-100">
                  <td className="px-5 py-3 text-neutral-900">
                    {tk.name} <span className="font-mono text-xs text-neutral-500">{tk.prefix}…</span>
                  </td>
                  <td className="px-5 py-3 text-neutral-700">{tk.username}</td>
                  <td className="px-5 py-3">
                    <Badge tone={tk.access === "publish" ? "amber" : "slate"}>{tk.access === "publish" ? t("registryAdmin.readPublish") : t("registryAdmin.readOnly")}</Badge>
                  </td>
                  <td className="px-5 py-3 text-right text-neutral-700 tabular-nums">{formatTime(tk.created_at)}</td>
                  <td className="px-5 py-3 text-right text-neutral-700 tabular-nums">{tk.last_used_at ? formatTime(tk.last_used_at) : t("registry.setup.never")}</td>
                  <td className="px-5 py-3 text-right">
                    <button
                      type="button"
                      className="text-sm text-neutral-600 hover:text-red-700"
                      onClick={async () => {
                        if (!(await confirm({ kind: "revoke", description: t("registry.admin.revokeConfirm", { name: tk.name, user: tk.username }) }))) return;
                        const r = await run(() => api.revokeNpmToken(tk.id));
                        if (!r.ok) return notify(r.error);
                        notify(t("registryAdmin.tokenRevoked", { name: tk.name }));
                        reload();
                      }}
                    >
                      {t("registryAdmin.revoke")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </LoadState>
    </Card>
  );
}
