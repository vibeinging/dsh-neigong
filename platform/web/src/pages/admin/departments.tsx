import { useCallback, useMemo, useState, type FormEvent } from "react";
import { ChevronDown, ChevronRight, MoreHorizontal, Pencil, Plus, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { departmentOptions, org, type Department } from "../../lib/organization";
import { useApi, useAction } from "../../lib/use-api";
import { useStore } from "../../lib/store";
import { useAuth } from "../../lib/auth";
import { DepartmentContents } from "../../components/department-overview";
import { DepartmentChangeForm, DepartmentChangeHistory } from "../../components/department-change";
import { ProjectGroups } from "../../components/project-groups";
import { ReviewDelegations } from "../../components/review-delegations";
import { AdminSection } from "../../components/admin-section";
import { ErrorNote, LoadState } from "../../components/api-ui";
import { Drawer } from "../../components/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/shadcn/dropdown-menu";
import { Button, Card, Empty, Field, inputCls, PageHeader } from "../../components/ui";

type DeptOption = ReturnType<typeof departmentOptions>[number];

export default function Departments() {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { can } = useAuth();
  const canManage = can("users.manage");
  const canEditMembership = can("users.manage") || can("roles.manage");
  const canEditAuth = can("roles.manage");

  const directory = useApi(org.directory);
  const { busy, run } = useAction();
  const [form, setForm] = useState<Department | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [include, setInclude] = useState(false);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [summary, setSummary] = useState<{
    id: number;
    ownedApps: number;
    directMembers: number;
    inactiveCount: number;
  } | null>(null);

  const options = useMemo(
    () => departmentOptions(directory.data?.departments ?? []),
    [directory.data?.departments],
  );
  const current = options.find((d) => d.id === selected) ?? options[0];
  const paths = useMemo(() => new Map(options.map((d) => [d.id, d.path])), [options]);

  const childrenByParent = useMemo(() => {
    const map = new Map<number, DeptOption[]>();
    for (const d of options) {
      const pid = d.parent_id ?? 0;
      const list = map.get(pid);
      if (list) list.push(d);
      else map.set(pid, [d]);
    }
    return map;
  }, [options]);

  const parentIds = useMemo(
    () => options.filter((d) => (childrenByParent.get(d.id)?.length ?? 0) > 0).map((d) => d.id),
    [options, childrenByParent],
  );

  const visibleIds = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const matched = new Set<number>();
    for (const d of options) {
      if (d.name.toLowerCase().includes(q) || d.path.toLowerCase().includes(q)) {
        for (const anc of d.ancestors) matched.add(anc);
      }
    }
    return matched;
  }, [options, query]);

  const refreshOrg = useCallback(() => {
    setRevision((v) => v + 1);
    directory.reload();
  }, [directory]);

  const handleSummary = useCallback(
    (info: { id: number; ownedApps: number; directMembers: number; inactiveCount: number }) => {
      setSummary(info);
    },
    [],
  );

  const edit = (next: Department) => {
    setForm(next);
    setError("");
  };
  const create = (parent_id: number | null) => edit({ id: 0, name: "", parent_id });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    const result = await run(() => org.department(form.id, form.name.trim(), form.parent_id));
    if (!result.ok) return setError(result.error);
    setForm(null);
    setSelected(result.value.id);
    if (form.parent_id) {
      setCollapsed((prev) => {
        if (!prev.has(form.parent_id!)) return prev;
        const next = new Set(prev);
        next.delete(form.parent_id!);
        return next;
      });
    }
    notify(t("organization.saved"));
    refreshOrg();
  }

  function toggleCollapse(id: number) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allCollapsed = parentIds.length > 0 && parentIds.every((id) => collapsed.has(id));

  function renderNodes(parentId: number, depth: number) {
    const nodes = childrenByParent.get(parentId) ?? [];
    return nodes
      .filter((d) => !visibleIds || visibleIds.has(d.id))
      .map((d) => {
        const kids = (childrenByParent.get(d.id) ?? []).filter(
          (c) => !visibleIds || visibleIds.has(c.id),
        );
        const hasKids = kids.length > 0;
        const isExpanded = !hasKids || Boolean(visibleIds) || !collapsed.has(d.id);
        const active = current?.id === d.id;
        return (
          <div key={d.id}>
            <div
              className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm transition-colors ${
                active
                  ? "bg-muted font-medium text-foreground"
                  : "text-foreground/85 hover:bg-muted/60"
              }`}
              style={{ paddingInlineStart: Math.min(5, depth) * 14 + 8 }}
            >
              {hasKids ? (
                <button
                  type="button"
                  aria-label={d.name}
                  aria-expanded={isExpanded}
                  onClick={() => toggleCollapse(d.id)}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground"
                >
                  {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
              ) : (
                <span className="w-5 shrink-0" aria-hidden />
              )}
              <button
                type="button"
                aria-pressed={active}
                onClick={() => setSelected(d.id)}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                title={d.path}
              >
                <span className="truncate">{d.name}</span>
                <span className="shrink-0 rounded-full bg-background/70 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground tabular-nums">
                  {d.member_count ?? 0}
                </span>
              </button>
              {canManage && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t("organization.editDept")}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => edit(d)}>
                      <Pencil size={14} />
                      {t("organization.editDept")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => create(d.id)}>
                      <Plus size={14} />
                      {t("organization.addChild")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            {hasKids && isExpanded && renderNodes(d.id, depth + 1)}
          </div>
        );
      });
  }

  const currentChildrenCount = current ? (childrenByParent.get(current.id)?.length ?? 0) : 0;
  const currentSummary = summary && current && summary.id === current.id ? summary : null;
  const currentHasOwnedApps = currentSummary ? currentSummary.ownedApps > 0 : undefined;
  const currentIsEmpty =
    Boolean(current) &&
    currentChildrenCount === 0 &&
    (current?.member_count ?? 0) === 0 &&
    (currentSummary ? currentSummary.ownedApps === 0 && currentSummary.directMembers === 0 && currentSummary.inactiveCount === 0 : false);

  return (
    <>
      <PageHeader
        title={t("organization.departments")}
        actions={
          canManage && (
            <Button onClick={() => create(null)}>
              <Plus size={15} aria-hidden />
              {t("organization.newDept")}
            </Button>
          )
        }
      />

      <LoadState loading={directory.loading} error={directory.error} onRetry={directory.reload}>
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)]">
          <Card className="p-3">
            {options.length > 0 && (
              <div className="mb-2.5 flex items-center gap-2">
                <div className="relative flex-1">
                  <Search
                    size={14}
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                  />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("organization.searchDepts")}
                    className={`${inputCls} h-8 pl-8 text-[13px]`}
                  />
                </div>
                {parentIds.length > 0 && !query.trim() && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    onClick={() =>
                      setCollapsed(allCollapsed ? new Set() : new Set(parentIds))
                    }
                  >
                    {t(allCollapsed ? "organization.expandAll" : "organization.collapseAll")}
                  </Button>
                )}
              </div>
            )}
            {!options.length ? (
              <Empty compact>{t("organization.emptyDepts")}</Empty>
            ) : visibleIds && visibleIds.size === 0 ? (
              <Empty compact>{t("organization.noMatchingDepts")}</Empty>
            ) : (
              <div className="max-h-[34rem] space-y-0.5 overflow-y-auto pr-0.5">
                {renderNodes(0, 0)}
              </div>
            )}
          </Card>

          {current && (
            <section className="min-w-0 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="break-words text-base font-semibold text-foreground">
                    {current.path}
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={include}
                      onChange={(e) => setInclude(e.target.checked)}
                    />
                    {t("organization.descendants")}
                  </label>
                  <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={includeInactive}
                      onChange={(e) => setIncludeInactive(e.target.checked)}
                    />
                    {t("organization.includeInactive")}
                  </label>
                  {canManage && (
                    <div className="flex items-center gap-1.5">
                      <Button size="sm" variant="secondary" onClick={() => edit(current)}>
                        {t("organization.editDept")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => create(current.id)}>
                        {t("organization.addChild")}
                      </Button>
                    </div>
                  )}
                </div>
              </div>

              <DepartmentContents
                key={`${current.id}-${include}-${includeInactive}-${revision}`}
                id={current.id}
                departmentName={current.name}
                include={include}
                includeInactive={includeInactive}
                paths={paths}
                canEditMembership={canEditMembership}
                canEditAuth={canEditAuth}
                onSummary={handleSummary}
                onChanged={() => {
                  notify(t("organization.saved"));
                  refreshOrg();
                }}
              />

              {canManage && (
                <AdminSection
                  key={`${current.id}-${revision}`}
                  id="department-change"
                  title={t("organization.change.title")}
                >
                  <DepartmentChangeForm
                    id={current.id}
                    options={options}
                    isEmpty={currentIsEmpty}
                    hasOwnedApps={currentHasOwnedApps}
                    onDone={(nextId) => {
                      setSelected(nextId || null);
                      notify(t("organization.saved"));
                      refreshOrg();
                    }}
                  />
                </AdminSection>
              )}
            </section>
          )}
        </div>
      </LoadState>

      <div className="mt-5 space-y-4">
        {canManage && (
          <AdminSection id="department-history" title={t("organization.change.history")}>
            <DepartmentChangeHistory key={revision} departmentId={current?.id ?? 0} />
          </AdminSection>
        )}
        <AdminSection id="project-groups" title={t("organization.team.projects")}>
          <ProjectGroups key={revision} />
        </AdminSection>
        <AdminSection id="review-delegations" title={t("organization.team.delegations")}>
          <ReviewDelegations key={revision} />
        </AdminSection>
      </div>

      {form && (
        <Drawer
          open
          onOpenChange={(open) => !open && setForm(null)}
          title={form.id ? t("organization.editDept") : t("organization.newDept")}
        >
          <form onSubmit={save} className="space-y-4">
            <Field label={t("organization.name")}>
              <input
                autoFocus
                required
                maxLength={128}
                className={inputCls}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </Field>
            <Field
              label={t("organization.parent")}
              hint={form.id !== 0 ? t("organization.moveParentHint") : undefined}
            >
              <select
                className={inputCls}
                value={form.parent_id ?? 0}
                disabled={form.id !== 0}
                onChange={(e) =>
                  setForm({ ...form, parent_id: Number(e.target.value) || null })
                }
              >
                <option value={0}>{t("organization.root")}</option>
                {options
                  .filter((d) => !d.ancestors.includes(form.id))
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.path}
                    </option>
                  ))}
              </select>
            </Field>
            <ErrorNote>{error}</ErrorNote>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || !form.name.trim()}>
                {t("common.save")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setForm(null)}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        </Drawer>
      )}
    </>
  );
}
