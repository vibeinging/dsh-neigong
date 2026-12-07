import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Bell,
  Brain,
  Check,
  Clock,
  Download,
  FlaskConical,
  Pause,
  Pin,
  PinOff,
  Play,
  Plus,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { formatTime } from "../lib/api";
import { useAuth } from "../lib/auth";
import {
  proactiveApi,
  type MemoryKind,
  type PersonalMemory,
  type ProactiveDeliveryMode,
  type ProactiveExecutionResult,
  type ProactiveTask,
  type ProactiveTriggerKind,
  type SandboxRun,
} from "../lib/proactive";
import { useAction, useApi } from "../lib/use-api";
import { useStore } from "../lib/store";
import { useConfirm } from "../lib/confirm";
import { LoadState } from "../components/api-ui";
import { Drawer } from "../components/drawer";
import { EntMark } from "../components/ent-mark";
import { LangSwitch } from "../components/lang-switch";
import { ThemeToggle } from "../components/theme-toggle";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Empty,
  Field,
  Notice,
  PageHeader,
  Segmented,
  inputCls,
  type Tone,
} from "../components/ui";

type InboxTab = "inbox" | "routines" | "memories" | "sandbox";

const ACTION_TONE: Record<"pending" | "processing" | "executed" | "rejected" | "failed", Tone> = {
  pending: "amber",
  processing: "brand",
  executed: "green",
  rejected: "red",
  failed: "red",
};

const MEMORY_KIND_KEY = {
  profile: "inbox.memoryKindProfile",
  preference: "inbox.memoryKindPreference",
  fact: "inbox.memoryKindFact",
  rule: "inbox.memoryKindRule",
} as const;

interface PersonalRoutineForm {
  editingId: number | null;
  title: string;
  triggerKind: ProactiveTriggerKind;
  cronExpr: string;
  intervalSec: string;
  deliveryMode: ProactiveDeliveryMode;
  briefingHour: string;
  promptTemplate: string;
}

function emptyRoutineForm(): PersonalRoutineForm {
  return {
    editingId: null,
    title: "",
    triggerKind: "cron",
    cronExpr: "45 8 * * 1-5",
    intervalSec: "1800",
    deliveryMode: "morning_briefing",
    briefingHour: "9",
    promptTemplate: "",
  };
}

function prettyArgs(v: unknown) {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v ?? "");
  }
}

