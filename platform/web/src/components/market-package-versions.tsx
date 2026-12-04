import { useTranslation } from "react-i18next";
import {
  api,
  formatTime,
  type CatalogPlugin,
  type PackageVersion,
} from "../lib/api";
import { useApi } from "../lib/use-api";
import { LoadState } from "./api-ui";
import { StatusBadge } from "./status";
export function PackageVersions({
  plugin,
  busy,
  onYank,
  onRestore,
}: {
  plugin: CatalogPlugin;
  busy: boolean;
  onYank: (v: string) => void;
  onRestore: (v: string) => void;
}) {
  const { t } = useTranslation();
  const { data, loading, error, reload } = useApi(() =>
    api.adminPackage(plugin.name)
  );
  return (
    <LoadState loading={loading && !data} error={error} onRetry={reload}>
      <div className="overflow-x-auto">
        <table className="tbl tbl-compact">
          <thead>
            <tr>
              <th className="py-1 pr-4">{t("pluginsAdmin.colVersion")}</th>
              <th className="py-1 pr-4">{t("pluginsAdmin.colStatus")}</th>
              <th className="py-1 pr-4">{t("registry.plugins.publisher")}</th>
              <th className="py-1 pr-4">{t("registry.plugins.created")}</th>
              <th className="py-1 pr-4">{t("registry.plugins.note")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(data?.versions ?? []).map((v: PackageVersion) => (
              <tr key={v.version} className="border-t border-neutral-100">
                <td className="py-1.5 pr-4 font-mono text-neutral-800">
                  {v.version}
                  {data?.dist_tags.latest === v.version && (
                    <span className="ml-1 text-neutral-500">latest</span>
                  )}
                </td>
                <td className="py-1.5 pr-4">
                  <StatusBadge status={v.status} />
                  {v.status === "published" && data?.origin === "internal" && (
                    <span
                      className="ml-2 text-xs text-neutral-600"
                      title={v.sign_key_id}
                    >
                      {t(
                        v.sign_key_id
                          ? "registryAdmin.signed"
                          : "registryAdmin.unsigned"
                      )}
                    </span>
                  )}
                </td>
                <td className="py-1.5 pr-4 text-neutral-600">
                  {v.publisher || "—"}
                </td>
                <td className="py-1.5 pr-4 text-neutral-600 tabular-nums">
                  {formatTime(v.created_at)}
                </td>
                <td
                  className="max-w-64 truncate py-1.5 pr-4 text-neutral-600"
                  title={v.review_note}
                >
                  {v.review_note ||
                    (v.reviewer
                      ? t("registry.plugins.reviewedBy", { name: v.reviewer })
                      : "")}
                </td>
                <td className="py-1.5 text-right">
                  {v.status === "published" && (
                    <button
                      type="button"
                      disabled={busy}
                      className="text-neutral-600 hover:text-red-700"
                      onClick={() => onYank(v.version)}
                    >
                      {t("pluginsAdmin.yank")}
                    </button>
                  )}
                  {(v.status === "unpublished" || v.status === "rejected") && (
                    <button
                      type="button"
                      disabled={busy}
                      className="text-neutral-600 hover:text-neutral-900"
                      onClick={() => onRestore(v.version)}
                    >
                      {t("pluginsAdmin.restore")}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </LoadState>
  );
}
