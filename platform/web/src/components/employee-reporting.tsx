import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { teamwork, type Project } from "../lib/teamwork";
import { useAuth } from "../lib/auth";
import { useApi, useAction } from "../lib/use-api";
import { useStore } from "../lib/store";
import { CheckList } from "./department-fields";
import { employeeName } from "./project-groups";
import { ErrorNote, LoadState } from "./api-ui";
import { Button, Field, inputCls } from "./ui";

function membershipStatus(project: Project, userID: number) {
  if (project.archived) return "organization.team.archived" as const;
  const member = project.members.find((m) => m.user_id === userID);
  const now = Date.now();
  if (
    [project.ends_at, member?.ends_at].some(
      (date) => date && Date.parse(date) <= now
    )
  )
    return "organization.team.expired" as const;
  if (
    [project.starts_at, member?.starts_at].some(
      (date) => date && Date.parse(date) > now
    )
  )
    return "organization.team.scheduled" as const;
  return null;
}

export function EmployeeReporting({ id }: { id: number }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { notify } = useStore();
  const data = useApi(async () => {
    const [teams, users] = await Promise.all([teamwork.list(), api.users()]);
    const lines = (teams.reporting_lines ?? []).filter(
      (line) => line.user_id === id
    );
    return {
      direct: lines.find((line) => line.kind === "direct")?.manager_id ?? null,
      dotted: lines
        .filter((line) => line.kind === "dotted")
        .map((line) => line.manager_id),
      projects: (teams.projects ?? []).filter((p) =>
        p.members?.some((m) => m.user_id === id)
      ),
      candidates: users
        .filter(
          (u) =>
            u.id !== id &&
            u.account_type !== "bot" &&
            (!u.disabled || lines.some((line) => line.manager_id === u.id))
        )
        .map((u) => ({ id: u.id, name: employeeName(u) })),
    };
  });
  const [draft, setDraft] = useState<{
    direct: number | null;
    dotted: number[];
  } | null>(null);
  const { run, busy } = useAction();
  const [error, setError] = useState("");
  const links = draft ?? data.data;
  return (
    <LoadState loading={data.loading} error={data.error} onRetry={data.reload}>
      {links && data.data && (
        <div className="space-y-4">
          <div className="text-sm">
            <b>{t("organization.team.memberOf")}</b>
            <p>
              {data.data.projects
                .map((p) => {
                  const state = membershipStatus(p, id);
                  return state ? p.name + " (" + t(state) + ")" : p.name;
                })
                .join(" · ") || t("organization.team.none")}
            </p>
          </div>
          <fieldset
            disabled={!can("users.manage") || busy}
            className="space-y-3"
          >
            <Field label={t("organization.team.direct")}>
              <select
                className={inputCls}
                value={links.direct ?? ""}
                onChange={(e) => {
                  const direct = Number(e.target.value) || null;
                  setDraft({
                    direct,
                    dotted: links.dotted.filter((v) => v !== direct),
                  });
                }}
              >
                <option value="">{t("organization.team.none")}</option>
                {data.data.candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </Field>
            <CheckList
              label={t("organization.team.dotted")}
              choices={data.data.candidates.filter(
                (u) => u.id !== links.direct
              )}
              value={links.dotted}
              onChange={(dotted) => setDraft({ direct: links.direct, dotted })}
            />
            <ErrorNote>{error}</ErrorNote>
            {draft && (
              <Button
                size="sm"
                disabled={busy}
                onClick={async () => {
                  const result = await run(() =>
                    teamwork.reporting(id, draft.direct, draft.dotted)
                  );
                  if (!result.ok) return setError(result.error);
                  setError("");
                  setDraft(null);
                  data.reload();
                  notify(t("organization.saved"));
                }}
              >
                {t("common.save")}
              </Button>
            )}
          </fieldset>
        </div>
      )}
    </LoadState>
  );
}
