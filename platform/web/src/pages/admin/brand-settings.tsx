import { useRef, useState, type CSSProperties } from "react";
import { Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useStore } from "../../lib/store";
import type { BrandLogoShape, Settings } from "../../lib/types";
import { Button, cx, Field, inputCls, Segmented, ToggleRow } from "../../components/ui";
import { ImageCropDialog, needsCrop } from "../../components/image-crop";
import { EntMark } from "../../components/ent-mark";

type Brand = Settings["brand"];

function logoStyle(shape: BrandLogoShape, size: number): CSSProperties {
  if (shape === "plain") return { width: size, height: size, objectFit: "contain" };
  return { width: size, height: size, objectFit: "cover", borderRadius: shape === "rounded" ? Math.round(size * 0.22) : "50%" };
}

function LogoMark({ brand, size }: { brand: Brand; size: number }) {
  if (brand.logoRev) {
    return <img src={`/api/agent/brand/logo?rev=${encodeURIComponent(brand.logoRev)}`} alt="" style={logoStyle(brand.logoShape, size)} />;
  }
  return <span className="overflow-hidden" style={logoStyle(brand.logoShape, size)}><EntMark size={size} /></span>;
}

/** 服务端已不再接管 Agent 终端的外观，这里只管网页自己用的企业名称与 logo。 */
export default function BrandSettings() {
  const { t } = useTranslation();
  const { settings: s, updateSettings, notify } = useStore();
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const brand = s.brand;
  const set = (patch: Partial<Brand>) => updateSettings((cur) => ({ ...cur, brand: { ...cur.brand, ...patch } }));
  const [cropFile, setCropFile] = useState<File | null>(null);
  const upload = async (file?: File) => {
    if (!file) return;
    setBusy(true);
    try {
      const result = await api.uploadBrandLogo(file);
      set({ logoRev: result.logo_rev });
      notify(t("brandAdmin.uploaded"));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setCropFile(null);
    }
  };
  const pick = (file?: File) => {
    // SVG 是矢量不用裁；位图先裁成正方形 PNG 再上传，不再要求原图必须是正方形
    if (!file) return;
    if (needsCrop(file)) setCropFile(file);
    else void upload(file);
  };
  return (
    <div className="space-y-5">
      <div id="brand-basics" className="scroll-mt-6 space-y-5">
        <ToggleRow label={t("brandAdmin.enabled")} desc={t("brandAdmin.enabledDesc")} checked={brand.enabled} onChange={(v) => set({ enabled: v })} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("settingsAdmin.orgName")}>
            <input className={inputCls} maxLength={64} value={s.orgName} onChange={(e) => updateSettings(cur => ({...cur, orgName: e.target.value}))} />
          </Field>
          <Field label={t("settingsAdmin.baseUrl")}>
            <input type="url" className={inputCls} value={s.baseUrl} onChange={(e) => updateSettings(cur => ({...cur, baseUrl: e.target.value}))} />
          </Field>
          <Field label={t("brandAdmin.name")} hint={t("brandAdmin.nameHint")}>
            <input className={inputCls} maxLength={24} value={brand.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
        </div>
      </div>
      <div id="brand-logo" className="flex scroll-mt-6 flex-wrap items-start gap-5 border-t border-border/70 pt-5">
        <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl border border-border bg-neutral-50 dark:bg-[#232323]">
          <LogoMark brand={brand} size={52} />
        </div>
        <div className="min-w-0 flex-1 basis-56 space-y-3">
          <Field label={t("brandAdmin.logo")} hint={t("brandAdmin.logoHint")}>
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                ref={fileRef}
                aria-label={t("brandAdmin.logo")}
                type="file"
                accept="image/*"
                disabled={busy}
                className="sr-only"
                onChange={(e) => {
                  pick(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
                <Upload size={14} />
                {busy ? t("brandAdmin.uploading") : t("brandAdmin.logo")}
              </Button>
            </div>
          </Field>
          <ImageCropDialog file={cropFile} busy={busy} onDone={(f) => void upload(f)} onCancel={() => setCropFile(null)} />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-sm font-medium text-neutral-700">{t("brandAdmin.logoShape")}</span>
            <Segmented<BrandLogoShape>
              value={brand.logoShape || "circle"}
              onChange={(v) => set({ logoShape: v })}
              options={[
                { value: "circle", label: t("brandAdmin.shapeCircle") },
                { value: "rounded", label: t("brandAdmin.shapeRounded") },
                { value: "plain", label: t("brandAdmin.shapePlain") },
              ]}
            />
          </div>
        </div>
      </div>
      <p className={cx("text-xs text-neutral-500", !brand.enabled && "opacity-60")}>{t("brandAdmin.runtimeNote")}</p>
    </div>
  );
}
