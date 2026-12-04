import { useState } from "react";
import { appMarket } from "../../lib/app-market";
import { useTranslation } from "react-i18next";
import {
  org,
  departmentOptions,
  type DepartmentReview,
  type Directory,
} from "../../lib/organization";
import type { DepartmentRule } from "../../lib/api";
import { useStore } from "../../lib/store";
import { useApi, useAction } from "../../lib/use-api";
import { CheckList, SharingTargets } from "../../components/department-fields";
import { ErrorNote, LoadState } from "../../components/api-ui";
import {
  Button,
  Card,
  Empty,
  Field,
  inputCls,
  PageHeader,
} from "../../components/ui";

function sharingRule(department_id: number) {
  return {
    department_id,
    project_id: 0,
    include_descendants: false,
    role_ids: [] as number[],
    permissions: [] as string[],
    restricted: false,
  };
}

function ReviewForm({
  item,
  directory,
  done,
}: {
  item: DepartmentReview;
  directory: Directory;
  done: () => void;
}) {
  const { t } = useTranslation();
  const { notify, reloadPending } = useStore();
  const { busy, run } = useAction();
  const { version, asset } = item;
  const options = departmentOptions(directory.departments);
  const [rules, setRules] = useState(() => {
    const existing = asset.scope?.department_rules ?? [];
    return existing.length
      ? existing.map((r) => ({
          ...r,
          role_ids: r.role_ids ?? [],
          permissions: r.permissions ?? [],
          restricted: !!(r.role_ids?.length || r.permissions?.length),
        }))
      : [sharingRule(asset.owner_department_id ?? 0)];
  });
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const update = (
    index: number,
    patch: Partial<DepartmentRule> & { restricted?: boolean }
  ) => setRules(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const incomplete = rules.some(
    (r) =>
      (!r.department_id && !r.project_id) ||
      (r.restricted && !(r.role_ids.length || r.permissions.length))
  );
  const scope = rules.map(({ restricted, ...r }) =>
    restricted ? r : { ...r, role_ids: [], permissions: [] }
  );
  async function decide(approve: boolean) {
    const result = await run(() =>
      org.review(
        asset.id,
        version.version,
        approve,
        note.trim(),
        approve ? scope : []
      )
    );
    if (!result.ok) return setError(result.error);
    notify(t(approve ? "organization.approved" : "organization.rejected"));
    reloadPending();
    done();
  }
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-4 border-t border-neutral-200 p-4"
    >
      <p className="text-sm">{version.spec.description}</p>
      <details>
        <summary className="cursor-pointer text-sm">
          {t("organization.details")}
        </summary>
        <pre className="mt-2 max-h-72 overflow-auto rounded-md bg-neutral-50 p-3 text-xs whitespace-pre-wrap break-words">
          {JSON.stringify(version.spec, null, 2)}
        </pre>
      </details>
      <div>
        <h3 className="font-medium">{t("organization.scope")}</h3>
        <p className="mt-1 text-sm text-neutral-600">
          {t("organization.reviewHint")}
        </p>
      </div>
      {rules.map((r, i) => (
        <div
          className="space-y-3 rounded-md border border-neutral-200 p-3"
          key={i}
        >
          <Field label={t("organization.team.share")}>
            <select
              className={inputCls}
              value={r.project_id ? "project-" + r.project_id : r.department_id}
              onChange={(e) => {
                const target = e.target.value;
                update(i, target.startsWith("project-")
                  ? { project_id: Number(target.slice(8)), department_id: 0, include_descendants: false }
                  : { project_id: 0, department_id: Number(target) });
              }}
            >
              <option disabled value={0}>{t("organization.team.select")}</option>
              <SharingTargets departments={options} projects={directory.projects} />
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={!!r.project_id}
              checked={r.include_descendants}
              onChange={(e) =>
                update(i, { include_descendants: e.target.checked })
              }
            />
            {t("organization.descendants")}
          </label>
          <Field label={t("organization.scope")}>
            <select
              className={inputCls}
              value={r.restricted ? "restricted" : "all"}
              onChange={(e) =>
                update(i, { restricted: e.target.value === "restricted" })
              }
            >
              <option value="all">{t("organization.allMembers")}</option>
              <option value="restricted">
                {t("organization.restrictions")}
              </option>
            </select>
          </Field>
          {r.restricted && (
            <>
              <CheckList
                label={t("organization.roles")}
                choices={directory.roles}
                value={r.role_ids}
                onChange={(role_ids) => update(i, { role_ids })}
              />
              <CheckList
                label={t("organization.permissions")}
                choices={directory.permissions.map((p) => ({
                  id: p.code,
                  name: p.name,
                }))}
                value={r.permissions}
                onChange={(permissions) => update(i, { permissions })}
              />
              {!r.role_ids.length && !r.permissions.length && (
                <p className="text-sm text-amber-700">
                  {t("organization.selectFilter")}
                </p>
              )}
            </>
          )}
          {rules.length > 1 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRules(rules.filter((_, j) => j !== i))}
            >
              {t("organization.remove")}
            </Button>
          )}
        </div>
      ))}
      <Button
        size="sm"
        variant="secondary"
        onClick={() => setRules([...rules, sharingRule(0)])}
      >
        {t("organization.addRule")}
      </Button>
      <Field label={t("organization.reviewNote")}>
        <textarea
          className={inputCls + " min-h-20"}
          maxLength={1000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <ErrorNote>{error}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || incomplete} onClick={() => decide(true)}>
          {t("organization.approve")}
        </Button>
        <Button
          variant="secondary"
          disabled={busy || !note.trim()}
          onClick={() => decide(false)}
        >
          {t("organization.reject")}
        </Button>
      </div>
      {!incomplete && rules.length > 0 && (
        <AudiencePreview
          key={JSON.stringify(scope)}
          id={asset.id}
          options={options}
          projects={directory.projects}
          rules={scope}
        />
      )}
    </fieldset>
  );
}

