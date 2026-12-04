import { useTranslation } from "react-i18next";
import { AdminSection } from "../../components/admin-section";
import { WriteConfirmSettings } from "../../components/write-confirm-settings";
import { Card, PageHeader } from "../../components/ui";
import BrandSettings from "./brand-settings";
import ConnectSettings from "./connect-settings";

/** 企业信息与终端治理：网页企业名称与 logo、写操作服务端确认、Agent 终端接入与令牌策略。 */
export default function AdminBrand() {
  const { t } = useTranslation();
  return (
    <div className="max-w-4xl space-y-5">
      <PageHeader title={t("pages.admin-brand")} desc={t("pageDesc.admin-brand")} />
      <Card className="p-6">
        <BrandSettings />
      </Card>
      <AdminSection id="settings-write-confirm" title={t("writeConfirm.title")} desc={t("writeConfirm.desc")} defaultOpen>
        <WriteConfirmSettings />
      </AdminSection>
      <AdminSection id="settings-connect" title={t("connectAdmin.title")} desc={t("connectAdmin.desc")}>
        <ConnectSettings />
      </AdminSection>
    </div>
  );
}
