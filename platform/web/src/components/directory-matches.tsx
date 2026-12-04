import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { request } from "../lib/api";
import { departmentOptions, type Department } from "../lib/organization";
import { useApi, useAction } from "../lib/use-api";
import { Button, Field, inputCls } from "./ui";
import { ErrorNote, LoadState } from "./api-ui";

type Match = { source: string; external_id: string; parent_external_id: string; name: string; problem: string; can_match: boolean };
export function DirectoryMatches() {
  const { t } = useTranslation();
  const view = useApi(() =>
    request<{ items: Match[]; departments: Department[] }>("GET", "/api/admin/auth/directory/matches")
  );
  const action = useAction();
  const [target, setTarget] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  useEffect(() => {
    window.addEventListener("directory-sync", view.reload);
    return () => window.removeEventListener("directory-sync", view.reload);
  }, [view.reload]);
  const choices = departmentOptions(view.data?.departments ?? []);
  return (
    <div className="space-y-3">
      <Button variant="secondary" size="sm" disabled={view.loading} onClick={view.reload}>
        {t("quotas.refresh")}
      </Button>
      <LoadState loading={view.loading} error={view.error} onRetry={view.reload}>
        {!view.data?.items.length && <p className="text-sm text-neutral-600">{t("organization.noMatches")}</p>}
        {view.data?.items.map((row) => {
          const key = JSON.stringify([row.source, row.external_id]);
          return (
            <div className="space-y-2 border-t py-3" key={key}>
              <div className="text-sm font-medium">{row.name}</div>
              <p className="break-all text-sm">
                {row.source} · {row.external_id}
              </p>
              <p className="text-sm">{row.problem}</p>
              {row.can_match && <div className="flex flex-wrap items-end gap-2">
                <Field label={t("organization.targetDept")}>
                  <select
                    className={inputCls}
                    value={target[key] ?? 0}
                    onChange={(e) => setTarget({ ...target, [key]: Number(e.target.value) })}
                  >
                    <option value={0}>{t("organization.choose")}</option>
                    {choices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.path}
                      </option>
                    ))}
                  </select>
                </Field>
                <Button
                  disabled={action.busy || !target[key]}
                  onClick={async () => {
                    setError("");
                    const r = await action.run(() =>
                      request("POST", "/api/admin/auth/directory/matches", {
                        source: row.source,
                        external_id: row.external_id,
                        department_id: target[key],
                      })
                    );
                    if (!r.ok) {
                      setError(r.error);
                      return;
                    }
                    view.reload();
                  }}
                >
                  {t("organization.confirmMatch")}
                </Button>
              </div>}
            </div>
          );
        })}
      </LoadState>
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}
