import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, Link2, RefreshCw, ShieldCheck, Unplug } from "lucide-react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { api, type MarketAffectedPkg, type MarketBindingMode, type MarketBindingTestResult } from "../lib/api";
import { useStore } from "../lib/store";
import { useAction, useApi } from "../lib/use-api";
import { LoadState } from "./api-ui";
import { Badge, Button, Card, Field, Notice, Segmented, Toggle, inputCls } from "./ui";

interface QuickConnectIntent {
  url: string;
  mode: MarketBindingMode;
  alsoNpm: boolean;
  token: string;
}

function parseQuickConnectIntent(defaultOfficialUrl: string): QuickConnectIntent | null {
  if (typeof window === "undefined") return null;
  const sp = new URLSearchParams(window.location.search);
  const rawMarket = (sp.get("bindMarket") || "").trim().replace(/\/+$/, "");
  if (!rawMarket) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawMarket);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return null;
  }
  const cleanUrl = rawMarket;
  const reqMode = (sp.get("bindMode") || "").trim();
  const cleanOfficial = (defaultOfficialUrl || "").trim().replace(/\/+$/, "");
  const mode: MarketBindingMode =
    reqMode === "official" || (cleanOfficial && cleanUrl === cleanOfficial) ? "official" : "custom";
  const alsoNpm = sp.get("bindNpm") !== "0";

  let token = "";
  const rawHash = window.location.hash.replace(/^#/, "");
  if (rawHash) {
    const idx = rawHash.indexOf("&");
    const paramPart = rawHash.startsWith("bindToken=") ? rawHash : idx >= 0 ? rawHash.slice(idx + 1) : "";
    if (paramPart) {
      token = (new URLSearchParams(paramPart).get("bindToken") || "").trim();
    }
  }
  return { url: cleanUrl, mode, alsoNpm, token };
}

function clearQuickConnectUrl() {
  if (typeof window === "undefined") return;
  const sp = new URLSearchParams(window.location.search);
  sp.delete("bindMarket");
  sp.delete("bindMode");
  sp.delete("bindNpm");
  const qs = sp.toString();
  window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : "") + "#market-binding");
}

