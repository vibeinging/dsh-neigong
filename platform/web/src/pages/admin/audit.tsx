import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ChevronRight, MessageSquareText, ShieldAlert, ShieldCheck } from "lucide-react";
import { api, formatTime, type AuditLog } from "../../lib/api";
import {
  adminAssistant,
  type AssistantAuditDetail,
  type AssistantConfirmation,
  type AssistantMessage,
  type AssistantSessionAudit,
} from "../../lib/assistant";
import { AUDIT_CATEGORIES, auditAction, auditActor, auditDetail, auditTone } from "../../lib/audit";
import {
  formatArgPairs,
  humanActionTitle,
  MarkdownView,
  prettyJSON,
} from "../../components/admin-assistant";
import { Badge, Button, Card, cx, Empty, inputBase, Notice, PageHeader, Spinner } from "../../components/ui";
import { Combobox } from "../../components/pickers";
import { Drawer } from "../../components/drawer";
import { LoadState } from "../../components/api-ui";

const PAGE = 50;
const viaOptions = ["web", "admin_ai", "token", "agent", "system"] as const;

function AuditConfirmationReplayCard({ conf }: { conf: AssistantConfirmation }) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language.startsWith("en");
  const isDanger = conf.effect === "danger";
  const title = humanActionTitle(conf.tool_name, conf.action, i18n.language, conf.summary);
  const argPairs = formatArgPairs(conf.args ?? {}, isEn);

  const statusTone =
    conf.status === "approved"
      ? "green"
      : conf.status === "failed"
        ? "red"
        : conf.status === "pending"
          ? "amber"
          : "slate";
  const statusLabel = {
    pending: t("assistant.statusPending"),
    executing: t("assistant.confirming"),
    approved: t("assistant.statusApproved"),
    rejected: t("assistant.statusRejected"),
    expired: t("assistant.statusExpired"),
    failed: t("assistant.statusFailed"),
  }[conf.status];

  return (
    <div className="rounded-xl border border-border bg-muted/25 p-3.5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {isDanger ? (
            <ShieldAlert size={14} className="shrink-0 text-red-500" />
          ) : (
            <ShieldCheck size={14} className="shrink-0 text-amber-500" />
          )}
          <span className="truncate font-semibold text-foreground">{title}</span>
        </div>
        <Badge tone={statusTone}>{statusLabel}</Badge>
      </div>
      {conf.preview && <p className="mt-1.5 text-[13px] leading-5 text-foreground/90">{conf.preview}</p>}
      {argPairs.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-muted/50 px-3 py-2 text-xs">
          {argPairs.map((item) => (
            <div key={item.label} className="contents">
              <dt className="text-muted-foreground">{item.label}</dt>
              <dd className="break-all font-medium text-foreground">{item.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{conf.result_text || ""}</span>
        <span className="tabular-nums">
          {conf.decided_at ? formatTime(conf.decided_at) : formatTime(conf.created_at)}
        </span>
      </div>
    </div>
  );
}

function ChatAuditReplayDrawer({
  sessionId,
  onClose,
}: {
  sessionId: number | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [detail, setDetail] = useState<AssistantAuditDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (sessionId === null) {
      setDetail(null);
      setError("");
      return;
    }
    let alive = true;
    setLoading(true);
    setError("");
    adminAssistant
      .auditSessionDetail(sessionId)
      .then((res) => {
        if (alive) setDetail(res);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const toolResultByCallId = useMemo(() => {
    const map = new Map<string, AssistantMessage>();
    for (const m of detail?.messages ?? []) {
      if (m.role === "tool" && m.tool_call_id) map.set(m.tool_call_id, m);
    }
    return map;
  }, [detail]);

  const confByCallId = useMemo(() => {
    const map = new Map<string, AssistantConfirmation>();
    for (const c of detail?.confirmations ?? []) {
      if (c.tool_call_id) map.set(c.tool_call_id, c);
    }
    return map;
  }, [detail]);

  const orphanConfirmations = useMemo(() => {
    const linked = new Set<string>();
    for (const m of detail?.messages ?? []) {
      for (const tc of m.tool_calls ?? []) linked.add(tc.id);
    }
    return (detail?.confirmations ?? []).filter((c) => !c.tool_call_id || !linked.has(c.tool_call_id));
  }, [detail]);

  const sess = detail?.session;
  const actorLabel = sess
    ? sess.actor_display_name
      ? `${sess.actor_display_name}（${sess.actor_name}）`
      : sess.actor_name
    : "";

  return (
    <Drawer
      open={sessionId !== null}
      onOpenChange={(v) => !v && onClose()}
      title={sess ? `${t("auditLog.chatReplayTitle")} #${sess.id}` : t("auditLog.chatReplayTitle")}
      wide
    >
      {loading && (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Spinner size={18} />
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {!loading && !error && sess && (
        <div className="space-y-4">
          <div className="rounded-xl border border-border bg-muted/35 p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-foreground">
                {sess.title || t("assistant.untitledSession")}
              </div>
              {sess.deleted_at ? (
                <Badge tone="amber">{t("auditLog.chatStatusDeleted")}</Badge>
              ) : (
                <Badge tone="green">{t("auditLog.chatStatusActive")}</Badge>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
              <span>
                {t("auditLog.chatColActor")}：{actorLabel}
                {sess.actor_department ? ` · ${sess.actor_department}` : ""}
              </span>
              {sess.model && (
                <span>
                  {t("auditLog.chatColModel")}：<code className="font-mono">{sess.model}</code>
                </span>
              )}
              <span>
                {t("auditLog.colTime")}：{formatTime(sess.created_at)} ~ {formatTime(sess.updated_at)}
              </span>
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">{t("auditLog.chatReplayReadOnly")}</p>
          </div>

          {detail.messages.length === 0 && orphanConfirmations.length === 0 ? (
            <Empty>{t("auditLog.chatReplayEmpty")}</Empty>
          ) : (
            <div className="space-y-4">
              {detail.messages.map((m) => {
                if (m.role === "tool") return null;
                if (m.role === "user") {
                  return (
                    <div key={m.id} className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span className="font-medium text-foreground">{actorLabel}</span>
                        <span className="tabular-nums">{formatTime(m.created_at)}</span>
                      </div>
                      <div className="rounded-xl border border-border bg-primary/8 px-3.5 py-2.5 text-[13.5px] leading-6 whitespace-pre-wrap break-words text-foreground">
                        {m.content}
                      </div>
                    </div>
                  );
                }
                return (
                  <div key={m.id} className="space-y-2 rounded-xl border border-border/70 bg-card p-3.5">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span className="font-medium">{t("auditLog.chatReplyLabel")}</span>
                      <span className="tabular-nums">{formatTime(m.created_at)}</span>
                    </div>
                    {m.tool_calls?.map((tc) => {
                      const conf = confByCallId.get(tc.id);
                      if (conf) {
                        return <AuditConfirmationReplayCard key={conf.id} conf={conf} />;
                      }
                      const resMsg = toolResultByCallId.get(tc.id);
                      let action = "";
                      try {
                        const parsed = JSON.parse(tc.arguments) as { action?: string };
                        if (parsed.action) action = parsed.action;
                      } catch {
                        // ignore
                      }
                      const label = humanActionTitle(tc.name, action, i18n.language);
                      return (
                        <details key={tc.id} className="group text-xs text-muted-foreground">
                          <summary className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-muted/60 px-2.5 py-1 select-none hover:bg-muted hover:text-foreground">
                            <CheckCircle2
                              size={12}
                              className={resMsg?.is_error ? "text-red-500" : "text-emerald-600 dark:text-emerald-400"}
                            />
                            <span>{label}</span>
                            <ChevronRight size={12} className="opacity-60 transition-transform group-open:rotate-90" />
                          </summary>
                          {resMsg && (
                            <pre className="mt-1.5 max-h-48 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-muted-foreground">
                              {prettyJSON(resMsg.content)}
                            </pre>
                          )}
                        </details>
                      );
                    })}
                    {m.content && (
                      <div className="pt-0.5">
                        <MarkdownView text={m.content} />
                      </div>
                    )}
                  </div>
                );
              })}

              {orphanConfirmations.map((c) => (
                <AuditConfirmationReplayCard key={c.id} conf={c} />
              ))}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

export default function AdminAudit() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"ops" | "chats">("ops");

  // 操作审计状态
  const [category, setCategory] = useState("");
  const [via, setVia] = useState("");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const seq = useRef(0);

  // AI 对话审计状态
  const [chatQuery, setChatQuery] = useState("");
  const [cq, setCq] = useState("");
  const [chatSessions, setChatSessions] = useState<AssistantSessionAudit[]>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatMore, setChatMore] = useState(false);
  const [replaySessionId, setReplaySessionId] = useState<number | null>(null);
  const chatSeq = useRef(0);

  useEffect(() => {
    const id = setTimeout(() => setQ(query.trim()), 300);
    return () => clearTimeout(id);
  }, [query]);

  useEffect(() => {
    const id = setTimeout(() => setCq(chatQuery.trim()), 300);
    return () => clearTimeout(id);
  }, [chatQuery]);

  const load = useCallback(
    (before?: number) => {
      const id = ++seq.current;
      setLoading(true);
      api
        .audit({ action: category ? `${category}.` : undefined, via: via || undefined, q, before, limit: PAGE })
        .then((rows) => {
          if (id !== seq.current) return;
          setLogs((cur) => (before ? [...cur, ...rows] : rows));
          setMore(rows.length === PAGE);
          setError(null);
        })
        .catch((e: unknown) => id === seq.current && setError(e instanceof Error ? e.message : String(e)))
        .finally(() => id === seq.current && setLoading(false));
    },
    [category, via, q],
  );
  useEffect(() => load(), [load]);

  const loadChats = useCallback(
    (before?: number) => {
      const id = ++chatSeq.current;
      setChatLoading(true);
      adminAssistant
        .auditSessions({ q: cq || undefined, before, limit: PAGE })
        .then((res) => {
          if (id !== chatSeq.current) return;
          const rows = res.sessions ?? [];
          setChatSessions((cur) => (before ? [...cur, ...rows] : rows));
          setChatMore(rows.length === PAGE);
          setChatError(null);
        })
        .catch((e: unknown) => id === chatSeq.current && setChatError(e instanceof Error ? e.message : String(e)))
        .finally(() => id === chatSeq.current && setChatLoading(false));
    },
    [cq],
  );
  useEffect(() => {
    if (tab === "chats") loadChats();
  }, [tab, loadChats]);

  return (
    <div>
      <PageHeader title={t("auditLog.title")} desc={t("auditLog.desc")} />

      {/* 视图切换：操作审计 / AI 对话审计 */}
      <div className="mb-4 inline-flex rounded-xl border border-border bg-muted/50 p-1" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "ops"}
          onClick={() => setTab("ops")}
          className={cx(
            "rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors",
            tab === "ops" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {t("auditLog.tabOperations")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "chats"}
          onClick={() => setTab("chats")}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors",
            tab === "chats" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <MessageSquareText size={13} />
          {t("auditLog.tabAssistantChats")}
        </button>
      </div>

      {tab === "ops" && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2.5">
            <input
              className={cx(inputBase, "w-full sm:w-64")}
              placeholder={t("auditLog.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t("auditLog.search")}
            />
            <Combobox
              className="w-full sm:w-48"
              value={category}
              onChange={setCategory}
              allowEmpty
              emptyLabel={t("auditLog.allCategories")}
              placeholder={t("auditLog.allCategories")}
              aria-label={t("auditLog.allCategories")}
              options={AUDIT_CATEGORIES.map((c) => ({ value: c, label: t(`auditLog.categories.${c}`) }))}
            />
            <Combobox
              className="w-full sm:w-40"
              value={via}
              onChange={setVia}
              allowEmpty
              emptyLabel={t("auditLog.allSources")}
              placeholder={t("auditLog.allSources")}
              aria-label={t("auditLog.allSources")}
              options={viaOptions.map((value) => ({ value, label: t(`auditLog.sources.${value}`) }))}
            />
          </div>
          <Card>
            <LoadState loading={loading && logs.length === 0} error={logs.length === 0 ? error : null} onRetry={() => load()}>
              {logs.length === 0 ? (
                <Empty>{t("auditLog.empty")}</Empty>
              ) : (
                <div className="overflow-x-auto">
                  <table className="tbl max-sm:min-w-[48rem]">
                    <thead>
                      <tr>
                        <th className="px-5 py-2.5 whitespace-nowrap">{t("auditLog.colTime")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colActor")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colAction")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colSource")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colTarget")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colDetail")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.colIp")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {logs.map((l) => {
                        const rawSid = l.detail?.chat_session_id;
                        const chatSid = typeof rawSid === "number" && rawSid > 0 ? rawSid : null;
                        return (
                          <tr key={l.id} className="border-t border-neutral-100 align-top">
                            <td className="px-5 py-2.5 whitespace-nowrap text-neutral-600 tabular-nums">
                              {formatTime(l.created_at)}
                            </td>
                            <td className="px-5 py-2.5">
                              <div className="text-neutral-900">{auditActor(t, l)}</div>
                              {l.actor_department && <div className="text-xs text-neutral-600">{l.actor_department}</div>}
                            </td>
                            <td className="px-5 py-2.5 whitespace-nowrap">
                              <Badge tone={auditTone(l.action)}>{auditAction(t, l.action)}</Badge>
                            </td>
                            <td className="px-5 py-2.5 text-neutral-600">
                              <div>{t(`auditLog.sources.${l.via}`)}</div>
                              {l.client && <div className="text-xs">{l.client}</div>}
                              {chatSid && (
                                <button
                                  type="button"
                                  onClick={() => setReplaySessionId(chatSid)}
                                  className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline dark:text-brand-400"
                                >
                                  <MessageSquareText size={11} />
                                  {t("auditLog.viewChatLink")}
                                </button>
                              )}
                            </td>
                            <td data-raw className="max-w-64 px-5 py-2.5 break-all text-neutral-900">
                              {l.target || "—"}
                            </td>
                            <td data-raw className="max-w-96 px-5 py-2.5 font-mono text-xs break-all text-neutral-600">
                              {auditDetail(l) || "—"}
                            </td>
                            <td className="px-5 py-2.5 font-mono text-xs whitespace-nowrap text-neutral-600">
                              {l.ip || "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </LoadState>
          </Card>
          {logs.length > 0 && (
            <div className="mt-4 flex justify-center">
              {more ? (
                <Button variant="secondary" size="sm" disabled={loading} onClick={() => load(logs[logs.length - 1].id)}>
                  {t("auditLog.loadMore")}
                </Button>
              ) : (
                <span className="text-[13px] text-neutral-500">{t("auditLog.noMore")}</span>
              )}
            </div>
          )}
        </>
      )}

      {tab === "chats" && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2.5">
            <input
              className={cx(inputBase, "w-full sm:w-80")}
              placeholder={t("auditLog.chatSearch")}
              value={chatQuery}
              onChange={(e) => setChatQuery(e.target.value)}
              aria-label={t("auditLog.chatSearch")}
            />
          </div>
          <Card>
            <LoadState
              loading={chatLoading && chatSessions.length === 0}
              error={chatSessions.length === 0 ? chatError : null}
              onRetry={() => loadChats()}
            >
              {chatSessions.length === 0 ? (
                <Empty>{t("auditLog.chatEmpty")}</Empty>
              ) : (
                <div className="overflow-x-auto">
                  <table className="tbl max-sm:min-w-[48rem]">
                    <thead>
                      <tr>
                        <th className="px-5 py-2.5 whitespace-nowrap">{t("auditLog.chatColTime")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.chatColActor")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.chatColTitle")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.chatColModel")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.chatColStats")}</th>
                        <th className="px-5 py-2.5">{t("auditLog.chatColStatus")}</th>
                        <th className="px-5 py-2.5 text-right">{t("auditLog.chatColAction")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {chatSessions.map((s) => (
                        <tr
                          key={s.id}
                          onClick={() => setReplaySessionId(s.id)}
                          className="cursor-pointer border-t border-neutral-100 align-top transition-colors hover:bg-muted/40"
                        >
                          <td className="px-5 py-2.5 whitespace-nowrap text-neutral-600 tabular-nums">
                            {formatTime(s.updated_at)}
                          </td>
                          <td className="px-5 py-2.5">
                            <div className="text-neutral-900">
                              {s.actor_display_name ? `${s.actor_display_name}（${s.actor_name}）` : s.actor_name}
                            </div>
                            {s.actor_department && <div className="text-xs text-neutral-600">{s.actor_department}</div>}
                          </td>
                          <td className="max-w-72 px-5 py-2.5">
                            <div className="truncate font-medium text-neutral-900">
                              {s.title || t("assistant.untitledSession")}
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] text-neutral-500">#{s.id}</div>
                          </td>
                          <td className="px-5 py-2.5 font-mono text-xs text-neutral-600">{s.model || "—"}</td>
                          <td className="px-5 py-2.5 text-xs text-neutral-600">
                            <div>{t("assistant.sessionMeta", { count: s.message_count })}</div>
                            <div className="mt-0.5 text-neutral-500">
                              {s.confirm_count > 0
                                ? t("auditLog.chatConfirmMeta", {
                                    total: s.confirm_count,
                                    approved: s.approved_count,
                                    rejected: s.rejected_count,
                                  })
                                : t("auditLog.chatNoConfirm")}
                            </div>
                          </td>
                          <td className="px-5 py-2.5 whitespace-nowrap">
                            {s.deleted_at ? (
                              <Badge tone="amber">{t("auditLog.chatStatusDeleted")}</Badge>
                            ) : (
                              <Badge tone="green">{t("auditLog.chatStatusActive")}</Badge>
                            )}
                          </td>
                          <td className="px-5 py-2.5 text-right whitespace-nowrap">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                setReplaySessionId(s.id);
                              }}
                            >
                              {t("auditLog.chatViewReplay")}
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </LoadState>
          </Card>
          {chatSessions.length > 0 && (
            <div className="mt-4 flex justify-center">
              {chatMore ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={chatLoading}
                  onClick={() => loadChats(chatSessions[chatSessions.length - 1].id)}
                >
                  {t("auditLog.loadMore")}
                </Button>
              ) : (
                <span className="text-[13px] text-neutral-500">{t("auditLog.noMore")}</span>
              )}
            </div>
          )}
        </>
      )}

      <ChatAuditReplayDrawer sessionId={replaySessionId} onClose={() => setReplaySessionId(null)} />
    </div>
  );
}
