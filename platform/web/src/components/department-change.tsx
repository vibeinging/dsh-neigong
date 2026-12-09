import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  departmentChanges,
  type ChangeAction,
  type DepartmentChange,
} from "../lib/department-changes";
import { org, departmentOptions } from "../lib/organization";
import { useAction, useApi } from "../lib/use-api";
import { useAuth } from "../lib/auth";
import { Button, Field, inputCls, Segmented } from "./ui";
import { ErrorNote, LoadState } from "./api-ui";

type Options = ReturnType<typeof departmentOptions>;
function ReviewerSelect({
  target,
  reviewer,
  select,
  disabled,
  optional,
}: {
  target: number;
  reviewer: number;
  select: (id: number) => void;
  disabled: boolean;
  optional?: boolean;
}) {
  const { t } = useTranslation();
  const members = useApi(() => org.overview(target, false));
  const candidates =
    members.data?.members.filter((m) =>
      m.appointments.some((a) => a.department_id === target && a.can_review && a.active !== false)
    ) ?? [];
  return (
    <Field label={t(optional ? "organization.change.reviewerOptional" : "organization.change.reviewer")}>
      <LoadState
        loading={members.loading}
        error={members.error}
        onRetry={members.reload}
      >
        <select
          className={inputCls}
          value={reviewer}
          disabled={disabled}
          onChange={(e) => select(Number(e.target.value))}
        >
          <option value={0}>{t("organization.change.chooseReviewer")}</option>
          {candidates.map((m) => (
            <option key={m.id} value={m.id}>
              {m.display_name || m.username}
            </option>
          ))}
        </select>
        {!candidates.length && (
          <p className="mt-1 text-sm text-muted-foreground">
            {t(optional ? "organization.change.noReviewerOptional" : "organization.change.noReviewer")}
          </p>
        )}
      </LoadState>
    </Field>
  );
}