export function MarketBindingCard() {
  const { t } = useTranslation();
  const { notify, updateSettings } = useStore();
  const binding = useApi(api.marketBinding);
  const { busy, run } = useAction();

  const [mode, setMode] = useState<MarketBindingMode>("unbound");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [autoCheckRevocations, setAutoCheckRevocations] = useState(true);
  const [reportInstalls, setReportInstalls] = useState(false);
  const [testResult, setTestResult] = useState<MarketBindingTestResult | null>(null);
  const [affected, setAffected] = useState<MarketAffectedPkg[]>([]);
  const [quickIntent, setQuickIntent] = useState<QuickConnectIntent | null>(null);
  const handledQuickRef = useRef(false);

  useEffect(() => {
    if (!binding.data) return;
    if (!handledQuickRef.current) {
      handledQuickRef.current = true;
      const intent = parseQuickConnectIntent(binding.data.default_official_url || "");
      if (intent) {
        setQuickIntent(intent);
        setMode(intent.mode);
        setUrl(intent.url);
        if (intent.token) setToken(intent.token);
        setClearToken(false);
        setAutoCheckRevocations(true);
        document.getElementById("market-binding")?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
    setMode(binding.data.mode);
    setUrl(binding.data.url || "");
    setAutoCheckRevocations(binding.data.auto_check_revocations);
    setReportInstalls(binding.data.report_installs);
    setToken("");
    setClearToken(false);
    if (binding.data.mode !== "unbound") {
      api.marketBindingCatalog().then((res) => setAffected(res.affected_installed ?? []), () => {});
    } else {
      setAffected([]);
    }
  }, [binding.data]);

  const handleSave = async () => {
    setTestResult(null);
    const r = await run(() =>
      api.updateMarketBinding({
        mode,
        url: mode === "custom" || (mode === "official" && url.trim() !== "") ? url.trim() : "",
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(clearToken ? { clear_token: true } : {}),
        auto_check_revocations: autoCheckRevocations,
        report_installs: reportInstalls,
      }),
    );
    if (!r.ok) return notify(r.error);
    notify(t("organization.marketBinding.saved"));
    binding.reload();
  };

  const handleConfirmQuickConnect = async () => {
    if (!quickIntent) return;
    setTestResult(null);
    const bindUrl = (url.trim() || quickIntent.url).replace(/\/+$/, "");
    const effectiveToken = token.trim() || quickIntent.token;
    const r = await run(() =>
      api.updateMarketBinding({
        mode,
        url: bindUrl,
        ...(effectiveToken ? { token: effectiveToken } : {}),
        auto_check_revocations: autoCheckRevocations,
        report_installs: reportInstalls,
      }),
    );
    if (!r.ok) return notify(r.error);

    if (quickIntent.alsoNpm) {
      const targetNpmUrl = `${bindUrl}/npm`;
      const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
      await updateSettings((c) => {
        const existing = c.upstream.readOnlySources ?? [];
        const marketName = mode === "official" ? "内功台严选市场" : "私有严选市场";
        const idx = existing.findIndex(
          (src) => src.kind === "neigong-market" || norm(src.url) === norm(targetNpmUrl),
        );
        const entry =
          idx >= 0
            ? { ...existing[idx], name: existing[idx].name || marketName, url: targetNpmUrl, kind: "neigong-market" as const, enabled: true }
            : { id: "neigong-market", name: marketName, url: targetNpmUrl, kind: "neigong-market" as const, scopes: [], enabled: true };
        const rest = idx >= 0 ? existing.filter((_, i) => i !== idx) : existing;
        return {
          ...c,
          upstream: {
            ...c.upstream,
            mode: "online",
            readOnlySources: [entry, ...rest],
          },
        };
      });
    }

    const tested = await run(() =>
      api.testMarketBinding({
        mode,
        url: bindUrl,
        ...(effectiveToken ? { token: effectiveToken } : { use_saved_token: true }),
      }),
    );
    if (tested.ok) {
      setTestResult(tested.value);
    }
    setQuickIntent(null);
    clearQuickConnectUrl();
    notify(t("organization.marketBinding.quickConnectDone"));
    binding.reload();
  };

  const handleDismissQuickConnect = () => {
    setQuickIntent(null);
    clearQuickConnectUrl();
    if (binding.data) {
      setMode(binding.data.mode);
      setUrl(binding.data.url || "");
      setToken("");
    }
  };

  const handleTest = async () => {
    setTestResult(null);
    const r = await run(() =>
      api.testMarketBinding({
        mode,
        url: url.trim(),
        ...(token.trim() ? { token: token.trim() } : { use_saved_token: !clearToken }),
      }),
    );
    if (!r.ok) return notify(r.error);
    setTestResult(r.value);
  };

  const data = binding.data;

  return (
    <LoadState loading={binding.loading && !data} error={binding.error} onRetry={binding.reload}>
      <div className="space-y-4">
        {quickIntent && (
          <Notice tone="info">
            <div className="space-y-2.5 text-xs">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-neutral-900">
                <Link2 size={15} className="text-emerald-600" />
                {t("organization.marketBinding.quickConnectTitle")}
              </div>
              <p className="text-neutral-700">{t("organization.marketBinding.quickConnectDesc", { url: quickIntent.url })}</p>
              <label className="flex cursor-pointer items-center gap-2 text-neutral-800">
                <input
                  type="checkbox"
                  checked={quickIntent.alsoNpm}
                  onChange={(e) => setQuickIntent({ ...quickIntent, alsoNpm: e.target.checked })}
                />
                <span>{t("organization.marketBinding.quickConnectAlsoNpm")}</span>
              </label>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button type="button" size="sm" disabled={busy} onClick={handleConfirmQuickConnect}>
                  <ShieldCheck size={13} /> {t("organization.marketBinding.quickConnectConfirm")}
                </Button>
                <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={handleDismissQuickConnect}>
                  {t("organization.marketBinding.quickConnectCancel")}
                </Button>
              </div>
            </div>
          </Notice>
        )}

        {data?.env_override && (
          <Notice tone="info">
            {t("organization.marketBinding.envOverride", { url: data.env_override })}
          </Notice>
        )}

        {affected.length > 0 && (
          <Notice tone="danger">
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <div>
                <div className="font-medium">{t("organization.marketBinding.revocationAlertTitle", { count: affected.length })}</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                  {affected.map((item) => (
                    <li key={item.slug}>
                      <span className="font-mono font-medium">{item.slug}</span> — {item.reason}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </Notice>
        )}

        <Card className="space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {mode === "unbound" ? (
                <Unplug size={16} className="text-neutral-500" />
              ) : (
                <Link2 size={16} className="text-emerald-600" />
              )}
              <span className="text-sm font-semibold text-neutral-900">{t("organization.marketBinding.modeLabel")}</span>
            </div>
            {data && (
              <Badge tone={data.mode === "unbound" ? "slate" : "green"}>
                {data.mode === "unbound"
                  ? t("organization.marketBinding.badgeUnbound")
                  : data.mode === "official"
                    ? t("organization.marketBinding.badgeOfficial")
                    : t("organization.marketBinding.badgeCustom")}
              </Badge>
            )}
          </div>

          <Segmented
            value={mode}
            onChange={(v) => {
              setMode(v);
              setTestResult(null);
            }}
            options={[
              { value: "unbound", label: t("organization.marketBinding.modeUnbound") },
              { value: "official", label: t("organization.marketBinding.modeOfficial") },
              { value: "custom", label: t("organization.marketBinding.modeCustom") },
            ]}
          />

          {mode === "unbound" ? (
            <p className="rounded-lg border border-neutral-200 bg-neutral-50 px-3.5 py-2.5 text-xs leading-relaxed text-neutral-600">
              {t("organization.marketBinding.unboundHint")}
            </p>
          ) : (
            <div className="space-y-4">
              <Field
                label={t("organization.marketBinding.urlLabel")}
                hint={
                  mode === "official"
                    ? t("organization.marketBinding.officialUrlHint", { url: data?.default_official_url || "" })
                    : t("organization.marketBinding.customUrlHint")
                }
              >
                <input
                  className={`${inputCls} font-mono text-xs`}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={mode === "official" ? data?.default_official_url : "https://market.acme.internal"}
                />
              </Field>

              <Field
                label={t("organization.marketBinding.tokenLabel")}
                hint={t("organization.marketBinding.tokenHint")}
              >
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="password"
                      className={`${inputCls} flex-1 font-mono text-xs`}
                      value={token}
                      disabled={clearToken}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={
                        data?.token_set && !clearToken
                          ? t("organization.marketBinding.tokenSetPlaceholder", { prefix: data.token_prefix || "ngm_***" })
                          : "ngm_..."
                      }
                    />
                    {data?.token_set && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setClearToken((v) => !v);
                          setToken("");
                        }}
                      >
                        <KeyRound size={13} />
                        {clearToken ? t("organization.marketBinding.keepToken") : t("organization.marketBinding.clearToken")}
                      </Button>
                    )}
                  </div>
                </div>
              </Field>

              <div className="space-y-2.5 border-t border-neutral-100 pt-3">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <div>
                    <div className="font-medium text-neutral-800">{t("organization.marketBinding.autoCheckRevocations")}</div>
                    <div className="text-xs text-neutral-500">{t("organization.marketBinding.autoCheckRevocationsDesc")}</div>
                  </div>
                  <Toggle checked={autoCheckRevocations} onChange={setAutoCheckRevocations} />
                </div>
                <div className="flex items-center justify-between gap-3 text-sm">
                  <div>
                    <div className="font-medium text-neutral-800">{t("organization.marketBinding.reportInstalls")}</div>
                    <div className="text-xs text-neutral-500">{t("organization.marketBinding.reportInstallsDesc")}</div>
                  </div>
                  <Toggle checked={reportInstalls} onChange={setReportInstalls} />
                </div>
              </div>
            </div>
          )}

          {testResult && (
            <Notice tone={testResult.ok ? "success" : "danger"}>
              <div className="flex items-start gap-2 text-xs">
                {testResult.ok ? <CheckCircle2 size={15} className="mt-0.5 shrink-0" /> : <AlertTriangle size={15} className="mt-0.5 shrink-0" />}
                <div>
                  {testResult.ok ? (
                    testResult.mode === "unbound" ? (
                      <span>{testResult.message}</span>
                    ) : (
                      <div className="space-y-1">
                        <div className="font-medium">
                          {t("organization.marketBinding.testOk", {
                            name: testResult.manifest?.name?.zh || testResult.target || "neigong-market",
                            ms: testResult.latency_ms ?? 0,
                          })}
                        </div>
                        {testResult.manifest?.counts && (
                          <div className="text-neutral-600">
                            {t("organization.marketBinding.testCounts", {
                              plugins: testResult.manifest.counts.plugins ?? 0,
                              templates: testResult.manifest.counts.templates ?? 0,
                              skills: testResult.manifest.counts.skills ?? 0,
                              packs: testResult.manifest.counts.packs ?? 0,
                            })}
                            {testResult.manifest.binding?.bound
                              ? ` · ${testResult.manifest.binding.orgName || ""} (${testResult.manifest.binding.tier || ""})`
                              : ""}
                          </div>
                        )}
                      </div>
                    )
                  ) : (
                    <span>{testResult.error}</span>
                  )}
                </div>
              </div>
            </Notice>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-100 pt-3">
            <Link to="/admin/registry" className="text-xs font-medium text-emerald-700 hover:underline">
              {t("organization.marketBinding.manageRegistryLink")}
            </Link>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={handleTest}>
                <RefreshCw size={13} /> {t("organization.marketBinding.testBtn")}
              </Button>
              <Button type="button" size="sm" disabled={busy} onClick={handleSave}>
                <ShieldCheck size={13} /> {t("organization.marketBinding.saveBtn")}
              </Button>
            </div>
          </div>
        </Card>
      </div>
    </LoadState>
  );
}
