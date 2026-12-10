import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, formatTime, type FeatureGrant, type FeaturePolicy, type FeatureRequestItem, type ScopedAdminGrant } from "../../lib/api";
import { departmentOptions, org } from "../../lib/organization";
import { useAuth } from "../../lib/auth";
import { useStore } from "../../lib/store";
import { useAction, useApi } from "../../lib/use-api";
import { useConfirm } from "@/lib/confirm";
import { ErrorNote, LoadState } from "../../components/api-ui";
import { Badge, Button, Card, CardHeader, Field, Segmented, cx, inputBase, inputCls } from "../../components/ui";

function isoAfterDays(days: number): string | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function targetTypeLabel(tt: FeatureGrant["target_type"]): string {
  switch (tt) {
    case "department": return "部门";
    case "project": return "项目组";
    case "global_role": return "全局角色";
    case "user": return "个人";
  }
}

function FeaturePoliciesAndGrants({ reloadSignal = 0 }: { reloadSignal?: number } = {}) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const { busy, run } = useAction();

  const policies = useApi(api.featurePolicies);
  const grants = useApi(() => api.featureGrants());
  const directory = useApi(org.directory);
  const roles = useApi(api.roles);
  const users = useApi(() => api.users());

  useEffect(() => {
    if (reloadSignal > 0) grants.reload();
  }, [reloadSignal]);

  const [selectedFeature, setSelectedFeature] = useState("creative.use");
  const [filterTarget, setFilterTarget] = useState("");

  const [targetType, setTargetType] = useState<FeatureGrant["target_type"]>("department");
  const [targetId, setTargetId] = useState<number>(0);
  const [effect, setEffect] = useState<"allow" | "deny">("allow");
  const [includeDesc, setIncludeDesc] = useState(true);
  const [scopedRoleId, setScopedRoleId] = useState<number>(0);
  const [boundScopeType, setBoundScopeType] = useState<"" | "department" | "project">("");
  const [boundScopeId, setBoundScopeId] = useState<number>(0);
  const [days, setDays] = useState<number>(0);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const deptList = useMemo(() => departmentOptions(directory.data?.departments ?? []), [directory.data]);
  const projectList = directory.data?.projects ?? [];
  const roleList = roles.data ?? [];
  const humanUsers = useMemo(() => (users.data ?? []).filter((u) => !u.disabled && u.account_type !== "bot"), [users.data]);

  const policyList = policies.data ?? [];
  const selectedPolicy = useMemo(
    () => policyList.find((p) => p.feature === selectedFeature) ?? policyList[0],
    [policyList, selectedFeature],
  );
  const activeFeatureCode = selectedPolicy?.feature ?? selectedFeature;

  const policyByCode = useMemo(() => {
    const m = new Map<string, FeaturePolicy>();
    for (const p of policyList) m.set(p.feature, p);
    return m;
  }, [policyList]);

  const grantCountsByFeature = useMemo(() => {
    const m = new Map<string, { allow: number; deny: number }>();
    for (const g of grants.data ?? []) {
      const cur = m.get(g.feature) ?? { allow: 0, deny: 0 };
      if (g.effect === "allow") cur.allow += 1;
      else cur.deny += 1;
      m.set(g.feature, cur);
    }
    return m;
  }, [grants.data]);

  const visibleGrants = useMemo(() => {
    return (grants.data ?? []).filter((g) => {
      if (g.feature !== activeFeatureCode) return false;
      if (filterTarget && g.target_type !== filterTarget) return false;
      return true;
    });
  }, [grants.data, activeFeatureCode, filterTarget]);

  const handleSelectFeature = (pol: FeaturePolicy) => {
    setSelectedFeature(pol.feature);
    setFilterTarget("");
    setError(null);
    setEffect(pol.default_mode === "all_except" ? "deny" : "allow");
  };

  const togglePolicyMode = async (pol: FeaturePolicy, nextMode: "whitelist" | "all_except") => {
    setEffect(nextMode === "all_except" ? "deny" : "allow");
    if (pol.default_mode === nextMode) return;
    setError(null);
    const r = await run(() => api.updateFeaturePolicy(pol.feature, { default_mode: nextMode, description: pol.description }));
    if (!r.ok) return setError(r.error);
    notify(t("featurePerms.policySaved", { name: pol.name || pol.feature }));
    policies.reload();
  };

  const createGrant = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!targetId) {
      setError("请选择要添加的对象");
      return;
    }
    const r = await run(() =>
      api.createFeatureGrant({
        feature: activeFeatureCode,
        target_type: targetType,
        target_id: targetId,
        effect,
        include_descendants: targetType === "department" || (targetType === "user" && boundScopeType === "department") ? includeDesc : false,
        scoped_role_id: (targetType === "department" || targetType === "project") && scopedRoleId > 0 ? scopedRoleId : null,
        bound_scope_type: targetType === "user" ? boundScopeType : "",
        bound_scope_id: targetType === "user" && boundScopeType ? boundScopeId : 0,
        expires_at: isoAfterDays(days),
        reason: reason.trim(),
      }),
    );
    if (!r.ok) return setError(r.error);
    notify(t("featurePerms.grantSaved"));
    setReason("");
    setTargetId(0);
    grants.reload();
  };

  const revokeGrant = async (g: FeatureGrant) => {
    const featName = policyByCode.get(g.feature)?.name || g.feature;
    const targetLabel = g.target_name || `${targetTypeLabel(g.target_type)} #${g.target_id}`;
    if (!(await confirm({ kind: "revoke", description: t("featurePerms.grantRevokeConfirm", { feature: featName, target: targetLabel }) }))) {
      return;
    }
    const r = await run(() => api.revokeFeatureGrant(g.id));
    if (!r.ok) return setError(r.error);
    notify(t("featurePerms.grantRevoked"));
    grants.reload();
  };

  const targetFieldLabel =
    targetType === "department" ? "选择部门"
      : targetType === "project" ? "选择项目组"
        : targetType === "user" ? "选择员工"
          : "选择全局角色";

  const selectedName = selectedPolicy?.name || activeFeatureCode;
  const isDefaultOpen = selectedPolicy?.default_mode === "all_except";

  return (
    <div className="space-y-5">
      <div className="space-y-2.5">
        <p className="text-xs leading-5 text-muted-foreground">{t("featurePerms.policiesDesc")}</p>
        <LoadState loading={policies.loading && !policies.data} error={policies.error} onRetry={policies.reload}>
          <div className="grid gap-3 md:grid-cols-2">
            {policyList.map((pol) => {
              const active = pol.feature === activeFeatureCode;
              const counts = grantCountsByFeature.get(pol.feature) ?? { allow: 0, deny: 0 };
              const openByDefault = pol.default_mode === "all_except";
              return (
                <button
                  key={pol.feature}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectFeature(pol)}
                  className={cx(
                    "flex flex-col justify-between gap-3 rounded-xl border p-4 text-left transition-all",
                    active
                      ? "border-brand-500 bg-brand-50/40 shadow-card ring-2 ring-brand-500/15 dark:border-brand-400 dark:bg-brand-500/10"
                      : "border-border bg-card hover:border-neutral-300 hover:bg-muted/30",
                  )}
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold text-foreground">{pol.name || pol.feature}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={openByDefault ? "green" : "slate"}>
                          {openByDefault ? "默认对全员开放" : "默认全员关闭"}
                        </Badge>
                        {counts.allow > 0 && <Badge tone="brand">开通名单 {counts.allow}</Badge>}
                        {counts.deny > 0 && <Badge tone="red">禁用名单 {counts.deny}</Badge>}
                      </div>
                    </div>
                    {pol.description && <p className="text-xs leading-5 text-muted-foreground">{pol.description}</p>}
                  </div>
                  <div className={cx("text-xs font-medium", active ? "text-brand-600 dark:text-brand-300" : "text-muted-foreground")}>
                    {active ? "当前正在配置此功能" : "点击管理此功能的默认状态与名单 →"}
                  </div>
                </button>
              );
            })}
          </div>
        </LoadState>
      </div>

      {selectedPolicy && (
        <Card>
          <CardHeader title={`「${selectedName}」开放范围设置`} />
          <div className="space-y-6 px-5 pb-6">
            {/* 第一步：全公司默认状态 */}
            <section className="space-y-3">
              <div>
                <div className="text-sm font-semibold text-foreground">第一步：全公司默认状态</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  决定未在下方特殊名单中单独点名的正式员工，默认能否使用「{selectedName}」。
                </p>
              </div>
              <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="全公司默认状态">
                {[
                  {
                    mode: "whitelist" as const,
                    title: "默认全员关闭（仅开通名单可用）",
                    desc: "适合按团队逐步推广：未点名的普通员工默认不可用，在下方「第二步」把允许使用的部门、项目组或个人加入开通名单。",
                  },
                  {
                    mode: "all_except" as const,
                    title: "默认对全员开放（禁用名单除外）",
                    desc: "适合全公司普惠开放：所有正式员工默认直接可用，仅需在下方「第二步」把需要限制的部门或个人加入禁用名单。",
                  },
                ].map((opt) => {
                  const checked = selectedPolicy.default_mode === opt.mode;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={busy}
                      onClick={() => void togglePolicyMode(selectedPolicy, opt.mode)}
                      className={cx(
                        "flex items-start gap-3 rounded-lg border p-3.5 text-left transition-colors disabled:opacity-50",
                        checked
                          ? "border-brand-500 bg-brand-50/45 dark:border-brand-400 dark:bg-brand-500/10"
                          : "border-border bg-muted/20 hover:border-neutral-300 hover:bg-muted/40",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cx(
                          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                          checked ? "border-brand-500 bg-brand-500" : "border-neutral-400 bg-card",
                        )}
                      >
                        {checked && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-foreground">{opt.title}</span>
                        <span className="mt-1 block text-xs leading-5 text-muted-foreground">{opt.desc}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* 第二步：添加特殊开通 / 禁用名单 */}
            <form onSubmit={createGrant} className="space-y-4 border-t border-border pt-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-foreground">第二步：添加特殊名单</div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    按部门、项目组或个人单独开通或禁用；多条规则重叠时，按「个人 &gt; 部门/项目组 &gt; 全局角色 &gt; 第一步默认状态」优先生效（同级禁用优先）。
                  </p>
                </div>
                <Segmented
                  value={effect}
                  onChange={setEffect}
                  options={[
                    { value: "allow", label: "加入开通名单（允许使用）" },
                    { value: "deny", label: "加入禁用名单（禁止使用）" },
                  ]}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="授权范围">
                  <select
                    className={inputCls}
                    value={targetType}
                    onChange={(e) => {
                      setTargetType(e.target.value as FeatureGrant["target_type"]);
                      setTargetId(0);
                      setScopedRoleId(0);
                      setBoundScopeType("");
                      setBoundScopeId(0);
                    }}
                  >
                    <option value="department">按部门</option>
                    <option value="project">按项目组</option>
                    <option value="user">按个人员工</option>
                    <option value="global_role">按全局角色</option>
                  </select>
                </Field>
                <Field label={targetFieldLabel}>
                  <select className={inputCls} value={targetId} onChange={(e) => setTargetId(Number(e.target.value))}>
                    <option value={0}>请选择…</option>
                    {targetType === "department" && deptList.map((d) => <option key={d.id} value={d.id}>{d.path}</option>)}
                    {targetType === "project" && projectList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    {targetType === "global_role" && roleList.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    {targetType === "user" && humanUsers.map((u) => <option key={u.id} value={u.id}>{u.display_name || u.username} ({u.username})</option>)}
                  </select>
                </Field>
                {(targetType === "department" || targetType === "project") && (
                  <Field label="限定组内角色（可选）">
                    <select className={inputCls} value={scopedRoleId} onChange={(e) => setScopedRoleId(Number(e.target.value))}>
                      <option value={0}>不限（覆盖该组全员）</option>
                      {roleList.map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                    </select>
                  </Field>
                )}
                {targetType === "user" && (
                  <Field label="调岗后是否自动收回">
                    <select
                      className={inputCls}
                      value={boundScopeType}
                      onChange={(e) => {
                        setBoundScopeType(e.target.value as "" | "department" | "project");
                        setBoundScopeId(0);
                      }}
                    >
                      <option value="">不绑定（调岗后保留，进入转岗复核）</option>
                      <option value="department">绑定所在部门（调离自动失效）</option>
                      <option value="project">绑定所在项目组（退出自动失效）</option>
                    </select>
                  </Field>
                )}
                <Field label="有效期限">
                  <select className={inputCls} value={days} onChange={(e) => setDays(Number(e.target.value))}>
                    <option value={0}>长期有效</option>
                    <option value={7}>7 天</option>
                    <option value={30}>30 天</option>
                    <option value={90}>90 天</option>
                    <option value={180}>180 天</option>
                  </select>
                </Field>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {targetType === "user" && boundScopeType && (
                  <Field label={boundScopeType === "department" ? "选择绑定的部门" : "选择绑定的项目组"}>
                    <select className={inputCls} value={boundScopeId} onChange={(e) => setBoundScopeId(Number(e.target.value))}>
                      <option value={0}>请选择…</option>
                      {boundScopeType === "department" && deptList.map((d) => <option key={d.id} value={d.id}>{d.path}</option>)}
                      {boundScopeType === "project" && projectList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </Field>
                )}
                <div className="sm:col-span-2">
                  <Field label="备注说明（可选）">
                    <input
                      className={inputCls}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder={effect === "allow" ? "例如：研发试点部门先行开通创造模式" : "例如：外包或实习账号暂不开放此能力"}
                    />
                  </Field>
                </div>
              </div>

              {(targetType === "department" || (targetType === "user" && boundScopeType === "department")) && (
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input type="checkbox" className="h-4 w-4 accent-primary" checked={includeDesc} onChange={(e) => setIncludeDesc(e.target.checked)} />
                  <span>同时覆盖下级子部门</span>
                </label>
              )}

              <ErrorNote>{error}</ErrorNote>
              <div className="pt-1">
                <Button type="submit" size="sm" disabled={busy || !targetId}>
                  {busy ? t("common.saving") : effect === "allow" ? "添加到开通名单" : "添加到禁用名单"}
                </Button>
              </div>
            </form>

            {/* 当前功能的生效名单 */}
            <section className="space-y-3 border-t border-border pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  当前「{selectedName}」的特殊名单（{visibleGrants.length}）
                </h3>
                <select className={`${inputBase} w-36`} value={filterTarget} onChange={(e) => setFilterTarget(e.target.value)}>
                  <option value="">全部范围</option>
                  <option value="department">部门</option>
                  <option value="project">项目组</option>
                  <option value="user">个人员工</option>
                  <option value="global_role">全局角色</option>
                </select>
              </div>

              <LoadState loading={grants.loading && !grants.data} error={grants.error} onRetry={grants.reload}>
                {visibleGrants.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-4 text-sm text-muted-foreground">
                    {isDefaultOpen
                      ? `当前未设置任何禁用名单——全公司正式员工均可直接使用「${selectedName}」。`
                      : `当前尚未添加任何开通名单——全公司普通员工暂不可使用「${selectedName}」（超级管理员除外；您可在上方添加开通对象，或在下方「委托部门 / 项目组负责人自管」中交给团队负责人管理）。`}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-border text-xs text-muted-foreground">
                        <tr>
                          <th className="py-2 pr-3">名单类型</th>
                          <th className="py-2 pr-3">适用对象</th>
                          <th className="py-2 pr-3">生效条件</th>
                          <th className="py-2 pr-3">有效期与备注</th>
                          <th className="py-2 text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {visibleGrants.map((g) => (
                          <tr key={g.id}>
                            <td className="py-2.5 pr-3">
                              <Badge tone={g.effect === "allow" ? "green" : "red"}>
                                {g.effect === "allow" ? "允许使用" : "禁止使用"}
                              </Badge>
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge tone="slate">{targetTypeLabel(g.target_type)}</Badge>
                                <span className="font-medium text-foreground">{g.target_name || `#${g.target_id}`}</span>
                              </div>
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {g.include_descendants && <Badge tone="brand">含子部门</Badge>}
                                {g.scoped_role_name && <Badge tone="slate">仅限角色：{g.scoped_role_name}</Badge>}
                                {g.bound_scope_type && (
                                  <Badge tone="amber">
                                    调离{g.bound_scope_type === "department" ? "部门" : "项目组"}「{g.bound_scope_name || `#${g.bound_scope_id}`}」自动失效
                                  </Badge>
                                )}
                                {!g.include_descendants && !g.scoped_role_name && !g.bound_scope_type && (
                                  <span className="text-xs text-muted-foreground">常规生效</span>
                                )}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                              <div>{g.expires_at ? `到期：${formatTime(g.expires_at)}` : "长期有效"}</div>
                              {g.reason && <div className="mt-0.5 text-foreground/80">{g.reason}</div>}
                            </td>
                            <td className="py-2.5 text-right">
                              <Button size="sm" variant="danger" disabled={busy} onClick={() => void revokeGrant(g)}>
                                移除
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </LoadState>
            </section>
          </div>
        </Card>
      )}
    </div>
  );
}

function ScopedDelegationsPanel() {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const { busy, run } = useAction();

  const policies = useApi(api.featurePolicies);
  const delegations = useApi(() => api.scopedAdmins());
  const directory = useApi(org.directory);
  const users = useApi(() => api.users());

  const [scopeType, setScopeType] = useState<"department" | "project">("department");
  const [scopeId, setScopeId] = useState<number>(0);
  const [userId, setUserId] = useState<number>(0);
  const [includeDesc, setIncludeDesc] = useState(true);
  const [selectedFeatures, setSelectedFeatures] = useState<string[]>(["creative.use"]);
  const [canApprove, setCanApprove] = useState(true);
  const [days, setDays] = useState<number>(0);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const deptList = useMemo(() => departmentOptions(directory.data?.departments ?? []), [directory.data]);
  const projectList = directory.data?.projects ?? [];
  const humanUsers = useMemo(() => (users.data ?? []).filter((u) => !u.disabled && u.account_type !== "bot"), [users.data]);

  const policyName = (code: string) => policies.data?.find((p) => p.feature === code)?.name || code;

  const toggleFeature = (code: string) => {
    setSelectedFeatures((prev) => (prev.includes(code) ? prev.filter((x) => x !== code) : [...prev, code]));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!scopeId || !userId || selectedFeatures.length === 0) {
      setError("请选择部门/项目组、受托人及至少一项可下放的功能权限");
      return;
    }
    const r = await run(() =>
      api.createScopedAdmin({
        user_id: userId,
        scope_type: scopeType,
        scope_id: scopeId,
        include_descendants: scopeType === "department" ? includeDesc : false,
        delegated_features: selectedFeatures,
        can_approve_requests: canApprove,
        expires_at: isoAfterDays(days),
        reason: reason.trim(),
      }),
    );
    if (!r.ok) return setError(r.error);
    notify(t("featurePerms.delegationSaved"));
    setReason("");
    delegations.reload();
  };

  const revoke = async (sg: ScopedAdminGrant) => {
    const name = sg.display_name || sg.username || `#${sg.user_id}`;
    const scope = sg.scope_name || `#${sg.scope_id}`;
    if (!(await confirm({ kind: "revoke", description: t("featurePerms.delegationRevokeConfirm", { name, scope }) }))) {
      return;
    }
    const r = await run(() => api.revokeScopedAdmin(sg.id));
    if (!r.ok) return setError(r.error);
    notify(t("featurePerms.delegationRevoked"));
    delegations.reload();
  };

  return (
    <div id="scoped-delegations" className="scroll-mt-6 space-y-5">
      <Card>
        <CardHeader title={t("featurePerms.delegationsTitle")} />
        <form onSubmit={submit} className="space-y-4 px-5 pb-5">
          <p className="text-xs leading-5 text-muted-foreground">{t("featurePerms.delegationsDesc")}</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="下放范围类型">
              <select
                className={inputCls}
                value={scopeType}
                onChange={(e) => {
                  setScopeType(e.target.value as "department" | "project");
                  setScopeId(0);
                }}
              >
                <option value="department">部门</option>
                <option value="project">项目组</option>
              </select>
            </Field>
            <Field label={scopeType === "department" ? "目标部门" : "目标项目组"}>
              <select className={inputCls} value={scopeId} onChange={(e) => setScopeId(Number(e.target.value))}>
                <option value={0}>请选择…</option>
                {scopeType === "department" && deptList.map((d) => <option key={d.id} value={d.id}>{d.path}</option>)}
                {scopeType === "project" && projectList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="受托人（须在该范围任职/成员中）">
              <select className={inputCls} value={userId} onChange={(e) => setUserId(Number(e.target.value))}>
                <option value={0}>请选择…</option>
                {humanUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name || u.username} ({u.username}){u.department ? ` · ${u.department}` : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="委派有效期">
              <select className={inputCls} value={days} onChange={(e) => setDays(Number(e.target.value))}>
                <option value={0}>长期有效（随转岗自动失效）</option>
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
                <option value={180}>180 天</option>
              </select>
            </Field>
          </div>

          <Field label="可管理的下放功能权限">
            <div className="flex flex-wrap gap-3 pt-1">
              {(policies.data ?? []).filter((p) => p.delegatable).map((p) => (
                <label key={p.feature} className="inline-flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-primary"
                    checked={selectedFeatures.includes(p.feature)}
                    onChange={() => toggleFeature(p.feature)}
                  />
                  <span>{p.name || p.feature}</span>
                </label>
              ))}
            </div>
          </Field>

          <div className="flex flex-wrap items-center gap-5">
            {scopeType === "department" && (
              <label className="inline-flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" className="h-4 w-4 accent-primary" checked={includeDesc} onChange={(e) => setIncludeDesc(e.target.checked)} />
                <span>覆盖下级子部门</span>
              </label>
            )}
            <label className="inline-flex items-center gap-2 text-sm text-foreground">
              <input type="checkbox" className="h-4 w-4 accent-primary" checked={canApprove} onChange={(e) => setCanApprove(e.target.checked)} />
              <span>允许审批本范围成员提交的功能申请</span>
            </label>
          </div>

          <Field label="委派备注（可选）">
            <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：研发部 AI 创造模式试点负责人" />
          </Field>

          <ErrorNote>{error}</ErrorNote>
          <div className="pt-1">
            <Button type="submit" size="sm" disabled={busy || !scopeId || !userId || selectedFeatures.length === 0}>
              {busy ? t("common.saving") : "保存委派"}
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        <CardHeader title={t("featurePerms.delegationsListTitle", { count: delegations.data?.length ?? 0 })} />
        <div className="px-5 pb-5">
          <LoadState loading={delegations.loading && !delegations.data} error={delegations.error} onRetry={delegations.reload}>
            {(delegations.data ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">暂未委派任何部门或项目组负责人。</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-border text-xs text-muted-foreground">
                    <tr>
                      <th className="py-2 pr-3">受托人</th>
                      <th className="py-2 pr-3">管辖范围</th>
                      <th className="py-2 pr-3">下放功能</th>
                      <th className="py-2 pr-3">有效期 / 备注</th>
                      <th className="py-2 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {(delegations.data ?? []).map((sg) => (
                      <tr key={sg.id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-foreground">{sg.display_name || sg.username || `#${sg.user_id}`}</div>
                          {sg.username && <div className="text-xs text-muted-foreground">{sg.username}</div>}
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="slate">{sg.scope_type === "department" ? "部门" : "项目组"}</Badge>
                            <span className="font-medium">{sg.scope_name || `#${sg.scope_id}`}</span>
                            {sg.include_descendants && <Badge tone="brand">含子部门</Badge>}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="flex flex-wrap gap-1">
                            {sg.delegated_features.map((f) => (
                              <Badge key={f} tone="green">{policyName(f)}</Badge>
                            ))}
                            {sg.can_approve_requests && <Badge tone="amber">可审批申请</Badge>}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                          <div>{sg.expires_at ? `到期：${formatTime(sg.expires_at)}` : "长期（随转岗自动失效）"}</div>
                          {sg.reason && <div className="mt-0.5 text-foreground/80">{sg.reason}</div>}
                        </td>
                        <td className="py-2.5 text-right">
                          <Button size="sm" variant="danger" disabled={busy} onClick={() => void revoke(sg)}>
                            收回委派
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </LoadState>
        </div>
      </Card>
    </div>
  );
}

function FeatureRequestsInbox({
  onApproved,
  onPendingCountChange,
}: {
  onApproved?: () => void;
  onPendingCountChange?: (count: number) => void;
} = {}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { notify, reloadPending } = useStore();
  const { busy, run } = useAction();

  const [showHistory, setShowHistory] = useState(false);
  const policies = useApi(api.featurePolicies);
  const reqs = useApi(() => api.adminFeatureRequests());
  const allReqs = reqs.data ?? [];
  const pendingReqs = useMemo(() => allReqs.filter((item) => item.status === "pending"), [allReqs]);
  const visibleReqs = showHistory ? allReqs : pendingReqs;
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [daysMap, setDaysMap] = useState<Record<number, number>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onPendingCountChange?.(pendingReqs.length);
  }, [pendingReqs.length, onPendingCountChange]);

  const policyName = (code: string) => policies.data?.find((p) => p.feature === code)?.name || code;

  const decide = async (item: FeatureRequestItem, action: "approve" | "reject") => {
    setError(null);
    const days = daysMap[item.id] ?? item.requested_days;
    const r = await run(() =>
      api.decideFeatureRequest(item.id, {
        action,
        note: notes[item.id] ?? "",
        ...(action === "approve" ? { days } : {}),
      }),
    );
    if (!r.ok) return setError(r.error);
    notify(action === "approve" ? t("featurePerms.requestApproved") : t("featurePerms.requestRejected"));
    reqs.reload();
    reloadPending();
    if (action === "approve") onApproved?.();
  };

  if (reqs.loading && !reqs.data) return null;

  if (pendingReqs.length === 0 && !showHistory) {
    return (
      <div id="feature-requests" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-5 py-3 text-sm">
        <span className="text-muted-foreground">
          暂无待审批的员工功能申请（员工在客户端提交申请后，会自动路由给对应部门负责人或在此处汇总）。
        </span>
        {allReqs.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setShowHistory(true)}>
            查看历史记录（{allReqs.length}）
          </Button>
        )}
      </div>
    );
  }

  return (
    <Card id="feature-requests" className="scroll-mt-6">
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            <span>{pendingReqs.length > 0 ? `待审批的员工申请（${pendingReqs.length}）` : "员工功能申请历史记录"}</span>
            {pendingReqs.length > 0 && <Badge tone="amber">{pendingReqs.length} 待审</Badge>}
          </span>
        }
        aside={
          <div className="flex items-center gap-2">
            {allReqs.length > pendingReqs.length && (
              <Button size="sm" variant="ghost" onClick={() => setShowHistory((v) => !v)}>
                {showHistory ? "仅看待审批" : `查看全部记录（${allReqs.length}）`}
              </Button>
            )}
            {pendingReqs.length === 0 && showHistory && (
              <Button size="sm" variant="ghost" onClick={() => setShowHistory(false)}>
                收起
              </Button>
            )}
          </div>
        }
      />
      <div className="space-y-3 px-5 pb-5">
        <ErrorNote>{error}</ErrorNote>
        <LoadState loading={reqs.loading && !reqs.data} error={reqs.error} onRetry={reqs.reload}>
          {visibleReqs.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无申请记录。</p>
          ) : (
            <ul className="space-y-2.5">
              {visibleReqs.map((item) => {
                const isSelf = user?.id === item.user_id;
                const isPending = item.status === "pending";
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-semibold text-foreground">{item.display_name || item.username || `#${item.user_id}`}</span>
                        <span className="text-muted-foreground">申请</span>
                        <span className="font-medium text-foreground">{policyName(item.feature)}</span>
                        <Badge tone={item.status === "approved" ? "green" : item.status === "rejected" ? "red" : item.status === "pending" ? "amber" : "slate"}>
                          {item.status === "pending" ? "待审批" : item.status === "approved" ? "已批准" : item.status === "rejected" ? "已驳回" : "已撤回"}
                        </Badge>
                        {item.scope_name && <Badge tone="slate">{item.scope_name}</Badge>}
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        理由：{item.reason} · 申请时长：{item.requested_days > 0 ? `${item.requested_days} 天` : "长期"} · {formatTime(item.created_at)}
                        {item.review_note ? ` · 审批备注：${item.review_note}` : ""}
                      </div>
                    </div>
                    {isPending && (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="number"
                          min={0}
                          max={365}
                          className={`${inputBase} w-20`}
                          title="批准天数（0 表示长期）"
                          value={daysMap[item.id] ?? item.requested_days}
                          onChange={(e) => setDaysMap((prev) => ({ ...prev, [item.id]: Number(e.target.value) }))}
                        />
                        <input
                          className={`${inputBase} w-44`}
                          placeholder="审批意见（可选）"
                          value={notes[item.id] ?? ""}
                          onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        />
                        <Button size="sm" disabled={busy || isSelf} title={isSelf ? "不能审批本人提交的申请" : undefined} onClick={() => void decide(item, "approve")}>
                          批准开通
                        </Button>
                        <Button size="sm" variant="secondary" disabled={busy || isSelf} onClick={() => void decide(item, "reject")}>
                          驳回
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </LoadState>
      </div>
    </Card>
  );
}

export function EmployeeFeaturePermissionsView({
  onPendingCountChange,
}: {
  onPendingCountChange?: (count: number) => void;
}) {
  const [grantsReloadKey, setGrantsReloadKey] = useState(0);
  return (
    <div className="space-y-6">
      <FeatureRequestsInbox
        onPendingCountChange={onPendingCountChange}
        onApproved={() => setGrantsReloadKey((k) => k + 1)}
      />
      <FeaturePoliciesAndGrants reloadSignal={grantsReloadKey} />
      <ScopedDelegationsPanel />
    </div>
  );
}