function AudiencePreview({
  id,
  options,
  projects,
  rules,
}: {
  id: number;
  options: ReturnType<typeof departmentOptions>;
  projects: Directory["projects"];
  rules: DepartmentRule[];
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState(rules[0].project_id ? "project-" + rules[0].project_id : String(rules[0].department_id));
  const [search, setSearch] = useState("");
  const [show, setShow] = useState(false);
  return (
    <details className="border-t pt-3">
      <summary className="cursor-pointer font-medium">
        {t("organization.market.sample")}
      </summary>
      <p className="my-2 text-sm text-neutral-600">
        {t("organization.market.sampleLimit")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={t("organization.market.target")}
          className={inputCls}
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
            setShow(false);
          }}
        >
          <SharingTargets departments={options} projects={projects} />
        </select>
        <input
          aria-label={t("organization.market.employee")}
          className={inputCls}
          value={search}
          placeholder={t("organization.market.employee")}
          onChange={(e) => {
            setSearch(e.target.value);
            setShow(false);
          }}
        />
        <Button size="sm" variant="secondary" onClick={() => setShow(true)}>
          {t("organization.market.preview")}
        </Button>
      </div>
      {show && (
        <AudienceResults key={target + search} id={id} target={target} search={search} rules={rules} />
      )}
    </details>
  );
}

function AudienceResults({
  id,
  target,
  search,
  rules,
}: {
  id: number;
  target: string;
  search: string;
  rules: DepartmentRule[];
}) {
  const { t } = useTranslation();
  const result = useApi(() => appMarket.preview(id, target, search, rules));
  return (
    <LoadState
      loading={result.loading}
      error={result.error}
      onRetry={result.reload}
    >
      {result.data?.employees.length ? (
        <ul className="mt-2 divide-y text-sm">
          {result.data.employees.map((e) => (
            <li key={e.id} className="flex justify-between gap-3 py-1">
              <span>{e.name}</span>
              <strong>
                {t(
                  e.allowed
                    ? "organization.market.allowed"
                    : "organization.market.denied"
                )}
              </strong>
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("organization.market.sampleNone")}</p>
      )}
    </LoadState>
  );
}

export default function DepartmentAppReviews({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const data = useApi(async () => {
    const [directory, queue] = await Promise.all([
      org.directory(),
      org.queue(),
    ]);
    return { directory, items: queue.items ?? [] };
  });
  const [open, setOpen] = useState("");
  const paths = departmentOptions(data.data?.directory.departments ?? []);
  return (
    <>
      {!embedded && <PageHeader title={t("organization.queue")} />}
      <LoadState
        loading={data.loading}
        error={data.error}
        onRetry={data.reload}
      >
        {!data.data?.items.length && (
          <Card>
            <Empty>{t("organization.emptyQueue")}</Empty>
          </Card>
        )}
        <div className="space-y-3">
          {data.data?.items.map((item) => {
            const key = item.asset.id + "-" + item.version.version;
            return (
              <Card key={key}>
                <button
                  type="button"
                  aria-expanded={open === key}
                  className="flex w-full flex-wrap items-start justify-between gap-3 p-4 text-left hover:bg-neutral-50"
                  onClick={() => setOpen(open === key ? "" : key)}
                >
                  <span className="font-medium">
                    {item.version.spec.title} · v{item.version.version}
                  </span>
                  <span className="text-sm text-neutral-600">
                    {
                      paths.find((d) => d.id === item.asset.owner_department_id)
                        ?.path
                    }
                  </span>
                </button>
                {open === key && (
                  <ReviewForm
                    item={item}
                    directory={data.data!.directory}
                    done={() => {
                      setOpen("");
                      data.reload();
                    }}
                  />
                )}
              </Card>
            );
          })}
        </div>
      </LoadState>
    </>
  );
}
