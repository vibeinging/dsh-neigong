import { useCallback, useEffect, useState } from "react";
import { NavLink, Outlet, Link, useLocation } from "react-router";
import { Bell, ExternalLink, LogOut, Menu as MenuGlyph, Search, Sparkles, X } from "lucide-react";
import { EntMark } from "./ent-mark";
import { useStore } from "../lib/store";
import { useAuth } from "../lib/auth";
import { useMenuTitle, useMenus } from "../lib/menus";
import { LangSwitch } from "./lang-switch";
import { ThemeToggle } from "./theme-toggle";
import { useLabels } from "../lib/labels";
import { MenuIcon } from "../lib/icons";
import { api, type Menu } from "../lib/api";
import { useApi } from "../lib/use-api";
import { cx } from "./ui";
import { useTranslation } from "react-i18next";
import { Tip } from "@/components/tip";
import { CommandPalette, useHashFocus, useSearchShortcut } from "./command-palette";
import { DemoBar } from "./demo-site";
import { AdminAssistantPanel, OPEN_ASSISTANT_EVENT } from "./admin-assistant";


/** 个别页面在侧边栏上的附加状态（计数、已关闭、按设置隐藏），按 page_key 挂接。 */
function useNavExtras() {
  const { pendingCount: pending, settings } = useStore();
  return (pageKey: string): { count?: number; off?: boolean; hidden?: boolean } => {
    switch (pageKey) {
      case "admin-review":
        return { count: pending };
      case "admin-distribution":
        return { off: !settings.distribution.enabled };
      default:
        return {};
    }
  };
}

function NavEntry({ m, onNavigate }: { m: Menu; onNavigate: () => void }) {
  const extras = useNavExtras()(m.page_key);
  const { t } = useTranslation();
  const title = useMenuTitle()(m);
  if (extras.hidden) return null;
  const cls = "group flex h-[34px] items-center gap-2.5 rounded-lg px-2.5 text-sm font-medium transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.985] lg:h-[34px]";
  const idle = "text-neutral-600 hover:bg-black/[0.045] hover:text-neutral-900 dark:text-neutral-500 dark:hover:bg-white/[0.055] dark:hover:text-[#ececec]";
  if (m.kind === "link") {
    return (
      <a href={m.path} target="_blank" rel="noreferrer" onClick={onNavigate} className={cx(cls, idle)}>
        <MenuIcon name={m.icon || "ExternalLink"} className="shrink-0 text-neutral-400 group-hover:text-neutral-600 dark:group-hover:text-neutral-300" />
        <span className="truncate">{title}</span>
        <ExternalLink size={12} className="ml-auto shrink-0 text-neutral-400" />
      </a>
    );
  }
  return (
    <NavLink
      to={m.path}
      end
      onClick={onNavigate}
      className={({ isActive }) =>
        cx(cls, isActive ? "active bg-black/[0.07] text-neutral-900 font-semibold dark:bg-[#2a2a2a] dark:text-[#ececec]" : idle)
      }
    >
      <MenuIcon name={m.icon} className="shrink-0 text-neutral-400 transition-colors group-hover:text-neutral-700 group-[.active]:text-neutral-900 dark:group-hover:text-neutral-200 dark:group-[.active]:text-[#ececec]" />
      <span className="truncate">{title}</span>
      {extras.off && <span className="shrink-0 rounded bg-neutral-100 px-1.5 text-[11px] leading-4 font-normal text-neutral-500 dark:bg-white/[0.07]">{t("shell.off")}</span>}
      {!!extras.count && (
        <span className="ml-auto min-w-5 shrink-0 rounded-full bg-primary px-1.5 text-center text-[11px] leading-5 font-semibold text-primary-foreground tabular-nums">{extras.count}</span>
      )}
    </NavLink>
  );
}

function SearchButton({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="mx-0.5 mb-3 flex h-9 items-center gap-2 rounded-lg border border-black/[0.08] bg-white px-2.5 text-left text-sm text-neutral-500 transition-[background-color,border-color,color,transform] duration-150 hover:border-black/[0.15] hover:text-neutral-800 active:scale-[0.99] dark:border-white/[0.08] dark:bg-[#242424] dark:text-neutral-500 dark:hover:border-white/[0.16] dark:hover:bg-[#2a2a2a] dark:hover:text-[#ececec]"
    >
      <Search size={14} />
      <span className="flex-1 truncate">{t("nav.search")}</span>
      <kbd className="rounded border border-black/[0.08] bg-neutral-50 px-1.5 text-[11px] leading-4 text-neutral-500 dark:border-white/[0.1] dark:bg-[#1c1c1c] dark:text-neutral-400">{mac ? "⌘K" : "Ctrl K"}</kbd>
    </button>
  );
}

function AssistantButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cx(
        "mx-0.5 mb-3 flex h-9 items-center gap-2 rounded-lg border px-2.5 text-left text-sm font-medium transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.99]",
        active
          ? "border-brand-500/40 bg-brand-50/70 text-brand-700 dark:border-brand-400/35 dark:bg-brand-500/15 dark:text-brand-200"
          : "border-black/[0.08] bg-white text-foreground hover:border-black/[0.15] dark:border-white/[0.08] dark:bg-[#242424] dark:hover:border-white/[0.16] dark:hover:bg-[#2a2a2a]",
      )}
    >
      <Sparkles size={14} className="shrink-0 text-brand-600 dark:text-brand-300" />
      <span className="flex-1 truncate">{t("assistant.openButton")}</span>
      <kbd className="rounded border border-black/[0.08] bg-neutral-50 px-1.5 text-[11px] leading-4 font-normal text-neutral-500 dark:border-white/[0.1] dark:bg-[#1c1c1c] dark:text-neutral-400">
        {mac ? "⌘J" : "Ctrl J"}
      </kbd>
    </button>
  );
}

function Sidebar({
  onNavigate,
  onSearch,
  assistantOpen,
  onToggleAssistant,
}: {
  onNavigate: () => void;
  onSearch: () => void;
  assistantOpen: boolean;
  onToggleAssistant: () => void;
}) {
  const { settings } = useStore();
  const { user, logout } = useAuth();
  const { loading, error, reload, tree } = useMenus();
  const { t } = useTranslation();
  const menuTitle = useMenuTitle();
  const L = useLabels();
  return (
    <div className="flex min-h-full flex-col px-3 py-4">
      <Link to="/go" className="mb-4 flex items-center gap-2.5 rounded-lg px-2 py-1 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]" onClick={onNavigate}>
        <EntMark size={26} className="shrink-0 text-foreground" />
        <span className="min-w-0 leading-tight">
          <span className="block text-[14.5px] font-semibold tracking-[-0.015em] text-foreground">{t("common.productName")} · {t("nav.admin")}</span>
          <span className="block truncate text-xs text-muted-foreground">{settings.orgName}</span>
        </span>
      </Link>
      <SearchButton onOpen={onSearch} />
      <AssistantButton active={assistantOpen} onClick={onToggleAssistant} />
      <div className="flex flex-col gap-5 pb-6">
        {loading && <div className="px-3 text-sm text-neutral-500">{t("shell.loadingMenus")}</div>}
        {error && (
          <button type="button" onClick={() => void reload()} className="px-3 text-left text-sm text-red-700 hover:underline">
            {t("shell.menusFailed")}
          </button>
        )}
        {tree.filter((n) => n.visible).map((n) =>
          n.kind === "group" ? (
            n.children.some((c) => c.visible) ? (
              <div key={n.id}>
                <div className="px-3 pb-1.5 text-xs font-semibold tracking-[0.04em] text-neutral-500/80">{menuTitle(n)}</div>
                <nav className="flex flex-col gap-0.5">
                  {n.children.filter((c) => c.visible)
                    .map((c) => (
                      <NavEntry key={`${c.id}-${c.page_key}`} m={c} onNavigate={onNavigate} />
                    ))}
                </nav>
              </div>
            ) : null
          ) : (
            <nav key={n.id} className="flex flex-col">
              <NavEntry key={`${n.id}-${n.page_key}`} m={n} onNavigate={onNavigate} />
            </nav>
          ),
        )}
      </div>
      <div className="mt-auto flex items-center justify-between border-t border-[var(--sidebar-border)] px-2 pt-3">
        <div className="flex items-center gap-1">
          <LangSwitch />
          <Tip label={t("inbox.navTitle")} side="top">
            <Link
              to="/inbox"
              onClick={onNavigate}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-neutral-500 transition-colors hover:bg-black/[0.045] hover:text-foreground dark:hover:bg-white/[0.055]"
              aria-label={t("inbox.navTitle")}
            >
              <Bell size={15} />
            </Link>
          </Tip>
        </div>
        <ThemeToggle />
      </div>
      {user && (
        <div className="flex items-center gap-1 pt-2">
          <Link
            to="/account"
            onClick={onNavigate}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.055]"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-neutral-900 text-xs font-semibold text-white dark:bg-[#2f2f2f] dark:text-[#ececec] dark:ring-1 dark:ring-white/12">
              {(user.display_name || user.username).slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 leading-tight">
              <span className="block truncate font-medium text-foreground">{user.display_name || user.username}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {[user.department, (user.roles ?? []).map((r) => L.role(r)).join(", ")].filter(Boolean).join(" · ")}
              </span>
            </span>
          </Link>
          <Tip label={t("shell.logout")} side="top">
            <button
              type="button"
              aria-label={t("shell.logout")}
              onClick={() => void logout()}
              className="rounded-lg p-2 text-neutral-400 transition-colors hover:bg-black/[0.045] hover:text-foreground dark:hover:bg-white/[0.055]"
            >
              <LogOut size={16} />
            </button>
          </Tip>
        </div>
      )}
    </div>
  );
}

