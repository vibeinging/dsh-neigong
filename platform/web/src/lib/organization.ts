import { request, type AssetVersion, type DepartmentRule, type HubAsset } from "./api";

export interface Department {
  id: number;
  parent_id: number | null;
  name: string;
  member_count?: number;
}

export interface Appointment {
  is_lead?: boolean;
  department_id: number;
  is_primary: boolean;
  can_review: boolean;
  title: string;
  role_ids: number[];
  starts_at?: string | null;
  ends_at?: string | null;
}

export interface DepartmentOverview {
  department: Department;
  primary_count: number;
  secondary_count: number;
  inactive_count?: number;
  members: {
    id: number;
    username: string;
    display_name: string;
    disabled?: boolean;
    appointments: {
      department_id: number;
      title: string;
      is_primary: boolean;
      is_lead: boolean;
      can_review: boolean;
      active?: boolean;
      starts_at?: string | null;
      ends_at?: string | null;
      role_names: string[];
    }[];
  }[];
  apps: { id: number; department_id: number; title: string; slug: string }[];
}

export interface Directory {
  projects: { id: number; name: string }[];
  departments: Department[];
  appointments: Appointment[];
  roles: { id: number; name: string }[];
  permissions: { code: string; name: string }[];
}

export interface DepartmentReview {
  asset: Pick<HubAsset, "id" | "title" | "slug" | "owner_department_id" | "scope">;
  version: AssetVersion;
}

export const org = {
  overview: (id: number, include: boolean, includeInactive = false) =>
    request<DepartmentOverview>(
      "GET",
      `/api/admin/org/departments/${id}?include_descendants=${include}${includeInactive ? "&include_inactive=true" : ""}`,
    ),
  quotaModels: () => request<{models: string[]}>("GET", "/api/admin/org/quota-models"),
  directory: () => request<Directory>("GET", "/api/org/directory"),
  department: (id: number | null, name: string, parent_id: number | null) =>
    request<Department>(id ? "PATCH" : "POST", `/api/admin/org/departments${id ? "/" + id : ""}`, { name, parent_id }),
  appointments: (id: number) =>
    request<{ appointments: Appointment[] }>("GET", `/api/admin/org/users/${id}/appointments`),
  assign: (id: number, appointments: Appointment[]) =>
    request("PUT", `/api/admin/org/users/${id}/appointments`, {
      appointments: appointments.map(
        ({ department_id, is_primary, is_lead, can_review, title, role_ids, starts_at, ends_at }) => ({
          department_id,
          is_primary,
          is_lead,
          can_review,
          title,
          role_ids,
          starts_at,
          ends_at,
        })
      ),
    }),
  queue: () => request<{ items: DepartmentReview[] }>("GET", "/api/org/app-reviews"),
  review: (id: number, version: number, approve: boolean, note: string, department_rules: DepartmentRule[]) =>
    request("POST", `/api/org/app-reviews/${id}`, { version, approve, note, department_rules }),
  submit: (id: number, version: number) => request("POST", `/api/hub/${id}/submit`, { version }),
};

/** Full paths distinguish departments with the same name in different branches. */
export function departmentOptions(departments: Department[]) {
  const byId = new Map(departments.map((d) => [d.id, d]));
  return departments
    .map((d) => {
      const ancestors: number[] = [];
      const names: string[] = [];
      let current: Department | undefined = d;
      while (current && !ancestors.includes(current.id)) {
        ancestors.push(current.id);
        names.unshift(current.name);
        current = byId.get(current.parent_id ?? 0);
      }
      return { ...d, ancestors, path: names.join(" / ") };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}
