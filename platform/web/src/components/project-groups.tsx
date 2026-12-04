import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, formatTime, type User } from "../lib/api";
import { org } from "../lib/organization";
import {
  teamwork,
  type Project,
  type ProjectMember,
  type Term,
} from "../lib/teamwork";
import { useAuth } from "../lib/auth";
import { useApi, useAction } from "../lib/use-api";
import { useStore } from "../lib/store";
import { ErrorNote, LoadState } from "./api-ui";
import { CheckList } from "./department-fields";
import { localDate } from "./employee-appointments";
import { Badge, Button, Field, inputCls } from "./ui";

export type TermState = "archived" | "scheduled" | "expired" | "active";

export function termStatus(term: Term, archived = false): TermState {
  if (archived) return "archived";
  const now = Date.now();
  if (term.starts_at && new Date(term.starts_at).getTime() > now) return "scheduled";
  if (term.ends_at && new Date(term.ends_at).getTime() <= now) return "expired";
  return "active";
}

export function TermStatusBadge({ status }: { status: TermState }) {
  const { t } = useTranslation();
  if (status === "active") return <Badge tone="green">{t("organization.team.active")}</Badge>;
  if (status === "scheduled") return <Badge tone="amber">{t("organization.team.scheduled")}</Badge>;
  if (status === "expired") return <Badge tone="slate">{t("organization.team.expired")}</Badge>;
  return <Badge tone="slate">{t("organization.team.archived")}</Badge>;
}

export function employeeName(u: Pick<User, "username" | "display_name">) {
  return u.display_name ? u.display_name + " (" + u.username + ")" : u.username;
}

export function TermFields({
  term,
  onChange,
  requireEnd = false,
}: {
  term: Term;
  onChange: (term: Term) => void;
  requireEnd?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(["starts_at", "ends_at"] as const).map((key) => (
        <Field
          key={key}
          label={t(
            key === "starts_at" ? "organization.starts" : "organization.ends"
          )}
        >
          <input
            className={inputCls}
            type="datetime-local"
            required={key === "ends_at" && requireEnd}
            min={key === "ends_at" ? localDate(term.starts_at) : undefined}
            value={localDate(term[key])}
            onChange={(e) =>
              onChange({
                [key]: e.target.value
                  ? new Date(e.target.value).toISOString()
                  : null,
              })
            }
          />
        </Field>
      ))}
    </div>
  );
}

const blankProject = (): Project => ({
  id: 0,
  name: "",
  lead_user_id: null,
  archived: false,
  members: [],
});