/** 管理后台布局：沉降侧栏 + 纯净工作台主画布，窄屏收起为顶栏 + 抽屉。 */
export function AppLayout() {
  const { settings } = useStore();
  // 公开演示站：每页顶上提醒共用账号、会重置
  const demo = useApi(api.authMethods).data?.demo ?? null;
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  const { pathname, hash } = useLocation();
  const [searching, setSearching] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const toggleSearch = useCallback(() => setSearching((v) => !v), []);
  const toggleAssistant = useCallback(() => setAssistantOpen((v) => !v), []);
  useSearchShortcut(toggleSearch);
  useHashFocus(pathname, hash);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        toggleAssistant();
      }
    };
    window.addEventListener("keydown", onKey);
    const onOpenEvent = () => setAssistantOpen(true);
    window.addEventListener(OPEN_ASSISTANT_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_ASSISTANT_EVENT, onOpenEvent);
    };
  }, [toggleAssistant]);
  // 用块体：新版浏览器的 scrollTo 会返回 Promise，被当成 effect 的清理函数会报错
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className="app-canvas min-h-screen bg-background lg:flex">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 overflow-y-auto border-r border-[var(--sidebar-border)] bg-[var(--sidebar)] lg:block">
        <Sidebar
          onNavigate={() => {}}
          onSearch={() => setSearching(true)}
          assistantOpen={assistantOpen}
          onToggleAssistant={toggleAssistant}
        />
      </aside>

      <header className="sticky top-0 z-30 flex h-12 items-center gap-2.5 border-b border-[var(--sidebar-border)] bg-[var(--sidebar)]/90 px-3 backdrop-blur lg:hidden">
        <button
          type="button"
          aria-label={open ? t("shell.closeNav") : t("shell.openNav")}
          onClick={() => setOpen((v) => !v)}
          className="rounded-lg p-1.5 text-neutral-700 transition-colors hover:bg-black/[0.05] dark:text-neutral-300 dark:hover:bg-white/[0.07]"
        >
          {open ? <X size={20} /> : <MenuGlyph size={20} />}
        </button>
        <EntMark size={20} className="shrink-0 text-foreground" />
        <span className="text-sm font-semibold text-foreground">{t("common.productName")} · {t("nav.admin")}</span>
        <span className="min-w-0 truncate text-sm text-muted-foreground">{settings.orgName}</span>
        <button type="button" aria-label={t("nav.search")} onClick={() => setSearching(true)} className="ml-auto shrink-0 rounded-lg p-1.5 text-neutral-600 transition-colors hover:bg-black/[0.05] dark:text-neutral-300 dark:hover:bg-white/[0.07]">
          <Search size={18} />
        </button>
        <button
          type="button"
          aria-label={t("assistant.openButton")}
          aria-pressed={assistantOpen}
          onClick={toggleAssistant}
          className="shrink-0 rounded-lg p-1.5 text-brand-600 transition-colors hover:bg-black/[0.05] dark:text-brand-300 dark:hover:bg-white/[0.07]"
        >
          <Sparkles size={18} />
        </button>
      </header>
      <CommandPalette open={searching} onOpenChange={setSearching} />
      {open && (
        <div className="fixed inset-x-0 top-12 bottom-0 z-20 animate-in overflow-y-auto bg-[var(--sidebar)] duration-150 fade-in-0 slide-in-from-top-1 lg:hidden">
          <Sidebar
            onNavigate={() => setOpen(false)}
            onSearch={() => { setOpen(false); setSearching(true); }}
            assistantOpen={assistantOpen}
            onToggleAssistant={() => { setOpen(false); toggleAssistant(); }}
          />
        </div>
      )}

      <div className="min-w-0 flex-1">
        <main className="mx-auto max-w-[1240px] px-4 py-6 sm:px-8 lg:px-10 lg:py-9">
          {demo && <DemoBar demo={demo} className="mb-5" />}
          <Outlet />
        </main>
      </div>

      <AdminAssistantPanel open={assistantOpen} onOpenChange={setAssistantOpen} />
    </div>
  );
}
