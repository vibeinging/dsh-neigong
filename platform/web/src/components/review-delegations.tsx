import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, formatTime } from "../lib/api";
import { departmentOptions, org } from "../lib/organization";
import { teamwork, type Term } from "../lib/teamwork";
import { useAuth } from "../lib/auth";
import { useApi, useAction } from "../lib/use-api";
import { useStore } from "../lib/store";
import { ErrorNote, LoadState } from "./api-ui";
import { employeeName, TermFields, termStatus, TermStatusBadge } from "./project-groups";
import { Button, Field, inputCls } from "./ui";

function AddDelegate({
  department,
  onSaved,
}: {
  department: number;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const roster = useApi(() => org.overview(department, false));
  const [source, setSource] = useState(0);
  const [delegate, setDelegate] = useState(0);
  const [term, setTerm] = useState<Term>({});
  const [error, setError] = useState("");
  const { run, busy } = useAction();
  const members = roster.data?.members ?? [];
  const reviewers = members.filter((m) =>
    m.appointments.some((a) => a.department_id === department && a.can_review && a.active !== false)
  );
  return (
    <LoadState
      loading={roster.loading}
      error={roster.error}
      onRetry={roster.reload}
    >
      {!reviewers.length ? (
        <p className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          {t("organization.team.noReviewersForDelegate")}
        </p>
      ) : members.length < 2 ? (
        <p className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          {t("organization.team.needTwoMembers")}
        </p>
      ) : (
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const result = await run(() =>
              teamwork.delegate({
                department_id: department,
                source_user_id: source,
                delegate_user_id: delegate,
                ...term,
              })
            );
            if (!result.ok) return setError(result.error);
            onSaved();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("organization.team.source")}>
              <select
                aria-label={t("organization.team.source")}
                required
                value={source || ""}
                className={inputCls}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  setSource(id);
                  if (delegate === id) setDelegate(0);
                }}
              >
                <option value="">{t("organization.team.select")}</option>
                {reviewers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {employeeName(m)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("organization.team.delegate")}>
              <select
                aria-label={t("organization.team.delegate")}
                required
                value={delegate || ""}
                className={inputCls}
                onChange={(e) => setDelegate(Number(e.target.value))}
              >
                <option value="">{t("organization.team.select")}</option>
                {members
                  .filter((m) => m.id !== source)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {employeeName(m)}
                    </option>
                  ))}
              </select>
            </Field>
          </div>
          <TermFields
            term={term}
            requireEnd
            onChange={(patch) => setTerm({ ...term, ...patch })}
          />
          <ErrorNote>{error}</ErrorNote>
          <Button
            size="sm"
            type="submit"
            disabled={busy || !source || !delegate || !term.ends_at}
          >
            {t("organization.team.grant")}
          </Button>
        </form>
      )}
    </LoadState>
  );
}

export function ReviewDelegations() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { notify } = useStore();
  const data = useApi(async () => {
    const [orgData, directory, users] = await Promise.all([
      teamwork.list(),
      org.directory(),
      api.users(),
    ]);
    return {
      items: orgData.review_delegations ?? [],
      departments: departmentOptions(directory.departments),
      names: new Map(users.map((u) => [u.id, employeeName(u)])),
    };
  });
  const [dept, setDept] = useState(0);
  const [onlyActive, setOnlyActive] = useState(false);
  const [error, setError] = useState("");
  const { run, busy } = useAction();
  const items = (data.data?.items ?? []).filter((row) => !onlyActive || termStatus(row) === "active");
  const saved = () => {
    setDept(0);
    setError("");
    data.reload();
    notify(t("organization.saved"));
  };
  return (
    <LoadState loading={data.loading} error={data.error} onRetry={data.reload}>
      <div className="space-y-4">
        {can("roles.manage") && (
          <Field label={t("organization.team.depts")}>
            <select
              aria-label={t("organization.team.depts")}
              className={inputCls}
              value={dept || ""}
              onChange={(e) => setDept(Number(e.target.value))}
            >
              <option value="">{t("organization.choose")}</option>
              {data.data?.departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.path}
                </option>
              ))}
            </select>
          </Field>
        )}
        {!!dept && <AddDelegate key={dept} department={dept} onSaved={saved} />}
        {!!data.data?.items.length && (
          <div className="flex justify-end">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input
                type="checkbox"
                className="accent-primary"
                checked={onlyActive}
                onChange={(e) => setOnlyActive(e.target.checked)}
              />
              {t("organization.team.onlyActive")}
            </label>
          </div>
        )}
        {!items.length && (
          <p className="text-sm text-muted-foreground">
            {t("organization.team.noDelegates")}
          </p>
        )}
        <ul className="divide-y divide-border">
          {items.map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-center gap-3 py-2.5 text-sm"
            >
              <b className="font-medium text-foreground">
                {data.data?.departments.find((d) => d.id === row.department_id)
                  ?.path ?? "#" + row.department_id}
              </b>
              <TermStatusBadge status={termStatus(row)} />
              <span className="text-foreground">
                {data.data?.names.get(row.source_user_id)} →{" "}
                {data.data?.names.get(row.delegate_user_id)}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {row.starts_at && formatTime(row.starts_at) + " – "}
                {row.ends_at && formatTime(row.ends_at)}
              </span>
              {can("roles.manage") && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={async () => {
                    const result = await run(() => teamwork.revoke(row.id));
                    if (!result.ok) return setError(result.error);
                    saved();
                  }}
                >
                  {t("organization.team.revoke")}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <ErrorNote>{error}</ErrorNote>
      </div>
    </LoadState>
  );
}
