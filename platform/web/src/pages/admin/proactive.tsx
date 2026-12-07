import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Activity,
  Bell,
  Clock,
  FlaskConical,
  History,
  Pause,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import { api, formatTime } from "../../lib/api";
import {
  proactiveApi,
  type ProactiveDeliveryMode,
  type ProactiveExecutionResult,
  type ProactivePriority,
  type ProactiveRun,
  type ProactiveScope,
  type ProactiveSilenceMode,
  type ProactiveStatus,
  type ProactiveTask,
  type ProactiveTriggerKind,
} from "../../lib/proactive";
import { useStore } from "../../lib/store";
import { useConfirm } from "../../lib/confirm";
import { useAction, useApi } from "../../lib/use-api";
import { openAdminAssistant } from "../../components/admin-assistant";
import { LoadState } from "../../components/api-ui";
import { Drawer } from "../../components/drawer";
import {
  Badge,
  Button,
  Card,
  CopyBox,
  Empty,
  Field,
  Notice,
  PageHeader,
  Segmented,
  inputCls,
  type Tone,
} from "../../components/ui";

type FilterKind = "all" | "active" | "paused" | "alert" | "personal";

const STATUS_TONE: Record<ProactiveStatus, Tone> = {
  active: "green",
  paused: "slate",
  paused_offboarded: "red",
  paused_budget: "amber",
  paused_fatigue: "amber",
};

const STATUS_LABEL_KEY = {
  active: "proactive.statusActive",
  paused: "proactive.statusPaused",
  paused_offboarded: "proactive.statusPausedOffboarded",
  paused_budget: "proactive.statusPausedBudget",
  paused_fatigue: "proactive.statusPausedFatigue",
} as const;

const TRIGGER_LABEL_KEY = {
  cron: "proactive.triggerCron",
  heartbeat: "proactive.triggerHeartbeat",
  webhook: "proactive.triggerWebhook",
} as const;

const RUN_TONE: Record<ProactiveRun["status"], Tone> = {
  running: "brand",
  no_action: "slate",
  notified: "green",
  pending_write: "amber",
  failed: "red",
  skipped_quiet: "slate",
  skipped_budget: "amber",
  skipped_offboarded: "red",
  skipped_cooldown: "slate",
};

interface DraftForm {
  editingId: number | null;
  title: string;
  slug: string;
  scope: ProactiveScope;
  triggerKind: ProactiveTriggerKind;
  cronExpr: string;
  intervalSec: string;
  runAsUserId: string;
  deliveryMode: ProactiveDeliveryMode;
  briefingHour: string;
  priority: ProactivePriority;
  silenceMode: ProactiveSilenceMode;
  targetChannelId: string;
  targetExternalId: string;
  monthlyFenLimit: string;
  promptTemplate: string;
}

function makeEmptyForm(defaultUserId: string): DraftForm {
  return {
    editingId: null,
    title: "",
    slug: "",
    scope: "org",
    triggerKind: "cron",
    cronExpr: "0 9 * * 1-5",
    intervalSec: "1800",
    runAsUserId: defaultUserId,
    deliveryMode: "immediate",
    briefingHour: "9",
    priority: "p1",
    silenceMode: "actionable_only",
    targetChannelId: "",
    targetExternalId: "",
    monthlyFenLimit: "2000",
    promptTemplate: "",
  };
}

function formFromTask(task: ProactiveTask): DraftForm {
  return {
    editingId: task.id,
    title: task.title,
    slug: task.slug,
    scope: task.scope || "org",
    triggerKind: task.trigger_kind,
    cronExpr: task.cron_expr || "0 9 * * 1-5",
    intervalSec: String(task.interval_sec || 1800),
    runAsUserId: String(task.run_as_user_id),
    deliveryMode: task.delivery_mode || "immediate",
    briefingHour: String(task.briefing_hour ?? 9),
    priority: task.priority || "p1",
    silenceMode: task.silence_mode || "actionable_only",
    targetChannelId: task.target_channel_id ? String(task.target_channel_id) : "",
    targetExternalId: task.target_external_id || "",
    monthlyFenLimit: String(task.monthly_fen_limit || 2000),
    promptTemplate: task.prompt_template,
  };
}

function prettyJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v ?? "");
  }
}

export default function AdminProactivePage() {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const { busy, run } = useAction();

  const tasksReq = useApi(proactiveApi.listTasks);
  const usersReq = useApi(api.users);
  const channelsReq = useApi(api.imChannels);

  const [filter, setFilter] = useState<FilterKind>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<DraftForm>(() => makeEmptyForm(""));
  const [webhookCreated, setWebhookCreated] = useState<{ taskId: number; secret: string } | null>(null);

  const [dryRunResult, setDryRunResult] = useState<{ task: ProactiveTask; res: ProactiveExecutionResult } | null>(null);
  const [runsDrawer, setRunsDrawer] = useState<{ task: ProactiveTask; runs: ProactiveRun[] } | null>(null);

  const users = usersReq.data ?? [];
  const channels = channelsReq.data?.items ?? [];
  const userNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const u of users) {
      map.set(u.id, u.display_name ? `${u.display_name} (${u.username})` : u.username);
    }
    return map;
  }, [users]);

  const tasks = tasksReq.data ?? [];
  const filteredTasks = useMemo(() => {
    switch (filter) {
      case "active":
        return tasks.filter((x) => x.status === "active");
      case "paused":
        return tasks.filter((x) => x.status === "paused");
      case "alert":
        return tasks.filter((x) => x.status === "paused_offboarded" || x.status === "paused_budget" || x.status === "paused_fatigue");
      case "personal":
        return tasks.filter((x) => x.scope === "personal");
      default:
        return tasks;
    }
  }, [tasks, filter]);

  const openCreate = () => {
    const defaultUid = users[0]?.id ? String(users[0].id) : "";
    setForm(makeEmptyForm(defaultUid));
    setFormOpen(true);
  };

  const openEdit = (task: ProactiveTask) => {
    setForm(formFromTask(task));
    setFormOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const uid = Number(form.runAsUserId);
    const chId = form.targetChannelId ? Number(form.targetChannelId) : undefined;
    const payload = {
      title: form.title.trim(),
      slug: form.slug.trim() || `sentinel-${Date.now().toString(36)}`,
      scope: form.scope,
      trigger_kind: form.triggerKind,
      cron_expr: form.triggerKind === "cron" ? form.cronExpr.trim() : "",
      interval_sec: form.triggerKind === "heartbeat" ? Math.max(60, Number(form.intervalSec) || 1800) : 0,
      run_as_user_id: uid > 0 ? uid : undefined,
      delivery_mode: form.deliveryMode,
      briefing_hour: Math.min(23, Math.max(0, Number(form.briefingHour) || 9)),
      priority: form.priority,
      silence_mode: form.silenceMode,
      target_channel_id: chId,
      target_external_id: form.targetExternalId.trim(),
      monthly_fen_limit: Math.max(0, Number(form.monthlyFenLimit) || 0),
      prompt_template: form.promptTemplate.trim(),
    };

    if (form.editingId) {
      const r = await run(() => proactiveApi.updateTask(form.editingId!, payload));
      if (!r.ok) return notify(r.error);
      notify(t("proactive.savedMsg"));
      setFormOpen(false);
      tasksReq.reload();
      return;
    }
    const r = await run(() => proactiveApi.createTask(payload));
    if (!r.ok) return notify(r.error);
    notify(t("proactive.savedMsg"));
    if (r.value.webhook_secret) {
      setWebhookCreated({ taskId: r.value.task.id, secret: r.value.webhook_secret });
    }
    setFormOpen(false);
    tasksReq.reload();
  };

  const handleDryRun = async (task: ProactiveTask) => {
    const r = await run(() => proactiveApi.dryRunTask(task.id));
    if (!r.ok) return notify(r.error);
    setDryRunResult({ task, res: r.value });
  };

  const handleTrigger = async (task: ProactiveTask) => {
    const r = await run(() => proactiveApi.triggerTask(task.id));
    if (!r.ok) return notify(r.error);
    notify(t("proactive.triggerSuccess", { status: r.value.run.status }));
    tasksReq.reload();
  };

  const handleTogglePause = async (task: ProactiveTask) => {
    const nextStatus = task.status === "active" ? "paused" : "active";
    const r = await run(() => proactiveApi.updateTask(task.id, { status: nextStatus }));
    if (!r.ok) return notify(r.error);
    notify(nextStatus === "paused" ? t("proactive.pausedMsg") : t("proactive.resumedMsg"));
    tasksReq.reload();
  };

  const handleOpenRuns = async (task: ProactiveTask) => {
    const r = await run(() => proactiveApi.listRuns(task.id));
    if (!r.ok) return notify(r.error);
    setRunsDrawer({ task, runs: r.value });
  };

  const handleDelete = async (task: ProactiveTask) => {
    const ok = await confirm({
      kind: "delete",
      description: t("proactive.deleteConfirm", { title: task.title }),
    });
    if (!ok) return;
    const r = await run(() => proactiveApi.deleteTask(task.id));
    if (!r.ok) return notify(r.error);
    notify(t("proactive.deletedMsg"));
    tasksReq.reload();
  };

  const filterOpts: { value: FilterKind; label: string }[] = [
    { value: "all", label: `${t("proactive.filterAll")} (${tasks.length})` },
    { value: "active", label: t("proactive.filterActive") },
    { value: "paused", label: t("proactive.filterPaused") },
    { value: "alert", label: t("proactive.filterAlert") },
    { value: "personal", label: t("proactive.filterPersonal") },
  ];

  return (
    <div id="proactive-tasks" className="max-w-5xl space-y-6">
      <PageHeader
        title={t("pages.admin-proactive")}
        desc={t("pageDesc.admin-proactive")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/inbox">
              <Button size="sm" variant="ghost">
                <Bell size={14} className="mr-1.5" />
                {t("proactive.openInbox")}
              </Button>
            </Link>
            <Button size="sm" variant="secondary" onClick={() => openAdminAssistant(t("proactive.askAssistantPrompt"))}>
              <Sparkles size={14} className="mr-1.5 text-brand-600" />
              {t("proactive.askAssistant")}
            </Button>
            <Button size="sm" variant="primary" onClick={openCreate}>
              <Plus size={14} className="mr-1.5" />
              {t("proactive.newTask")}
            </Button>
          </div>
        }
      />

      {webhookCreated && (
        <Notice tone="info">
          <div className="space-y-2.5">
            <div className="text-sm font-medium">{t("proactive.webhookTitle")}</div>
            <CopyBox
              label={t("proactive.webhookUrlLabel")}
              text={`${window.location.origin}/api/hooks/proactive/${webhookCreated.taskId}`}
            />
            <CopyBox label={t("proactive.webhookSecretLabel")} text={webhookCreated.secret} />
            <Button size="sm" variant="ghost" onClick={() => setWebhookCreated(null)}>
              {t("common.close")}
            </Button>
          </div>
        </Notice>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented value={filter} onChange={setFilter} options={filterOpts} />
      </div>

      <LoadState loading={tasksReq.loading && !tasksReq.data} error={tasksReq.error} onRetry={tasksReq.reload}>
        {filteredTasks.length === 0 ? (
          <Empty title={t("proactive.emptyTitle")}>{t("proactive.emptyDesc")}</Empty>
        ) : (
          <div className="space-y-3">
            {filteredTasks.map((task) => {
              const ownerLabel = userNameMap.get(task.run_as_user_id) ?? `#${task.run_as_user_id}`;
              const schedText =
                task.trigger_kind === "cron"
                  ? `${task.cron_expr} (${task.timezone})`
                  : task.trigger_kind === "heartbeat"
                    ? `${task.interval_sec}s`
                    : `/api/hooks/proactive/${task.id}`;
              return (
                <Card key={task.id} className="p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{task.title}</span>
                        <Badge tone={STATUS_TONE[task.status]}>{t(STATUS_LABEL_KEY[task.status])}</Badge>
                        <Badge tone={task.scope === "personal" ? "brand" : "slate"}>
                          {task.scope === "personal" ? t("proactive.scopePersonal") : t("proactive.scopeOrg")}
                        </Badge>
                        <Badge tone="slate">
                          {task.trigger_kind === "webhook" && <Webhook size={11} className="mr-1 inline" />}
                          {task.trigger_kind === "heartbeat" && <Activity size={11} className="mr-1 inline" />}
                          {task.trigger_kind === "cron" && <Clock size={11} className="mr-1 inline" />}
                          {t(TRIGGER_LABEL_KEY[task.trigger_kind])}
                        </Badge>
                        {task.delivery_mode === "morning_briefing" && (
                          <Badge tone="brand">
                            {t("proactive.deliveryBriefing")} · {String(task.briefing_hour).padStart(2, "0")}:00
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span className="font-mono">{task.slug}</span>
                        <span>{schedText}</span>
                        <span>
                          {t("proactive.ownerLabel")}: {ownerLabel}
                        </span>
                        <span>{t("proactive.budgetLabel", { fen: task.monthly_fen_limit })}</span>
                        {task.last_run_at && (
                          <span>
                            {t("proactive.lastRunLabel")}: {formatTime(task.last_run_at)}
                          </span>
                        )}
                        {task.next_run_at && (
                          <span>
                            {t("proactive.nextRunLabel")}: {formatTime(task.next_run_at)}
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-2 text-xs text-muted-foreground">{task.prompt_template}</p>
                      {task.paused_reason && (
                        <Notice tone={task.status === "paused_offboarded" ? "danger" : "warn"}>
                          {task.paused_reason}
                        </Notice>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleDryRun(task)}>
                        <FlaskConical size={13} className="mr-1" />
                        {t("proactive.dryRunBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleTrigger(task)}>
                        <Zap size={13} className="mr-1" />
                        {t("proactive.triggerBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleTogglePause(task)}>
                        {task.status === "active" ? <Pause size={13} className="mr-1" /> : <Play size={13} className="mr-1" />}
                        {task.status === "active" ? t("proactive.pauseBtn") : t("proactive.resumeBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleOpenRuns(task)}>
                        <History size={13} className="mr-1" />
                        {t("proactive.runsBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => openEdit(task)}>
                        {t("proactive.editBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleDelete(task)} aria-label={t("proactive.deleteBtn")}>
                        <Trash2 size={13} className="text-red-600" />
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </LoadState>

      {/* 新建 / 编辑抽屉 */}
      <Drawer
        open={formOpen}
        onOpenChange={setFormOpen}
        title={form.editingId ? t("proactive.editTask") : t("proactive.newTask")}
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("proactive.formTitle")}>
              <input
                required
                className={inputCls}
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder={t("proactive.formTitlePh")}
              />
            </Field>
            <Field label={t("proactive.formSlug")}>
              <input
                disabled={Boolean(form.editingId)}
                className={inputCls}
                value={form.slug}
                onChange={(e) => setForm({ ...form, slug: e.target.value })}
                placeholder="sku-risk-watch"
              />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("proactive.formScope")}>
              <select
                className={inputCls}
                value={form.scope}
                onChange={(e) => setForm({ ...form, scope: e.target.value as ProactiveScope })}
              >
                <option value="org">{t("proactive.scopeOrg")}</option>
                <option value="personal">{t("proactive.scopePersonal")}</option>
              </select>
            </Field>
            <Field label={t("proactive.formTrigger")}>
              <select
                className={inputCls}
                value={form.triggerKind}
                onChange={(e) => setForm({ ...form, triggerKind: e.target.value as ProactiveTriggerKind })}
              >
                <option value="cron">{t("proactive.triggerCron")}</option>
                <option value="heartbeat">{t("proactive.triggerHeartbeat")}</option>
                <option value="webhook">{t("proactive.triggerWebhook")}</option>
              </select>
            </Field>
          </div>

          {form.triggerKind === "cron" && (
            <Field
              label={t("proactive.formCron")}
              hint={
                <span className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span>{t("proactive.formCronPresets")}</span>
                  <button type="button" className="text-brand-600 hover:underline" onClick={() => setForm({ ...form, cronExpr: "0 9 * * 1-5" })}>
                    {t("proactive.presetWorkday9")}
                  </button>
                  <button type="button" className="text-brand-600 hover:underline" onClick={() => setForm({ ...form, cronExpr: "45 8 * * *" })}>
                    {t("proactive.presetDaily845")}
                  </button>
                  <button type="button" className="text-brand-600 hover:underline" onClick={() => setForm({ ...form, cronExpr: "0 17 * * 5" })}>
                    {t("proactive.presetFriday17")}
                  </button>
                </span>
              }
            >
              <input
                required
                className={`${inputCls} font-mono`}
                value={form.cronExpr}
                onChange={(e) => setForm({ ...form, cronExpr: e.target.value })}
              />
            </Field>
          )}

          {form.triggerKind === "heartbeat" && (
            <Field label={t("proactive.formInterval")}>
              <input
                type="number"
                min={60}
                className={inputCls}
                value={form.intervalSec}
                onChange={(e) => setForm({ ...form, intervalSec: e.target.value })}
              />
            </Field>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("proactive.formOwner")}>
              <select
                required
                className={inputCls}
                value={form.runAsUserId}
                onChange={(e) => setForm({ ...form, runAsUserId: e.target.value })}
              >
                <option value="">--</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name ? `${u.display_name} (${u.username})` : u.username}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("proactive.formBudgetFen")}>
              <input
                type="number"
                min={0}
                className={inputCls}
                value={form.monthlyFenLimit}
                onChange={(e) => setForm({ ...form, monthlyFenLimit: e.target.value })}
              />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t("proactive.formDelivery")}>
              <select
                className={inputCls}
                value={form.deliveryMode}
                onChange={(e) => setForm({ ...form, deliveryMode: e.target.value as ProactiveDeliveryMode })}
              >
                <option value="immediate">{t("proactive.deliveryImmediate")}</option>
                <option value="morning_briefing">{t("proactive.deliveryBriefing")}</option>
              </select>
            </Field>
            <Field label={t("proactive.formPriority")}>
              <select
                className={inputCls}
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value as ProactivePriority })}
              >
                <option value="p0">P0</option>
                <option value="p1">P1</option>
                <option value="p2">P2</option>
              </select>
            </Field>
            <Field label={t("proactive.formSilence")}>
              <select
                className={inputCls}
                value={form.silenceMode}
                onChange={(e) => setForm({ ...form, silenceMode: e.target.value as ProactiveSilenceMode })}
              >
                <option value="actionable_only">{t("proactive.silenceActionable")}</option>
                <option value="always_notify">{t("proactive.silenceAlways")}</option>
              </select>
            </Field>
          </div>

          {form.deliveryMode === "morning_briefing" && (
            <Field label={t("proactive.formBriefingHour")}>
              <input
                type="number"
                min={0}
                max={23}
                className={inputCls}
                value={form.briefingHour}
                onChange={(e) => setForm({ ...form, briefingHour: e.target.value })}
              />
            </Field>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("proactive.formChannel")}>
              <select
                className={inputCls}
                value={form.targetChannelId}
                onChange={(e) => setForm({ ...form, targetChannelId: e.target.value })}
              >
                <option value="">{t("proactive.formChannelNone")}</option>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.platform})
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("proactive.formExternalId")}>
              <input
                className={inputCls}
                value={form.targetExternalId}
                onChange={(e) => setForm({ ...form, targetExternalId: e.target.value })}
                placeholder={t("proactive.formExternalIdPh")}
              />
            </Field>
          </div>

          <Field label={t("proactive.formPrompt")}>
            <textarea
              required
              rows={4}
              className={inputCls}
              value={form.promptTemplate}
              onChange={(e) => setForm({ ...form, promptTemplate: e.target.value })}
              placeholder={t("proactive.formPromptPh")}
            />
          </Field>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setFormOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      </Drawer>

      {/* 只读 Dry-Run 试跑预览抽屉 */}
      <Drawer
        open={Boolean(dryRunResult)}
        onOpenChange={(v) => !v && setDryRunResult(null)}
        title={dryRunResult ? t("proactive.dryRunTitle", { title: dryRunResult.task.title }) : ""}
      >
        {dryRunResult && (
          <div className="space-y-4 text-sm">
            <Notice tone="info">{t("proactive.dryRunNotice")}</Notice>
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              <Badge tone={RUN_TONE[dryRunResult.res.run.status]}>{dryRunResult.res.run.status}</Badge>
              <span>Prompt: {dryRunResult.res.prompt_tokens}</span>
              <span>Completion: {dryRunResult.res.completion_tokens}</span>
              <span>{dryRunResult.res.cost_fen} fen</span>
              <span>{dryRunResult.res.duration_ms} ms</span>
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">{t("proactive.dryRunSummaryLabel")}</div>
              <Card className="p-3 whitespace-pre-wrap">{dryRunResult.res.summary || "NO_ACTION"}</Card>
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">{t("proactive.dryRunWritesLabel")}</div>
              {!dryRunResult.res.would_write_tools || dryRunResult.res.would_write_tools.length === 0 ? (
                <div className="rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground">
                  {t("proactive.dryRunNoWrites")}
                </div>
              ) : (
                <div className="space-y-2">
                  {dryRunResult.res.would_write_tools.map((w, i) => (
                    <Card key={i} className="space-y-1.5 p-3">
                      <div className="flex items-center justify-between text-xs font-medium">
                        <span>
                          {w.title} · <span className="font-mono">{w.tool}</span>
                        </span>
                        <Badge tone="amber">pending_confirmation</Badge>
                      </div>
                      <div className="text-xs text-muted-foreground">{w.preview}</div>
                      <pre className="overflow-x-auto rounded bg-muted p-2 text-xs">{prettyJson(w.args)}</pre>
                    </Card>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* 运行日志抽屉 */}
      <Drawer
        open={Boolean(runsDrawer)}
        onOpenChange={(v) => !v && setRunsDrawer(null)}
        title={runsDrawer ? t("proactive.runsTitle", { title: runsDrawer.task.title }) : ""}
      >
        {runsDrawer && (
          <div className="space-y-3 text-sm">
            {runsDrawer.runs.length === 0 ? (
              <Empty title={t("proactive.noRuns")} />
            ) : (
              runsDrawer.runs.map((r) => (
                <Card key={r.id} className="space-y-1.5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge tone={RUN_TONE[r.status]}>{r.status}</Badge>
                      <span className="text-xs text-muted-foreground">{r.trigger_source}</span>
                    </div>
                    <span className="text-xs text-muted-foreground">{formatTime(r.started_at)}</span>
                  </div>
                  {r.summary && <div className="text-xs whitespace-pre-wrap text-foreground">{r.summary}</div>}
                  {r.error_text && <div className="text-xs text-red-600">{r.error_text}</div>}
                  <div className="flex gap-3 text-[11px] text-muted-foreground">
                    <span>
                      {r.prompt_tokens}+{r.completion_tokens} tok
                    </span>
                    <span>{r.cost_fen} fen</span>
                    <span>{r.duration_ms} ms</span>
                  </div>
                </Card>
              ))
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}
