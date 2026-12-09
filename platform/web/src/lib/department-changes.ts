import { request } from "./api";

export type ChangeAction = "move" | "merge" | "archive";
export interface DepartmentChangeRequest {
  action: ChangeAction;
  target_id: number;
  reviewer_id: number;
  transfer_shares: string[];
}
export interface DepartmentRef {
  id: number;
  path: string;
}
export interface DepartmentChange {
  action: ChangeAction;
  source: DepartmentRef;
  target: DepartmentRef;
  reviewer_name: string;
  children: DepartmentRef[];
  members: {
    user_id: number;
    name: string;
    primary: boolean;
    title: string;
    active: boolean;
  }[];
  apps: {
    key: string;
    title: string;
    owned: boolean;
    direct: boolean;
    pending: number[];
    added: DepartmentRef[] | null;
    removed: DepartmentRef[] | null;
    changed: DepartmentRef[] | null;
  }[];
  invite_ids: number[];
  delegation_count?: number;
  feature_grant_count?: number;
  scoped_admin_count?: number;
  token?: string;
  transfer_shares: string[] | null;
}
export const departmentChanges = {
  preview: (id: number, payload: DepartmentChangeRequest) =>
    request<DepartmentChange>(
      "POST",
      `/api/admin/org/departments/${id}/change-preview`,
      payload
    ),
  apply: (id: number, token: string) =>
    request<DepartmentChange>(
      "POST",
      `/api/admin/org/departments/${id}/change`,
      { token }
    ),
  history: (before = 0, departmentId = 0) =>
    request<{
      items: {
        id: number;
        at: string;
        actor: string;
        snapshot: DepartmentChange;
      }[];
    }>("GET", `/api/admin/org/department-changes?before=${before}${departmentId ? `&department_id=${departmentId}` : ""}`),
};
