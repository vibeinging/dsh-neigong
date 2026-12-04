import { request } from "./api";

export interface Term {
  starts_at?: string | null;
  ends_at?: string | null;
}
export interface ProjectMember extends Term {
  user_id: number;
  role_ids: number[];
}
export interface Project extends Term {
  id: number;
  name: string;
  lead_user_id: number | null;
  archived: boolean;
  members: ProjectMember[];
}
export interface ReviewDelegation extends Term {
  id: number;
  source_user_id: number;
  delegate_user_id: number;
  department_id: number;
}
export interface Collaboration {
  projects: Project[];
  reporting_lines: {
    user_id: number;
    manager_id: number;
    kind: "direct" | "dotted";
  }[];
  review_delegations: ReviewDelegation[];
}
const base = "/api/admin/org";
export const teamwork = {
  list: () => request<Collaboration>("GET", base + "/collaboration"),
  saveProject: ({ id, ...project }: Project) =>
    request(
      id ? "PUT" : "POST",
      base + "/projects" + (id ? "/" + id : ""),
      project
    ),
  reporting: (
    id: number,
    manager_id: number | null,
    dotted_manager_ids: number[]
  ) =>
    request("PUT", base + "/users/" + id + "/reporting", {
      manager_id,
      dotted_manager_ids,
    }),
  delegate: (data: Omit<ReviewDelegation, "id">) =>
    request("POST", base + "/review-delegations", data),
  revoke: (id: number) => request("DELETE", base + "/review-delegations/" + id),
};