function Impact({
  data,
  checked,
  toggle,
}: {
  data: DepartmentChange;
  checked?: string[];
  toggle?: (key: string) => void;
}) {
  const { t } = useTranslation();
  const handover = data.action !== "move";
  const emptyArchive = data.action === "archive" && !data.target.id;
  const dirs = (d: { path: string }[] | null) =>
    d?.map((v) => v.path).join(" · ");
  return (
    <section className="space-y-3 rounded-md border border-border p-3 text-sm text-foreground">
      <p className="font-medium">
        {emptyArchive
          ? `${data.source.path} → ${t("organization.change.archive")}`
          : `${data.source.path} → ${data.target.path || t("organization.root")}`}
      </p>
      {handover && (
        <>
          {data.reviewer_name && (
            <p>
              {t("organization.change.assignee", { name: data.reviewer_name })}
            </p>
          )}
          <p className="text-muted-foreground">
            {t(emptyArchive ? "organization.change.noTargetNote" : "organization.change.transferNote")}
          </p>
          {(data.delegation_count ?? 0) > 0 && (
            <p>
              {t("organization.change.delegationsRemoved", {
                count: data.delegation_count,
              })}
            </p>
          )}
          {((data.feature_grant_count ?? 0) > 0 || (data.scoped_admin_count ?? 0) > 0) && (
            <p>
              {t("organization.change.featureGrantsAffected", {
                grants: data.feature_grant_count ?? 0,
                admins: data.scoped_admin_count ?? 0,
              })}
            </p>
          )}
          {(!emptyArchive || data.invite_ids.length > 0) && (
            <p>
              {t("organization.change.invites", {
                count: data.invite_ids.length,
              })}
            </p>
          )}
          {(!emptyArchive || data.members.length > 0) && (
            <details>
              <summary className="cursor-pointer">
                {t("organization.change.members", { count: data.members.length })}
              </summary>
              <ul className="mt-1 space-y-0.5 pl-4 text-muted-foreground">
                {data.members.map((m) => (
                  <li key={m.user_id}>
                    {m.name} ·{" "}
                    {t(
                      m.primary
                        ? "organization.change.primary"
                        : "organization.change.secondary"
                    )}
                    {m.title && " · " + m.title}
                    {!m.active && " · " + t("organization.change.inactive")}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {!!data.children.length && (
        <p>
          {t("organization.change.children")} · {dirs(data.children)}
        </p>
      )}
      {(!emptyArchive || data.apps.length > 0) && (
        <>
          <h4 className="font-medium">
            {t("organization.change.apps", { count: data.apps.length })}
          </h4>
          {data.apps.map((app) => (
            <div key={app.key} className="space-y-1 border-t border-border pt-2">
              <p className="font-medium">
                {app.title}{" "}
                <span className="font-normal text-muted-foreground">{app.key}</span>
              </p>
              {handover && app.owned && <p>{t("organization.change.ownership")}</p>}
              {!!app.pending.length && (
                <p>
                  {t("organization.change.pending")} ·{" "}
                  {app.pending.map((v) => "v" + v).join(", ")}
                </p>
              )}
              {(["added", "removed", "changed"] as const).map((k) =>
                app[k]?.length ? (
                  <p key={k}>
                    {t(`organization.change.${k}`)} · {dirs(app[k])}
                  </p>
                ) : null
              )}
              {handover &&
                app.direct &&
                (toggle ? (
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={checked?.includes(app.key) ?? false}
                      onChange={() => toggle(app.key)}
                    />
                    {t("organization.change.forward")}
                  </label>
                ) : (
                  <p>
                    {t(
                      data.transfer_shares?.includes(app.key)
                        ? "organization.change.forward"
                        : "organization.change.withdraw"
                    )}
                  </p>
                ))}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
export function DepartmentChangeForm({
  id,
  options,
  isEmpty = false,
  hasOwnedApps,
  onDone,
}: {
  id: number;
  options: Options;
  isEmpty?: boolean;
  hasOwnedApps?: boolean;
  onDone: (id: number) => void;
}) {
  const { t } = useTranslation();
  const { busy, run } = useAction();
  const [action, setAction] = useState<ChangeAction>("move"),
    [target, setTarget] = useState(-1),
    [reviewer, setReviewer] = useState(0);
  const [shares, setShares] = useState<string[]>([]),
    [preview, setPreview] = useState<DepartmentChange | null>(null),
    [confirmed, setConfirmed] = useState(false),
    [error, setError] = useState("");
  const parent = options.find((d) => d.id === id)?.parent_id ?? 0;
  const { can } = useAuth();
  const reviewerOptional = hasOwnedApps === false;
  const isEmptyArchivePreview =
    action === "archive" &&
    preview !== null &&
    preview.target.id === 0 &&
    preview.members.length === 0 &&
    preview.children.length === 0;
  const canConfirm = action === "move" || isEmptyArchivePreview || can("roles.manage");
  function clear() {
    setPreview(null);
    setConfirmed(false);
    setError("");
    setShares([]);
  }
  async function inspect() {
    setError("");
    setConfirmed(false);
    const result = await run(() =>
      departmentChanges.preview(id, {
        action,
        target_id: target,
        reviewer_id: reviewer,
        transfer_shares: shares,
      })
    );
    if (result.ok) {
      setPreview(result.value);
      setConfirmed(true);
    } else setError(result.error);
  }
  async function apply() {
    if (!preview?.token || !confirmed) return;
    const token = preview.token;
    setError("");
    const result = await run(() => departmentChanges.apply(id, token));
    if (!result.ok) {
      setError(result.error);
      setConfirmed(false);
      return;
    }
    onDone(action === "move" ? id : target);
  }
  const previewDisabled =
    busy ||
    target < 0 ||
    (action !== "move" && target > 0 && !reviewerOptional && !reviewer);

  return (
    <div className="space-y-3">
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <Field label={t("organization.change.operation")}>
          <select
            className={inputCls}
            value={action}
            onChange={(e) => {
              const nextAction = e.target.value as ChangeAction;
              clear();
              setAction(nextAction);
              setTarget(nextAction === "archive" && isEmpty ? 0 : -1);
              setReviewer(0);
            }}
          >
            {(["move", "merge", "archive"] as const).map((v) => (
              <option key={v} value={v}>
                {t(`organization.change.${v}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label={t(
            action === "move"
              ? "organization.parent"
              : "organization.change.successor"
          )}
        >
          <select
            className={inputCls}
            value={target}
            onChange={(e) => {
              clear();
              setTarget(Number(e.target.value));
              setReviewer(0);
            }}
          >
            <option value={-1}>{t("organization.change.chooseTarget")}</option>
            {action === "move" && parent !== 0 && (
              <option value={0}>{t("organization.root")}</option>
            )}
            {action === "archive" && (
              <option value={0}>{t("organization.change.noSuccessorEmpty")}</option>
            )}
            {options
              .filter(
                (d) =>
                  !d.ancestors.includes(id) &&
                  (action !== "move" || d.id !== parent)
              )
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.path}
                </option>
              ))}
          </select>
        </Field>
        {action !== "move" && target > 0 && (
          <ReviewerSelect
            key={target}
            target={target}
            reviewer={reviewer}
            disabled={busy}
            optional={reviewerOptional}
            select={(n) => {
              clear();
              setReviewer(n);
            }}
          />
        )}
      </fieldset>
      {action === "archive" && target === 0 && (
        <p className="text-sm text-muted-foreground">
          {t("organization.change.emptyArchiveHint")}
        </p>
      )}
      <Button
        variant="secondary"
        disabled={previewDisabled}
        onClick={inspect}
      >
        {t("organization.change.preview")}
      </Button>
      {preview && (
        <>
          <fieldset disabled={busy}>
            <Impact
              data={preview}
              checked={shares}
              toggle={(key) => {
                setShares(
                  shares.includes(key)
                    ? shares.filter((k) => k !== key)
                    : [...shares, key]
                );
                setConfirmed(false);
              }}
            />
          </fieldset>
          {!confirmed && !error && (
            <p className="text-sm text-muted-foreground">
              {t("organization.change.again")}
            </p>
          )}
          {!canConfirm && (
            <p className="text-sm text-muted-foreground">
              {t("organization.change.requireRoles")}
            </p>
          )}
          <Button disabled={busy || !confirmed || !canConfirm} onClick={apply}>
            {t("organization.change.confirm")}
          </Button>
        </>
      )}
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}
export function DepartmentChangeHistory({ departmentId = 0 }: { departmentId?: number }) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"all" | "current">("all");
  const [cursors, setCursors] = useState<number[]>([0]);
  const filterDept = scope === "current" ? departmentId : 0;
  const before = cursors[cursors.length - 1];
  return (
    <div className="space-y-3">
      {!!departmentId && (
        <Segmented
          value={scope}
          options={[
            { value: "all", label: t("organization.change.historyAll") },
            { value: "current", label: t("organization.change.historyCurrent") },
          ]}
          onChange={(next) => {
            setScope(next);
            setCursors([0]);
          }}
        />
      )}
      <HistorySlice
        key={`${filterDept}-${before}`}
        before={before}
        departmentId={filterDept}
        older={(n) => setCursors([...cursors, n])}
        newer={before ? () => setCursors(cursors.slice(0, -1)) : undefined}
      />
    </div>
  );
}
function HistorySlice({
  before,
  departmentId,
  older,
  newer,
}: {
  before: number;
  departmentId: number;
  older: (n: number) => void;
  newer?: () => void;
}) {
  const { t } = useTranslation();
  const data = useApi(() => departmentChanges.history(before, departmentId));
  const items = data.data?.items ?? [];
  return (
    <LoadState loading={data.loading} error={data.error} onRetry={data.reload}>
      <div className="space-y-3">
        {!items.length && (
          <p className="text-sm text-muted-foreground">
            {t("organization.change.noHistory")}
          </p>
        )}
        {items.map((row) => (
          <details key={row.id}>
            <summary className="cursor-pointer text-sm text-foreground">
              {new Date(row.at).toLocaleString()} · {row.actor} ·{" "}
              {t(`organization.change.${row.snapshot.action}`)} ·{" "}
              {row.snapshot.source.path}
            </summary>
            <div className="mt-2">
              <Impact data={row.snapshot} />
            </div>
          </details>
        ))}
        <div className="flex flex-wrap gap-2">
          {newer && (
            <Button variant="ghost" onClick={newer}>
              {t("organization.change.newer")}
            </Button>
          )}
          {items.length === 30 && (
            <Button
              variant="ghost"
              onClick={() => older(items[items.length - 1].id)}
            >
              {t("organization.change.older")}
            </Button>
          )}
        </div>
      </div>
    </LoadState>
  );
}
