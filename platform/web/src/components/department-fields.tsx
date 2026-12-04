import { useTranslation } from "react-i18next";
import { departmentOptions, type Directory } from "../lib/organization";
import { Field, inputCls } from "./ui";

export function ownerDepartment(directory: Directory | null, selected: number, allowAll = false) {
  if (allowAll) {
    const all = directory?.departments ?? [];
    if (selected) return all.some((d) => d.id === selected) ? selected : 0;
    const primary = directory?.appointments?.find((a) => a.is_primary)?.department_id;
    if (primary && all.some((d) => d.id === primary)) return primary;
    return all[0]?.id ?? 0;
  }
  const memberships = directory?.appointments ?? [];
  if (selected) return memberships.some((a) => a.department_id === selected) ? selected : 0;
  return memberships.find((a) => a.is_primary)?.department_id ?? 0;
}

export function OwnerDepartmentField({
  directory,
  value,
  onChange,
  allowAll = false,
}: {
  directory: Directory;
  value: number;
  onChange: (id: number) => void;
  allowAll?: boolean;
}) {
  const { t } = useTranslation();
  const valid = new Set(directory.appointments?.map((a) => a.department_id));
  const options = allowAll
    ? departmentOptions(directory.departments)
    : departmentOptions(directory.departments).filter((d) => valid.has(d.id));
  const emptyHint = allowAll ? t("organization.emptyDepts") : t("organization.noOwner");
  return (
    <Field label={t("organization.owner")} hint={!options.length ? emptyHint : undefined}>
      <select
        aria-label={t("organization.owner")}
        className={inputCls}
        value={value}
        disabled={!options.length}
        onChange={(e) => onChange(Number(e.target.value))}
      >
        <option value={0} disabled>
          {t("organization.choose")}
        </option>
        {options.map((d) => (
          <option key={d.id} value={d.id}>
            {d.path}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function SharingTargets({ departments, projects }: {
  departments: { id: number; path: string }[];
  projects: Directory["projects"];
}) {
  const { t } = useTranslation();
  return <>
    <optgroup label={t("organization.team.depts")}>
      {departments.map(d => <option key={d.id} value={d.id}>{d.path}</option>)}
    </optgroup>
    <optgroup label={t("organization.team.projects")}>
      {projects.map(p => <option key={p.id} value={"project-" + p.id}>{p.name}</option>)}
    </optgroup>
  </>;
}

export function CheckList<T extends string | number>({
  label,
  choices,
  value,
  onChange,
  disabled,
}: {
  label: string;
  choices: { id: T; name: string }[];
  value: T[];
  onChange: (next: T[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset disabled={disabled} className={disabled ? "opacity-60" : undefined}>
      <legend className="mb-1 text-sm font-medium text-foreground">{label}</legend>
      <div className="flex max-h-44 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
        {choices.map((choice) => (
          <label key={choice.id} className="flex items-center gap-2 py-1 text-sm text-foreground">
            <input
              type="checkbox"
              className="accent-primary"
              checked={value.includes(choice.id)}
              onChange={(e) =>
                onChange(e.target.checked ? [...value, choice.id] : value.filter((id) => id !== choice.id))
              }
            />
            {choice.name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
