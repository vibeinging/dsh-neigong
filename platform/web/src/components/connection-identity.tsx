import { useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound, RefreshCw, ShieldAlert, ShieldCheck, Trash2, Upload } from "lucide-react";
import { api, formatTime, type AssetSpec, type HubAsset, type IdentityMap, type MyCredential, type UserAuth } from "../lib/api";
import { useAction, useApi } from "../lib/use-api";
import { extApi } from "../lib/ext-api";
import { useStore } from "../lib/store";
import { useConfirm } from "../lib/confirm";
import { Badge, Button, Card, CardHeader, CopyBox, cx, Empty, Field, inputCls, Notice, PasswordInput, Segmented } from "./ui";

// 按员工本人的身份调用企业系统（docs/plugins.md §7）：连接编辑页的设置、员工自己的凭据、外部账号映射和签名密钥。

const textareaCls = "w-full rounded-md border border-neutral-300 bg-card px-3 py-2 text-sm outline-none placeholder:text-neutral-500 focus:border-brand-500 focus:ring-2 focus:ring-brand-100";
const CLAIMS = ["dept", "departments", "roles", "idp_sub", "ext_id", "fields"] as const;

/** 连接保权等级徽章（L3 按人实名保权 / L2 网关锁权 / L1 共享只读 / L0 共享写未锁权风险）。 */
export function PermissionLevelBadge({ level }: { level?: HubAsset["permission_level"] }) {
  const { t } = useTranslation();
  if (!level) return null;
  const tone =
    level === "l3_user_identity"
      ? "green"
      : level === "l2_gateway_lock"
        ? "brand"
        : level === "l0_shared_write_risk"
          ? "red"
          : "slate";
  return (
    <Badge tone={tone}>
      {level === "l0_shared_write_risk" && <ShieldAlert size={12} className="mr-1 inline-block" />}
      {t(`identity.permLevels.${level}`)}
    </Badge>
  );
}

