import { type ReactNode, useEffect } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui";

/**
 * 右侧抽屉：从右边滑出的临时面板（编辑器预览这类「看一眼就走」的内容用）。
 * 遮罩点击 / Escape / 右上角按钮关闭；内容自身可滚动。
 */
export function Drawer({ open, onOpenChange, title, children, wide }: { open: boolean; onOpenChange: (v: boolean) => void; title: string; children: ReactNode; wide?: boolean }) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onOpenChange(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-neutral-900/30 backdrop-blur-[2px]" onClick={() => onOpenChange(false)} />
      <div className={`absolute inset-y-0 right-0 flex w-full ${wide ? "max-w-3xl" : "max-w-xl"} flex-col border-l border-neutral-200 bg-card shadow-2xl`} style={{ animation: "ent-drawer .18s ease-out" }}>
        <style>{`@keyframes ent-drawer { from { transform: translateX(24px); opacity: .6 } to { transform: none; opacity: 1 } }`}</style>
        <div className="flex items-center gap-2 border-b border-neutral-100 px-5 py-3.5">
          <h2 className="text-sm font-semibold text-neutral-900">{title}</h2>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => onOpenChange(false)} aria-label={t("common.close")}>
            <X size={15} />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}
