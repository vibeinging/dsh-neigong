import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatTokens } from "../../lib/api";
import { useApi } from "../../lib/use-api";
import { Card, CardHeader, PageHeader, Segmented, Stat, StatStrip } from "../../components/ui";
import { DailyBars } from "../../components/charts";
import { LoadState } from "../../components/api-ui";
import { buttonCls } from "../../components/ui";

const RANGES = ["7", "14", "30", "90"] as const;

/** 简单的数据表：第一列左对齐，其余右对齐的数字列。 */
function NumTable({
  head,
  rows,
  empty,
}: {
  head: string[];
  rows: { key: string; cells: ReactNode[] }[];
  empty: string;
}) {
  if (rows.length === 0) return <p className="px-5 pb-5 text-sm text-neutral-600">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="tbl">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={h} className={i === 0 ? "px-5 py-2" : "px-5 py-2 text-right"}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-t border-neutral-100">
              {r.cells.map((c, i) => (
                <td
                  key={i}
                  className={i === 0 ? "px-5 py-2.5" : "px-5 py-2.5 text-right text-neutral-900 tabular-nums"}
                >
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function AdminStats() {
  const { t } = useTranslation();
  const [days, setDays] = useState<(typeof RANGES)[number]>("14");
  const { data: s, error, loading, reload } = useApi(() => api.stats(Number(days)));
  // 切换时间范围后重新加载（首次加载由 useApi 自己发起）
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    reload();
  }, [days, reload]);

  const range = t("stats.days", { n: days });
  const dates = s?.daily.map((d) => d.date) ?? [];
  const errPct = s && s.totals.calls > 0 ? ((s.totals.call_errors / s.totals.calls) * 100).toFixed(1) : "0";
  return (
    <div id="model-usage">
      <PageHeader
        title={t("pages.admin-stats")}
        desc={t("pageDesc.admin-stats")}
        actions={
          <Link to="/report/monthly" target="_blank" className={buttonCls("secondary")}>
            {t("report.export")}
          </Link>
        }
      />
      <Segmented
        value={days}
        onChange={setDays}
        options={RANGES.map((d) => ({ value: d, label: t("stats.days", { n: d }) }))}
      />
      <LoadState loading={loading} error={error} onRetry={reload}>
        {s && (
          <div className="mt-4 space-y-4">
            <StatStrip>
              <Stat label={t("stats.calls")} value={s.totals.calls.toLocaleString()} />
              <Stat
                label={t("organization.failedCalls")}
                value={s.totals.call_errors.toLocaleString()}
                hint={errPct + "%"}
              />
              <Stat
                label={t("stats.tokens")}
                value={formatTokens(s.totals.tokens)}
                hint={t("stats.tokenDetails", {
                  reasoning: formatTokens(s.totals.reasoning_tokens),
                  cached: formatTokens(s.totals.cached_tokens),
                })}
              />
            </StatStrip>
            <Card>
              <CardHeader title={t("stats.dailyTokens")} aside={range} />
              <div className="px-5 pb-5">
                <DailyBars values={s.daily.map((d) => d.tokens)} dates={dates} unit="Token" />
              </div>
            </Card>
            <Card>
              <CardHeader title={t("stats.topModels")} aside={range} />
              <NumTable
                head={[t("stats.colModel"), t("stats.colCalls"), t("organization.failedCalls"), t("stats.colUsers"), t("stats.colTokens")]}
                empty={t("stats.empty")}
                rows={s.top_models.map((m) => ({
                  key: m.model,
                  cells: [m.model, m.calls.toLocaleString(), m.call_errors.toLocaleString(), m.users.toLocaleString(), formatTokens(m.tokens)],
                }))}
              />
            </Card>
            <Card>
              <CardHeader title={t("stats.departments")} aside={range} />
              <NumTable
                head={[t("stats.colDepartment"), t("stats.colCalls"), t("organization.failedCalls"), t("stats.colTokens")]}
                empty={t("stats.empty")}
                rows={s.departments.map((d) => ({
                  key: String(d.department_id),
                  cells: [d.department || t("stats.noDepartment"), d.calls.toLocaleString(), d.call_errors.toLocaleString(), formatTokens(d.tokens)],
                }))}
              />
            </Card>
          </div>
        )}
      </LoadState>
    </div>
  );
}
