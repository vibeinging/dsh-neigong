import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FileJson,
  FileUp,
  History,
  Maximize2,
  Minimize2,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  adminAssistant,
  type AssistantConfirmation,
  type AssistantMessage,
  type AssistantSession,
  type AssistantStatus,
} from "../lib/assistant";
import { formatTime } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { useStore } from "../lib/store";
import { notifyAdminMutated } from "../lib/use-api";
import { Badge, Button, cx, Notice, Spinner } from "./ui";
import { Tip } from "./tip";
import { MarkdownView } from "./markdown-view";

export { MarkdownView };

const PAGE_LABELS_ZH: Record<string, string> = {
  "/admin": "总览",
  "/admin/users": "员工管理",
  "/admin/departments": "部门管理",
  "/admin/roles": "角色与权限",
  "/admin/providers": "模型接入",
  "/admin/usage": "模型用量",
  "/admin/apps": "应用商城管理",
  "/admin/market": "应用商城管理",
  "/admin/review": "应用审核",
  "/admin/connections": "企业连接",
  "/admin/audit": "审计日志",
  "/admin/brand": "企业信息",
  "/admin/sso": "登录与通讯录",
  "/admin/im": "IM 渠道",
  "/admin/distribution": "客户端安装与更新",
};

const PAGE_LABELS_EN: Record<string, string> = {
  "/admin": "Overview",
  "/admin/users": "Employees",
  "/admin/departments": "Departments",
  "/admin/roles": "Roles",
  "/admin/providers": "Model Providers",
  "/admin/usage": "Usage",
  "/admin/apps": "App Market",
  "/admin/market": "App Market",
  "/admin/review": "Reviews",
  "/admin/connections": "Connections",
  "/admin/audit": "Audit Log",
  "/admin/brand": "Organization",
  "/admin/sso": "Sign-in & Directory",
  "/admin/im": "IM Channels",
  "/admin/distribution": "Distribution",
};

function pageLabel(pathname: string, lang: string) {
  const map = lang.startsWith("en") ? PAGE_LABELS_EN : PAGE_LABELS_ZH;
  return map[pathname] ?? "";
}

/** 将内部工具标识映射为面向管理员的自然中文/英文动作名，绝不在主界面暴露蛇形 RPC 名称。 */
const ACTION_LABELS_ZH: Record<string, string> = {
  "ent_hub.directory": "查看组织与部门架构",
  "ent_hub.list": "查看能力与微应用列表",
  "ent_hub.detail": "查看能力详情",
  "ent_hub.create": "新建能力草稿",
  "ent_hub.new_version": "提交能力新版本",
  "ent_hub.submit": "提交部门审核",
  "ent_hub.department_reviews": "查看部门待审队列",
  "ent_hub.review_app": "审核部门应用",
  "ent_hub.import_check": "预检导入应用文件",
  "ent_hub.import_app": "导入应用文件",
  "ent_org.overview": "查看部门成员与归属应用",
  "ent_org.create_department": "新建部门",
  "ent_org.rename_department": "重命名部门",
  "ent_org.appointments": "查看员工部门任职",
  "ent_org.set_appointments": "调整员工部门任职",
  "ent_users.list": "查询员工列表",
  "ent_users.create": "新建账号",
  "ent_users.update": "修改账号信息",
  "ent_users.set_roles": "调整账号角色",
  "ent_users.set_quota": "调整额度配置",
  "ent_invites.list": "查看入职邀请码",
  "ent_invites.create": "生成员工入职邀请码",
  "ent_invites.revoke": "作废入职邀请码",
  "ent_roles.list": "查看角色列表",
  "ent_roles.permissions": "查看权限目录",
  "ent_roles.create": "新建角色",
  "ent_roles.update": "修改角色权限",
  "ent_roles.delete": "删除角色",
  "ent_models.providers": "查看模型供应商",
  "ent_models.models": "查看已上架模型",
  "ent_models.create_models": "上架模型",
  "ent_models.set_default": "设置企业默认模型",
  "ent_models.update_model": "调整模型设置",
  "ent_models.delete_model": "删除模型",
  "ent_review.queue_assets": "查看待审核能力",
  "ent_review.queue_packages": "查看待审核应用",
  "ent_review.decide_asset": "审核能力版本",
  "ent_review.decide_package": "审核应用版本",
  "ent_review.decide_scope": "审核共享范围申请",
  "ent_hub_admin.market": "查看应用商城目录",
  "ent_hub_admin.patch": "调整能力范围与状态",
  "ent_hub_admin.delete": "删除能力",
  "ent_hub_admin.plugin_policy": "调整应用下发策略",
  "ent_hub_admin.app_availability": "下架或恢复上架应用",
  "ent_hub_admin.app_history": "查看应用上架记录",
  "ent_hub_admin.preview_audience": "预览应用可见范围",
  "ent_registry.overview": "查看应用仓库概况",
  "ent_registry.check": "检测上游源连通性",
  "ent_registry.packages": "查看企业插件库",
  "ent_registry.package": "查看插件包详情",
  "ent_registry.edit_package": "修改插件展示信息",
  "ent_registry.upstream_feed": "查看 DSH 官方与上游目录",
  "ent_registry.sync": "同步 DSH 官方 / 上游应用包",
  "ent_registry.jobs": "查看同步任务列表",
  "ent_registry.job": "查看同步任务进度",
  "ent_registry.check_updates": "检查上游应用更新",
  "ent_admin_tokens.list": "查看访问令牌",
  "ent_admin_tokens.revoke": "吊销访问令牌",
  "ent_settings.get": "查看系统设置",
  "ent_settings.put": "更新系统设置",
  "ent_settings.setup_status": "检查部署配置进度",
  "ent_audit.query": "查询审计日志",
  "ent_stats.attention": "巡检待处理事项",
  "ent_stats.query": "查询运营与用量统计",
};

const ACTION_LABELS_EN: Record<string, string> = {
  "ent_hub.directory": "Inspect organization directory",
  "ent_hub.list": "List capabilities & apps",
  "ent_hub.detail": "Inspect app or capability details",
  "ent_hub.new_version": "Submit new version",
  "ent_hub.submit": "Submit for department review",
  "ent_hub.department_reviews": "View department review queue",
  "ent_hub.review_app": "Review department app",
  "ent_hub.import_check": "Preflight app import",
  "ent_hub.import_app": "Import app file",
  "ent_org.overview": "Inspect department members",
  "ent_org.create_department": "Create department",
  "ent_org.rename_department": "Rename department",
  "ent_org.appointments": "View employee appointments",
  "ent_org.set_appointments": "Update department appointments",
  "ent_users.list": "List employees",
  "ent_users.create": "Create account",
  "ent_users.update": "Update account",
  "ent_users.set_roles": "Update account roles",
  "ent_users.set_quota": "Update quota",
  "ent_invites.list": "List invite codes",
  "ent_invites.create": "Generate invite code",
  "ent_invites.revoke": "Revoke invite code",
  "ent_roles.list": "List roles",
  "ent_roles.create": "Create role",
  "ent_roles.update": "Update role permissions",
  "ent_roles.delete": "Delete role",
  "ent_review.queue_assets": "View pending capabilities",
  "ent_review.queue_packages": "View pending apps",
  "ent_review.decide_asset": "Review capability version",
  "ent_review.decide_package": "Review app version",
  "ent_review.decide_scope": "Review sharing scope request",
  "ent_hub_admin.market": "Inspect app marketplace",
  "ent_hub_admin.patch": "Update capability scope & status",
  "ent_hub_admin.delete": "Delete capability",
  "ent_hub_admin.plugin_policy": "Update plugin delivery policy",
  "ent_hub_admin.app_availability": "Unpublish or restore app",
  "ent_hub_admin.app_history": "View app publication history",
  "ent_hub_admin.preview_audience": "Preview app audience",
  "ent_registry.overview": "Inspect package registry",
  "ent_registry.check": "Check upstream registry",
  "ent_registry.packages": "List registry packages",
  "ent_registry.package": "Inspect package details",
  "ent_registry.edit_package": "Edit package display info",
  "ent_registry.upstream_feed": "Browse DSH official & upstream catalog",
  "ent_registry.sync": "Sync DSH official / upstream packages",
  "ent_registry.jobs": "List sync jobs",
  "ent_registry.job": "Inspect sync job",
  "ent_registry.check_updates": "Check upstream updates",
  "ent_stats.attention": "Check attention items",
  "ent_stats.query": "Query usage stats",
  "ent_audit.query": "Query audit log",
};

