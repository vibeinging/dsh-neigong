import { request } from "./api";

export interface AssistantActionMeta {
  action: string;
  effect: "read" | "write" | "danger";
  summary: string;
}

export interface AssistantToolMeta {
  name: string;
  description: string;
  actions: AssistantActionMeta[];
}

export interface AssistantStatus {
  enabled: boolean;
  engine: "builtin" | "dsh_server";
  configured_model: string;
  default_model: string;
  retention_days: number;
  dsh_server_url: string;
  dsh_server_has_token: boolean;
  dsh_server_token_hint: string;
  can_configure: boolean;
  available_models: { id: string; display_name: string }[];
  tools: AssistantToolMeta[];
}

export interface AssistantSession {
  id: number;
  user_id: number;
  title: string;
  model: string;
  page_path: string;
  message_count: number;
  pending_count: number;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
}

export interface AssistantSessionAudit extends AssistantSession {
  actor_name: string;
  actor_display_name: string;
  actor_department: string;
  confirm_count: number;
  approved_count: number;
  rejected_count: number;
}

export interface AssistantToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AssistantMessage {
  id: number;
  session_id: number;
  role: "user" | "assistant" | "tool";
  content: string;
  tool_calls?: AssistantToolCall[];
  tool_call_id?: string;
  tool_name?: string;
  is_error?: boolean;
  created_at: string;
}

export interface AssistantConfirmation {
  id: string;
  session_id: number;
  user_id: number;
  tool_call_id?: string;
  tool_name: string;
  action: string;
  effect: "write" | "danger";
  summary: string;
  preview: string;
  args: Record<string, unknown>;
  status: "pending" | "executing" | "approved" | "rejected" | "expired" | "failed";
  result_text?: string;
  created_at: string;
  expires_at: string;
  decided_at?: string;
}

export interface AssistantSessionDetail {
  session: AssistantSession;
  messages: AssistantMessage[];
  confirmations: AssistantConfirmation[];
  confirmation?: AssistantConfirmation;
  live_result?: string;
}

export interface AssistantAuditDetail {
  session: AssistantSessionAudit;
  messages: AssistantMessage[];
  confirmations: AssistantConfirmation[];
}

export interface AssistantStreamHandlers {
  onSession?: (session: AssistantSession) => void;
  onDelta?: (text: string) => void;
  onResetDraft?: () => void;
  onToolStart?: (ev: { id: string; name: string; action: string }) => void;
  onToolDone?: (ev: { id: string; name: string; action: string; is_error: boolean; content: string }) => void;
  onConfirmation?: (conf: AssistantConfirmation, toolCallId?: string) => void;
  onDone?: (detail: AssistantSessionDetail) => void;
  onError?: (message: string) => void;
}

export const adminAssistant = {
  status: () => request<AssistantStatus>("GET", "/api/admin/assistant/status"),
  listSessions: () => request<{ sessions: AssistantSession[] }>("GET", "/api/admin/assistant/sessions"),
  createSession: (body?: { title?: string; model?: string; page_path?: string }) =>
    request<AssistantSessionDetail>("POST", "/api/admin/assistant/sessions", body ?? {}),
  getSession: (id: number) => request<AssistantSessionDetail>("GET", `/api/admin/assistant/sessions/${id}`),
  updateSession: (id: number, body: { title?: string; model?: string; page_path?: string }) =>
    request<{ session: AssistantSession }>("PATCH", `/api/admin/assistant/sessions/${id}`, body),
  deleteSession: (id: number) => request<{ ok: boolean }>("DELETE", `/api/admin/assistant/sessions/${id}`),
  sendMessage: (id: number, body: { content: string; model?: string; page_path?: string; app_file?: unknown; app_file_name?: string }) =>
    request<AssistantSessionDetail>("POST", `/api/admin/assistant/sessions/${id}/messages`, body),
  sendMessageStream: async (
    id: number,
    body: { content: string; model?: string; page_path?: string; app_file?: unknown; app_file_name?: string },
    handlers: AssistantStreamHandlers,
    signal?: AbortSignal,
  ): Promise<void> => {
    const res = await fetch(`/api/admin/assistant/sessions/${id}/messages`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("text/event-stream") || !res.body) {
      const detail = (await res.json()) as AssistantSessionDetail;
      handlers.onDone?.(detail);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const dispatchFrame = (rawFrame: string) => {
      const lines = rawFrame.split(/\r?\n/);
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join("\n");
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        return;
      }
      switch (eventName) {
        case "session":
          if (payload.session) handlers.onSession?.(payload.session as AssistantSession);
          break;
        case "delta":
          if (typeof payload.text === "string") handlers.onDelta?.(payload.text);
          break;
        case "reset_draft":
          handlers.onResetDraft?.();
          break;
        case "tool_start":
          handlers.onToolStart?.(payload as { id: string; name: string; action: string });
          break;
        case "tool_done":
          handlers.onToolDone?.(
            payload as { id: string; name: string; action: string; is_error: boolean; content: string },
          );
          break;
        case "confirmation":
          if (payload.confirmation) {
            handlers.onConfirmation?.(
              payload.confirmation as AssistantConfirmation,
              typeof payload.tool_call_id === "string" ? payload.tool_call_id : undefined,
            );
          }
          break;
        case "done":
          handlers.onDone?.(payload as unknown as AssistantSessionDetail);
          break;
        case "error":
          handlers.onError?.(typeof payload.error === "string" ? payload.error : "处理失败");
          break;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.search(/\r?\n\r?\n/);
        while (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
          dispatchFrame(frame);
          sepIdx = buffer.search(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) dispatchFrame(buffer);
    } finally {
      reader.releaseLock();
    }
  },
  decideConfirmation: (id: string, approve: boolean) =>
    request<AssistantSessionDetail>("POST", `/api/admin/assistant/confirmations/${id}`, { approve }),
  auditSessions: (params?: { q?: string; actor?: number; before?: number; limit?: number }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.actor) sp.set("actor", String(params.actor));
    if (params?.before) sp.set("before", String(params.before));
    if (params?.limit) sp.set("limit", String(params.limit));
    const qs = sp.toString();
    return request<{ sessions: AssistantSessionAudit[] }>(
      "GET",
      `/api/admin/audit/assistant-sessions${qs ? `?${qs}` : ""}`,
    );
  },
  auditSessionDetail: (id: number) =>
    request<AssistantAuditDetail>("GET", `/api/admin/audit/assistant-sessions/${id}`),
};
