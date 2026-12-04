import { useEffect, useState } from "react";
import { Link } from "react-router";
import { UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { org, type DepartmentOverview } from "../lib/organization";
import { useAction, useApi } from "../lib/use-api";
import { ErrorNote, LoadState } from "./api-ui";
import { CheckList } from "./department-fields";
import { EmployeeAppointments, localDate } from "./employee-appointments";
import { employeeName } from "./project-groups";
import { Badge, Button, Card, CardHeader, Empty, Field, inputCls } from "./ui";
import { Drawer } from "./drawer";

function AppointmentInactiveBadge({
  appointment: a,
}: {
  appointment: { active?: boolean; starts_at?: string | null; ends_at?: string | null };
}) {
  const { t } = useTranslation();
  if (a.active !== false) return null;
  const now = Date.now();
  if (a.starts_at && new Date(a.starts_at).getTime() > now) {
    return <Badge tone="amber">{t("organization.team.scheduled")}</Badge>;
  }
  if (a.ends_at && new Date(a.ends_at).getTime() <= now) {
    return <Badge tone="slate">{t("organization.team.expired")}</Badge>;
  }
  return <Badge tone="slate">{t("organization.change.inactive")}</Badge>;
}

function AddMemberDrawer({
  departmentId,
  departmentName,
  existingMemberIds,
  canEditAuth,
  onClose,
  onAdded,
}: {
  departmentId: number;
  departmentName: string;
  existingMemberIds: Set<number>;
  canEditAuth: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const load = useApi(async () => {
    const [users, directory] = await Promise.all([api.users(), org.directory()]);
    return {
      candidates: users.filter(
        (u) => u.account_type !== "bot" && !u.disabled && !existingMemberIds.has(u.id),
      ),
      roles: directory.roles ?? [],
    };
  });
  const { busy, run } = useAction();
  const [userId, setUserId] = useState(0);
  const [isPrimary, setIsPrimary] = useState(false);
  const [title, setTitle] = useState("");
  const [isLead, setIsLead] = useState(false);
  const [canReview, setCanReview] = useState(false);
  const [roleIds, setRoleIds] = useState<number[]>([]);
  const [startsAt, setStartsAt] = useState<string | null>(null);
  const [endsAt, setEndsAt] = useState<string | null>(null);
  const [error, setError] = useState("");

  const candidates = load.data?.candidates ?? [];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!userId || busy) return;
    setError("");
    const result = await run(async () => {
      const current = await org.appointments(userId);
      const others = (current.appointments ?? []).filter((a) => a.department_id !== departmentId);
      const primary = isPrimary || others.length === 0;
      const next = [
        ...others.map((a) => (primary ? { ...a, is_primary: false } : a)),
        {
          department_id: departmentId,
          is_primary: primary,
          is_lead: isLead,
          can_review: canEditAuth ? canReview : false,
          title: title.trim(),
          role_ids: canEditAuth ? roleIds : [],
          starts_at: startsAt,
          ends_at: endsAt,
        },
      ];
      await org.assign(userId, next);
    });
    if (!result.ok) return setError(result.error);
    onAdded();
  }

  return (
    <Drawer
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("organization.addMemberTitle", { name: departmentName })}
    >
      <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
        {!candidates.length ? (
          <Empty compact>{t("organization.addMemberNone")}</Empty>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <fieldset disabled={busy} className="space-y-3">
              {!canEditAuth && (
                <p className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  {t("organization.authReadOnlyHint")}
                </p>
              )}
              <Field label={t("organization.addMemberSelect")}>
                <select
                  required
                  className={inputCls}
                  value={userId || ""}
                  onChange={(e) => {
                    const id = Number(e.target.value);
                    setUserId(id);
                    const picked = candidates.find((u) => u.id === id);
                    setIsPrimary(!picked?.department);
                  }}
                >
                  <option value="">{t("organization.team.select")}</option>
                  {candidates.map((u) => (
                    <option key={u.id} value={u.id}>
                      {employeeName(u)}
                      {u.department ? ` · ${u.department}` : ""}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="flex flex-wrap gap-4 pt-1">
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="radio"
                    name="add-member-primary"
                    className="accent-primary"
                    checked={isPrimary}
                    onChange={() => setIsPrimary(true)}
                  />
                  {t("organization.primary")}
                </label>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="radio"
                    name="add-member-primary"
                    className="accent-primary"
                    checked={!isPrimary}
                    onChange={() => setIsPrimary(false)}
                  />
                  {t("organization.secondary")}
                </label>
              </div>
              <Field label={t("organization.title")}>
                <input
                  className={inputCls}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t("organization.starts")}>
                  <input
                    className={inputCls}
                    type="datetime-local"
                    value={localDate(startsAt)}
                    onChange={(e) =>
                      setStartsAt(e.target.value ? new Date(e.target.value).toISOString() : null)
                    }
                  />
                </Field>
                <Field label={t("organization.ends")}>
                  <input
                    className={inputCls}
                    type="datetime-local"
                    min={localDate(startsAt)}
                    value={localDate(endsAt)}
                    onChange={(e) =>
                      setEndsAt(e.target.value ? new Date(e.target.value).toISOString() : null)
                    }
                  />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={isLead}
                  onChange={(e) => setIsLead(e.target.checked)}
                />
                {t("organization.lead")}
              </label>
              {canEditAuth && (
                <>
                  <label className="flex items-center gap-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={canReview}
                      onChange={(e) => setCanReview(e.target.checked)}
                    />
                    {t("organization.reviewRight")}
                  </label>
                  <CheckList
                    label={t("organization.roles")}
                    choices={load.data?.roles ?? []}
                    value={roleIds}
                    onChange={setRoleIds}
                  />
                </>
              )}
            </fieldset>
            <ErrorNote>{error}</ErrorNote>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || !userId}>
                {t("common.save")}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        )}
      </LoadState>
    </Drawer>
  );
}

