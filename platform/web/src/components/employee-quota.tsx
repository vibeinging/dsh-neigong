import { useState, type FormEvent } from "react";
import { api, type User } from "../lib/api";
import { useStore } from "../lib/store";
import { useAction } from "../lib/use-api";
import { ErrorNote } from "./api-ui";
import { Button, Field, inputCls } from "./ui";
import { useTranslation } from "react-i18next";
import { DatePicker } from "@/components/pickers";

/** ISO 时间转本地日期输入框的 YYYY-MM-DD。 */
function toDateInput(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function QuotaEditor({ user, models, onSaved, onCancel }: { user: User; models: string[]; onSaved: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const [limitWan, setLimitWan] = useState(user.monthly_token_limit === null ? "" : String(user.monthly_token_limit / 10_000));
  const [costYuan, setCostYuan] = useState(
    user.monthly_cost_limit_fen === null || user.monthly_cost_limit_fen === undefined
      ? ""
      : String(Number((user.monthly_cost_limit_fen / 100).toFixed(2))),
  );
  const [allowed, setAllowed] = useState<string[]>(user.allowed_models ?? []);
  const [expires, setExpires] = useState(toDateInput(user.quota_expires_at));
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const limit = limitWan.trim() === "" ? null : Math.round(Number(limitWan) * 10_000);
    if (limit !== null && (!Number.isFinite(limit) || limit < 0)) return setError(t("quotas.invalid"));
    const costLimitFen = costYuan.trim() === "" ? null : Math.round(Number(costYuan) * 100);
    if (costLimitFen !== null && (!Number.isFinite(costLimitFen) || costLimitFen < 0)) return setError(t("quotas.invalidCost"));
    const r = await run(() =>
      api.updateUserQuota(user.id, {
        monthly_token_limit: limit,
        monthly_cost_limit_fen: costLimitFen,
        // 都不勾选表示允许全部模型
        allowed_models: allowed.length ? allowed : null,
        // 日期输入取当天结束（本地时间）
        quota_expires_at: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
      }),
    );
    if (!r.ok) return setError(r.error);
    notify(t("quotas.updated", { name: user.username }));
    onSaved();
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-md bg-neutral-50 p-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label={t("quotas.monthly")} hint={t("quotas.monthlyHint")}>
          <input
            className={inputCls}
            inputMode="decimal"
            value={limitWan}
            onChange={(e) => setLimitWan(e.target.value)}
            placeholder={t("quotas.monthlyPlaceholder")}
          />
        </Field>
        <Field label={t("quotas.monthlyCost")} hint={t("quotas.monthlyCostHint")}>
          <input
            className={inputCls}
            inputMode="decimal"
            value={costYuan}
            onChange={(e) => setCostYuan(e.target.value)}
            placeholder={t("quotas.monthlyCostPlaceholder")}
          />
        </Field>
        <Field label={t("quotas.expiry")} hint={t("quotas.expiryHint")}>
          <DatePicker value={expires} onChange={setExpires} futureOnly />
        </Field>
      </div>
      {models.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-neutral-700">{t("quotas.allowedModels")}</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {models.map((m) => (
              <label key={m} className="flex items-center gap-2 text-sm text-neutral-800">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-neutral-900"
                  checked={allowed.includes(m)}
                  onChange={(e) => setAllowed((xs) => (e.target.checked ? [...xs, m] : xs.filter((x) => x !== m)))}
                />
                {m}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-neutral-600">{t("quotas.allModelsNote")}</p>
        </fieldset>
      )}
      <ErrorNote>{error}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? t("common.saving") : t("quotas.save")}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={() => { setLimitWan(""); setCostYuan(""); }}>
          {t("quotas.setUnlimited")}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={() => { setLimitWan("0"); setCostYuan("0"); }}>
          {t("quotas.suspend")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}