export function humanActionTitle(toolName: string, action: string, lang: string, fallback?: string) {
  const key = action ? `${toolName}.${action}` : toolName;
  const map = lang.startsWith("en") ? ACTION_LABELS_EN : ACTION_LABELS_ZH;
  if (map[key]) return map[key];
  if (fallback) return fallback.split(/[（(]/)[0].trim();
  return action || toolName;
}

const ARG_LABELS_ZH: Record<string, string> = {
  name: "名称",
  parent_id: "上级部门",
  username: "用户名",
  display_name: "显示名",
  department: "部门",
  department_id: "所属部门",
  preset_department_id: "预设部门",
  preset_role_ids: "预设角色",
  role_ids: "角色",
  note: "备注",
  max_uses: "可用次数",
  expires_hours: "有效期（小时）",
  disabled: "停用账号",
  monthly_token_limit: "月度额度",
  unlimited: "不限额度",
  decision: "执行动作",
  reason: "原因",
  id: "目标编号",
  file: "应用文件",
  slug: "应用标识",
  owner_department_id: "归属部门",
  version: "版本",
  department_rules: "共享范围规则",
  delivery: "分发方式",
  status: "状态",
  category: "分类",
  mode: "导入模式",
  submit: "导入后直接提审",
  names: "目标应用包",
  publish: "同步后直接上架",
  source: "市场目录源",
  index_url: "自定义索引地址",
};

export function formatArgPairs(args: Record<string, unknown>, isEn: boolean): { label: string; value: string }[] {
  const pairs: { label: string; value: string }[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "action" || k === "confirm" || v === undefined || v === null || v === "") continue;
    const label = isEn ? k : (ARG_LABELS_ZH[k] ?? k);
    let value: string;
    if (typeof v === "boolean") {
      value = v ? (isEn ? "Yes" : "是") : (isEn ? "No" : "否");
    } else if (Array.isArray(v)) {
      value = v.length === 0 ? (isEn ? "None" : "无") : v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join("、");
    } else if (typeof v === "object") {
      if (k === "file") {
        const app = (v as { app?: { slug?: string; spec?: { title?: string } } }).app;
        const t = app?.spec?.title || app?.slug;
        value = t ? (app?.slug && app.slug !== t ? `${t}（${app.slug}）` : t) : JSON.stringify(v);
      } else {
        value = JSON.stringify(v);
      }
    } else if (k === "decision" && typeof v === "string") {
      const map: Record<string, [string, string]> = {
        approve: ["批准", "Approve"],
        reject: ["驳回", "Reject"],
        unpublish: ["下架", "Unpublish"],
        restore: ["恢复上架", "Restore"],
      };
      value = map[v] ? map[v][isEn ? 1 : 0] : v;
    } else if (k === "delivery" && typeof v === "string") {
      value = v === "auto" ? (isEn ? "Automatic" : "自动启用") : v === "optional" ? (isEn ? "Optional" : "员工自选") : v;
    } else if (k === "mode" && typeof v === "string") {
      value = v === "upgrade" ? (isEn ? "Upgrade existing app" : "升级为新版本") : v === "create" ? (isEn ? "Create new app" : "另存为新应用") : v;
    } else if (
      k === "parent_id" ||
      k === "preset_department_id" ||
      k === "department_id" ||
      k === "owner_department_id" ||
      k === "id"
    ) {
      value = `#${v}`;
    } else {
      value = String(v);
    }
    pairs.push({ label, value });
  }
  return pairs;
}

