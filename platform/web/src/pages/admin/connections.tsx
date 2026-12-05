import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { PackageOpen, Plus } from "lucide-react";
import { api } from "../../lib/api";
import { useApi } from "../../lib/use-api";
import { useStore } from "../../lib/store";
import { assetPath, scopeSummary } from "../../lib/hub";
import { LoadState } from "../../components/api-ui";
import { useScopeOptions } from "../../components/scope-dialog";
import { Badge, Button, Card, Notice, PageHeader, Empty } from "../../components/ui";
import { EeJwtKeysCard, PermissionLevelBadge } from "../../components/connection-identity";
import { InstallExtensionButton } from "../../components/extension-install";

const DEMO_CONN_READONLY_MSG = "当前为公开体验环境，暂不开放新增连接；3 分钟私有部署后即可接入任意企业内部系统。";

export default function AdminConnections() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { notify } = useStore();
  const hub = useApi(api.hub);
  const info = useApi(api.connectInfo);
  const authMethods = useApi(api.authMethods);
  const opts = useScopeOptions();
  const conns = (hub.data?.assets ?? []).filter((a) => a.kind === "connection");
  const isDemo = !!authMethods.data?.demo;
  const [demoTip, setDemoTip] = useState(false);

  const showDemoReadOnly = () => {
    setDemoTip(true);
    notify(DEMO_CONN_READONLY_MSG);
  };

  return (
    <div>
      <PageHeader
        title={t("connections.title")}
        desc={t("connections.desc")}
        actions={
          <div className="flex flex-wrap gap-2">
            {isDemo ? (
              <Button variant="secondary" onClick={showDemoReadOnly}>
                <PackageOpen size={15} /> {t("extensions.install")}
              </Button>
            ) : (
              <InstallExtensionButton />
            )}
            <Button onClick={() => (isDemo ? showDemoReadOnly() : navigate("/assets/new?kind=connection"))}>
              <Plus size={15} /> {t("connections.add")}
            </Button>
          </div>
        }
      />
      {demoTip && (
        <Notice role="status" className="mb-4">
          {DEMO_CONN_READONLY_MSG}
        </Notice>
      )}
      {info.data && (
        <p className="mb-4 text-sm text-neutral-600">
          {t("asset.howConnection", { server: info.data.server_name, slug: "<…>" })}
        </p>
      )}
      <Card>
        <LoadState loading={hub.loading && !hub.data} error={hub.data ? null : hub.error} onRetry={hub.reload}>
          {conns.length === 0 ? (
            <Empty>{t("connections.empty")}</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl max-sm:min-w-[36rem]">
                <thead>
                  <tr>
                    <th className="px-5 py-2.5">{t("connections.colName")}</th>
                    <th className="px-5 py-2.5">{t("connections.colType")}</th>
                    <th className="px-5 py-2.5">{t("identity.permLevelTitle")}</th>
                    <th className="px-5 py-2.5 text-right">{t("connections.colTools")}</th>
                    <th className="px-5 py-2.5 text-right">{t("connections.colUses")}</th>
                    <th className="px-5 py-2.5">{t("connections.colScope")}</th>
                    <th className="px-5 py-2.5">{t("connections.colStatus")}</th>
                  </tr>
                </thead>
                <tbody>
                  {conns.map((c) => (
                    <tr
                      key={c.id}
                      className="cursor-pointer border-t border-neutral-100 hover:bg-neutral-50"
                      onClick={(e) => {
                        if ((e.target as HTMLElement).closest("a, button, input")) return;
                        navigate(assetPath(c.id));
                      }}
                    >
                      <td className="px-5 py-3">
                        <Link to={assetPath(c.id)} className="font-medium text-neutral-900 hover:underline">
                          {c.spec.title}
                        </Link>
                        <div className="font-mono text-xs text-neutral-500">
                          {c.slug}
                          {c.spec.extension && <span className="ml-2">{c.spec.extension.id}@{c.spec.extension.version}</span>}
                        </div>
                      </td>
                      <td className="px-5 py-3 text-neutral-700">{c.spec.type === "desktop" ? t("connections.typeDesktop") : c.spec.type === "openapi" ? t("connections.typeOpenapi") : t("connections.typeMcp")}</td>
                      <td className="px-5 py-3">
                        <PermissionLevelBadge level={c.permission_level} />
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums">
                        {c.tools} / {c.tools_total}
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums">{c.uses.toLocaleString()}</td>
                      <td className="px-5 py-3 text-neutral-700">
                        {scopeSummary(t, c.scope, opts.roleName)}
                        {c.delivery === "auto" && (
                          <span className="ml-2">
                            <Badge tone="brand">{t("hub.autoBadge")}</Badge>
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3">
                        {c.status === "unpublished" ? <Badge tone="red">{t("hub.unpublishedBadge")}</Badge> : <Badge tone="green">{t("users.active")}</Badge>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </LoadState>
      </Card>
      {conns.some((c) => c.spec.user_auth?.mode === "ee_jwt") && <EeJwtKeysCard />}
    </div>
  );
}
