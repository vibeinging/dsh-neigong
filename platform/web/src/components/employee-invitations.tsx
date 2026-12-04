import { useState, type FormEvent } from "react";
import { api, formatTime, type Invite } from "../lib/api";
import { useStore } from "../lib/store";
import { useAction, useApi } from "../lib/use-api";
import { departmentOptions, org } from "../lib/organization";
import { ErrorNote, LoadState } from "./api-ui";
import { Badge, Button, Card, CardHeader, inputCls } from "./ui";
import { useTranslation } from "react-i18next";

/** 邀请码状态：作废 / 过期 / 用完 / 可用。 */
function inviteState(iv: Invite) {
  if (iv.revoked_at) return "revoked" as const;
  if (iv.expires_at && new Date(iv.expires_at) <= new Date()) return "expired" as const;
  if (iv.max_uses > 0 && iv.used_count >= iv.max_uses) return "usedUp" as const;
  return "active" as const;
}

const stateBadge: Record<ReturnType<typeof inviteState>, { tone: "green" | "brand" | "amber" | "slate" }> = {
  active: { tone: "green" },
  usedUp: { tone: "slate" },
  expired: { tone: "amber" },
  revoked: { tone: "slate" },
};

/** 邀请注册：生成邀请码（明文只显示一次）、复制邀请码与接入指引、作废。 */
export function EmployeeInvitations() {
  const { t } = useTranslation();
  const { notify, baseUrl } = useStore();
  const list = useApi(api.invites);
  const directory = useApi(org.directory);
  const departments = departmentOptions(directory.data?.departments ?? []);
  const paths = new Map(departments.map(d => [d.id, d.path]));
  const [note, setNote] = useState("");
  const [maxUses, setMaxUses] = useState("1");
  const [expiresHours, setExpiresHours] = useState("");
  const [departmentId, setDepartmentId] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // 最近一次生成的明文码：关闭提示或刷新列表后不再显示
  const [fresh, setFresh] = useState<{ code: string; id: number } | null>(null);
  const { busy, run } = useAction();

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const uses = Math.max(1, Math.round(Number(maxUses) || 1));
    const hours = expiresHours.trim() === "" ? undefined : Math.round(Number(expiresHours));
    const r = await run(() =>
      api.createInvite({
        note: note.trim(),
        max_uses: uses,
        ...(hours && hours > 0 ? { expires_hours: hours } : {}),
        ...(departmentId ? { preset_department_id: departmentId } : {}),
      }),
    );
    if (r.ok) {
      setFresh({ code: r.value.code, id: r.value.invite.id });
      setNote("");
      setMaxUses("1");
      setExpiresHours("");
      setDepartmentId(0);
      await list.reload();
    } else {
      setError(r.error);
    }
  };

  const revoke = async (iv: Invite) => {
    const r = await run(() => api.revokeInvite(iv.id));
    if (r.ok) {
      notify(t("invites.revoked"));
      await list.reload();
    }
  };

  const copyText = async (text: string, toastText: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(toastText);
    } catch {
      notify(text);
    }
  };

  const guideFor = (code: string) => t("invites.guideText", { url: baseUrl, code });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title={t("invites.create")} />
        <p className="px-4 pt-3 text-xs leading-relaxed text-muted-foreground">{t("invites.clientHint")}</p>
        <form onSubmit={create} className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block sm:col-span-2">
            <span className="mb-1.5 block text-[13px] font-medium text-foreground">{t("invites.note")}</span>
            <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[13px] font-medium text-foreground">{t("invites.maxUses")}</span>
            <input className={inputCls} type="number" min={1} value={maxUses} onChange={(e) => setMaxUses(e.target.value)} />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[13px] font-medium text-foreground">{t("invites.expiresHours")}</span>
            <input className={inputCls} type="number" min={1} value={expiresHours} onChange={(e) => setExpiresHours(e.target.value)} />
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1.5 block text-[13px] font-medium text-foreground">{t("invites.presetDepartment")}</span>
            <select className={inputCls} value={departmentId} onChange={e => setDepartmentId(Number(e.target.value))} disabled={directory.loading || !!directory.error}>
              <option value={0}>{t("invites.noPreset")}</option>
              {departments.map(d => <option key={d.id} value={d.id}>{d.path}</option>)}
            </select>
          </label>
          <div className="flex items-end sm:col-span-2">
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? t("invites.creating") : t("invites.create")}
            </Button>
          </div>
        </form>
        {directory.error && <LoadState loading={false} error={directory.error} onRetry={directory.reload}>{null}</LoadState>}
        {fresh && (
          <div className="space-y-2.5 border-t border-border bg-secondary/40 px-4 py-3.5">
            <p className="text-[13px] font-medium text-foreground">{t("invites.created")}</p>
            <div className="grid gap-2 text-xs sm:grid-cols-2">
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <div className="text-[11px] text-muted-foreground">{t("invites.serverUrl")}</div>
                <code className="mt-0.5 block break-all font-mono text-[13px] text-foreground">{baseUrl}</code>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2">
                <div className="text-[11px] text-muted-foreground">{t("invites.code")}</div>
                <code className="mt-0.5 block break-all font-mono text-[13px] font-semibold tracking-wide text-foreground">{fresh.code}</code>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="primary" onClick={() => void copyText(guideFor(fresh.code), t("invites.guideCopied"))}>
                {t("invites.copyGuide")}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void copyText(fresh.code, t("invites.copied"))}>
                {t("invites.copyCode")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>
                ×
              </Button>
            </div>
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
      </Card>

      <LoadState loading={list.loading} error={list.error} onRetry={list.reload}>
        {(() => {
          const rows = list.data ?? [];
          if (rows.length === 0) return <p className="text-sm text-neutral-500">{t("invites.empty")}</p>;
          return (
            <Card className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-[13px] text-neutral-500">
                    <th className="px-4 py-2.5 font-medium">{t("invites.note")}</th>
                    <th className="px-4 py-2.5 font-medium">{t("invites.uses")}</th>
                    <th className="px-4 py-2.5 font-medium">{t("invites.expires")}</th>
                    <th className="px-4 py-2.5 font-medium">{t("invites.status")}</th>
                    <th className="px-4 py-2.5 font-medium">{t("invites.lastUsed")}</th>
                    <th className="px-4 py-2.5 font-medium">{t("invites.preset")}</th>
                    <th className="px-4 py-2.5" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((iv) => {
                    const state = inviteState(iv);
                    return (
                      <tr key={iv.id} className="border-b last:border-0">
                        <td className="px-4 py-2.5">{iv.note || "—"}</td>
                        <td className="px-4 py-2.5 tabular-nums">
                          {iv.used_count} / {iv.max_uses || "∞"}
                        </td>
                        <td className="px-4 py-2.5">
                          {iv.expires_at ? (
                            <>
                              {formatTime(iv.expires_at)}
                              {state === "expired" && <span className="ml-1 text-neutral-400">({t("invites.expired")})</span>}
                            </>
                          ) : (
                            t("invites.never")
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={stateBadge[state].tone}>{t(`invites.${state}`)}</Badge>
                        </td>
                        <td className="px-4 py-2.5">{iv.last_used_at ? formatTime(iv.last_used_at) : "—"}</td>
                        <td className="px-4 py-2.5 text-neutral-500">
                          {iv.preset_department_id ? paths.get(iv.preset_department_id) ?? (iv.preset_department || `#${iv.preset_department_id}`) : iv.preset_department || "—"}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {state === "active" && (
                            <Button size="sm" variant="secondary" disabled={busy} onClick={() => revoke(iv)}>
                              {t("invites.revoke")}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Card>
          );
        })()}
      </LoadState>
    </div>
  );
}