export function DepartmentContents({
  id,
  departmentName,
  include,
  includeInactive,
  paths,
  canEditMembership,
  canEditAuth,
  onChanged,
  onSummary,
}: {
  id: number;
  departmentName: string;
  include: boolean;
  includeInactive: boolean;
  paths: Map<number, string>;
  canEditMembership: boolean;
  canEditAuth: boolean;
  onChanged: () => void;
  onSummary?: (info: { id: number; ownedApps: number; directMembers: number; inactiveCount: number }) => void;
}) {
  const { t } = useTranslation();
  const view = useApi(() => org.overview(id, include, includeInactive));
  const [employee, setEmployee] = useState<DepartmentOverview["members"][number] | null>(null);
  const [adding, setAdding] = useState(false);
  const data = view.data;

  useEffect(() => {
    if (!data || !onSummary) return;
    const ownedApps = data.apps.filter((a) => a.department_id === id).length;
    const directMembers = data.members.filter(
      (m) => !m.disabled && m.appointments.some((a) => a.department_id === id && a.active !== false),
    ).length;
    onSummary({ id, ownedApps, directMembers, inactiveCount: data.inactive_count ?? 0 });
  }, [data, id, onSummary]);

  const leadNames = data?.members
    .filter((m) => !m.disabled && m.appointments.some((a) => a.department_id === id && a.is_lead && a.active !== false))
    .map((m) => m.display_name || m.username);
  const reviewerNames = data?.members
    .filter((m) => !m.disabled && m.appointments.some((a) => a.department_id === id && a.can_review && a.active !== false))
    .map((m) => m.display_name || m.username);
  const directActiveMemberIds = new Set(
    data?.members
      .filter((m) => m.appointments.some((a) => a.department_id === id && a.active !== false))
      .map((m) => m.id) ?? [],
  );

  return (
    <LoadState loading={view.loading} error={view.error} onRetry={view.reload}>
      {data && (
        <div className="min-w-0 space-y-4">
          <dl className="grid gap-3 px-1 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">{t("organization.lead")}</dt>
              <dd className="break-words text-foreground">{leadNames?.join(" · ") || "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("organization.reviewers")}</dt>
              <dd className="break-words text-foreground">{reviewerNames?.join(" · ") || "—"}</dd>
            </div>
          </dl>
          <Card>
            <CardHeader
              title={t("organization.members")}
              aside={
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    {t("organization.memberCounts", {
                      total: data.members.length,
                      primary: data.primary_count,
                      secondary: data.secondary_count,
                    })}
                  </span>
                  {!includeInactive && (data.inactive_count ?? 0) > 0 && (
                    <Badge tone="slate">
                      {t("organization.inactiveBadge", { count: data.inactive_count })}
                    </Badge>
                  )}
                  {canEditMembership && (
                    <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
                      <UserPlus size={14} aria-hidden />
                      {t("organization.addMemberToDept")}
                    </Button>
                  )}
                </div>
              }
            />
            {!data.members.length && <Empty compact>{t("organization.noMembers")}</Empty>}
            <ul className="divide-y divide-border">
              {data.members.map((m) => (
                <li className="space-y-1.5 px-5 py-3" key={m.id}>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="break-words text-left text-sm font-medium text-foreground hover:underline"
                      onClick={() => setEmployee(m)}
                    >
                      {m.display_name || m.username}
                    </button>
                    {m.display_name && <span className="text-xs text-muted-foreground">{m.username}</span>}
                    {m.disabled && <Badge tone="red">{t("organization.disabledBadge")}</Badge>}
                  </div>
                  {m.appointments.map((a) => (
                    <div
                      key={a.department_id}
                      className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                    >
                      <span>{paths.get(a.department_id)}</span>
                      <Badge>{t(a.is_primary ? "organization.primary" : "organization.secondary")}</Badge>
                      {a.title && <span className="text-foreground/85">{a.title}</span>}
                      {a.role_names.map((name, i) => (
                        <Badge key={i} tone="slate">
                          {name}
                        </Badge>
                      ))}
                      {a.is_lead && <Badge tone="brand">{t("organization.lead")}</Badge>}
                      {a.can_review && <Badge tone="green">{t("organization.reviewers")}</Badge>}
                      <AppointmentInactiveBadge appointment={a} />
                    </div>
                  ))}
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title={t("organization.appList")} />
            {!data.apps.length && <Empty compact>{t("organization.noOwnedApps")}</Empty>}
            <ul className="divide-y divide-border">
              {data.apps.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm">
                  <Link
                    to={`/assets/${a.id}`}
                    className="break-words font-medium text-foreground hover:text-brand-600 hover:underline dark:hover:text-brand-400"
                  >
                    {a.title || a.slug}
                  </Link>
                  <span className="text-xs text-muted-foreground">{paths.get(a.department_id)}</span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
      {employee && (
        <Drawer
          open
          onOpenChange={(open) => !open && setEmployee(null)}
          wide
          title={`${employee.display_name || employee.username} · ${t("organization.assignments")}`}
        >
          <EmployeeAppointments
            id={employee.id}
            editable={canEditMembership}
            canManageAuth={canEditAuth}
            onSaved={() => {
              setEmployee(null);
              view.reload();
              onChanged();
            }}
          />
        </Drawer>
      )}
      {adding && (
        <AddMemberDrawer
          departmentId={id}
          departmentName={departmentName}
          existingMemberIds={directActiveMemberIds}
          canEditAuth={canEditAuth}
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            view.reload();
            onChanged();
          }}
        />
      )}
    </LoadState>
  );
}
