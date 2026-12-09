import { AdminSection } from "../../components/admin-section";
import { useEffect, useState } from "react";
import { RefreshCw, PackageOpen, Send, Laptop } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, formatBytes, formatTime } from "../../lib/api";
import { useConfirm } from "../../lib/confirm";
import { useApi, useAction } from "../../lib/use-api";
import { useStore } from "../../lib/store";
import type { AgentFleetClient, AgentPushMode, AgentRelease, AgentTarget } from "../../lib/types";
import { Badge, Button, Card, CardHeader, CopyBox, Empty, Field, Notice, PageHeader, ToggleRow, buttonCls, inputCls } from "../../components/ui";
import { LoadState } from "../../components/api-ui";
import { useAuth } from "../../lib/auth";
import { PackageSigningCard } from "./registry";
import { MarketBindingCard } from "../../components/market-binding-card";
import { Offline } from "./upstream";

function ReleaseTable({ target, title, rows, busy, emptyKey, act }: { target: AgentTarget; title: string; rows: AgentRelease[]; busy: number; emptyKey: "distributionAdmin.empty" | "distributionAdmin.emptyPush"; act: (id: number, action: "mirror" | "recommend" | "delete") => void }) {
  const { t } = useTranslation();
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-neutral-100 px-5 py-3 text-[15px] leading-6 font-semibold text-neutral-900">{title}</div>
      <div className="overflow-x-auto">
        <table className="tbl max-sm:min-w-[34rem]">
          <thead>
            <tr>
              <th className="px-5 py-2">{t("distributionAdmin.colRelease")}</th>
              <th className="px-5 py-2">{t("distributionAdmin.colDate")}</th>
              <th className="px-5 py-2">{t("distributionAdmin.colSize")}</th>
              <th className="px-5 py-2">{t("distributionAdmin.colState")}</th>
              <th className="px-5 py-2">{t("distributionAdmin.colActions")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {rows.filter((r) => r.target === target).map((r) => {
              const progress = r.size > 0 ? Math.min(100, ((r.downloaded ?? 0) / r.size) * 100) : 0;
              return (
                <tr key={r.id}>
                  <td className="px-5 py-3">
                    <div className="font-mono font-medium text-neutral-800">{r.version} · {r.kind}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {r.recommended && <Badge tone="brand">{t("download.recommended")}</Badge>}
                      {r.source === "import" && <Badge tone="slate">{t("distributionAdmin.sourceImport")}</Badge>}
                    </div>
                    {r.error && <div className="mt-1 max-w-md text-xs text-red-600">{r.error}</div>}
                  </td>
                  <td className="px-5 py-3 text-neutral-500">{formatTime(r.released_at)}</td>
                  <td className="px-5 py-3 text-neutral-500">{r.size > 0 ? formatBytes(r.size) : "—"}</td>
                  <td className="px-5 py-3">
                    <Badge tone={(r.state ?? "available") === "mirrored" ? "green" : (r.state ?? "available") === "failed" ? "red" : (r.state ?? "available") === "downloading" ? "amber" : "slate"}>
                      {t(`distributionAdmin.state.${(r.state ?? "available")}`)}
                    </Badge>
                    {(r.state ?? "available") === "downloading" && <div className="mt-1 text-xs text-neutral-500">{t("distributionAdmin.progress", { downloaded: formatBytes(r.downloaded ?? 0), pct: progress.toFixed(0) })}</div>}
                  </td>
                  <td className="px-5 py-3">
                    <div className="flex flex-wrap gap-2">
                      {r.source !== "import" && ((r.state ?? "available") === "available" || (r.state ?? "available") === "failed" || r.state === "removed") && (
                        <Button size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r.id, "mirror")}>{t("distributionAdmin.mirror")}</Button>
                      )}
                      {(r.state ?? "available") === "mirrored" && !r.recommended && (
                        <>
                          <Button size="sm" variant="secondary" disabled={busy === r.id} onClick={() => act(r.id, "recommend")}>{t("distributionAdmin.recommend")}</Button>
                          <Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => act(r.id, "delete")}>{t("common.delete")}</Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {!rows.some((r) => r.target === target) && (
              <tr><td colSpan={5}><div className="tbl-empty"><Empty compact icon={PackageOpen}>{t(emptyKey)}</Empty></div></td></tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function FleetClientsTable({
  clients,
  summary,
  loading,
  error,
  onRefresh,
}: {
  clients: AgentFleetClient[];
  summary: { total: number; up_to_date: number; outdated: number; upstream?: number; unknown: number };
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-100 px-5 py-3.5">
        <div>
          <div className="flex items-center gap-2 text-[15px] leading-6 font-semibold text-neutral-900">
            <Laptop size={16} className="text-neutral-500" />
            <span>{t("distributionAdmin.fleetTitle")}</span>
          </div>
          <p className="mt-0.5 text-xs text-neutral-500">{t("distributionAdmin.fleetDesc")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="slate">{t("distributionAdmin.fleetSummaryTotal", { count: summary.total })}</Badge>
          <Badge tone="green">{t("distributionAdmin.fleetSummaryUpToDate", { count: summary.up_to_date })}</Badge>
          <Badge tone={summary.outdated > 0 ? "amber" : "slate"}>{t("distributionAdmin.fleetSummaryOutdated", { count: summary.outdated })}</Badge>
          {(summary.upstream ?? 0) > 0 && <Badge tone="slate">{t("distributionAdmin.fleetSummaryUpstream", { count: summary.upstream ?? 0 })}</Badge>}
          {summary.unknown > 0 && <Badge tone="slate">{t("distributionAdmin.fleetSummaryUnknown", { count: summary.unknown })}</Badge>}
          <Button size="sm" variant="secondary" disabled={loading} onClick={onRefresh}>
            <RefreshCw size={13} />{t("distributionAdmin.fleetRefresh")}
          </Button>
        </div>
      </div>
      <LoadState loading={loading && clients.length === 0} error={error} onRetry={onRefresh}>
        <div className="overflow-x-auto">
          <table className="tbl max-sm:min-w-[40rem]">
            <thead>
              <tr>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColUser")}</th>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColClient")}</th>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColVersion")}</th>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColRecommended")}</th>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColStatus")}</th>
                <th className="px-5 py-2">{t("distributionAdmin.fleetColLastSeen")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {clients.map((c, idx) => (
                <tr key={`${c.username}-${c.client_name}-${c.last_host}-${idx}`}>
                  <td className="px-5 py-3">
                    <div className="font-medium text-neutral-900">{c.username}</div>
                    {c.department && <div className="text-xs text-neutral-500">{c.department}</div>}
                  </td>
                  <td className="px-5 py-3 text-xs text-neutral-600">
                    <div>{c.client_name || "—"}</div>
                    {c.last_client && <div className="font-mono text-neutral-400">{c.last_client}</div>}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-neutral-800">
                    {c.version ? `${c.version}${c.target ? ` (${c.target})` : ""}` : (c.last_host || "—")}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-neutral-600">{c.recommended_version || "—"}</td>
                  <td className="px-5 py-3">
                    <Badge tone={c.status === "up_to_date" ? "green" : c.status === "outdated" ? "amber" : "slate"}>
                      {t(`distributionAdmin.fleetStatus.${c.status}`)}
                    </Badge>
                  </td>
                  <td className="px-5 py-3 text-xs text-neutral-500">{formatTime(c.last_used_at)}</td>
                </tr>
              ))}
              {clients.length === 0 && (
                <tr><td colSpan={6}><div className="tbl-empty"><Empty compact icon={Laptop}>{t("distributionAdmin.fleetEmpty")}</Empty></div></td></tr>
              )}
            </tbody>
          </table>
        </div>
      </LoadState>
    </Card>
  );
}

function MirrorSettings({ onChanged }: { onChanged: () => void }) {
  const { t } = useTranslation();
  const { settings, updateSettings, syncSettings, notify } = useStore();
  const confirm = useConfirm();
  const { data, loading, error, reload } = useApi(api.adminAgentReleasesMeta);
  const fleet = useApi(api.adminAgentReleaseClients);
  const [busy, setBusy] = useState(0);
  const [pushMode, setPushMode] = useState<AgentPushMode>(settings.distribution.pushMode ?? "notify");
  const [pushNote, setPushNote] = useState<string>(settings.distribution.pushNote ?? "");
  const [pushSaving, setPushSaving] = useState(false);
  const rows = data?.releases ?? [];
  const hasUpstreamFeed = Boolean(data?.upstream_feed);
  const downloading = rows.some((r) => (r.state ?? "available") === "downloading");

  useEffect(() => {
    setPushMode(settings.distribution.pushMode ?? "notify");
    setPushNote(settings.distribution.pushNote ?? "");
  }, [settings.distribution.pushMode, settings.distribution.pushNote]);

  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(reload, 2000);
    return () => clearInterval(timer);
  }, [downloading, reload]);

  const savePush = async () => {
    setPushSaving(true);
    try {
      const saved = await api.updateAgentReleasePush(pushMode, pushNote.trim());
      syncSettings((s) => ({
        ...s,
        distribution: { ...s.distribution, pushMode: saved.push_mode, pushNote: saved.push_note },
      }));
      notify(t("distributionAdmin.pushSaved"));
      onChanged();
      fleet.reload();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setPushSaving(false);
    }
  };

  const run = async (id: number, action: "mirror" | "recommend" | "delete") => {
    if (action === "delete") {
      const target = rows.find((r) => r.id === id);
      const desc = t("distributionAdmin.deleteConfirm", { version: target?.version ?? String(id), kind: target?.kind ?? "" });
      if (!(await confirm({ kind: "delete", description: desc }))) return;
    }
    setBusy(id);
    try {
      if (action === "mirror") await api.mirrorAgentRelease(id);
      if (action === "recommend") await api.recommendAgentRelease(id);
      if (action === "delete") await api.deleteAgentRelease(id);
      notify(t(`distributionAdmin.done.${action}`));
      await reload();
      onChanged();
      if (action === "recommend") fleet.reload();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(0);
    }
  };

  const fleetSummary = fleet.data?.summary ?? { total: 0, up_to_date: 0, outdated: 0, upstream: 0, unknown: 0 };
  const serverBase = (settings.baseUrl || (typeof window !== "undefined" ? window.location.origin : "https://neigong.example.com")).replace(/\/+$/, "");
  const emptyKey = hasUpstreamFeed ? "distributionAdmin.empty" : "distributionAdmin.emptyPush";

  return (
    <div>
      {hasUpstreamFeed && (
        <div className="mb-4"><Button variant="secondary" disabled={busy !== 0} onClick={async () => {
          setBusy(-1);
          try { await api.checkAgentReleases(); notify(t("distributionAdmin.checkStarted")); reload(); }
          catch (error) { notify(error instanceof Error ? error.message : String(error)); }
          finally { setBusy(0); }
        }}><RefreshCw size={14} />{t("distributionAdmin.checkOfficial")}</Button></div>
      )}
      <Card className="mb-4 p-5"><ToggleRow label={t("settingsAdmin.offerDownload")} desc={t("settingsAdmin.offerDownloadDesc")} checked={settings.distribution.enabled}
        onChange={enabled => updateSettings(s => ({...s, distribution:{...s.distribution, enabled}}))} /></Card>
      {!hasUpstreamFeed && (
        <Card className="mb-4 space-y-2.5 p-5">
          <div className="text-[15px] leading-6 font-semibold text-neutral-900">{t("distributionAdmin.pushUploadTitle")}</div>
          <p className="text-xs text-neutral-500">{t("distributionAdmin.pushUploadDesc")}</p>
          <CopyBox text={`dsh-neigong agent push --server ${serverBase} ./dsh-neigong-<version>-mac-arm64.zip --recommend`} />
        </Card>
      )}
      <Card className="mb-4 space-y-4 p-5">
        <div>
          <div className="flex items-center gap-2 text-[15px] leading-6 font-semibold text-neutral-900">
            <Send size={15} className="text-neutral-500" />
            <span>{t("distributionAdmin.pushTitle")}</span>
          </div>
          <p className="mt-1 text-xs text-neutral-500">{t("distributionAdmin.pushDesc")}</p>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="text-sm">
            <span className="mb-1 block font-medium text-neutral-800">{t("distributionAdmin.pushModeLabel")}</span>
            <select
              aria-label={t("distributionAdmin.pushModeLabel")}
              className={inputCls}
              value={pushMode}
              onChange={(e) => setPushMode(e.target.value as AgentPushMode)}
            >
              <option value="off">{t("distributionAdmin.pushMode.off")}</option>
              <option value="notify">{t("distributionAdmin.pushMode.notify")}</option>
              <option value="auto_download">{t("distributionAdmin.pushMode.auto_download")}</option>
            </select>
          </label>
          <label className="text-sm">
            <span className="mb-1 block font-medium text-neutral-800">{t("distributionAdmin.pushNoteLabel")}</span>
            <input
              aria-label={t("distributionAdmin.pushNoteLabel")}
              type="text"
              maxLength={200}
              className={inputCls}
              placeholder={t("distributionAdmin.pushNotePlaceholder")}
              value={pushNote}
              onChange={(e) => setPushNote(e.target.value)}
            />
          </label>
        </div>
        <div>
          <Button variant="primary" size="sm" disabled={pushSaving} onClick={() => void savePush()}>
            {t("distributionAdmin.pushSave")}
          </Button>
        </div>
      </Card>
      <Card className={`mb-6 grid gap-5 p-5 ${hasUpstreamFeed ? "md:grid-cols-3" : "md:grid-cols-1"}`}>
        {hasUpstreamFeed && (
          <label className="text-sm">
            <span className="mb-1 block font-medium text-neutral-800">{t("distributionAdmin.autoSync")}</span>
            <select
              aria-label={t("distributionAdmin.autoSync")}
              className={inputCls}
              value={settings.distribution.autoSync}
              onChange={(e) => updateSettings((s) => ({ ...s, distribution: { ...s.distribution, autoSync: e.target.value as typeof s.distribution.autoSync } }))}
            >
              <option value="off">{t("distributionAdmin.sync.off")}</option>
              <option value="notify">{t("distributionAdmin.sync.notify")}</option>
              <option value="mirror">{t("distributionAdmin.sync.mirror")}</option>
            </select>
          </label>
        )}
        <label className="text-sm">
          <span className="mb-1 block font-medium text-neutral-800">{t("distributionAdmin.keepVersions")}</span>
          <input
            aria-label={t("distributionAdmin.keepVersions")}
            type="number"
            min={1}
            max={10}
            className={inputCls}
            value={settings.distribution.keepVersions}
            onChange={(e) => updateSettings((s) => ({ ...s, distribution: { ...s.distribution, keepVersions: Number(e.target.value) } }))}
          />
        </label>
        {hasUpstreamFeed && (
          <ToggleRow
            label={t("distributionAdmin.offerDmg")}
            desc={t("distributionAdmin.offerDmgDesc")}
            checked={settings.distribution.offerDmg}
            onChange={(v) => updateSettings((s) => ({ ...s, distribution: { ...s.distribution, offerDmg: v } }))}
          />
        )}
      </Card>
      <LoadState loading={loading && !data} error={error} onRetry={reload}>
        <div className="space-y-6">
          <ReleaseTable target="mac-arm64" title={t("distributionAdmin.arm64")} rows={rows} busy={busy} emptyKey={emptyKey} act={run} />
          <ReleaseTable target="mac-x64" title={t("distributionAdmin.x64")} rows={rows} busy={busy} emptyKey={emptyKey} act={run} />
          <ReleaseTable target="win-x64" title={t("distributionAdmin.windows")} rows={rows} busy={busy} emptyKey={emptyKey} act={run} />
          <FleetClientsTable
            clients={fleet.data?.clients ?? []}
            summary={fleetSummary}
            loading={fleet.loading}
            error={fleet.error}
            onRefresh={fleet.reload}
          />
        </div>
      </LoadState>
    </div>
  );
}
function ExactPackage() {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [jobId, setJobId] = useState(0);
  const [error, setError] = useState("");
  const action = useAction();
  const jobs = useApi(() => (jobId > 0 ? api.jobs() : Promise.resolve([])));
  const status = jobs.data?.find((j) => j.id === jobId);
  useEffect(() => {
    if (!jobId) return;
    jobs.reload();
  }, [jobId, jobs.reload]);
  useEffect(() => {
    if (!jobId || (status && status.status !== "running")) return;
    const timer = setInterval(jobs.reload, 2000);
    return () => clearInterval(timer);
  }, [jobId, status?.status, jobs.reload]);
  return <Card className="mb-4 p-5"><form className="space-y-3" onSubmit={async e=>{
    e.preventDefault();
    const result=await action.run(()=>api.syncUpstream([name.trim()],false,version.trim()));
    setError(result.ok ? "" : result.error);
    if(result.ok) {setJobId(result.value.id);jobs.reload();}
  }}>
    <Field label={t("organization.packageName")}><input required value={name} onChange={e=>setName(e.target.value)} className={inputCls} placeholder="@company/app" /></Field>
    <Field label={t("organization.packageVersion")}><input required value={version} onChange={e=>setVersion(e.target.value)} className={inputCls} placeholder="1.2.3" /></Field>
    <Button type="submit" disabled={action.busy || !name.trim() || !version.trim()}>{t("organization.preloadVersion")}</Button>
    {error && <Notice tone="danger">{error}</Notice>}
    {jobId > 0 && <p role="status" className="text-sm">#{jobId} · {status ? t(`registry.jobs.status.${status.status}`) : t("common.loading")}</p>}
    {status?.log && <details><summary>{t("organization.jobLog")}</summary><pre className="max-h-60 overflow-auto whitespace-pre-wrap text-xs">{status.log}</pre></details>}
  </form></Card>;
}

export default function AdminDistribution() {
  const {t} = useTranslation();
  const {can}=useAuth();
  const releases=useApi(api.entReleases);
  const rows=(releases.data?.releases ?? []).filter(r=>r.recommended);
  return <div className="space-y-4">
    <PageHeader title={t("pages.admin-distribution")} desc={t("pageDesc.admin-distribution")} />
    <Card><CardHeader title={t("organization.recommendedBuilds")} />
      <LoadState loading={releases.loading} error={releases.error} onRetry={releases.reload}>
        {releases.data?.push_mode !== "off" && releases.data?.push_note && (
          <div className="border-t px-4 pt-4">
            <Notice tone="info">{releases.data.push_note}</Notice>
          </div>
        )}
        {!rows.length && <Empty>{t("organization.noRecommended")}</Empty>}
        {rows.map(row=><div key={row.id} className="space-y-2 border-t p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{row.target} · {row.version} · {row.kind}</span>
            <a className={buttonCls("secondary")} href={row.download_url}>{t("download.download")}</a>
          </div><CopyBox text={row.download_url} />
        </div>)}
      </LoadState>
    </Card>
    {can("distribution.manage") && <AdminSection id="release-mirrors" title={t("organization.releaseMaintenance")} defaultOpen><MirrorSettings onChanged={releases.reload}/></AdminSection>}
    {(can("upstream.manage") || can("settings.manage") || can("registry.manage")) && (
      <AdminSection id="market-binding" title={t("organization.marketBinding.sectionTitle")} desc={t("organization.marketBinding.sectionDesc")} defaultOpen>
        <MarketBindingCard />
      </AdminSection>
    )}
    {can("upstream.manage") && <AdminSection id="package-maintenance" title={t("organization.packageMaintenance")}><ExactPackage/><Offline/></AdminSection>}
    {can("registry.manage") && <AdminSection id="package-signing" title={t("registryAdmin.signing")}><PackageSigningCard editable /></AdminSection>}
  </div>;
}
