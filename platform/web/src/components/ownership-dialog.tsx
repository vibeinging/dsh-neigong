import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { HubAsset, User } from "../lib/api";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/shadcn/dialog";
import { Button, Segmented } from "./ui";
import { Chip } from "./scope-editor";
import { Combobox } from "./pickers";
import { cx, inputBase } from "./ui";

/**
 * 改归属（个人/部门）与维护人。个人资产 owner 可自愿移交；部门资产的移交只由管理员发起（服务端判定）。
 * 详情页信息卡和编辑器顶部的归属条共用这一份。
 */
export function OwnershipDialog({
  a,
  open,
  onOpenChange,
  departments,
  users,
  onSave,
}: {
  a: HubAsset;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  departments: string[];
  users: User[] | null | undefined;
  onSave: (o: { owner_kind: "user" | "dept"; owner_dept: string; maintainers: number[] }) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<"user" | "dept">(a.owner_kind === "dept" ? "dept" : "user");
  const [dept, setDept] = useState(a.owner_dept || "");
  const [ids, setIds] = useState<number[]>(a.maintainers ?? []);
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setKind(a.owner_kind === "dept" ? "dept" : "user");
      setDept(a.owner_dept || "");
      setIds(a.maintainers ?? []);
      setPick("");
      setError(null);
    }
  }, [open, a.owner_kind, a.owner_dept, a.maintainers]);
  const add = (username: string) => {
    const u = users?.find((x) => x.username === username);
    if (u && !ids.includes(u.id)) setIds([...ids, u.id]);
    setPick("");
  };
  const name = (id: number) => users?.find((x) => x.id === id)?.display_name || users?.find((x) => x.id === id)?.username || `#${id}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("ownership.title")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 text-sm font-medium text-neutral-700">{t("ownership.owner")}</div>
            <Segmented
              value={kind}
              onChange={setKind}
              options={[
                { value: "user", label: t("ownership.kindUser") },
                { value: "dept", label: t("ownership.kindDept") },
              ]}
            />
            {kind === "dept" && (
              <div className="mt-2">
                <input
                  className={cx(inputBase, "h-9")}
                  list="ownership-departments"
                  value={dept}
                  placeholder={t("ownership.deptPlaceholder")}
                  aria-label={t("ownership.deptLabel")}
                  onChange={(e) => setDept(e.target.value)}
                />
                <datalist id="ownership-departments">
                  {departments.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
              </div>
            )}
          </div>
          <div>
            <div className="mb-1.5 text-sm font-medium text-neutral-700">{t("ownership.maintainers")}</div>
            <div className="flex flex-wrap items-center gap-1.5">
              {ids.map((id) => (
                <Chip key={id} label={name(id)} onRemove={() => setIds(ids.filter((x) => x !== id))} />
              ))}
              {users?.length ? (
                <Combobox
                  value={pick}
                  onChange={add}
                  options={users
                    .filter((u) => !u.disabled && !ids.includes(u.id))
                    .map((u) => ({ value: u.username, label: u.display_name || u.username, group: u.department || "" }))}
                  placeholder={t("ownership.addMaintainer")}
                  searchPlaceholder={t("ownership.searchUser")}
                  className="h-8"
                  aria-label={t("ownership.addMaintainer")}
                />
              ) : (
                <span className="text-xs text-neutral-500">{t("ownership.needAdminForMaintainers")}</span>
              )}
            </div>
            <p className="mt-1.5 text-xs text-neutral-500">{t("ownership.maintainersHint")}</p>
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={async () => {
              if (kind === "dept" && !dept.trim()) return setError(t("ownership.deptRequired"));
              if (!ids.length) return setError(t("ownership.maintainerRequired"));
              const ok = await onSave({ owner_kind: kind, owner_dept: kind === "dept" ? dept.trim() : "", maintainers: ids });
              if (ok) onOpenChange(false);
            }}
          >
            {t("ownership.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 一行紧凑的归属条：编辑器顶部与详情页共用。canMaintain 时带「修改」入口。 */
export function OwnershipBar({ a, onEdit }: { a: HubAsset; onEdit?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-neutral-200 bg-neutral-50/60 px-3.5 py-2.5 text-sm">
      <span className="text-neutral-500">{t("ownership.owner")}</span>
      <span className="font-medium text-neutral-800">{a.owner_kind === "dept" ? t("ownership.deptValue", { dept: a.owner_dept || "—" }) : t("ownership.kindUser")}</span>
      <span className="mx-1 text-neutral-300">·</span>
      <span className="text-neutral-500">{t("ownership.maintainers")}</span>
      <span className="font-medium text-neutral-800">{a.maintainer_names?.length ? a.maintainer_names.join("、") : "—"}</span>
      {onEdit && (
        <button type="button" onClick={onEdit} className="ml-auto text-brand-600 hover:underline dark:text-brand-300">
          {t("ownership.edit")}
        </button>
      )}
    </div>
  );
}
