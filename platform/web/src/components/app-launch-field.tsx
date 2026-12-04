import { useTranslation } from "react-i18next";
import type { AssetSpec } from "../lib/api";
import { Field, Segmented } from "./ui";

export type AppLaunch = NonNullable<AssetSpec["launch"]>;

export function AppLaunchField({ value, onChange }: { value: AppLaunch; onChange: (mode: AppLaunch) => void }) {
  const { t } = useTranslation();
  return (
    <Field label={t("editor.launch")} hint={value === "dedicated" ? t("editor.dedicatedHint") : undefined}>
      <Segmented value={value} onChange={onChange} options={[
        { value: "dedicated", label: t("editor.launchDedicated") },
        { value: "new", label: t("editor.launchNew") },
        { value: "resume", label: t("editor.launchResume") },
      ]} />
    </Field>
  );
}
