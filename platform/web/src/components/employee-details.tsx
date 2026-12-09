import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import { api, formatTime, type User } from "../lib/api";
import { org } from "../lib/organization";
import { useAction, useApi } from "../lib/use-api";
import { LoadState, QuotaBar } from "./api-ui";
import { Badge, Button, Card, CardHeader, inputCls, Notice } from "./ui";
import { QuotaEditor } from "./employee-quota";
import { useStore } from "../lib/store";
import { EmployeeAppointments } from "./employee-appointments";
import { EmployeeReporting } from "./employee-reporting";
import { AdminSection } from "./admin-section";
import { useAuth } from "../lib/auth";
import { useConfirm } from "../lib/confirm";

export function EmployeeDetails({
  user,
  canViewAppointments,
  canAssign,
  canManageAuth = canAssign,
  canSetQuota,
  onSaved,
}: {
  user: User;
  canViewAppointments: boolean;
  canAssign: boolean;
  canManageAuth?: boolean;
  canSetQuota: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { can } = useAuth();
  const confirm = useConfirm();
  const { busy, run } = useAction();
  const catalog = useApi(org.quotaModels);
  const canAuditTransfer = user.account_type !== "bot" && can("users.view", "users.manage", "roles.manage");
  const canManageIdentities = user.account_type !== "bot" && can("users.manage");
  const canCleanupTransfer = user.account_type !== "bot" && can("users.manage", "plugins.manage", "connections.manage", "roles.manage");
  const identities = useApi(() => (canAuditTransfer ? api.userIdentities(user.id) : Promise.resolve([])));
  const transferAudit = useApi(() => (canAuditTransfer ? api.userTransferAudit(user.id) : Promise.resolve({ assets: [], credentials: [], identities: [], features: [] })));
  const [editing, setEditing] = useState(false);
  const [addingIdent, setAddingIdent] = useState(false);
  const [identProvider, setIdentProvider] = useState("oidc");
  const [identIssuer, setIdentIssuer] = useState("");
  const [identExtId, setIdentExtId] = useState("");
  const available = (catalog.data?.models ?? []).filter(
    (m) => !user.allowed_models?.length || user.allowed_models.includes(m)
  );
  const leftoverAssets = transferAudit.data?.assets ?? [];
  const leftoverCreds = transferAudit.data?.credentials ?? [];
  const leftoverIdents = transferAudit.data?.identities ?? [];
  const leftoverFeatures = transferAudit.data?.features ?? [];
  const hasLeftovers = leftoverAssets.length > 0 || leftoverCreds.length > 0 || leftoverIdents.length > 0 || leftoverFeatures.length > 0;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-sm text-foreground">
        <span>{user.username}</span>
        <Badge tone={user.disabled ? "slate" : "green"}>{t(user.disabled ? "users.disabled" : "users.active")}</Badge>
        {user.department && <span className="text-muted-foreground">{user.department}</span>}
      </div>
      <Card>
        <CardHeader
          title={t("organization.manageQuota")}
          aside={
            canSetQuota &&
            !editing && (
              <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
                {t("quotas.adjust")}
              </Button>
            )
          }
        />
        <div className="px-5 pb-5">
          <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">{t("organization.monthUsage")}</dt>
              <dd className="text-foreground">{user.month_tokens.toLocaleString()} tokens</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("quotas.monthly")}</dt>
              <dd>
                <QuotaBar used={user.month_tokens} limit={user.monthly_token_limit} />
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("quotas.monthlyCost")}</dt>
              <dd className="text-foreground tabular-nums">
                ¥{((user.month_cost_fen ?? 0) / 100).toFixed(2)}
                {" / "}
                {user.monthly_cost_limit_fen === null || user.monthly_cost_limit_fen === undefined
                  ? t("quotas.unlimited")
                  : `¥${(user.monthly_cost_limit_fen / 100).toFixed(2)}`}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("quotas.expiry")}</dt>
              <dd className="text-foreground">{user.quota_expires_at ? formatTime(user.quota_expires_at) : t("quotas.noExpiry")}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("organization.actualModels")}</dt>
              <dd className="text-foreground">
                <LoadState loading={catalog.loading} error={catalog.error} onRetry={catalog.reload}>
                  {available.length ? available.join(" · ") : t("organization.noModels")}
                </LoadState>
              </dd>
            </div>
          </dl>
          {editing && catalog.data && (
            <div className="mt-4">
              <QuotaEditor
                user={user}
                models={[...new Set([...catalog.data.models, ...(user.allowed_models ?? [])])]}
                onSaved={() => {
                  setEditing(false);
                  onSaved();
                }}
                onCancel={() => setEditing(false)}
              />
            </div>
          )}
        </div>
      </Card>
      {canViewAppointments && user.account_type !== "bot" && (
        <Card>
          <CardHeader title={t("organization.assignments")} />
          <div className="px-5 pb-5">
            <EmployeeAppointments
              id={user.id}
              editable={canAssign}
              canManageAuth={canManageAuth}
              onSaved={() => {
                notify(t("organization.saved"));
                transferAudit.reload();
                onSaved();
              }}
            />
          </div>
        </Card>
      )}
      {hasLeftovers && (
        <Card>
          <CardHeader
            title={t("identity.transferTitle")}
            aside={
              canCleanupTransfer && (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={async () => {
                    if (!(await confirm({ kind: "revoke", description: t("identity.transferCleanupConfirm", { assets: leftoverAssets.length, creds: leftoverCreds.length, idents: leftoverIdents.length, features: leftoverFeatures.length }) }))) return;
                    const r = await run(() => api.userTransferCleanup(user.id, { all: true }));
                    notify(r.ok ? t("identity.transferCleanupOk", { assets: r.value.revoked_assets, creds: r.value.revoked_credentials, idents: r.value.revoked_identities, features: r.value.revoked_features ?? 0 }) : r.error);
                    if (r.ok) transferAudit.reload();
                  }}
                >
                  {t("identity.transferCleanupBtn")}
                </Button>
              )
            }
          />
          <div className="space-y-3 px-5 pb-5">
            <Notice tone="warn">{t("identity.transferDesc")}</Notice>
            {leftoverAssets.length > 0 && (
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">{t("identity.transferAssets", { count: leftoverAssets.length })}</div>
                <div className="flex flex-wrap gap-1.5">
                  {leftoverAssets.map((a) => (
                    <Badge key={a.asset_id} tone="amber">
                      {a.title}
                      {a.owner_department_name ? ` (${a.owner_department_name})` : ""}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
            {leftoverCreds.length > 0 && (
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">{t("identity.transferCreds", { count: leftoverCreds.length })}</div>
                <div className="flex flex-wrap gap-1.5">
                  {leftoverCreds.map((c) => (
                    <Badge key={c.asset_id} tone="red">
                      {c.title}
                      {c.hint ? ` (${c.hint})` : ""}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
            {leftoverIdents.length > 0 && (
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">{t("identity.transferIdents", { count: leftoverIdents.length })}</div>
                <div className="flex flex-wrap gap-1.5">
                  {leftoverIdents.map((id) => (
                    <Badge key={id.asset_id} tone="red">
                      {id.title} ({id.external_user_id})
                    </Badge>
                  ))}
                </div>
              </div>
            )}
            {leftoverFeatures.length > 0 && (
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">{t("identity.transferFeatures", { count: leftoverFeatures.length })}</div>
                <div className="flex flex-wrap gap-1.5">
                  {leftoverFeatures.map((fg) => (
                    <Badge key={fg.grant_id} tone="amber">
                      {fg.feature_name || fg.feature}
                      {fg.reason ? ` (${fg.reason})` : ""}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
      {canAuditTransfer && (
        <Card>
          <CardHeader
            title={t("identity.federationTitle")}
            aside={
              canManageIdentities && !addingIdent && (
                <Button size="sm" variant="secondary" onClick={() => setAddingIdent(true)}>
                  <Plus size={14} /> {t("identity.federationAdd")}
                </Button>
              )
            }
          />
          <div className="space-y-3 px-5 pb-5">
            {(identities.data ?? []).length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("identity.federationEmpty")}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {(identities.data ?? []).map((id) => (
                  <span key={id.id} className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-brand-50 px-2.5 py-0.5 text-xs text-brand-800">
                    <span className="font-medium">{id.provider.toUpperCase()}</span>
                    {id.issuer && <span className="text-brand-600/80">({id.issuer})</span>}
                    <span className="font-mono">{id.external_id}</span>
                    {canManageIdentities && (
                      <button
                        type="button"
                        disabled={busy}
                        className="ml-0.5 text-brand-600 hover:text-red-600"
                        title={t("identity.delete")}
                        onClick={async () => {
                          if (!(await confirm({ kind: "delete", description: t("identity.federationDeleteConfirm", { provider: id.provider.toUpperCase(), id: id.external_id }) }))) return;
                          const r = await run(() => api.deleteUserIdentity(user.id, id.id));
                          notify(r.ok ? t("identity.federationDeleted") : r.error);
                          if (r.ok) identities.reload();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
            {canManageIdentities && addingIdent && (
              <div className="grid gap-2 rounded-lg border border-neutral-200 bg-neutral-50/70 p-3 sm:grid-cols-[120px_1fr_1fr_auto]">
                <select className={inputCls} value={identProvider} onChange={(e) => setIdentProvider(e.target.value)} aria-label={t("identity.federationProvider")}>
                  {["oidc", "ldap", "feishu", "dingtalk", "wecom", "scim"].map((p) => (
                    <option key={p} value={p}>{p.toUpperCase()}</option>
                  ))}
                </select>
                <input
                  className={`${inputCls} font-mono text-xs`}
                  value={identIssuer}
                  onChange={(e) => setIdentIssuer(e.target.value)}
                  placeholder={t("identity.federationIssuer")}
                />
                <input
                  className={`${inputCls} font-mono text-xs`}
                  value={identExtId}
                  onChange={(e) => setIdentExtId(e.target.value)}
                  placeholder={t("identity.federationExternalId")}
                />
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={busy || !identExtId.trim()}
                    onClick={async () => {
                      const r = await run(() =>
                        api.addUserIdentity(user.id, {
                          provider: identProvider,
                          issuer: identIssuer.trim() || undefined,
                          external_id: identExtId.trim(),
                        })
                      );
                      notify(r.ok ? t("identity.federationAdded") : r.error);
                      if (r.ok) {
                        setIdentIssuer("");
                        setIdentExtId("");
                        setAddingIdent(false);
                        identities.reload();
                      }
                    }}
                  >
                    {t("identity.save")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAddingIdent(false)}>
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
      {user.account_type !== "bot" && can("users.manage", "roles.manage") && (
        <AdminSection id={"reporting-" + user.id} title={t("organization.team.reporting")}>
          <EmployeeReporting key={user.id} id={user.id} />
        </AdminSection>
      )}
    </div>
  );
}
