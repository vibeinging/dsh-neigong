/**
 * 主动巡检引擎（Enterprise Sentinel）与员工个人分身（Personal Agent / Inbox / Memory）API。
 */
import { request } from "./api";

export type ProactiveScope = "org" | "personal";
export type ProactiveTriggerKind = "cron" | "heartbeat" | "webhook";
export type ProactiveDeliveryMode = "immediate" | "morning_briefing";
export type ProactiveSilenceMode = "actionable_only" | "always_notify";
export type ProactivePriority = "p0" | "p1" | "p2";
export type ProactiveStatus = "active" | "paused" | "paused_offboarded" | "paused_budget" | "paused_fatigue";
export type MemoryKind = "profile" | "preference" | "fact" | "rule";

export interface ProactiveTask {
  id: number;
  slug: string;
  scope: ProactiveScope;
  title: string;
  description: string;
  trigger_kind: ProactiveTriggerKind;
  cron_expr: string;
  timezone: string;
  interval_sec: number;
  webhook_secret_hint?: string;
  run_as_user_id: number;
  app_slug: string;
  source_skill_slug: string;
  model_name: string;
  prompt_template: string;
  silence_mode: ProactiveSilenceMode;
  delivery_mode: ProactiveDeliveryMode;
  briefing_hour: number;
  priority: ProactivePriority;
  approval_policy: "always_confirm" | "low_risk_auto";
  active_hours?: { start?: string; end?: string; weekdays?: number[] };
  cooldown_sec: number;
  allow_write_draft: boolean;
  target_channel_id?: number;
  target_chat_type: "single" | "group";
  target_external_id: string;
  max_tokens_per_run: number;
  monthly_fen_limit: number;
  auto_pause_failures: number;
  auto_pause_unread: number;
  consecutive_failures: number;
  unread_streak: number;
  status: ProactiveStatus;
  paused_reason?: string;
  next_run_at?: string;
  last_run_at?: string;
  last_notified_at?: string;
  last_fingerprint?: string;
  created_at: string;
  updated_at: string;
}

export interface ProactiveRun {
  id: number;
  task_id: number;
  delivery_key?: string;
  trigger_source: "schedule" | "webhook" | "dry_run" | "manual";
  owner_instance?: string;
  status:
    | "running"
    | "no_action"
    | "notified"
    | "pending_write"
    | "failed"
    | "skipped_quiet"
    | "skipped_budget"
    | "skipped_offboarded"
    | "skipped_cooldown";
  summary: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_fen: number;
  duration_ms: number;
  error_text?: string;
  started_at: string;
  finished_at?: string;
}

export interface ProactiveWouldWriteTool {
  asset: string;
  title: string;
  tool: string;
  args: unknown;
  preview: string;
}

export interface ProactiveExecutionResult {
  run: ProactiveRun;
  dry_run: boolean;
  summary: string;
  would_write_tools?: ProactiveWouldWriteTool[];
  pending_action_ids?: string[];
  prompt_tokens: number;
  completion_tokens: number;
  cost_fen: number;
  duration_ms: number;
}

export interface ProactivePendingAction {
  id: string;
  task_id: number;
  run_id?: number;
  user_id: number;
  asset_id: number;
  asset_slug: string;
  asset_title: string;
  tool_name: string;
  tool_desc: string;
  args: unknown;
  preview: string;
  im_pending_action_id?: string;
  status: "pending" | "processing" | "executed" | "rejected" | "failed";
  result_text: string;
  created_at: string;
  expires_at: string;
  decided_at?: string;
}

export interface ProactiveDigestItem {
  id: number;
  user_id: number;
  task_id: number;
  run_id?: number;
  priority: ProactivePriority;
  title: string;
  summary: string;
  briefing_hour: number;
  timezone: string;
  delivered_at?: string;
  created_at: string;
}

export interface ProactiveInbox {
  pending_actions: ProactivePendingAction[];
  recent_findings: ProactiveRun[];
  digest_items?: ProactiveDigestItem[];
}

export interface PersonalMemory {
  id: number;
  user_id: number;
  kind: MemoryKind;
  title: string;
  content: string;
  source: string;
  pinned: boolean;
  expires_at?: string;
  created_at: string;
  updated_at: string;
}

export interface SandboxInfo {
  name: string;
  enabled: boolean;
  image?: string;
  languages: string[];
  max_timeout_sec: number;
  memory_mb: number;
  allow_network: boolean;
}

export interface SandboxArtifactMeta {
  id: string;
  filename: string;
  media_type: string;
  size_bytes: number;
  sha256?: string;
  download_url: string;
}

export interface SandboxRun {
  id: number;
  user_id: number;
  source: "web" | "im" | "proactive";
  language: string;
  script: string;
  status: "ok" | "error" | "timeout";
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  artifacts: SandboxArtifactMeta[];
  created_at: string;
}

