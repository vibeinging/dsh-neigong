import { useState } from "react";
import { ArrowRight, CheckCircle2, ChevronDown, ChevronUp, Circle, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, type OnboardingStatus } from "../lib/api";
import { useApi } from "../lib/use-api";
import { PageLink, useMenus } from "../lib/menus";
import { openAdminAssistant } from "./admin-assistant";
import { Button, Card, cx } from "./ui";

const COLLAPSE_STORAGE_KEY = "dsh-neigong:onboarding-collapsed";

const STEP_TITLE_KEYS = {
  llm: "dashboard.guide.steps.llm.title",
  starter: "dashboard.guide.steps.starter.title",
  org: "dashboard.guide.steps.org.title",
  connect: "dashboard.guide.steps.connect.title",
  system: "dashboard.guide.steps.system.title",
} as const;

function readCollapsedPref(): boolean | null {
  try {
    const v = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {
    // ignore
  }
  return null;
}

export function OnboardingCard() {
  const { t } = useTranslation();
  const { hasPage } = useMenus();
  const { data } = useApi(api.adminOnboarding);
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(readCollapsedPref);

  if (!data || data.total === 0) return null;

  const allDone = data.completed >= data.total;
  const collapsed = manualCollapsed !== null ? manualCollapsed : allDone;

  const toggleCollapsed = () => {
    const next = !collapsed;
    setManualCollapsed(next);
    try {
      localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // ignore
    }
  };

  if (collapsed) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5 shadow-[var(--app-shadow)]">
        <div className="flex items-center gap-2.5 text-sm">
          <span className={cx(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
            allDone
              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
              : "bg-brand-50 text-brand-700 dark:bg-brand-500/15 dark:text-brand-300",
          )}>
            {allDone ? <CheckCircle2 size={13} /> : <Sparkles size={13} />}
            {t("dashboard.guide.progress", { completed: data.completed, total: data.total })}
          </span>
          <span className="text-muted-foreground">
            {allDone ? t("dashboard.guide.allReady") : t("dashboard.guide.subtitle")}
          </span>
        </div>
        <Button size="sm" variant="ghost" onClick={toggleCollapsed}>
          {t("dashboard.guide.expand")} <ChevronDown size={14} />
        </Button>
      </div>
    );
  }

  return (
    <Card className="overflow-hidden border-brand-500/25">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 bg-gradient-to-r from-brand-50/50 via-transparent to-transparent px-5 py-4 dark:from-brand-500/10">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold tracking-tight text-foreground">{t("dashboard.guide.title")}</h2>
            <span className={cx(
              "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums",
              allDone
                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                : "bg-brand-50 text-brand-700 dark:bg-brand-500/15 dark:text-brand-300",
            )}>
              {t("dashboard.guide.progress", { completed: data.completed, total: data.total })}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {allDone ? t("dashboard.guide.allReady") : t("dashboard.guide.subtitle")}
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={toggleCollapsed}>
          {t("dashboard.guide.collapse")} <ChevronUp size={14} />
        </Button>
      </div>

      {/* 进度条 */}
      <div className="h-1 w-full bg-neutral-100 dark:bg-white/[0.06]">
        <div
          className={cx("h-full transition-[width] duration-300", allDone ? "bg-emerald-500" : "bg-brand-500")}
          style={{ width: `${Math.max(data.percent, 4)}%` }}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:grid-cols-5">
        {data.steps.map((step: OnboardingStatus["steps"][number], idx) => (
          <div
            key={step.key}
            className={cx(
              "flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors",
              step.done
                ? "border-emerald-200/80 bg-emerald-50/35 dark:border-emerald-500/25 dark:bg-emerald-500/[0.07]"
                : "border-border bg-background/60 hover:border-neutral-300 dark:hover:border-white/[0.16]",
            )}
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  {step.done ? (
                    <CheckCircle2 size={15} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Circle size={15} className="shrink-0 text-neutral-400" />
                  )}
                  <span>
                    {idx + 1}. {step.key in STEP_TITLE_KEYS ? t(STEP_TITLE_KEYS[step.key as keyof typeof STEP_TITLE_KEYS]) : step.key}
                  </span>
                </span>
                <span className={cx(
                  "shrink-0 text-[11px] font-medium",
                  step.done ? "text-emerald-700 dark:text-emerald-300" : "text-amber-700 dark:text-amber-300",
                )}>
                  {step.done ? t("dashboard.guide.doneBadge") : t("dashboard.guide.pendingBadge")}
                </span>
              </div>
              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground" title={step.detail}>
                {step.detail}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => openAdminAssistant(step.assistant_prompt)}
                className="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-brand-700 dark:bg-brand-500 dark:hover:bg-brand-400"
              >
                <Sparkles size={12} />
                <span>{t("dashboard.guide.askAssistant")}</span>
              </button>
              {hasPage(step.target_page) && (
                <PageLink
                  page={step.target_page}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-neutral-50 dark:hover:bg-white/[0.06]"
                >
                  <span>{t("dashboard.guide.openPage")}</span>
                  <ArrowRight size={11} />
                </PageLink>
              )}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