export function prettyJSON(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function ConfirmationCard({
  conf,
  liveResult,
  busy,
  onDecide,
}: {
  conf: AssistantConfirmation;
  liveResult?: string;
  busy: boolean;
  onDecide: (id: string, approve: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { notify } = useStore();
  const [copied, setCopied] = useState(false);
  const isEn = i18n.language.startsWith("en");
  const danger = conf.effect === "danger";
  const pending = conf.status === "pending";
  const title = humanActionTitle(conf.tool_name, conf.action, i18n.language, conf.summary);
  const argPairs = useMemo(() => formatArgPairs(conf.args ?? {}, isEn), [conf.args, isEn]);

  const statusBadge = {
    pending: <Badge tone={danger ? "red" : "amber"}>{t("assistant.statusPending")}</Badge>,
    executing: <Badge tone="brand">{t("assistant.confirming")}</Badge>,
    approved: <Badge tone="green">{t("assistant.statusApproved")}</Badge>,
    rejected: <Badge tone="slate">{t("assistant.statusRejected")}</Badge>,
    expired: <Badge tone="slate">{t("assistant.statusExpired")}</Badge>,
    failed: <Badge tone="red">{t("assistant.statusFailed")}</Badge>,
  }[conf.status];

  const inviteCode = useMemo(() => {
    if (!liveResult || conf.tool_name !== "ent_invites" || conf.action !== "create") return "";
    try {
      const parsed = JSON.parse(liveResult) as { code?: string };
      return typeof parsed.code === "string" ? parsed.code : "";
    } catch {
      return "";
    }
  }, [liveResult, conf.tool_name, conf.action]);

  return (
    <div
      data-assistant-confirmation={conf.id}
      data-status={conf.status}
      className={cx(
        "rounded-xl border bg-card p-3.5 shadow-control transition-colors",
        pending && danger
          ? "border-red-300/80 dark:border-red-500/35"
          : pending
            ? "border-amber-300/80 dark:border-amber-500/35"
            : "border-border",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {danger ? (
            <ShieldAlert size={15} className="shrink-0 text-red-600 dark:text-red-400" />
          ) : (
            <ShieldCheck size={15} className="shrink-0 text-amber-600 dark:text-amber-400" />
          )}
          <span className="truncate text-[13.5px] font-semibold text-foreground">{title}</span>
        </div>
        {statusBadge}
      </div>

      <p className="mt-2 text-[13px] leading-5 text-foreground/90">{conf.preview}</p>

      {argPairs.length > 0 && (
        <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-muted/45 px-3 py-2 text-xs">
          {argPairs.map((pair) => (
            <Fragment key={pair.label}>
              <dt className="text-muted-foreground">{pair.label}</dt>
              <dd className="min-w-0 break-words font-medium text-foreground">{pair.value}</dd>
            </Fragment>
          ))}
        </dl>
      )}

      {pending && (
        <div className="mt-3 flex items-center gap-2">
          <Button
            size="sm"
            variant={danger ? "danger" : "primary"}
            className="flex-1"
            disabled={busy}
            onClick={() => onDecide(conf.id, true)}
          >
            {busy ? <Spinner size={13} /> : <CheckCircle2 size={14} />}
            {t("assistant.confirmApprove")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => onDecide(conf.id, false)}
          >
            {t("assistant.confirmReject")}
          </Button>
        </div>
      )}

      {inviteCode && (
        <div className="mt-3 rounded-lg border border-emerald-300/60 bg-emerald-50/40 p-2.5 dark:border-emerald-500/30 dark:bg-emerald-500/10">
          <div className="text-[11px] text-muted-foreground">{t("assistant.oneTimeResult")}</div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <code className="font-mono text-sm font-semibold text-foreground select-all">{inviteCode}</code>
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                if (!(await copyText(inviteCode))) return notify(t("common.copyFailed"));
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? t("assistant.copied") : t("common.copy")}
            </Button>
          </div>
        </div>
      )}

      {!pending && !inviteCode && conf.result_text && (
        <p
          className={cx(
            "mt-2.5 text-xs leading-5",
            conf.status === "failed" ? "text-red-600 dark:text-red-400" : "text-muted-foreground",
          )}
        >
          {conf.result_text}
        </p>
      )}
    </div>
  );
}

const WIDTH_STORAGE_KEY = "dsh-neigong:admin-assistant-width";
const TABS_STORAGE_KEY = "dsh-neigong:admin-assistant-tabs";
const DEFAULT_PANEL_WIDTH = 440;
const MIN_PANEL_WIDTH = 360;
const FULLSCREEN_SNAP_EDGE = 120;

interface StreamToolStep {
  id: string;
  name: string;
  action: string;
  status: "running" | "done" | "error";
  content?: string;
}

interface AttachedAppFile {
  name: string;
  title: string;
  slug: string;
  raw: Record<string, unknown>;
}

interface AssistantTabState {
  key: string;
  sessionId: number | null;
  session: AssistantSession | null;
  title: string;
  model: string;
  draft: string;
  attachedFile: AttachedAppFile | null;
  messages: AssistantMessage[];
  confirmations: AssistantConfirmation[];
  liveResults: Record<string, string>;
  streamText: string;
  streamTools: StreamToolStep[];
  streamConfirmations: AssistantConfirmation[];
  sending: boolean;
  decidingId: string | null;
  error: string;
  loaded: boolean;
}

let tabCounter = 1;
function makeBlankTab(defaultModel = ""): AssistantTabState {
  return {
    key: `tab-${tabCounter++}`,
    sessionId: null,
    session: null,
    title: "",
    model: defaultModel,
    draft: "",
    attachedFile: null,
    messages: [],
    confirmations: [],
    liveResults: {},
    streamText: "",
    streamTools: [],
    streamConfirmations: [],
    sending: false,
    decidingId: null,
    error: "",
    loaded: true,
  };
}

function readSavedTabIds(): { ids: number[]; activeId: number | null } {
  if (typeof window === "undefined") return { ids: [], activeId: null };
  try {
    const raw = localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) return { ids: [], activeId: null };
    const parsed = JSON.parse(raw) as { ids?: unknown; activeId?: unknown };
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((x): x is number => typeof x === "number" && Number.isFinite(x))
      : [];
    const activeId = typeof parsed.activeId === "number" ? parsed.activeId : null;
    return { ids, activeId };
  } catch {
    return { ids: [], activeId: null };
  }
}

function saveTabIds(tabs: AssistantTabState[], activeKey: string) {
  if (typeof window === "undefined") return;
  try {
    const ids = tabs.map((tb) => tb.sessionId).filter((id): id is number => id !== null);
    const active = tabs.find((tb) => tb.key === activeKey);
    localStorage.setItem(
      TABS_STORAGE_KEY,
      JSON.stringify({ ids, activeId: active?.sessionId ?? null }),
    );
  } catch {
    // ignore
  }
}

function readSavedPanelWidth(): number {
  if (typeof window === "undefined") return DEFAULT_PANEL_WIDTH;
  try {
    const raw = Number(localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_PANEL_WIDTH) {
      return Math.round(raw);
    }
  } catch {
    // ignore storage access issues
  }
  return DEFAULT_PANEL_WIDTH;
}

export const OPEN_ASSISTANT_EVENT = "dsh-neigong:open-assistant";

export function openAdminAssistant(prompt?: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_ASSISTANT_EVENT, { detail: { prompt: prompt ?? "" } }));
}

export function AdminAssistantPanel({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { pathname } = useLocation();
  const { notify } = useStore();

  const [view, setView] = useState<"chat" | "history">("chat");
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [statusErr, setStatusErr] = useState("");
  const [sessions, setSessions] = useState<AssistantSession[]>([]);
  const [tabs, setTabs] = useState<AssistantTabState[]>(() => [makeBlankTab("")]);
  const [activeTabKey, setActiveTabKey] = useState<string>(() => "");
  const [panelWidth, setPanelWidth] = useState<number>(readSavedPanelWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [snapFullscreen, setSnapFullscreen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  const preDragWidthRef = useRef<number>(panelWidth);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const restoredTabsRef = useRef(false);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const abortMapRef = useRef<Map<string, AbortController>>(new Map());
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOverFile, setDragOverFile] = useState(false);

  const effectiveActiveKey = tabs.some((tb) => tb.key === activeTabKey) ? activeTabKey : tabs[0].key;
  const activeTab = tabs.find((tb) => tb.key === effectiveActiveKey) ?? tabs[0];

  const updateTab = useCallback((key: string, patch: (prev: AssistantTabState) => AssistantTabState) => {
    setTabs((prev) => prev.map((tb) => (tb.key === key ? patch(tb) : tb)));
  }, []);

  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((tb) => tb.key === activeTabKey)) {
      setActiveTabKey(tabs[0].key);
    }
  }, [tabs, activeTabKey]);

  useEffect(() => {
    if (restoredTabsRef.current) {
      saveTabIds(tabs, effectiveActiveKey);
    }
  }, [tabs, effectiveActiveKey]);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!open || !fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, fullscreen]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      for (const ctrl of abortMapRef.current.values()) ctrl.abort();
      abortMapRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const onOpenAssistant = (e: Event) => {
      const prompt = (e as CustomEvent<{ prompt?: string }>).detail?.prompt?.trim() ?? "";
      if (!prompt) return;
      setView("chat");
      const cur = tabsRef.current;
      const blank = cur.find(
        (tb) => tb.sessionId === null && tb.messages.length === 0 && !tb.sending && !tb.draft.trim() && !tb.attachedFile,
      );
      if (blank) {
        setTabs((prev) => prev.map((tb) => (tb.key === blank.key ? { ...tb, draft: prompt, error: "" } : tb)));
        setActiveTabKey(blank.key);
      } else {
        const next: AssistantTabState = {
          ...makeBlankTab(status?.default_model || ""),
          draft: prompt,
        };
        setTabs((prev) => [...prev, next]);
        setActiveTabKey(next.key);
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener(OPEN_ASSISTANT_EVENT, onOpenAssistant);
    return () => window.removeEventListener(OPEN_ASSISTANT_EVENT, onOpenAssistant);
  }, [status?.default_model]);

  const startResizeDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      dragCleanupRef.current?.();

      const startWidth = Math.min(panelWidth, Math.max(MIN_PANEL_WIDTH, window.innerWidth - 24));
      preDragWidthRef.current = startWidth;
      let latestWidth = startWidth;
      let latestSnap = false;

      setDragging(true);
      setDragWidth(startWidth);
      setSnapFullscreen(false);

      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const handleMove = (ev: PointerEvent) => {
        const vw = window.innerWidth;
        const raw = Math.round(vw - ev.clientX);
        const clamped = Math.max(MIN_PANEL_WIDTH, Math.min(vw, raw));
        const shouldSnap = ev.clientX <= FULLSCREEN_SNAP_EDGE || clamped >= vw * 0.88;
        latestWidth = clamped;
        latestSnap = shouldSnap;
        setDragWidth(clamped);
        setSnapFullscreen(shouldSnap);
      };

      const finish = () => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        dragCleanupRef.current = null;

        setDragging(false);
        setDragWidth(null);
        setSnapFullscreen(false);

        if (latestSnap) {
          setFullscreen(true);
        } else {
          setPanelWidth(latestWidth);
          try {
            localStorage.setItem(WIDTH_STORAGE_KEY, String(latestWidth));
          } catch {
            // ignore
          }
        }
      };

      dragCleanupRef.current = () => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
      };

      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [panelWidth],
  );

  const resetPanelWidth = useCallback(() => {
    setFullscreen(false);
    setPanelWidth(DEFAULT_PANEL_WIDTH);
    try {
      localStorage.setItem(WIDTH_STORAGE_KEY, String(DEFAULT_PANEL_WIDTH));
    } catch {
      // ignore
    }
  }, []);

  const hydrateTabSession = useCallback(
    async (tabKey: string, sessionId: number) => {
      try {
        const detail = await adminAssistant.getSession(sessionId);
        updateTab(tabKey, (tb) => ({
          ...tb,
          sessionId: detail.session.id,
          session: detail.session,
          title: detail.session.title || tb.title,
          model: detail.session.model || tb.model,
          messages: detail.messages ?? [],
          confirmations: detail.confirmations ?? [],
          error: "",
          loaded: true,
        }));
      } catch (err) {
        updateTab(tabKey, (tb) => ({
          ...tb,
          error: err instanceof Error ? err.message : String(err),
          loaded: true,
        }));
      }
    },
    [updateTab],
  );

  const loadMeta = useCallback(async () => {
    try {
      const [st, list] = await Promise.all([adminAssistant.status(), adminAssistant.listSessions()]);
      setStatus(st);
      setStatusErr("");
      const allSessions = list.sessions ?? [];
      setSessions(allSessions);

      if (!restoredTabsRef.current) {
        restoredTabsRef.current = true;
        const saved = readSavedTabIds();
        const byId = new Map(allSessions.map((s) => [s.id, s]));
        const matched = saved.ids.map((id) => byId.get(id)).filter((s): s is AssistantSession => Boolean(s));
        if (matched.length > 0) {
          const restored: AssistantTabState[] = matched.map((s) => ({
            key: `tab-${tabCounter++}`,
            sessionId: s.id,
            session: s,
            title: s.title,
            model: s.model || st.default_model,
            draft: "",
            attachedFile: null,
            messages: [],
            confirmations: [],
            liveResults: {},
            streamText: "",
            streamTools: [],
            streamConfirmations: [],
            sending: false,
            decidingId: null,
            error: "",
            loaded: false,
          }));
          const activeTarget = restored.find((tb) => tb.sessionId === saved.activeId) ?? restored[0];
          setTabs(restored);
          setActiveTabKey(activeTarget.key);
          void hydrateTabSession(activeTarget.key, activeTarget.sessionId!);
          return;
        }
      }

      setTabs((prev) =>
        prev.map((tb) => (tb.model ? tb : { ...tb, model: st.default_model })),
      );
    } catch (err) {
      setStatusErr(err instanceof Error ? err.message : String(err));
    }
  }, [hydrateTabSession]);

  useEffect(() => {
    if (open) void loadMeta();
  }, [open, loadMeta]);

  useEffect(() => {
    if (!open || view !== "chat") return;
    bottomRef.current?.scrollIntoView({
      behavior: activeTab.sending ? "auto" : "smooth",
      block: "end",
    });
  }, [
    open,
    view,
    activeTab.key,
    activeTab.messages.length,
    activeTab.confirmations.length,
    activeTab.sending,
    activeTab.streamText,
    activeTab.streamTools.length,
    activeTab.streamConfirmations.length,
  ]);

  const refreshSessions = useCallback(async () => {
    try {
      const res = await adminAssistant.listSessions();
      setSessions(res.sessions ?? []);
    } catch {
      // ignore transient refresh failure
    }
  }, []);

  const addNewTab = useCallback(() => {
    const next = makeBlankTab(status?.default_model || "");
    setTabs((prev) => [...prev, next]);
    setActiveTabKey(next.key);
    setView("chat");
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [status?.default_model]);

  const selectTab = useCallback(
    (tabKey: string) => {
      setActiveTabKey(tabKey);
      setView("chat");
      const target = tabsRef.current.find((tb) => tb.key === tabKey);
      if (target && target.sessionId !== null && !target.loaded) {
        void hydrateTabSession(target.key, target.sessionId);
      }
    },
    [hydrateTabSession],
  );

  const closeTab = useCallback(
    (tabKey: string) => {
      abortMapRef.current.get(tabKey)?.abort();
      abortMapRef.current.delete(tabKey);
      const cur = tabsRef.current;
      const idx = cur.findIndex((tb) => tb.key === tabKey);
      if (idx < 0) return;
      if (cur.length === 1) {
        const fresh = makeBlankTab(status?.default_model || "");
        setTabs([fresh]);
        setActiveTabKey(fresh.key);
        setView("chat");
        return;
      }
      const nextTabs = cur.filter((tb) => tb.key !== tabKey);
      setTabs(nextTabs);
      if (effectiveActiveKey === tabKey) {
        const fallback = nextTabs[Math.max(0, idx - 1)] ?? nextTabs[0];
        setActiveTabKey(fallback.key);
        if (fallback.sessionId !== null && !fallback.loaded) {
          void hydrateTabSession(fallback.key, fallback.sessionId);
        }
      }
    },
    [effectiveActiveKey, hydrateTabSession, status?.default_model],
  );

  const openSessionInTab = useCallback(
    (sess: AssistantSession) => {
      const existing = tabsRef.current.find((tb) => tb.sessionId === sess.id);
      if (existing) {
        setActiveTabKey(existing.key);
        setView("chat");
        void hydrateTabSession(existing.key, sess.id);
        return;
      }
      const curActive = tabsRef.current.find((tb) => tb.key === effectiveActiveKey);
      if (
        curActive &&
        curActive.sessionId === null &&
        curActive.messages.length === 0 &&
        !curActive.draft.trim() &&
        !curActive.attachedFile &&
        !curActive.sending
      ) {
        updateTab(curActive.key, (tb) => ({
          ...tb,
          sessionId: sess.id,
          session: sess,
          title: sess.title,
          model: sess.model || tb.model,
          loaded: false,
          error: "",
        }));
        setView("chat");
        void hydrateTabSession(curActive.key, sess.id);
        return;
      }
      const next: AssistantTabState = {
        ...makeBlankTab(sess.model || status?.default_model || ""),
        sessionId: sess.id,
        session: sess,
        title: sess.title,
        loaded: false,
      };
      setTabs((prev) => [...prev, next]);
      setActiveTabKey(next.key);
      setView("chat");
      void hydrateTabSession(next.key, sess.id);
    },
    [effectiveActiveKey, hydrateTabSession, status?.default_model, updateTab],
  );

  async function removeSession(id: number) {
    try {
      await adminAssistant.deleteSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      const openTab = tabsRef.current.find((tb) => tb.sessionId === id);
      if (openTab) closeTab(openTab.key);
      notify(t("assistant.deletedSession"));
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }

  function stopStreaming(tabKey: string) {
    const ctrl = abortMapRef.current.get(tabKey);
    if (ctrl) {
      ctrl.abort();
      abortMapRef.current.delete(tabKey);
    }
    const tab = tabsRef.current.find((tb) => tb.key === tabKey);
    updateTab(tabKey, (tb) => ({
      ...tb,
      sending: false,
      streamText: "",
      streamTools: [],
      streamConfirmations: [],
    }));
    if (tab?.sessionId != null) {
      setTimeout(() => void hydrateTabSession(tabKey, tab.sessionId!), 150);
    }
  }

  const attachAppFile = useCallback(
    async (f: File) => {
      try {
        const parsed = JSON.parse(await f.text()) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          notify(t("assistant.invalidAppFile"));
          return;
        }
        const fmt = parsed.format;
        const ver = parsed.version;
        const app = parsed.app as { slug?: unknown; spec?: { title?: unknown } } | undefined;
        if (
          (fmt !== "dsh-ent-app" && fmt !== "dsh-ee-app") ||
          ver !== 1 ||
          !app ||
          typeof app !== "object" ||
          !app.spec ||
          typeof app.spec !== "object"
        ) {
          notify(t("assistant.invalidAppFile"));
          return;
        }
        const slug = typeof app.slug === "string" ? app.slug.trim() : "";
        const rawTitle = typeof app.spec.title === "string" ? app.spec.title.trim() : "";
        const title = rawTitle || slug || f.name;
        const key = effectiveActiveKey;
        updateTab(key, (tb) => ({
          ...tb,
          attachedFile: { name: f.name, title, slug, raw: parsed },
          error: "",
        }));
        requestAnimationFrame(() => inputRef.current?.focus());
      } catch {
        notify(t("assistant.invalidAppFile"));
      }
    },
    [effectiveActiveKey, notify, t, updateTab],
  );

  async function send(textOverride?: string) {
    const tab = activeTab;
    const attached = textOverride ? null : tab.attachedFile;
    const typed = (textOverride ?? tab.draft).trim();
    const content = typed || (attached ? t("assistant.importPromptDefault") : "");
    if (!content || tab.sending) return;
    const targetKey = tab.key;
    const chosenModel = tab.model || status?.default_model || "";

    abortMapRef.current.get(targetKey)?.abort();
    const controller = new AbortController();
    abortMapRef.current.set(targetKey, controller);

    updateTab(targetKey, (tb) => ({
      ...tb,
      sending: true,
      error: "",
      streamText: "",
      streamTools: [],
      streamConfirmations: [],
      draft: textOverride ? tb.draft : "",
      attachedFile: textOverride ? tb.attachedFile : null,
      title: tb.title || content.replace(/\s+/g, " ").slice(0, 28),
    }));

    let currentSessionId = tab.sessionId;
    let finished = false;
    try {
      if (currentSessionId === null) {
        const created = await adminAssistant.createSession({
          model: chosenModel,
          page_path: pathname,
        });
        currentSessionId = created.session.id;
        updateTab(targetKey, (tb) => ({
          ...tb,
          sessionId: created.session.id,
          session: created.session,
        }));
      }
      const optimisticId = -Date.now();
      const optimisticContent = attached
        ? `${content}\n\n[已附带应用文件：${attached.name}]`
        : content;
      updateTab(targetKey, (tb) => ({
        ...tb,
        messages: [
          ...tb.messages,
          {
            id: optimisticId,
            session_id: currentSessionId!,
            role: "user",
            content: optimisticContent,
            created_at: new Date().toISOString(),
          },
        ],
      }));

      await adminAssistant.sendMessageStream(
        currentSessionId,
        {
          content,
          model: chosenModel || undefined,
          page_path: pathname,
          ...(attached ? { app_file: attached.raw, app_file_name: attached.name } : {}),
        },
        {
          onSession: (sess) => {
            updateTab(targetKey, (tb) => ({
              ...tb,
              sessionId: sess.id,
              session: sess,
              title: sess.title || tb.title,
              model: sess.model || tb.model,
            }));
          },
          onDelta: (chunk) => {
            updateTab(targetKey, (tb) => ({
              ...tb,
              streamText: tb.streamText + chunk,
            }));
          },
          onResetDraft: () => {
            updateTab(targetKey, (tb) => ({ ...tb, streamText: "" }));
          },
          onToolStart: (ev) => {
            updateTab(targetKey, (tb) => ({
              ...tb,
              streamTools: [...tb.streamTools, { id: ev.id, name: ev.name, action: ev.action, status: "running" }],
            }));
          },
          onToolDone: (ev) => {
            updateTab(targetKey, (tb) => ({
              ...tb,
              streamTools: tb.streamTools.map((st) =>
                st.id === ev.id
                  ? { ...st, status: ev.is_error ? "error" : "done", content: ev.content }
                  : st,
              ),
            }));
          },
          onConfirmation: (conf, toolCallId) => {
            updateTab(targetKey, (tb) => ({
              ...tb,
              streamTools: toolCallId ? tb.streamTools.filter((st) => st.id !== toolCallId) : tb.streamTools,
              streamConfirmations: tb.streamConfirmations.some((c) => c.id === conf.id)
                ? tb.streamConfirmations
                : [...tb.streamConfirmations, conf],
            }));
          },
          onDone: (res) => {
            finished = true;
            updateTab(targetKey, (tb) => ({
              ...tb,
              sessionId: res.session.id,
              session: res.session,
              title: res.session.title || tb.title,
              model: res.session.model || tb.model,
              messages: res.messages ?? [],
              confirmations: res.confirmations ?? [],
              streamText: "",
              streamTools: [],
              streamConfirmations: [],
              sending: false,
              error: "",
              loaded: true,
            }));
            void refreshSessions();
          },
          onError: (msg) => {
            finished = true;
            updateTab(targetKey, (tb) => ({
              ...tb,
              sending: false,
              streamText: "",
              streamTools: [],
              streamConfirmations: [],
              error: msg,
            }));
          },
        },
        controller.signal,
      );
      if (!finished && !controller.signal.aborted && currentSessionId !== null) {
        updateTab(targetKey, (tb) => ({
          ...tb,
          sending: false,
          streamText: "",
          streamTools: [],
          streamConfirmations: [],
        }));
        void hydrateTabSession(targetKey, currentSessionId);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      updateTab(targetKey, (tb) => ({
        ...tb,
        sending: false,
        streamText: "",
        streamTools: [],
        streamConfirmations: [],
        error: msg,
      }));
      if (currentSessionId !== null) void hydrateTabSession(targetKey, currentSessionId);
    } finally {
      if (abortMapRef.current.get(targetKey) === controller) {
        abortMapRef.current.delete(targetKey);
      }
    }
  }

  async function decide(tabKey: string, confId: string, approve: boolean) {
    const tab = tabsRef.current.find((tb) => tb.key === tabKey);
    updateTab(tabKey, (tb) => ({ ...tb, decidingId: confId, error: "" }));
    try {
      const res = await adminAssistant.decideConfirmation(confId, approve);
      updateTab(tabKey, (tb) => ({
        ...tb,
        sessionId: res.session.id,
        session: res.session,
        title: res.session.title || tb.title,
        messages: res.messages ?? [],
        confirmations: res.confirmations ?? [],
        liveResults: res.live_result ? { ...tb.liveResults, [confId]: res.live_result } : tb.liveResults,
        decidingId: null,
      }));
      void refreshSessions();
      if (approve) {
        notifyAdminMutated();
        notify(t("assistant.statusApproved"));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateTab(tabKey, (tb) => ({ ...tb, decidingId: null, error: msg }));
      if (tab?.sessionId != null) void hydrateTabSession(tabKey, tab.sessionId);
    }
  }

  const toolResultByCallId = useMemo(() => {
    const map = new Map<string, AssistantMessage>();
    for (const m of activeTab.messages) {
      if (m.role === "tool" && m.tool_call_id) map.set(m.tool_call_id, m);
    }
    return map;
  }, [activeTab.messages]);

  const confByCallId = useMemo(() => {
    const map = new Map<string, AssistantConfirmation>();
    for (const c of activeTab.confirmations) {
      if (c.tool_call_id) map.set(c.tool_call_id, c);
    }
    return map;
  }, [activeTab.confirmations]);

  const orphanConfirmations = useMemo(() => {
    const linked = new Set<string>();
    for (const m of activeTab.messages) {
      for (const tc of m.tool_calls ?? []) linked.add(tc.id);
    }
    return activeTab.confirmations.filter((c) => !c.tool_call_id || !linked.has(c.tool_call_id));
  }, [activeTab.messages, activeTab.confirmations]);

  // 根据当前所在后台页面推荐最贴切的快捷指令
  const quickPromptKeys = useMemo(() => {
    if (pathname.startsWith("/admin/departments")) {
      return ["orgSummary", "createDept", "usersSummary", "attention"] as const;
    }
    if (pathname.startsWith("/admin/users")) {
      return ["usersSummary", "createInvite", "orgSummary", "rolesSummary"] as const;
    }
    if (pathname.startsWith("/admin/roles")) {
      return ["rolesSummary", "usersSummary", "attention", "orgSummary"] as const;
    }
    if (pathname.startsWith("/admin/apps") || pathname.startsWith("/admin/market")) {
      return ["appsMarket", "dshOfficial", "reviewQueue", "attention"] as const;
    }
    if (pathname.startsWith("/admin/review")) {
      return ["reviewQueue", "appsMarket", "attention", "orgSummary"] as const;
    }
    return ["attention", "orgSummary", "createInvite", "rolesSummary"] as const;
  }, [pathname]);

  if (!open) return null;

  const hasModels = (status?.available_models?.length ?? 0) > 0;
  const canChat = Boolean(status?.enabled && hasModels);
  const currentPageName = pageLabel(pathname, i18n.language);
  const clampedSavedWidth = Math.min(panelWidth, Math.max(MIN_PANEL_WIDTH, viewportWidth - 24));
  const activeWidth = dragWidth ?? clampedSavedWidth;
  const isOverlay = fullscreen || dragging || activeWidth > Math.min(680, Math.max(460, viewportWidth - 480));
  const isWide = fullscreen || activeWidth >= 680;
  const selectedModel = activeTab.model || status?.default_model || "";

  return (
    <>
      {!fullscreen && (
        <div
          className={cx(
            "fixed inset-0 z-40 bg-black/30 backdrop-blur-[1px] transition-opacity",
            !isOverlay && "xl:hidden",
            dragging && "pointer-events-none",
          )}
          onClick={() => onOpenChange(false)}
          aria-hidden
        />
      )}
      <aside
        aria-label={t("assistant.title")}
        data-admin-assistant-panel
        data-fullscreen={fullscreen ? "true" : "false"}
        style={fullscreen ? undefined : { width: `${activeWidth}px`, maxWidth: "100vw" }}
        className={cx(
          "flex h-screen shrink-0 flex-col bg-card",
          fullscreen
            ? "fixed inset-0 z-50 w-screen max-w-none"
            : cx(
                "fixed inset-y-0 right-0 z-50 border-l border-border shadow-2xl",
                !isOverlay && "xl:sticky xl:top-0 xl:z-20 xl:shadow-none",
              ),
        )}
      >
        {/* 左侧边缘拖拽调宽手柄（拖至最左松开自动进入全屏，双击恢复默认宽度） */}
        {!fullscreen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("assistant.resizeHandle")}
            title={t("assistant.resizeHint")}
            data-assistant-resize-handle
            onPointerDown={startResizeDrag}
            onDoubleClick={resetPanelWidth}
            className="group absolute inset-y-0 -left-1.5 z-30 flex w-3 cursor-col-resize touch-none select-none items-center justify-center"
          >
            <span
              className={cx(
                "pointer-events-none h-full w-[2px] transition-colors",
                dragging
                  ? "bg-brand-500/80"
                  : "bg-transparent group-hover:bg-brand-500/50",
              )}
            />
            <span
              className={cx(
                "pointer-events-none absolute w-1 rounded-full transition-all",
                dragging
                  ? "h-16 bg-brand-500 shadow-sm"
                  : "h-10 bg-foreground/20 opacity-60 group-hover:h-14 group-hover:bg-brand-500 group-hover:opacity-100",
              )}
            />
            {dragging && snapFullscreen && (
              <div className="pointer-events-none absolute left-4 top-1/2 flex -translate-y-1/2 items-center gap-1.5 rounded-full border border-brand-500/30 bg-card/95 px-3 py-1.5 text-xs font-medium whitespace-nowrap text-brand-700 shadow-lg backdrop-blur dark:text-brand-300">
                <Maximize2 size={13} />
                <span>{t("assistant.releaseFullscreen")}</span>
              </div>
            )}
          </div>
        )}

        {/* 浏览器式多页签顶栏：页签条 + 新建页签(+) + 全屏/关闭窗口控制 */}
        <div className="flex h-[40px] shrink-0 items-end border-b border-border bg-muted/50 dark:bg-muted/30">
          <div
            role="tablist"
            aria-label={t("assistant.tabsLabel")}
            className="flex min-w-0 flex-1 items-end gap-1 overflow-x-auto px-2 pt-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map((tb) => {
              const isActive = tb.key === effectiveActiveKey && view === "chat";
              const hasPending = tb.confirmations.some((c) => c.status === "pending");
              const label = tb.title || t("assistant.untitledSession");
              return (
                <div
                  key={tb.key}
                  role="tab"
                  aria-selected={isActive}
                  data-assistant-tab
                  data-active={isActive ? "true" : "false"}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeTab(tb.key);
                    }
                  }}
                  className={cx(
                    "group relative flex h-[33px] max-w-[172px] min-w-[92px] shrink-0 items-center gap-1.5 rounded-t-lg border px-2.5 text-xs transition-colors select-none",
                    isActive
                      ? "-mb-px border-border border-b-card bg-card font-medium text-foreground shadow-[0_1px_0_0_var(--card)]"
                      : "border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => selectTab(tb.key)}
                    title={label}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
                  >
                    {tb.sending ? (
                      <Spinner size={11} />
                    ) : hasPending ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden />
                    ) : (
                      <Sparkles
                        size={11}
                        className={cx(
                          "shrink-0",
                          isActive ? "text-brand-600 dark:text-brand-400" : "text-muted-foreground/70",
                        )}
                        aria-hidden
                      />
                    )}
                    <span className="truncate">{label}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("assistant.closeTab")}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tb.key);
                    }}
                    className={cx(
                      "shrink-0 rounded p-0.5 text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground",
                      isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-80 hover:!opacity-100",
                    )}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
            <Tip label={t("assistant.newTab")} side="bottom">
              <button
                type="button"
                aria-label={t("assistant.newTab")}
                data-assistant-new-tab
                onClick={addNewTab}
                className="mb-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
              >
                <Plus size={14} />
              </button>
            </Tip>
          </div>
          <div className="flex h-full shrink-0 items-center gap-0.5 border-l border-border/60 px-1.5">
            <Tip label={fullscreen ? t("assistant.exitFullscreen") : t("assistant.fullscreen")} side="bottom">
              <button
                type="button"
                aria-label={fullscreen ? t("assistant.exitFullscreen") : t("assistant.fullscreen")}
                aria-pressed={fullscreen}
                onClick={() => setFullscreen((v) => !v)}
                className={cx(
                  "rounded-md p-1.5 transition-colors",
                  fullscreen
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                )}
              >
                {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            </Tip>
            <Tip label={t("common.close")} side="bottom">
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => {
                  setFullscreen(false);
                  onOpenChange(false);
                }}
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground"
              >
                <X size={15} />
              </button>
            </Tip>
          </div>
        </div>

        {/* 轻量工具副栏：模型选择 + 历史会话（无多余设置入口） */}
        <div
          className={cx(
            "flex h-[38px] shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card",
            fullscreen ? "px-5 sm:px-6" : "px-3.5",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            {hasModels ? (
              <select
                aria-label={t("assistant.modelLabel")}
                className={cx(
                  "h-7 min-w-0 truncate rounded-md border border-transparent bg-muted/55 px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus:border-border",
                  isWide ? "max-w-[260px]" : "max-w-[210px]",
                )}
                value={selectedModel}
                onChange={(e) => {
                  const nextModel = e.target.value;
                  updateTab(activeTab.key, (tb) => ({ ...tb, model: nextModel }));
                }}
              >
                {status!.available_models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.display_name || m.id}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs font-medium text-muted-foreground">{t("assistant.title")}</span>
            )}
          </div>
          <button
            type="button"
            aria-label={t("assistant.history")}
            aria-pressed={view === "history"}
            onClick={() => {
              setView((v) => (v === "history" ? "chat" : "history"));
              void refreshSessions();
            }}
            className={cx(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors",
              view === "history"
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
            )}
          >
            <History size={13} />
            <span>{t("assistant.history")}</span>
          </button>
        </div>

        {/* 历史会话视图（点击任意会话在浏览器页签中打开或跳转） */}
        {view === "history" && (
          <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-5">
            <div className={cx(isWide && "mx-auto w-full max-w-[720px]")}>
              <div className="mb-2 flex items-center justify-between px-1.5">
                <span className="text-xs font-medium text-muted-foreground">{t("assistant.history")}</span>
                <Button size="sm" variant="ghost" onClick={addNewTab}>
                  <Plus size={14} />
                  {t("assistant.newTab")}
                </Button>
              </div>
              {sessions.length === 0 ? (
                <p className="px-2 py-12 text-center text-sm text-muted-foreground">{t("assistant.noSessions")}</p>
              ) : (
                <ul className="space-y-1">
                  {sessions.map((s) => {
                    const isOpenInTab = tabs.some((tb) => tb.sessionId === s.id);
                    return (
                      <li
                        key={s.id}
                        className={cx(
                          "group flex items-center gap-2 rounded-xl px-3 py-2.5 text-sm transition-colors",
                          activeTab.sessionId === s.id ? "bg-muted text-foreground" : "hover:bg-muted/60",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => openSessionInTab(s)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13.5px] font-medium text-foreground">
                              {s.title || t("assistant.untitledSession")}
                            </span>
                            {isOpenInTab && (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" aria-hidden />
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                            <span>{t("assistant.sessionMeta", { count: s.message_count })}</span>
                            <span>{formatTime(s.updated_at)}</span>
                            {s.pending_count > 0 && (
                              <Badge tone="amber">{t("assistant.pendingCount", { count: s.pending_count })}</Badge>
                            )}
                          </div>
                        </button>
                        <button
                          type="button"
                          aria-label={t("assistant.deleteSession")}
                          onClick={() => void removeSession(s.id)}
                          className="rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Trash2 size={14} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* 主对话区 */}
        {view === "chat" && (
          <>
            <div className={cx("min-h-0 flex-1 overflow-y-auto py-5", fullscreen ? "px-5 sm:px-8" : "px-4")}>
              <div className={cx("space-y-4", isWide && "mx-auto w-full max-w-[780px]")}>
                {statusErr && <Notice tone="danger">{statusErr}</Notice>}
                {status && !status.enabled && <Notice tone="warn">{t("assistant.disabledNotice")}</Notice>}
                {status && status.enabled && !hasModels && (
                  <div className="rounded-xl border border-border bg-muted/35 p-4 text-sm">
                    <div className="font-semibold text-foreground">{t("assistant.noModelTitle")}</div>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{t("assistant.noModelDesc")}</p>
                    <Link
                      to="/admin/providers"
                      onClick={() => {
                        setFullscreen(false);
                        onOpenChange(false);
                      }}
                      className="mt-3 inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
                    >
                      {t("assistant.goProviders")}
                    </Link>
                  </div>
                )}

                {/* 极简欢迎空态 + 页面感知快捷建议 */}
                {canChat && activeTab.messages.length === 0 && !activeTab.sending && activeTab.loaded && (
                  <div className={cx("flex flex-col justify-center space-y-5", fullscreen ? "pt-16" : "pt-6")}>
                    <div className="space-y-1.5 px-1">
                      <div
                        className={cx(
                          "font-semibold tracking-[-0.015em] text-foreground",
                          fullscreen ? "text-xl" : "text-[15px]",
                        )}
                      >
                        {t("assistant.emptyTitle")}
                      </div>
                      <p className={cx("leading-5 text-muted-foreground", fullscreen ? "text-sm" : "text-xs")}>
                        {t("assistant.emptyDesc")}
                      </p>
                    </div>
                    <div className={cx(isWide ? "grid grid-cols-2 gap-2.5" : "space-y-1.5")}>
                      {quickPromptKeys.map((k) => {
                        const prompt = t(`assistant.quickPrompts.${k}`);
                        return (
                          <button
                            key={k}
                            type="button"
                            onClick={() => void send(prompt)}
                            className="group flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-background/60 px-3.5 py-2.5 text-left text-[13px] leading-5 text-foreground transition-colors hover:bg-muted/70"
                          >
                            <span className="min-w-0 flex-1">{prompt}</span>
                            <ChevronRight
                              size={14}
                              className="shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {!activeTab.loaded && (
                  <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
                    <Spinner size={15} />
                  </div>
                )}

                {/* 消息流 */}
                {activeTab.messages.map((m) => {
                  if (m.role === "tool") return null;
                  if (m.role === "user") {
                    return (
                      <div key={m.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2 text-[13.5px] leading-6 whitespace-pre-wrap break-words text-primary-foreground">
                          {m.content}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={m.id} className="space-y-2.5">
                      {m.tool_calls?.map((tc) => {
                        const conf = confByCallId.get(tc.id);
                        if (conf) {
                          return (
                            <ConfirmationCard
                              key={conf.id}
                              conf={conf}
                              liveResult={activeTab.liveResults[conf.id]}
                              busy={activeTab.decidingId === conf.id}
                              onDecide={(cid, approve) => void decide(activeTab.key, cid, approve)}
                            />
                          );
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
                            <summary className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-muted/60 px-2.5 py-1 select-none transition-colors hover:bg-muted hover:text-foreground">
                              <CheckCircle2
                                size={12}
                                className={
                                  resMsg?.is_error
                                    ? "shrink-0 text-red-500"
                                    : "shrink-0 text-emerald-600 dark:text-emerald-400"
                                }
                              />
                              <span>{label}</span>
                              <ChevronRight
                                size={12}
                                className="shrink-0 opacity-60 transition-transform group-open:rotate-90"
                              />
                            </summary>
                            {resMsg && (
                              <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-muted-foreground">
                                {prettyJSON(resMsg.content)}
                              </pre>
                            )}
                          </details>
                        );
                      })}

                      {m.content && (
                        <div
                          className={cx(
                            m.is_error
                              ? "rounded-xl border border-red-300/70 bg-red-50/40 px-3.5 py-2.5 text-xs leading-5 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
                              : "px-0.5",
                          )}
                        >
                          {m.is_error ? m.content : <MarkdownView text={m.content} />}
                        </div>
                      )}
                    </div>
                  );
                })}

                {orphanConfirmations.map((conf) => (
                  <ConfirmationCard
                    key={conf.id}
                    conf={conf}
                    liveResult={activeTab.liveResults[conf.id]}
                    busy={activeTab.decidingId === conf.id}
                    onDecide={(cid, approve) => void decide(activeTab.key, cid, approve)}
                  />
                ))}

                {activeTab.sending && (
                  <div className="space-y-2.5" data-assistant-streaming>
                    {activeTab.streamTools.map((st) => {
                      const label = humanActionTitle(st.name, st.action, i18n.language);
                      if (st.status === "running") {
                        return (
                          <div
                            key={st.id}
                            className="inline-flex items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-1 text-xs text-muted-foreground"
                          >
                            <Spinner size={11} />
                            <span>{label}</span>
                          </div>
                        );
                      }
                      return (
                        <details key={st.id} className="group text-xs text-muted-foreground">
                          <summary className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-muted/60 px-2.5 py-1 select-none transition-colors hover:bg-muted hover:text-foreground">
                            <CheckCircle2
                              size={12}
                              className={
                                st.status === "error"
                                  ? "shrink-0 text-red-500"
                                  : "shrink-0 text-emerald-600 dark:text-emerald-400"
                              }
                            />
                            <span>{label}</span>
                            <ChevronRight
                              size={12}
                              className="shrink-0 opacity-60 transition-transform group-open:rotate-90"
                            />
                          </summary>
                          {st.content && (
                            <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-muted-foreground">
                              {prettyJSON(st.content)}
                            </pre>
                          )}
                        </details>
                      );
                    })}

                    {activeTab.streamConfirmations.map((conf) => (
                      <ConfirmationCard
                        key={conf.id}
                        conf={conf}
                        liveResult={activeTab.liveResults[conf.id]}
                        busy={activeTab.decidingId === conf.id}
                        onDecide={(cid, approve) => void decide(activeTab.key, cid, approve)}
                      />
                    ))}

                    {activeTab.streamText ? (
                      <div className="px-0.5">
                        <MarkdownView text={activeTab.streamText} />
                        <span
                          aria-hidden
                          className="mt-1 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-brand-500/80 align-middle"
                        />
                      </div>
                    ) : (
                      activeTab.streamTools.length === 0 &&
                      activeTab.streamConfirmations.length === 0 && (
                        <div className="flex items-center gap-2 px-0.5 text-xs text-muted-foreground">
                          <Spinner size={13} />
                          <span>{t("assistant.sending")}</span>
                        </div>
                      )
                    )}
                  </div>
                )}

                {activeTab.error && <Notice tone="danger">{activeTab.error}</Notice>}
                <div ref={bottomRef} />
              </div>
            </div>

            {/* 底部悬浮感输入框（ChatGPT 风格，支持附带/拖入导出的 .json 应用文件） */}
            <div className={cx("pb-3 pt-1", fullscreen ? "px-5 pb-5 sm:px-8" : "px-3.5")}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label={t("assistant.attachAppFile")}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void attachAppFile(f);
                  e.target.value = "";
                }}
              />
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
                onDragOver={(e) => {
                  if (!canChat || activeTab.sending) return;
                  if (Array.from(e.dataTransfer.types).includes("Files")) {
                    e.preventDefault();
                    setDragOverFile(true);
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDragOverFile(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverFile(false);
                  if (!canChat || activeTab.sending) return;
                  const f = e.dataTransfer.files?.[0];
                  if (f) void attachAppFile(f);
                }}
                className={cx(
                  "rounded-2xl border bg-background/80 p-2.5 shadow-control transition-colors focus-within:border-foreground/30 focus-within:ring-2 focus-within:ring-foreground/5",
                  dragOverFile ? "border-brand-500 ring-2 ring-brand-500/20" : "border-border",
                  isWide && "mx-auto w-full max-w-[780px]",
                )}
              >
                {dragOverFile && (
                  <div className="mb-2 flex items-center gap-1.5 rounded-lg bg-brand-50/70 px-2.5 py-1.5 text-xs font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-300">
                    <FileUp size={13} />
                    <span>{t("assistant.dropAppFileHint")}</span>
                  </div>
                )}
                {activeTab.attachedFile && (
                  <div
                    data-assistant-attached-file
                    className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-border bg-muted/60 px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <FileJson size={14} className="shrink-0 text-brand-600 dark:text-brand-400" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">
                          {activeTab.attachedFile.title}
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {activeTab.attachedFile.name}
                          {activeTab.attachedFile.slug ? ` · ${activeTab.attachedFile.slug}` : ""}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={t("assistant.removeAttachment")}
                      onClick={() => updateTab(activeTab.key, (tb) => ({ ...tb, attachedFile: null }))}
                      className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
                    >
                      <X size={13} />
                    </button>
                  </div>
                )}
                <textarea
                  ref={inputRef}
                  rows={2}
                  disabled={!canChat || activeTab.sending}
                  value={activeTab.draft}
                  onChange={(e) => {
                    const v = e.target.value;
                    updateTab(activeTab.key, (tb) => ({ ...tb, draft: v }));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  placeholder={t("assistant.inputPlaceholder")}
                  className="max-h-36 min-h-[38px] w-full resize-none bg-transparent px-1 text-[13.5px] leading-5 text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
                />
                <div className="mt-1.5 flex items-center justify-between gap-2 px-0.5">
                  <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                    {currentPageName && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-foreground/80">
                        <span className="h-1.5 w-1.5 rounded-full bg-brand-500" aria-hidden />
                        {t("assistant.contextPage", { page: currentPageName })}
                      </span>
                    )}
                    <span className="truncate">{t("assistant.footerHint")}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Tip label={t("assistant.attachAppFile")} side="top">
                      <button
                        type="button"
                        data-assistant-attach-file
                        aria-label={t("assistant.attachAppFile")}
                        disabled={!canChat || activeTab.sending}
                        onClick={() => fileInputRef.current?.click()}
                        className={cx(
                          "flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border/80 bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35",
                          activeTab.attachedFile && "border-brand-500/60 text-brand-600 dark:text-brand-400",
                        )}
                      >
                        <FileUp size={13} />
                      </button>
                    </Tip>
                    {activeTab.sending ? (
                      <Tip label={t("assistant.stop")} side="top">
                        <button
                          type="button"
                          aria-label={t("assistant.stop")}
                          onClick={() => stopStreaming(activeTab.key)}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90"
                        >
                          <Square size={11} fill="currentColor" />
                        </button>
                      </Tip>
                    ) : (
                      <button
                        type="submit"
                        aria-label={t("assistant.send")}
                        disabled={!canChat || (!activeTab.draft.trim() && !activeTab.attachedFile)}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        <ArrowUp size={15} strokeWidth={2.2} />
                      </button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </>
        )}
      </aside>
    </>
  );
}