export interface ProactiveTaskPayload {
  slug?: string;
  scope?: ProactiveScope;
  title: string;
  description?: string;
  trigger_kind: ProactiveTriggerKind;
  cron_expr?: string;
  timezone?: string;
  interval_sec?: number;
  run_as_user_id?: number;
  app_slug?: string;
  model_name?: string;
  prompt_template: string;
  silence_mode?: ProactiveSilenceMode;
  delivery_mode?: ProactiveDeliveryMode;
  briefing_hour?: number;
  priority?: ProactivePriority;
  cooldown_sec?: number;
  allow_write_draft?: boolean;
  target_channel_id?: number;
  target_chat_type?: "single" | "group";
  target_external_id?: string;
  monthly_fen_limit?: number;
  status?: "active" | "paused";
}

export const proactiveApi = {
  // 管理端（Enterprise Sentinel 全景任务管理）
  listTasks: () => request<{ items: ProactiveTask[] }>("GET", "/api/proactive/tasks").then((r) => r.items ?? []),
  getTask: (id: number) => request<{ task: ProactiveTask; runs: ProactiveRun[] }>("GET", `/api/proactive/tasks/${id}`),
  createTask: (body: ProactiveTaskPayload) =>
    request<{ task: ProactiveTask; webhook_secret?: string }>("POST", "/api/proactive/tasks", body),
  updateTask: (id: number, body: Partial<ProactiveTaskPayload>) =>
    request<{ task: ProactiveTask }>("PATCH", `/api/proactive/tasks/${id}`, body),
  deleteTask: (id: number) => request<{ ok: boolean }>("DELETE", `/api/proactive/tasks/${id}`),
  listRuns: (id: number) => request<{ items: ProactiveRun[] }>("GET", `/api/proactive/tasks/${id}/runs`).then((r) => r.items ?? []),
  dryRunTask: (id: number) => request<ProactiveExecutionResult>("POST", `/api/proactive/tasks/${id}/dry-run`),
  triggerTask: (id: number) => request<ProactiveExecutionResult>("POST", `/api/proactive/tasks/${id}/trigger`),

  // 员工个人待办确认与晨报中心（/inbox）
  getInbox: () => request<ProactiveInbox>("GET", "/api/proactive/inbox"),
  decideInboxAction: (id: string, approve: boolean) =>
    request<{ action: ProactivePendingAction; ok?: boolean }>("POST", `/api/proactive/inbox/${encodeURIComponent(id)}/decide`, { approve }),

  // 员工个人主动分身（Personal Routines）
  listMyTasks: () => request<{ items: ProactiveTask[]; limit: number; im_bound: boolean }>("GET", "/api/proactive/my/tasks"),
  createMyTask: (body: ProactiveTaskPayload) =>
    request<{ task: ProactiveTask }>("POST", "/api/proactive/my/tasks", body),
  updateMyTask: (id: number, body: Partial<ProactiveTaskPayload>) =>
    request<{ task: ProactiveTask }>("PATCH", `/api/proactive/my/tasks/${id}`, body),
  deleteMyTask: (id: number) => request<{ ok: boolean }>("DELETE", `/api/proactive/my/tasks/${id}`),
  dryRunMyTask: (id: number) => request<ProactiveExecutionResult>("POST", `/api/proactive/my/tasks/${id}/dry-run`),
  triggerMyTask: (id: number) => request<ProactiveExecutionResult>("POST", `/api/proactive/my/tasks/${id}/trigger`),

  // 员工个人记忆（Personal Memory）
  listMyMemories: () => request<{ items: PersonalMemory[]; limit: number }>("GET", "/api/me/memories"),
  createMyMemory: (body: { kind: MemoryKind; title?: string; content: string; pinned?: boolean }) =>
    request<{ memory: PersonalMemory }>("POST", "/api/me/memories", body),
  updateMyMemory: (id: number, body: { kind?: MemoryKind; title?: string; content?: string; pinned?: boolean }) =>
    request<{ memory: PersonalMemory }>("PATCH", `/api/me/memories/${id}`, body),
  deleteMyMemory: (id: number) => request<{ ok: boolean }>("DELETE", `/api/me/memories/${id}`),

  // L3 云端按需瞬时沙盒（Sandbox）
  sandboxStatus: () => request<SandboxInfo>("GET", "/api/me/sandbox/status"),
  listSandboxRuns: () => request<{ items: SandboxRun[] }>("GET", "/api/me/sandbox/runs").then((r) => r.items ?? []),
  runSandbox: (language: string, script: string, files: File[]) => {
    if (files.length === 0) {
      return request<{ run: SandboxRun }>("POST", "/api/me/sandbox/run", { language, script });
    }
    const fd = new FormData();
    fd.append("language", language);
    fd.append("script", script);
    for (const f of files) {
      fd.append("files", f);
    }
    return request<{ run: SandboxRun }>("POST", "/api/me/sandbox/run", undefined, { raw: { body: fd } });
  },
};