/** 连接编辑页里「员工身份」与「外部系统账号映射」这两段。 */
export function UserAuthFields({ spec, set, slug }: { spec: AssetSpec; set: (p: Partial<AssetSpec>) => void; slug: string }) {
  const { t } = useTranslation();
  const ua = spec.user_auth;
  const im = spec.identity_map;
  const mode = ua?.mode ?? "none";
  const mapMode = im?.mode ?? "none";
  const info = useApi(api.eeJwtInfo);
  const [fieldKeysDraft, setFieldKeysDraft] = useState<string | null>(null);
  const patch = (p: Partial<UserAuth>) => set({ user_auth: { ...(ua ?? { mode: "ee_jwt" }), ...p } });
  const patchMap = (p: Partial<IdentityMap>) => {
    const next: IdentityMap = { ...(im ?? {}), ...p };
    if (next.impersonate_header?.trim() && next.mode === "username") {
      next.mode = "explicit";
    }
    if ((!next.mode || next.mode === "none") && !next.require_mapped && !next.impersonate_header?.trim()) {
      set({ identity_map: undefined });
      return;
    }
    set({ identity_map: next });
  };
  const hasImpersonate = !!im?.impersonate_header?.trim();
  const fieldKeysValue = fieldKeysDraft ?? (ua?.field_keys?.join(", ") ?? "");
  return (
    <>
      <Field label={t("identity.mode")} hint={t("identity.modeHint")}>
        <Segmented
          value={mode}
          onChange={(v) => set({ user_auth: v === "none" ? undefined : { mode: v, header: ua?.header } })}
          options={[
            { value: "none", label: t("identity.none") },
            { value: "ee_jwt", label: t("identity.eeJwt") },
            { value: "user_secret", label: t("identity.userSecret") },
          ]}
        />
      </Field>
      {ua && (
        <div className="space-y-4 rounded-lg border border-neutral-200 bg-neutral-50/60 p-4">
          <p className="text-[13px] leading-relaxed text-neutral-600">{t(ua.mode === "ee_jwt" ? "identity.eeJwtDesc" : "identity.userSecretDesc")}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("identity.header")} hint={t("identity.headerHint")}>
              <input className={cx(inputCls, "font-mono")} value={ua.header ?? ""} onChange={(e) => patch({ header: e.target.value })} placeholder="Authorization: Bearer …" />
            </Field>
            {ua.mode === "ee_jwt" && (
              <Field label={t("identity.audience")} hint={t("identity.audienceHint")}>
                <input className={cx(inputCls, "font-mono")} value={ua.audience ?? ""} onChange={(e) => patch({ audience: e.target.value })} placeholder={slug || "oa"} />
              </Field>
            )}
          </div>
          {ua.mode === "ee_jwt" ? (
            <>
              <Field label={t("identity.claims")} hint={t("identity.claimsHint")}>
                <div className="flex flex-wrap gap-x-5 gap-y-2">
                  {CLAIMS.map((c) => {
                    const on = ua.claims?.includes(c) ?? false;
                    return (
                      <label key={c} className="flex items-center gap-2 text-sm text-neutral-800">
                        <input
                          type="checkbox"
                          className="size-4 accent-brand-600"
                          checked={on}
                          onChange={() => {
                            const nextClaims = on ? (ua.claims ?? []).filter((x) => x !== c) : [...(ua.claims ?? []), c];
                            patch({ claims: nextClaims, ...(c === "fields" && on ? { field_keys: undefined } : {}) });
                          }}
                        />
                        {t(`identity.claim.${c}`)}
                      </label>
                    );
                  })}
                </div>
              </Field>
              {ua.claims?.includes("fields") && (
                <Field label={t("identity.fieldKeys")} hint={t("identity.fieldKeysHint")}>
                  <input
                    className={cx(inputCls, "font-mono")}
                    value={fieldKeysValue}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setFieldKeysDraft(raw);
                      const keys = raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
                      patch({ field_keys: keys.length ? keys : undefined });
                    }}
                    onBlur={() => setFieldKeysDraft(null)}
                    placeholder={t("identity.fieldKeysPlaceholder")}
                  />
                </Field>
              )}
              {info.data && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 text-xs text-neutral-500">{t("identity.issuer")}</div>
                    <CopyBox text={info.data.issuer} wrap />
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-neutral-500">{t("identity.jwks")}</div>
                    <CopyBox text={info.data.jwks_url} wrap />
                  </div>
                </div>
              )}
            </>
          ) : (
            <Field label={t("identity.hint")} hint={t("identity.hintHint")}>
              <textarea className={cx(textareaCls, "h-16")} value={ua.hint ?? ""} onChange={(e) => patch({ hint: e.target.value })} placeholder={t("identity.hintPlaceholder")} />
            </Field>
          )}
        </div>
      )}
      <div className="space-y-3 rounded-lg border border-neutral-200 bg-neutral-50/40 p-4">
        <div>
          <div className="text-sm font-medium text-neutral-900">{t("identity.extMapTitle")}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-neutral-600">{t("identity.extMapHint")}</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("identity.extMapMode")} hint={hasImpersonate ? t("identity.extMapNoUsername") : undefined}>
            <select
              className={inputCls}
              value={mapMode}
              onChange={(e) => patchMap({ mode: e.target.value as IdentityMap["mode"] })}
            >
              {(["none", "explicit", "user_field", "email", "username"] as const).map((m) => (
                <option key={m} value={m} disabled={hasImpersonate && m === "username"}>
                  {t(`identity.extMapModes.${m}`)}
                </option>
              ))}
            </select>
          </Field>
          {mapMode === "user_field" && (
            <Field label={t("identity.extMapFieldKey")}>
              <input
                className={cx(inputCls, "font-mono")}
                value={im?.field_key ?? ""}
                onChange={(e) => patchMap({ field_key: e.target.value })}
                placeholder={t("identity.extMapFieldKeyPlaceholder")}
              />
            </Field>
          )}
          <Field label={t("identity.extMapImpersonateHeader")} hint={t("identity.extMapImpersonateHint")}>
            <input
              className={cx(inputCls, "font-mono")}
              value={im?.impersonate_header ?? ""}
              onChange={(e) => patchMap({ impersonate_header: e.target.value })}
              placeholder={t("identity.extMapImpersonatePlaceholder")}
            />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm text-neutral-800">
          <input
            type="checkbox"
            className="size-4 accent-brand-600"
            checked={!!im?.require_mapped || !!im?.impersonate_header?.trim()}
            disabled={!!im?.impersonate_header?.trim()}
            onChange={(e) => patchMap({ require_mapped: e.target.checked })}
          />
          {t("identity.extMapRequire")}
        </label>
      </div>
    </>
  );
}