export default function InboxPage() {
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const { notify } = useStore();
  const confirm = useConfirm();
  const { busy, run } = useAction();

  const [tab, setTab] = useState<InboxTab>("inbox");

  const inboxReq = useApi(proactiveApi.getInbox);
  const myTasksReq = useApi(proactiveApi.listMyTasks);
  const myMemsReq = useApi(proactiveApi.listMyMemories);
  const sbxStatusReq = useApi(proactiveApi.sandboxStatus);
  const sbxRunsReq = useApi(proactiveApi.listSandboxRuns);

  // Personal Routine Form & Dry-Run
  const [routineOpen, setRoutineOpen] = useState(false);
  const [routineForm, setRoutineForm] = useState<PersonalRoutineForm>(emptyRoutineForm);
  const [dryRunResult, setDryRunResult] = useState<{ title: string; res: ProactiveExecutionResult } | null>(null);

  // Personal Memory Form
  const [memKind, setMemKind] = useState<MemoryKind>("preference");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memPinned, setMemPinned] = useState(false);

  // L3 Cloud Sandbox Form
  const [sbxLang, setSbxLang] = useState<"python" | "node" | "bash">("python");
  const [sbxScript, setSbxScript] = useState("import os, json\nprint('files in /work/in:', sorted(os.listdir('/work/in')))\n");
  const [sbxFiles, setSbxFiles] = useState<File[]>([]);
  const [sbxLastRun, setSbxLastRun] = useState<SandboxRun | null>(null);

  const pendingActions = inboxReq.data?.pending_actions ?? [];
  const pendingOnly = useMemo(() => pendingActions.filter((a) => a.status === "pending"), [pendingActions]);
  const digestItems = inboxReq.data?.digest_items ?? [];
  const recentFindings = inboxReq.data?.recent_findings ?? [];

  const handleDecide = async (id: string, approve: boolean) => {
    const r = await run(() => proactiveApi.decideInboxAction(id, approve));
    if (!r.ok) return notify(r.error);
    notify(approve ? t("inbox.approvedToast") : t("inbox.rejectedToast"));
    inboxReq.reload();
  };

  const openTemplateRoutine = (kind: "morning" | "watch") => {
    if (kind === "morning") {
      setRoutineForm({
        editingId: null,
        title: "我的工作日早报汇总",
        triggerKind: "cron",
        cronExpr: "45 8 * * 1-5",
        intervalSec: "1800",
        deliveryMode: "morning_briefing",
        briefingHour: "9",
        promptTemplate: "梳理我今天需要关注的客户、待办与风险事项，先列 3 条重点，若全部正常只回复 NO_ACTION。",
      });
    } else {
      setRoutineForm({
        editingId: null,
        title: "我的业务异常实时监控",
        triggerKind: "heartbeat",
        cronExpr: "0 9 * * 1-5",
        intervalSec: "1800",
        deliveryMode: "immediate",
        briefingHour: "9",
        promptTemplate: "巡检我负责的高优工单与客户异常，仅当有新增风险或需我批准的变更时提醒我，否则回复 NO_ACTION。",
      });
    }
    setRoutineOpen(true);
  };

  const openEditRoutine = (task: ProactiveTask) => {
    setRoutineForm({
      editingId: task.id,
      title: task.title,
      triggerKind: task.trigger_kind,
      cronExpr: task.cron_expr || "45 8 * * 1-5",
      intervalSec: String(task.interval_sec || 1800),
      deliveryMode: task.delivery_mode || "morning_briefing",
      briefingHour: String(task.briefing_hour ?? 9),
      promptTemplate: task.prompt_template,
    });
    setRoutineOpen(true);
  };

  const handleSaveRoutine = async (e: FormEvent) => {
    e.preventDefault();
    const payload = {
      title: routineForm.title.trim(),
      trigger_kind: routineForm.triggerKind,
      cron_expr: routineForm.triggerKind === "cron" ? routineForm.cronExpr.trim() : "",
      interval_sec: routineForm.triggerKind === "heartbeat" ? Math.max(300, Number(routineForm.intervalSec) || 1800) : 0,
      delivery_mode: routineForm.deliveryMode,
      briefing_hour: Math.min(23, Math.max(0, Number(routineForm.briefingHour) || 9)),
      prompt_template: routineForm.promptTemplate.trim(),
    };
    const r = await run(() =>
      routineForm.editingId ? proactiveApi.updateMyTask(routineForm.editingId, payload) : proactiveApi.createMyTask(payload),
    );
    if (!r.ok) return notify(r.error);
    notify(t("proactive.savedMsg"));
    setRoutineOpen(false);
    myTasksReq.reload();
  };

  const handleToggleMyTask = async (task: ProactiveTask) => {
    const nextStatus = task.status === "active" ? "paused" : "active";
    const r = await run(() => proactiveApi.updateMyTask(task.id, { status: nextStatus }));
    if (!r.ok) return notify(r.error);
    notify(nextStatus === "paused" ? t("proactive.pausedMsg") : t("proactive.resumedMsg"));
    myTasksReq.reload();
  };

  const handleDryRunMyTask = async (task: ProactiveTask) => {
    const r = await run(() => proactiveApi.dryRunMyTask(task.id));
    if (!r.ok) return notify(r.error);
    setDryRunResult({ title: task.title, res: r.value });
  };

  const handleTriggerMyTask = async (task: ProactiveTask) => {
    const r = await run(() => proactiveApi.triggerMyTask(task.id));
    if (!r.ok) return notify(r.error);
    notify(t("proactive.triggerSuccess", { status: r.value.run.status }));
    inboxReq.reload();
    myTasksReq.reload();
  };

  const handleDeleteMyTask = async (task: ProactiveTask) => {
    const ok = await confirm({
      kind: "delete",
      description: t("proactive.deleteConfirm", { title: task.title }),
    });
    if (!ok) return;
    const r = await run(() => proactiveApi.deleteMyTask(task.id));
    if (!r.ok) return notify(r.error);
    notify(t("proactive.deletedMsg"));
    myTasksReq.reload();
  };

  const handleCreateMemory = async (e: FormEvent) => {
    e.preventDefault();
    const r = await run(() =>
      proactiveApi.createMyMemory({
        kind: memKind,
        title: memTitle.trim(),
        content: memContent.trim(),
        pinned: memPinned,
      }),
    );
    if (!r.ok) return notify(r.error);
    notify(t("inbox.memorySaved"));
    setMemTitle("");
    setMemContent("");
    setMemPinned(false);
    myMemsReq.reload();
  };

  const handleTogglePin = async (m: PersonalMemory) => {
    const r = await run(() => proactiveApi.updateMyMemory(m.id, { pinned: !m.pinned }));
    if (!r.ok) return notify(r.error);
    myMemsReq.reload();
  };

  const handleDeleteMemory = async (m: PersonalMemory) => {
    const r = await run(() => proactiveApi.deleteMyMemory(m.id));
    if (!r.ok) return notify(r.error);
    notify(t("inbox.memoryDeleted"));
    myMemsReq.reload();
  };

  const myTasks = myTasksReq.data?.items ?? [];
  const myTaskLimit = myTasksReq.data?.limit ?? 10;
  const imBound = myTasksReq.data?.im_bound ?? false;
  const memories = myMemsReq.data?.items ?? [];
  const sbxInfo = sbxStatusReq.data;
  const sbxRuns = sbxRunsReq.data ?? [];

  const applySbxPreset = (kind: "csv" | "report") => {
    setSbxLang("python");
    if (kind === "csv") {
      setSbxScript(
        `import csv, os\n\nout_rows = []\nfor fname in sorted(os.listdir('/work/in')):\n    if not fname.lower().endswith('.csv'):\n        continue\n    with open(os.path.join('/work/in', fname), newline='', encoding='utf-8-sig') as f:\n        rows = list(csv.reader(f))\n    print(f"{fname}: {max(0, len(rows)-1)} data rows")\n    out_rows.append([fname, max(0, len(rows)-1)])\n\nwith open('/work/out/csv-summary.csv', 'w', newline='', encoding='utf-8') as f:\n    w = csv.writer(f)\n    w.writerow(['file', 'rows'])\n    w.writerows(out_rows)\nprint("Saved /work/out/csv-summary.csv")\n`,
      );
    } else {
      setSbxScript(
        `from datetime import datetime\n\nmd = f"# 自动分析简报\\n\\n- 生成时间: {datetime.now().isoformat(timespec='seconds')}\\n- 运行环境: L3 隔离无网容器\\n"\nwith open('/work/out/briefing.md', 'w', encoding='utf-8') as f:\n    f.write(md)\nprint(md)\n`,
      );
    }
  };

  const handleRunSandbox = async (e: FormEvent) => {
    e.preventDefault();
    const r = await run(() => proactiveApi.runSandbox(sbxLang, sbxScript, sbxFiles));
    if (!r.ok) return notify(r.error);
    setSbxLastRun(r.value.run);
    notify(t("sandbox.ranToast", { code: r.value.run.exit_code }));
    sbxRunsReq.reload();
  };

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card/80 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <EntMark size={24} className="text-foreground" />
            <span className="text-sm font-semibold text-foreground">{t("common.productName")}</span>
            {!user?.auth_only && (
              <Link
                to="/go"
                className="ml-2 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ArrowLeft size={13} aria-hidden />
                {t("confirmPage.backToAdmin")}
              </Link>
            )}
          </div>
          <div className="flex items-center gap-2">
            {user && (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t("confirmPage.account", { name: user.display_name || user.username })}
              </span>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
              {t("confirmPage.switchAccount")}
            </Button>
            <LangSwitch />
            <ThemeToggle className="size-8" />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 sm:px-6">
        <PageHeader title={t("inbox.title")} desc={t("inbox.desc")} />

        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "inbox", label: `${t("inbox.tabInbox")}${pendingOnly.length ? ` (${pendingOnly.length})` : ""}` },
            { value: "routines", label: `${t("inbox.tabRoutines")} (${myTasks.length})` },
            { value: "memories", label: `${t("inbox.tabMemories")} (${memories.length})` },
            { value: "sandbox", label: t("inbox.tabSandbox") },
          ]}
        />

        {tab === "inbox" && (
          <LoadState loading={inboxReq.loading && !inboxReq.data} error={inboxReq.error} onRetry={inboxReq.reload}>
            <div className="space-y-6">
              <section className="space-y-3">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <ShieldAlert size={16} className="text-amber-600" />
                  {t("inbox.pendingTitle")}
                </h2>
                {pendingActions.length === 0 ? (
                  <Empty title={t("inbox.pendingEmpty")} />
                ) : (
                  pendingActions.map((act) => (
                    <Card key={act.id}>
                      <CardHeader
                        title={
                          <span className="flex items-center gap-2">
                            <span>{act.asset_title}</span>
                            <span className="font-mono text-xs text-muted-foreground">{act.tool_name}</span>
                          </span>
                        }
                        aside={<Badge tone={ACTION_TONE[act.status]}>{act.status}</Badge>}
                      />
                      <div className="space-y-3 px-5 pb-4 text-sm">
                        <p className="text-muted-foreground">{act.preview}</p>
                        <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs">{prettyArgs(act.args)}</pre>
                        {act.result_text && <Notice tone={act.status === "failed" ? "danger" : "info"}>{act.result_text}</Notice>}
                        {act.status === "pending" && (
                          <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleDecide(act.id, true)}>
                              <Check size={14} className="mr-1" />
                              {t("inbox.approveBtn")}
                            </Button>
                            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleDecide(act.id, false)}>
                              <X size={14} className="mr-1" />
                              {t("inbox.rejectBtn")}
                            </Button>
                          </div>
                        )}
                        <div className="text-xs text-muted-foreground">{formatTime(act.created_at)}</div>
                      </div>
                    </Card>
                  ))
                )}
              </section>

              <section className="space-y-3">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Sun size={16} className="text-amber-500" />
                  {t("inbox.digestTitle")}
                </h2>
                {digestItems.length === 0 && recentFindings.length === 0 ? (
                  <Empty title={t("inbox.digestEmpty")} />
                ) : (
                  <div className="space-y-3">
                    {digestItems.map((d) => (
                      <Card key={`digest-${d.id}`} className="p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-foreground">{d.title}</span>
                            <Badge tone={d.delivered_at ? "green" : "brand"}>
                              {d.delivered_at ? t("inbox.digestDelivered") : t("inbox.digestQueued")}
                            </Badge>
                          </div>
                          <span className="text-xs text-muted-foreground">{formatTime(d.created_at)}</span>
                        </div>
                        <p className="mt-2 text-sm whitespace-pre-wrap text-muted-foreground">{d.summary}</p>
                      </Card>
                    ))}
                    {recentFindings.map((r) => (
                      <Card key={`run-${r.id}`} className="p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Badge tone={r.status === "pending_write" ? "amber" : "green"}>{r.status}</Badge>
                          <span className="text-xs text-muted-foreground">{formatTime(r.started_at)}</span>
                        </div>
                        <p className="mt-2 text-sm whitespace-pre-wrap text-foreground">{r.summary}</p>
                      </Card>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </LoadState>
        )}

        {tab === "routines" && (
          <LoadState loading={myTasksReq.loading && !myTasksReq.data} error={myTasksReq.error} onRetry={myTasksReq.reload}>
            <div className="space-y-4">
              <Notice tone="info">
                <div className="space-y-1 text-xs">
                  <div>{t("inbox.routineLimitHint", { count: myTasks.length, limit: myTaskLimit })}</div>
                  <div>{imBound ? t("inbox.imBoundHint") : t("inbox.imUnboundHint")}</div>
                </div>
              </Notice>

              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" onClick={() => { setRoutineForm(emptyRoutineForm()); setRoutineOpen(true); }}>
                  <Plus size={14} className="mr-1" />
                  {t("inbox.newRoutineBtn")}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => openTemplateRoutine("morning")}>
                  <Sparkles size={13} className="mr-1 text-brand-600" />
                  {t("inbox.quickTemplateMorning")}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => openTemplateRoutine("watch")}>
                  <Bell size={13} className="mr-1" />
                  {t("inbox.quickTemplateWatch")}
                </Button>
              </div>

              {myTasks.length === 0 ? (
                <Empty title={t("proactive.emptyTitle")}>{t("inbox.digestEmpty")}</Empty>
              ) : (
                myTasks.map((task) => (
                  <Card key={task.id} className="p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">{task.title}</span>
                          <Badge tone={task.status === "active" ? "green" : "slate"}>{task.status}</Badge>
                          <Badge tone="slate">
                            <Clock size={11} className="mr-1 inline" />
                            {task.trigger_kind === "cron" ? task.cron_expr : `${task.interval_sec}s`}
                          </Badge>
                          {task.delivery_mode === "morning_briefing" && (
                            <Badge tone="brand">
                              {t("proactive.deliveryBriefing")} · {String(task.briefing_hour).padStart(2, "0")}:00
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">{task.prompt_template}</p>
                        {task.paused_reason && <div className="text-xs text-amber-700">{task.paused_reason}</div>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleDryRunMyTask(task)}>
                          <FlaskConical size={13} className="mr-1" />
                          {t("proactive.dryRunBtn")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleTriggerMyTask(task)}>
                          <Zap size={13} className="mr-1" />
                          {t("proactive.triggerBtn")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleToggleMyTask(task)}>
                          {task.status === "active" ? <Pause size={13} className="mr-1" /> : <Play size={13} className="mr-1" />}
                          {task.status === "active" ? t("proactive.pauseBtn") : t("proactive.resumeBtn")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => openEditRoutine(task)}>
                          {t("proactive.editBtn")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleDeleteMyTask(task)}>
                          <Trash2 size={13} className="text-red-600" />
                        </Button>
                      </div>
                    </div>
                  </Card>
                ))
              )}
            </div>
          </LoadState>
        )}

        {tab === "memories" && (
          <LoadState loading={myMemsReq.loading && !myMemsReq.data} error={myMemsReq.error} onRetry={myMemsReq.reload}>
            <div className="space-y-5">
              <Notice tone="info">
                <div className="flex items-center gap-2 text-xs">
                  <Brain size={15} className="shrink-0" />
                  <span>{t("inbox.memoriesPrivacy")}</span>
                </div>
              </Notice>

              <Card className="p-4">
                <form onSubmit={(e) => void handleCreateMemory(e)} className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t("inbox.memoryKindLabel")}>
                      <select
                        className={inputCls}
                        value={memKind}
                        onChange={(e) => setMemKind(e.target.value as MemoryKind)}
                      >
                        <option value="preference">{t("inbox.memoryKindPreference")}</option>
                        <option value="fact">{t("inbox.memoryKindFact")}</option>
                        <option value="rule">{t("inbox.memoryKindRule")}</option>
                        <option value="profile">{t("inbox.memoryKindProfile")}</option>
                      </select>
                    </Field>
                    <Field label={t("inbox.memoryTitleLabel")}>
                      <input
                        className={inputCls}
                        value={memTitle}
                        onChange={(e) => setMemTitle(e.target.value)}
                        placeholder={t("inbox.memoryTitlePh")}
                      />
                    </Field>
                  </div>
                  <Field label={t("inbox.memoryContentLabel")}>
                    <textarea
                      required
                      rows={3}
                      className={inputCls}
                      value={memContent}
                      onChange={(e) => setMemContent(e.target.value)}
                      placeholder={t("inbox.memoryContentPh")}
                    />
                  </Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      <input type="checkbox" checked={memPinned} onChange={(e) => setMemPinned(e.target.checked)} />
                      {t("inbox.memoryPin")}
                    </label>
                    <Button type="submit" size="sm" variant="primary" disabled={busy}>
                      <Plus size={14} className="mr-1" />
                      {t("inbox.memorySaveBtn")}
                    </Button>
                  </div>
                </form>
              </Card>

              {memories.length === 0 ? (
                <Empty title={t("inbox.memoryEmpty")} />
              ) : (
                <div className="space-y-2.5">
                  {memories.map((m) => (
                    <Card key={m.id} className="p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{m.title}</span>
                            <Badge tone="slate">{t(MEMORY_KIND_KEY[m.kind])}</Badge>
                            {m.pinned && <Badge tone="brand">{t("inbox.memoryPin")}</Badge>}
                            <span className="text-[11px] text-muted-foreground">{m.source}</span>
                          </div>
                          <p className="text-sm whitespace-pre-wrap text-muted-foreground">{m.content}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleTogglePin(m)}>
                            {m.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                          </Button>
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleDeleteMemory(m)}>
                            <Trash2 size={13} className="text-red-600" />
                          </Button>
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              )}
            </div>
          </LoadState>
        )}

        {tab === "sandbox" && (
          <LoadState loading={sbxStatusReq.loading && !sbxInfo} error={sbxStatusReq.error} onRetry={sbxStatusReq.reload}>
            <div className="space-y-5">
              <Notice tone={sbxInfo?.enabled ? "info" : "warn"}>
                <div className="space-y-1 text-xs">
                  <div className="font-medium">
                    {sbxInfo?.enabled
                      ? t("sandbox.readyTitle", {
                          image: sbxInfo.image || "python:3.12-slim",
                          mem: sbxInfo.memory_mb,
                          timeout: sbxInfo.max_timeout_sec,
                        })
                      : t("sandbox.disabledTitle")}
                  </div>
                  <div className="text-muted-foreground">{t("sandbox.guardNotice")}</div>
                </div>
              </Notice>

              <Card className="p-4">
                <form onSubmit={(e) => void handleRunSandbox(e)} className="space-y-4">
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="secondary" onClick={() => applySbxPreset("csv")}>
                      {t("sandbox.presetCsv")}
                    </Button>
                    <Button type="button" size="sm" variant="secondary" onClick={() => applySbxPreset("report")}>
                      {t("sandbox.presetReport")}
                    </Button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t("sandbox.langLabel")}>
                      <select
                        className={inputCls}
                        value={sbxLang}
                        onChange={(e) => setSbxLang(e.target.value as "python" | "node" | "bash")}
                      >
                        <option value="python">Python 3</option>
                        <option value="node">Node.js</option>
                        <option value="bash">Bash</option>
                      </select>
                    </Field>
                    <Field label={t("sandbox.filesLabel")}>
                      <input
                        type="file"
                        multiple
                        className={inputCls}
                        onChange={(e) => setSbxFiles(Array.from(e.target.files ?? []))}
                      />
                    </Field>
                  </div>

                  <Field label={t("sandbox.scriptLabel")}>
                    <textarea
                      required
                      rows={7}
                      className={`${inputCls} font-mono text-xs`}
                      value={sbxScript}
                      onChange={(e) => setSbxScript(e.target.value)}
                      placeholder={t("sandbox.scriptPh")}
                    />
                  </Field>

                  <div className="flex justify-end">
                    <Button type="submit" size="sm" variant="primary" disabled={busy || !sbxInfo?.enabled}>
                      <Terminal size={14} className="mr-1.5" />
                      {t("sandbox.runBtn")}
                    </Button>
                  </div>
                </form>
              </Card>

              {sbxLastRun && (
                <Card className="space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <Badge tone={sbxLastRun.status === "ok" ? "green" : "red"}>
                        {sbxLastRun.status} (exit {sbxLastRun.exit_code})
                      </Badge>
                      <span className="text-muted-foreground">{sbxLastRun.duration_ms} ms</span>
                    </div>
                  </div>
                  {sbxLastRun.stdout && (
                    <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs">{sbxLastRun.stdout}</pre>
                  )}
                  {sbxLastRun.stderr && (
                    <pre className="overflow-x-auto rounded-lg bg-red-500/10 p-3 text-xs text-red-600">{sbxLastRun.stderr}</pre>
                  )}
                  {sbxLastRun.artifacts && sbxLastRun.artifacts.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">{t("sandbox.artifactsLabel")}</div>
                      <div className="flex flex-wrap gap-2">
                        {sbxLastRun.artifacts.map((art) => (
                          <a
                            key={art.id}
                            href={art.download_url}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                          >
                            <Download size={13} />
                            <span>{art.filename}</span>
                            <span className="text-muted-foreground">({art.size_bytes} B)</span>
                          </a>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>
              )}

              <section className="space-y-2.5">
                <h3 className="text-sm font-semibold text-foreground">{t("sandbox.historyTitle")}</h3>
                {sbxRuns.length === 0 ? (
                  <Empty title={t("sandbox.historyEmpty")} />
                ) : (
                  sbxRuns.map((sr) => (
                    <Card key={sr.id} className="space-y-2 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge tone={sr.status === "ok" ? "green" : "red"}>{sr.status}</Badge>
                          <span className="font-mono">{sr.language}</span>
                          <Badge tone="slate">{sr.source}</Badge>
                          <span className="text-muted-foreground">{sr.duration_ms} ms</span>
                        </div>
                        <span className="text-muted-foreground">{formatTime(sr.created_at)}</span>
                      </div>
                      {sr.stdout && <pre className="line-clamp-4 overflow-x-auto rounded bg-muted p-2">{sr.stdout}</pre>}
                      {sr.artifacts && sr.artifacts.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                          {sr.artifacts.map((art) => (
                            <a
                              key={art.id}
                              href={art.download_url}
                              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-muted"
                            >
                              <Download size={12} />
                              {art.filename}
                            </a>
                          ))}
                        </div>
                      )}
                    </Card>
                  ))
                )}
              </section>
            </div>
          </LoadState>
        )}
      </main>

      {/* 个人主动分身编辑抽屉 */}
      <Drawer
        open={routineOpen}
        onOpenChange={setRoutineOpen}
        title={routineForm.editingId ? t("proactive.editTask") : t("inbox.newRoutineBtn")}
      >
        <form onSubmit={(e) => void handleSaveRoutine(e)} className="space-y-4">
          <Field label={t("proactive.formTitle")}>
            <input
              required
              className={inputCls}
              value={routineForm.title}
              onChange={(e) => setRoutineForm({ ...routineForm, title: e.target.value })}
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("proactive.formTrigger")}>
              <select
                className={inputCls}
                value={routineForm.triggerKind}
                onChange={(e) => setRoutineForm({ ...routineForm, triggerKind: e.target.value as ProactiveTriggerKind })}
              >
                <option value="cron">{t("proactive.triggerCron")}</option>
                <option value="heartbeat">{t("proactive.triggerHeartbeat")}</option>
              </select>
            </Field>
            <Field label={t("proactive.formDelivery")}>
              <select
                className={inputCls}
                value={routineForm.deliveryMode}
                onChange={(e) => setRoutineForm({ ...routineForm, deliveryMode: e.target.value as ProactiveDeliveryMode })}
              >
                <option value="morning_briefing">{t("proactive.deliveryBriefing")}</option>
                <option value="immediate">{t("proactive.deliveryImmediate")}</option>
              </select>
            </Field>
          </div>

          {routineForm.triggerKind === "cron" ? (
            <Field label={t("proactive.formCron")}>
              <input
                required
                className={`${inputCls} font-mono`}
                value={routineForm.cronExpr}
                onChange={(e) => setRoutineForm({ ...routineForm, cronExpr: e.target.value })}
              />
            </Field>
          ) : (
            <Field label={t("proactive.formInterval")}>
              <input
                type="number"
                min={300}
                className={inputCls}
                value={routineForm.intervalSec}
                onChange={(e) => setRoutineForm({ ...routineForm, intervalSec: e.target.value })}
              />
            </Field>
          )}

          {routineForm.deliveryMode === "morning_briefing" && (
            <Field label={t("proactive.formBriefingHour")}>
              <input
                type="number"
                min={0}
                max={23}
                className={inputCls}
                value={routineForm.briefingHour}
                onChange={(e) => setRoutineForm({ ...routineForm, briefingHour: e.target.value })}
              />
            </Field>
          )}

          <Field label={t("proactive.formPrompt")}>
            <textarea
              required
              rows={4}
              className={inputCls}
              value={routineForm.promptTemplate}
              onChange={(e) => setRoutineForm({ ...routineForm, promptTemplate: e.target.value })}
            />
          </Field>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setRoutineOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      </Drawer>

      {/* Dry-Run 试跑预览抽屉 */}
      <Drawer
        open={Boolean(dryRunResult)}
        onOpenChange={(v) => !v && setDryRunResult(null)}
        title={dryRunResult ? t("proactive.dryRunTitle", { title: dryRunResult.title }) : ""}
      >
        {dryRunResult && (
          <div className="space-y-4 text-sm">
            <Notice tone="info">{t("proactive.dryRunNotice")}</Notice>
            <Card className="p-3 whitespace-pre-wrap">{dryRunResult.res.summary || "NO_ACTION"}</Card>
            {dryRunResult.res.would_write_tools && dryRunResult.res.would_write_tools.length > 0 && (
              <div className="space-y-2">
                {dryRunResult.res.would_write_tools.map((w, i) => (
                  <Card key={i} className="space-y-1 p-3">
                    <div className="text-xs font-medium">
                      {w.title} · <span className="font-mono">{w.tool}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">{w.preview}</div>
                    <pre className="overflow-x-auto rounded bg-muted p-2 text-xs">{prettyArgs(w.args)}</pre>
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}
