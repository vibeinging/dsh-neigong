import {
  request,
  type CatalogPlugin,
  type DepartmentRule,
  type Scope,
} from "./api";

export interface MarketRow {
  id?: number;
  kind: "app" | "plugin";
  name: string;
  title: string;
  owner: string;
  department_id?: number;
  version: string;
  delivery: "auto" | "optional";
  status: string;
  pending: number;
  scope: Scope;
  package?: CatalogPlugin;
  can_review: boolean;
}
function audienceIDs(target: string) {
  return target.startsWith("project-")
    ? { project_id: Number(target.slice(8)) }
    : { department_id: Number(target) };
}
export const appMarket = {
  list: (department: string, role: string, permission: string) => {
    const q = new URLSearchParams();
    if (department) {
      for (const [key, id] of Object.entries(audienceIDs(department))) q.set(key, String(id));
      if (role) q.set("role_id", role);
      if (permission) q.set("permission", permission);
    }
    return request<{ items: MarketRow[] }>("GET", "/api/admin/app-market?" + q);
  },
  preview: (
    id: number,
    target: string,
    search: string,
    rules: DepartmentRule[]
  ) =>
    request<{ employees: { id: number; name: string; allowed: boolean }[] }>(
      "POST",
      `/api/org/app-reviews/${id}/preview`,
      { ...audienceIDs(target), search, department_rules: rules }
    ),
  availability: (
    id: number,
    action: "restore" | "unpublish",
    version: number,
    note: string,
    rules?: DepartmentRule[]
  ) =>
    request<void>("POST", `/api/org/app-reviews/${id}/availability`, {
      action,
      version,
      note,
      department_rules: rules,
    }),
  history: (id: number, before?: number) =>
    request<{
      items: {
        id: number;
        action: string;
        actor: string;
        version: number | null;
        source_department?: { id: number; path: string };
        target_department?: { id: number; path: string };
        note: string;
        created_at: string;
      }[];
    }>(
      "GET",
      `/api/org/app-reviews/${id}/history` + (before ? "?before=" + before : "")
    ),
};