/** 连接详情页上员工看到的「我的凭据」。 */
export function MyCredentialCard({ assetId, cred, reload }: { assetId: number; cred: MyCredential; reload: () => void }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const [secret, setSecret] = useState("");
  if (cred.mode === "ee_jwt") {
    return (
      <Card>
        <CardHeader title={t("identity.mineTitle")} aside={<Badge tone="green">{t("identity.asYou")}</Badge>} />
        <p className="flex items-start gap-2 px-5 pb-5 text-sm text-neutral-600">
          <ShieldCheck size={16} className="mt-0.5 shrink-0 text-neutral-400" />
          {t("identity.mineEeJwt")}
        </p>
      </Card>
    );
  }
  if (cred.mode === "oauth") {
    return (
      <Card data-oauth-card>
        <CardHeader
          title={t("identity.mineTitle")}
          aside={cred.filled ? <Badge tone="green">{t("identityOAuth.authorized")}</Badge> : <Badge tone="amber">{t("identityOAuth.notAuthorized")}</Badge>}
        />
        <div className="space-y-3 px-5 pb-5">
          <p className="text-sm text-neutral-600">{t("identityOAuth.mine")}</p>
          {cred.hint && <Notice>{cred.hint}</Notice>}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={async () => {
                const r = await run(() => extApi.oauthStart(assetId));
                if (!r.ok) return notify(r.error);
                window.location.assign(r.value.url);
              }}
            >
              <ShieldCheck size={14} /> {cred.filled ? t("identityOAuth.reauthorize") : t("identityOAuth.authorize")}
            </Button>
            {cred.filled && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={async () => {
                  if (!(await confirm({ kind: "revoke", description: t("identityOAuth.revokeConfirm") }))) return;
                  const r = await run(() => api.deleteMyCredential(assetId));
                  notify(r.ok ? t("identityOAuth.revoked") : r.error);
                  if (r.ok) reload();
                }}
              >
                <Trash2 size={14} /> {t("identityOAuth.revoke")}
              </Button>
            )}
          </div>
          {cred.filled && cred.updated_at && <p className="text-xs text-neutral-500">{t("identity.updatedAt", { time: formatTime(cred.updated_at) })}</p>}
        </div>
      </Card>
    );
  }
  const save = async () => {
    const r = await run(() => api.setMyCredential(assetId, secret.trim()));
    notify(r.ok ? t("identity.saved") : r.error);
    if (r.ok) {
      setSecret("");
      reload();
    }
  };
  return (
    <Card>
      <CardHeader
        title={t("identity.mineTitle")}
        aside={cred.filled ? <Badge tone="green">{t("identity.filled", { tail: cred.tail })}</Badge> : <Badge tone="amber">{t("identity.notFilled")}</Badge>}
      />
      <div className="space-y-3 px-5 pb-5">
        <p className="text-sm text-neutral-600">{t("identity.mineSecret")}</p>
        {cred.hint && <Notice>{cred.hint}</Notice>}
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-64">
            <PasswordInput
              label={t("identity.mineTitle")}
              className={inputCls}
              autoComplete="new-password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={cred.filled ? t("identity.replacePlaceholder") : t("identity.fillPlaceholder")}
            />
          </div>
          <Button disabled={busy || !secret.trim()} onClick={() => void save()}>
            <KeyRound size={14} /> {cred.filled ? t("identity.replace") : t("identity.save")}
          </Button>
          {cred.filled && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={async () => {
                if (!(await confirm({ kind: "delete", description: t("identity.deleteConfirm") }))) return;
                const r = await run(() => api.deleteMyCredential(assetId));
                notify(r.ok ? t("identity.deleted") : r.error);
                if (r.ok) reload();
              }}
            >
              <Trash2 size={14} /> {t("identity.delete")}
            </Button>
          )}
        </div>
        {cred.filled && cred.updated_at && <p className="text-xs text-neutral-500">{t("identity.updatedAt", { time: formatTime(cred.updated_at) })}</p>}
      </div>
    </Card>
  );
}