export function ProjectGroups() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { notify } = useStore();
  const editable = can("roles.manage");
  const load = useApi(async () => {
    const [data, users, directory] = await Promise.all([
      teamwork.list(),
      api.users(),
      org.directory(),
    ]);
    return {
      projects: data.projects ?? [],
      users: users.filter((u) => u.account_type !== "bot"),
      roles: directory.roles,
    };
  });
  const [draft, setDraft] = useState<Project | null>(null);
  const [onlyActive, setOnlyActive] = useState(false);
  const [error, setError] = useState("");
  const { run, busy } = useAction();
  const users = load.data?.users ?? [];
  const names = new Map(users.map((u) => [u.id, employeeName(u)]));
  const projects = (load.data?.projects ?? []).filter((p) => !onlyActive || termStatus(p, p.archived) === "active");
  function open(project: Project) {
    setDraft({ ...project, members: project.members ?? [] });
    setError("");
  }
  function member(index: number, patch: Partial<ProjectMember>) {
    if (draft)
      setDraft({
        ...draft,
        members: draft.members.map((m, n) =>
          index === n ? { ...m, ...patch } : m
        ),
      });
  }
  const candidates = users.filter(
    (u) => !u.disabled && !draft?.members.some((m) => m.user_id === u.id)
  );
  return (
    <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
      {draft ? (
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const result = await run(() => teamwork.saveProject(draft));
            if (!result.ok) return setError(result.error);
            setDraft(null);
            load.reload();
            notify(t("organization.saved"));
          }}
        >
          <fieldset disabled={!editable || busy} className="min-w-0 space-y-3">
            <Field label={t("organization.team.name")}>
              <input
                className={inputCls}
                required
                maxLength={128}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field label={t("organization.team.lead")}>
              <select
                className={inputCls}
                value={draft.lead_user_id ?? ""}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    lead_user_id: Number(e.target.value) || null,
                  })
                }
              >
                <option value="">{t("organization.team.none")}</option>
                {users
                  .filter((u) => !u.disabled || u.id === draft.lead_user_id)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {employeeName(u)}
                    </option>
                  ))}
              </select>
            </Field>
            <TermFields
              term={draft}
              onChange={(term) => setDraft({ ...draft, ...term })}
            />
            <h3 className="font-medium">{t("organization.team.members")}</h3>
            {draft.members.map((m, index) => (
              <fieldset
                key={m.user_id}
                className="space-y-3 rounded-md border border-border p-3"
              >
                <legend className="px-1 text-sm font-medium">
                  {names.get(m.user_id) ?? "#" + m.user_id}
                </legend>
                <TermFields term={m} onChange={(term) => member(index, term)} />
                <CheckList
                  label={t("organization.roles")}
                  choices={load.data?.roles ?? []}
                  value={m.role_ids ?? []}
                  onChange={(role_ids) => member(index, { role_ids })}
                />
                {editable && (
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        members: draft.members.filter(
                          (row) => row.user_id !== m.user_id
                        ),
                      })
                    }
                  >
                    {t("organization.remove")}
                  </Button>
                )}
              </fieldset>
            ))}
            {editable && (
              <Field label={t("organization.team.addMember")}>
                <select
                  className={inputCls}
                  value=""
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      members: [
                        ...draft.members,
                        { user_id: Number(e.target.value), role_ids: [] },
                      ],
                    })
                  }
                >
                  <option value="" disabled>
                    {t("organization.team.select")}
                  </option>
                  {candidates.map((u) => (
                    <option key={u.id} value={u.id}>
                      {employeeName(u)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {!!draft.id && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.archived}
                  onChange={(e) =>
                    setDraft({ ...draft, archived: e.target.checked })
                  }
                />
                {t("organization.team.archive")}
              </label>
            )}
          </fieldset>
          <ErrorNote>{error}</ErrorNote>
          <div className="flex gap-2">
            {editable && (
              <Button type="submit" disabled={busy || !draft.name.trim()}>
                {t("common.save")}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              {t("common.close")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {editable ? (
              <Button size="sm" onClick={() => open(blankProject())}>
                {t("organization.team.create")}
              </Button>
            ) : (
              <span />
            )}
            {!!load.data?.projects.length && (
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={onlyActive}
                  onChange={(e) => setOnlyActive(e.target.checked)}
                />
                {t("organization.team.onlyActive")}
              </label>
            )}
          </div>
          {!projects.length && (
            <p className="text-sm text-muted-foreground">
              {t("organization.team.noProjects")}
            </p>
          )}
          <ul className="divide-y divide-border">
            {projects.map((p) => {
              const status = termStatus(p, p.archived);
              return (
                <li
                  key={p.id}
                  className="flex flex-wrap items-center gap-3 py-2.5 text-sm"
                >
                  <button
                    className="font-medium text-foreground hover:underline"
                    onClick={() => open(p)}
                  >
                    {p.name}
                  </button>
                  <TermStatusBadge status={status} />
                  <span className="text-muted-foreground">
                    {t("organization.team.memberCount", {
                      count: p.members?.length ?? 0,
                    })}
                  </span>
                  {p.ends_at && (
                    <time className="text-xs text-muted-foreground tabular-nums">
                      {formatTime(p.ends_at)}
                    </time>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </LoadState>
  );
}
