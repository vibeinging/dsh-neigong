import { AdminSection } from "../../components/admin-section";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useLocation, useSearchParams } from "react-router";
import { api, type Permission, type Role, type User } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useStore } from "../../lib/store";
import { useAction, useApi } from "../../lib/use-api";
import { PageLink } from "../../lib/menus";
import { ErrorNote, LoadState } from "../../components/api-ui";
import { useLabels } from "../../lib/labels";
import { Badge, Button, Card, CardHeader, cx, Field, inputCls, Notice, PageHeader } from "../../components/ui";
import { useTranslation } from "react-i18next";
import { useConfirm } from "@/lib/confirm";
import { Governance } from "./fields";
import { EmployeeFeaturePermissionsView } from "./feature-permissions";

function groupPermissions(ps: Permission[]) {
  const groups: { name: string; items: Permission[] }[] = [];
  for (const p of ps) {
    const g = groups.find((x) => x.name === p.group) ?? groups[groups.push({ name: p.group, items: [] }) - 1];
    g.items.push(p);
  }
  return groups;
}

/** 按分组列出权限点的勾选框；mine 之外的权限对非超级管理员不可勾选。 */
function PermissionGrid({
  permissions,
  value,
  onChange,
  disabled,
  grantable,
}: {
  permissions: Permission[];
  value: string[];
  onChange: (v: string[]) => void;
  disabled?: boolean;
  grantable: (code: string) => boolean;
}) {
  const { t } = useTranslation();
  const L = useLabels();
  return (
    <div className="space-y-5">
      {groupPermissions(permissions).map((g) => {
        const codes = g.items.map((p) => p.code);
        const all = codes.every((c) => value.includes(c));
        return (
          <fieldset key={g.name}>
            <legend className="mb-2 flex w-full items-center gap-3 text-sm font-medium text-foreground">
              {L.group(g.name)}
              {!disabled && (
                <button
                  type="button"
                  className="text-xs font-normal text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    onChange(all ? value.filter((c) => !codes.includes(c)) : [...new Set([...value, ...codes.filter(grantable)])])
                  }
                >
                  {all ? t("roles.selectNone") : t("roles.selectAll")}
                </button>
              )}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {g.items.map((p) => {
                const locked = disabled || (!grantable(p.code) && !value.includes(p.code));
                return (
                  <label key={p.code} className={cx("flex gap-2.5 rounded-md p-2 text-sm transition-colors", locked ? "opacity-60" : "hover:bg-muted/70")}>
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                      disabled={locked}
                      checked={value.includes(p.code)}
                      onChange={(e) => onChange(e.target.checked ? [...value, p.code] : value.filter((c) => c !== p.code))}
                    />
                    <span className="min-w-0">
                      <span className="text-foreground">{L.perm(p)}</span>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground">{p.code}</span>
                      {p.description && <span className="block text-xs text-muted-foreground">{L.permDesc(p)}</span>}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}

function RoleEditor({
  role,
  permissions,
  members,
  onSaved,
  onDeleted,
}: {
  role: Role;
  permissions: Permission[];
  members: User[] | null;
  onSaved: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const L = useLabels();
  const { user, refresh } = useAuth();
  const { notify } = useStore();
  const [name, setName] = useState(role.name);
  const [description, setDescription] = useState(role.description);
  const [perms, setPerms] = useState(role.permissions);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();
  const grantable = (code: string) => !!user && (user.is_super || user.permissions.includes(code));
  const managedCodes = useMemo(() => new Set(permissions.map((p) => p.code)), [permissions]);
  const isBuiltinMember = role.builtin && !role.is_super;

  useEffect(() => {
    setName(role.name);
    setDescription(role.description);
    setPerms(role.permissions.filter((c) => managedCodes.has(c)));
    setError(null);
  }, [role, managedCodes]);

  const save = async () => {
    setError(null);
    const preservedNonAdmin = role.permissions.filter((c) => !managedCodes.has(c));
    const nextPerms = [...new Set([...preservedNonAdmin, ...perms])];
    const r = await run(() =>
      api.updateRole(role.id, { name, description, ...(role.is_super ? {} : { permissions: nextPerms }) }),
    );
    if (!r.ok) return setError(r.error);
    notify(t("roles.saved", { name }));
    onSaved();
    if (user?.roles?.some((x) => x.id === role.id)) await refresh();
  };

  const remove = async () => {
    if (!(await confirm({ kind: "delete", description: t("roles.deleteConfirm", { name: L.role(role), count: role.user_count }) }))) return;
    const r = await run(() => api.deleteRole(role.id));
    if (!r.ok) return setError(r.error);
    notify(t("roles.deleted", { name: L.role(role) }));
    onDeleted();
  };

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div>
          <h2 className="text-[15px] leading-6 font-semibold text-foreground">{L.role(role)}</h2>
          <div className="font-mono text-xs text-muted-foreground">{role.code}</div>
        </div>
        <div className="flex gap-2">
          {!role.builtin && (
            <Button variant="danger" size="sm" disabled={busy} onClick={remove}>
              {t("common.delete")}
            </Button>
          )}
          {!isBuiltinMember && (
            <Button size="sm" disabled={busy || !name.trim()} onClick={save}>
              {busy ? t("common.saving") : t("common.save")}
            </Button>
          )}
        </div>
      </div>
      <div className="space-y-5 px-5 py-5">
        <div className="grid gap-4 sm:grid-cols-2">
          {role.builtin ? (
            <>
              {/* 内置角色是系统角色：名称与说明按当前语言显示，不在这里改 */}
              <Field label={t("roles.name")}>
                <div className="py-2 text-sm text-foreground">{L.role(role)}</div>
              </Field>
              <Field label={t("roles.description")}>
                <div className="py-2 text-sm text-muted-foreground">{L.roleDesc(role)}</div>
              </Field>
            </>
          ) : (
            <>
              <Field label={t("roles.name")}>
                <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label={t("roles.description")}>
                <input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} />
              </Field>
            </>
          )}
        </div>
        {role.is_super ? (
          <p className="rounded-md border border-border bg-muted/60 px-3 py-2 text-sm text-muted-foreground">
            {t("roles.superNote")}
          </p>
        ) : (
          <div className="space-y-4">
            {isBuiltinMember ? (
              <Notice tone="info">
                内置全员基础身份：所有在职员工默认拥有客户端对话与工作台使用权，无任何管理后台权限。如需控制员工能否使用「创造模式」或「发布能力」，请切至上方「员工功能权限」。
              </Notice>
            ) : (
              <p className="text-xs leading-5 text-muted-foreground">
                此处仅勾选允许登录本管理后台操作的管理模块；员工端功能（使用创造模式、发布能力）在上方「员工功能权限」中按组织或个人统一配置。
              </p>
            )}
            <PermissionGrid permissions={permissions} value={perms} onChange={setPerms} disabled={isBuiltinMember} grantable={grantable} />
          </div>
        )}
        {members !== null && (
          <div className="border-t border-border pt-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {t("roles.membersTitle", { count: members.length })}
              </h3>
              <PageLink
                page="admin-users"
                className="text-xs font-medium text-brand-600 hover:text-brand-700 hover:underline dark:text-brand-300 dark:hover:text-brand-200"
              >
                {t("roles.manageUsersLink")}
              </PageLink>
            </div>
            {members.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("roles.noMembers")}</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {members.map((u) => (
                  <li
                    key={u.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground"
                  >
                    <span className="font-medium">{u.display_name || u.username}</span>
                    {u.display_name && <span className="text-muted-foreground">{u.username}</span>}
                    {u.department && <Badge tone="slate">{u.department}</Badge>}
                    {u.disabled && <Badge tone="red">{t("users.disabled")}</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <ErrorNote>{error}</ErrorNote>
      </div>
    </Card>
  );
}

function CreateRole({ permissions, onCreated }: { permissions: Permission[]; onCreated: (r: Role) => void }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [perms, setPerms] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const r = await run(() => api.createRole({ code: code.trim(), name: name.trim(), description, permissions: perms }));
    if (!r.ok) return setError(r.error);
    onCreated(r.value);
  };

  return (
    <Card>
      <CardHeader title={t("roles.newRole")} />
      <form onSubmit={submit} className="space-y-5 px-5 pb-5">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label={t("roles.name")}>
            <input className={inputCls} required value={name} onChange={(e) => setName(e.target.value)} placeholder={t("roles.namePlaceholder")} />
          </Field>
          <Field label={t("roles.code")} hint={t("roles.codeHint")}>
            <input className={cx(inputCls, "font-mono")} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="quota-admin" />
          </Field>
          <Field label={t("roles.description")}>
            <input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          新建后台管理员角色：仅勾选允许该岗位在管理后台操作的模块；员工端功能开关请统一在「员工功能权限」中配置。
        </p>
        <PermissionGrid
          permissions={permissions}
          value={perms}
          onChange={setPerms}
          grantable={(c) => !!user && (user.is_super || user.permissions.includes(c))}
        />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" disabled={busy || !code || !name}>
          {busy ? t("common.creating") : t("roles.create")}
        </Button>
      </form>
    </Card>
  );
}

function RoleList() {
  const { t } = useTranslation();
  const L = useLabels();
  const { can } = useAuth();
  const roles = useApi(api.roles);
  const perms = useApi(api.permissions);
  const canViewUsers = can("users.view", "users.manage", "roles.manage");
  const users = useApi(() => (canViewUsers ? api.users() : Promise.resolve(null)));
  const [chosen, setSelected] = useState<number | "new" | null>(null);
  const list = roles.data ?? [];
  // 没选过时默认第一个角色；用推导而不是 effect，避免和「新建角色」点击互相覆盖
  const selected = chosen ?? list[0]?.id ?? null;
  const current = useMemo(() => (typeof selected === "number" ? list.find((r) => r.id === selected) : undefined), [list, selected]);
  const currentMembers = useMemo(() => {
    if (!current || !users.data) return null;
    return users.data.filter((u) => (u.roles ?? []).some((r) => r.id === current.id));
  }, [current, users.data]);

  const adminPerms = useMemo(
    () => (perms.data ?? []).filter((p) => p.kind === "admin" || !p.builtin),
    [perms.data],
  );
  const adminCodeSet = useMemo(() => new Set(adminPerms.map((p) => p.code)), [adminPerms]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">后台管理角色</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            仅控制谁能登录本 Web 管理后台及可管理的后台模块；员工端功能开关统一在「员工功能权限」中设置。
          </p>
        </div>
        <Button size="sm" onClick={() => setSelected("new")}>
          {t("roles.newRole")}
        </Button>
      </div>
      <LoadState loading={(roles.loading && !roles.data) || (perms.loading && !perms.data)} error={roles.error ?? perms.error} onRetry={() => (roles.reload(), perms.reload())}>
        <div className="grid items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
          <Card>
            <ul className="space-y-0.5 p-2">
              {list.map((r) => {
                const adminCount = r.permissions.filter((c) => adminCodeSet.has(c)).length;
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      onClick={() => setSelected(r.id)}
                      className={cx(
                        "w-full rounded-lg px-3 py-2.5 text-left transition-colors",
                        selected === r.id ? "bg-muted" : "hover:bg-muted/60",
                      )}
                    >
                      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                        {L.role(r)}
                        {r.is_super ? <Badge tone="brand">{t("users.allPermissions")}</Badge> : r.builtin && <Badge>{t("roles.builtinBadge")}</Badge>}
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        {r.is_super
                          ? t("roles.summary", { users: r.user_count, perms: t("roles.allPerms") })
                          : r.builtin
                            ? `${r.user_count} 人 · 仅客户端基础身份`
                            : t("roles.summary", { users: r.user_count, perms: `${adminCount} 项后台权限` })}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>
          <div className="space-y-4">
            {selected === "new" && perms.data && (
              <CreateRole
                permissions={adminPerms}
                onCreated={(r) => {
                  roles.reload();
                  setSelected(r.id);
                }}
              />
            )}
            {current && perms.data && (
              <RoleEditor
                role={current}
                permissions={adminPerms}
                members={currentMembers}
                onSaved={() => {
                  roles.reload();
                  if (canViewUsers) users.reload();
                }}
                onDeleted={() => {
                  setSelected(null);
                  roles.reload();
                  if (canViewUsers) users.reload();
                }}
              />
            )}
          </div>
        </div>
      </LoadState>
    </div>
  );
}

type RolesView = "features" | "roles";

export default function AdminRoles() {
  const { can } = useAuth();
  const { t } = useTranslation();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const canManageRoles = can("roles.manage");
  const [pendingCount, setPendingCount] = useState(0);

  const rawTab = searchParams.get("tab");
  const activeView: RolesView =
    !canManageRoles || rawTab === "roles" || location.hash === "#role-governance"
      ? "roles"
      : "features";

  const selectView = (next: RolesView) => {
    const p = new URLSearchParams(searchParams);
    if (next === "features") p.delete("tab");
    else p.set("tab", "roles");
    setSearchParams(p, { replace: true });
  };

  if (!canManageRoles) {
    return (
      <div className="space-y-5">
        <PageHeader title={t("roles.title")} />
        <AdminSection id="role-governance" title="高级安全设置（防自授与双人审批）">
          <Governance />
        </AdminSection>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2.5" role="tablist" aria-label={t("roles.title")}>
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "features"}
          onClick={() => selectView("features")}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors",
            activeView === "features"
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <span>{t("featurePerms.tabFeatures")}</span>
          {pendingCount > 0 && <Badge tone="amber">{pendingCount} 待审</Badge>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "roles"}
          onClick={() => selectView("roles")}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors",
            activeView === "roles"
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <span>{t("featurePerms.tabRoles")}</span>
        </button>
      </div>

      {activeView === "features" ? (
        <EmployeeFeaturePermissionsView onPendingCountChange={setPendingCount} />
      ) : (
        <div className="space-y-6">
          <RoleList />
          <AdminSection
            id="role-governance"
            title="高级安全设置（防自授与双人审批）"
            desc="限制管理员直接给自己提权，或要求高危后台角色变更须经第二位管理员复核生效。"
          >
            <Governance />
          </AdminSection>
        </div>
      )}
    </div>
  );
}