/** 连接详情页上管理员看到的：哪些员工填了自己的凭据，可以逐个收回。看不到凭据内容。 */
export function CredentialHolders({ assetId }: { assetId: number }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const list = useApi(() => api.connCredentials(assetId));
  const holders = list.data ?? [];
  return (
    <Card>
      <CardHeader title={t("identity.holdersTitle")} aside={<span className="text-xs text-neutral-500">{t("identity.holdersCount", { count: holders.length })}</span>} />
      {holders.length === 0 ? (
        <Empty compact title={t("identity.holdersEmpty")}>{t("identity.holdersEmptyDesc")}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="tbl">
            <tbody>
              {holders.map((h) => (
                <tr key={h.user_id} className="border-t border-neutral-100">
                  <td className="px-5 py-2">
                    <div className="text-neutral-900">{h.display_name || h.username}</div>
                    <div className="text-xs text-neutral-500">{[h.username, h.department].filter(Boolean).join(" · ")}</div>
                  </td>
                  <td className="px-5 py-2 whitespace-nowrap text-neutral-600 tabular-nums">{formatTime(h.updated_at)}</td>
                  <td className="px-5 py-2 text-right">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={async () => {
                        if (!(await confirm({ kind: "revoke", description: t("identity.revokeConfirm", { name: h.display_name || h.username }) }))) return;
                        const r = await run(() => api.revokeConnCredential(assetId, h.user_id));
                        notify(r.ok ? t("identity.revoked", { name: h.display_name || h.username }) : r.error);
                        if (r.ok) list.reload();
                      }}
                    >
                      {t("identity.revoke")}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** 连接详情页上的「外部账号映射表」管理卡片（支持查看、CSV 批量导入与单条解绑）。 */
export function ConnectionIdentityMappings({ assetId }: { assetId: number }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const list = useApi(() => api.connIdentities(assetId));
  const [csvText, setCsvText] = useState("");
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const items = list.data ?? [];

  const doBulk = async () => {
    setImportErrors([]);
    const r = await run(() => api.bulkConnIdentities(assetId, { csv: csvText }));
    if (!r.ok) return notify(r.error);
    notify(t("identity.mappingsImportOk", { count: r.value.upserted }));
    setImportErrors(r.value.errors ?? []);
    if (r.value.upserted > 0) {
      setCsvText("");
      list.reload();
    }
  };

  return (
    <Card>
      <CardHeader title={t("identity.mappingsTitle")} aside={<span className="text-xs text-neutral-500">{t("identity.mappingsCount", { count: items.length })}</span>} />
      <div className="space-y-4 px-5 pb-5">
        <div className="space-y-2">
          <p className="text-xs text-neutral-600">{t("identity.mappingsEmptyDesc")}</p>
          <textarea
            className={cx(textareaCls, "h-20 font-mono text-xs")}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            placeholder={t("identity.mappingsCsvPlaceholder")}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" disabled={busy || !csvText.trim()} onClick={() => void doBulk()}>
              <Upload size={14} /> {t("identity.mappingsImportBtn")}
            </Button>
          </div>
          {importErrors.length > 0 && (
            <Notice tone="warn">{importErrors.slice(0, 5).join("；")}</Notice>
          )}
        </div>
        {items.length === 0 ? (
          <Empty compact title={t("identity.mappingsEmpty")} />
        ) : (
          <div className="overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="px-3 py-2">{t("identity.mappingsColUser")}</th>
                  <th className="px-3 py-2">{t("identity.mappingsColExtId")}</th>
                  <th className="px-3 py-2">{t("identity.mappingsColExtDept")}</th>
                  <th className="px-3 py-2 text-right" />
                </tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={it.user_id} className="border-t border-neutral-100">
                    <td className="px-3 py-2">
                      <div className="text-neutral-900">{it.display_name || it.username}</div>
                      <div className="text-xs text-neutral-500">{[it.username, it.department].filter(Boolean).join(" · ")}</div>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-neutral-800">
                      {it.external_user_id}
                      {it.external_username && <span className="ml-2 text-neutral-500">({it.external_username})</span>}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-neutral-600">{it.external_dept_id || "—"}</td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={async () => {
                          const label = it.display_name || it.username || String(it.user_id);
                          if (!(await confirm({ kind: "delete", description: t("identity.mappingsDeleteConfirm", { name: label }) }))) return;
                          const r = await run(() => api.deleteConnIdentity(assetId, it.user_id));
                          notify(r.ok ? t("identity.mappingsDeleted", { name: label }) : r.error);
                          if (r.ok) list.reload();
                        }}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}

/** 企业连接页上的 ee_jwt 签名密钥：签发方、JWKS 地址、钥匙列表、轮换。 */
export function EeJwtKeysCard() {
  const { t } = useTranslation();
  const { notify } = useStore();
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const info = useApi(api.eeJwtInfo);
  if (!info.data) return null;
  const d = info.data;
  return (
    <Card className="mt-6">
      <CardHeader
        title={t("identity.keysTitle")}
        aside={
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={async () => {
              if (!(await confirm({ kind: "rotate", description: t("identity.rotateConfirm", { minutes: Math.round(d.rotate_delay_seconds / 60) }) }))) return;
              const r = await run(api.rotateEeJwt);
              notify(r.ok ? t("identity.rotated") : r.error);
              if (r.ok) info.reload();
            }}
          >
            <RefreshCw size={14} /> {t("identity.rotate")}
          </Button>
        }
      />
      <div className="space-y-4 px-5 pb-5">
        <p className="text-sm text-neutral-600">{t("identity.keysDesc", { minutes: Math.round(d.lifetime_seconds / 60) })}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className="mb-1 text-xs text-neutral-500">{t("identity.issuer")}</div>
            <CopyBox text={d.issuer} wrap />
          </div>
          <div>
            <div className="mb-1 text-xs text-neutral-500">{t("identity.jwks")}</div>
            <CopyBox text={d.jwks_url} wrap />
          </div>
        </div>
        <ul className="space-y-1.5 text-sm">
          {d.keys.map((k) => (
            <li key={k.kid} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-mono text-xs text-neutral-800">{k.kid}</span>
              {k.state === "active" && <Badge tone="green">{t("identity.keyActive")}</Badge>}
              {k.state === "pending" && <Badge tone="amber">{t("identity.keyPending", { time: formatTime(k.active_at) })}</Badge>}
              {k.state === "retired" && <Badge>{t("identity.keyRetired")}</Badge>}
              <span className="text-xs text-neutral-500">{t("identity.keyCreated", { time: formatTime(k.created_at) })}</span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}
