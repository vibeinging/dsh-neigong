import { useState } from "react";
import { useTranslation } from "react-i18next";
import { org, departmentOptions, type Appointment } from "../lib/organization";
import { useApi, useAction } from "../lib/use-api";
import { CheckList } from "./department-fields";
import { ErrorNote, LoadState } from "./api-ui";
import { Button, Card, Field, inputCls } from "./ui";

export function localDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function EmployeeAppointments({
  id,
  editable,
  canManageAuth = editable,
  onSaved,
}: {
  id: number;
  editable: boolean;
  canManageAuth?: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const data = useApi(async () => {
    const [directory, employee] = await Promise.all([org.directory(), org.appointments(id)]);
    return { directory, appointments: employee.appointments ?? [] };
  });
  const { busy, run } = useAction();
  const [draft, setDraft] = useState<Appointment[] | null>(null);
  const [error, setError] = useState("");
  const savedRows = data.data?.appointments ?? [];
  const rows = draft ?? savedRows;
  const depts = departmentOptions(data.data?.directory.departments ?? []);
  const next = depts.find((d) => !rows.some((a) => a.department_id === d.id));
  const patch = (index: number, changes: Partial<Appointment>) =>
    setDraft(rows.map((a, i) => (i === index ? { ...a, ...changes } : a)));
  const remove = (index: number) => {
    const rest = rows.filter((_, i) => index !== i);
    if (rest.length && !rest.some((a) => a.is_primary)) rest[0] = { ...rest[0], is_primary: true };
    setDraft(rest);
  };
  async function save() {
    const result = await run(() => org.assign(id, rows));
    if (!result.ok) return setError(result.error);
    setError("");
    setDraft(null);
    data.reload();
    onSaved();
  }
  return (
    <LoadState loading={data.loading} error={data.error} onRetry={data.reload}>
      <fieldset disabled={!editable || busy} className="min-w-0 space-y-3">
        {editable && !canManageAuth && (
          <p className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
            {t("organization.authReadOnlyHint")}
          </p>
        )}
        {!rows.length && <p className="text-sm text-muted-foreground">{t("organization.emptyAssignments")}</p>}
        {rows.map((a, i) => {
          const hasAuthBindings = a.can_review || (a.role_ids?.length ?? 0) > 0;
          const lockedDept = !canManageAuth && hasAuthBindings;
          const willResetOnSwitch = hasAuthBindings || !!a.is_lead;
          return (
            <Card key={a.department_id} className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <input
                    type="radio"
                    name="primary-assignment"
                    className="accent-primary"
                    checked={a.is_primary}
                    onChange={() => setDraft(rows.map((item, j) => ({ ...item, is_primary: i === j })))}
                  />
                  {t(a.is_primary ? "organization.primary" : "organization.secondary")}
                </label>
                {editable && !lockedDept && (
                  <Button size="sm" variant="ghost" onClick={() => remove(i)}>
                    {t("organization.remove")}
                  </Button>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  label={t("organization.department")}
                  hint={canManageAuth && willResetOnSwitch ? t("organization.switchDeptResetHint") : undefined}
                >
                  <select
                    className={inputCls}
                    disabled={lockedDept}
                    value={a.department_id}
                    onChange={(e) =>
                      patch(i, {
                        department_id: Number(e.target.value),
                        is_lead: false,
                        can_review: false,
                        role_ids: [],
                      })
                    }
                  >
                    {depts
                      .filter((d) => d.id === a.department_id || !rows.some((other) => other.department_id === d.id))
                      .map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.path}
                        </option>
                      ))}
                  </select>
                </Field>
                <Field label={t("organization.title")}>
                  <input className={inputCls} value={a.title} onChange={(e) => patch(i, { title: e.target.value })} />
                </Field>
                {(["starts_at", "ends_at"] as const).map((key) => (
                  <Field key={key} label={t(key === "starts_at" ? "organization.starts" : "organization.ends")}>
                    <input
                      className={inputCls}
                      type="datetime-local"
                      min={key === "ends_at" ? localDate(a.starts_at) : undefined}
                      value={localDate(a[key])}
                      onChange={(e) =>
                        patch(i, { [key]: e.target.value ? new Date(e.target.value).toISOString() : null })
                      }
                    />
                  </Field>
                ))}
              </div>
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={!!a.is_lead}
                  onChange={(e) => patch(i, { is_lead: e.target.checked })}
                />
                {t("organization.lead")}
              </label>
              <label className={`flex items-center gap-2 text-sm text-foreground ${!canManageAuth ? "opacity-60" : ""}`}>
                <input
                  type="checkbox"
                  className="accent-primary"
                  disabled={!canManageAuth}
                  checked={a.can_review}
                  onChange={(e) => patch(i, { can_review: e.target.checked })}
                />
                {t("organization.reviewRight")}
              </label>
              <CheckList
                label={t("organization.roles")}
                choices={data.data?.directory.roles ?? []}
                value={a.role_ids ?? []}
                disabled={!canManageAuth}
                onChange={(role_ids) => patch(i, { role_ids })}
              />
            </Card>
          );
        })}
        <ErrorNote>{error}</ErrorNote>
        {editable && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={!next}
              onClick={() =>
                next &&
                setDraft([
                  ...rows,
                  { department_id: next.id, is_primary: !rows.length, title: "", can_review: false, role_ids: [] },
                ])
              }
            >
              {t("organization.addAssignment")}
            </Button>
            <Button disabled={busy || !draft} onClick={save}>
              {t("common.save")}
            </Button>
          </div>
        )}
      </fieldset>
    </LoadState>
  );
}
