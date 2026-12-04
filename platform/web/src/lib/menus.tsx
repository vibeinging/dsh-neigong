/** 菜单由服务端按当前用户权限返回。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, type LinkProps } from "react-router";
import { api, type Me, type Menu } from "./api";
import { useAuth } from "./auth";
import { PAGE_META, type PageKey } from "./page-meta";
import { useTranslation } from "react-i18next";

export interface MenuNode extends Menu {
  children: Menu[];
}

interface Menus {
  menus: Menu[];
  /** 顶层项（分组带 children）。 */
  tree: MenuNode[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** page_key 当前配置的路由；菜单里没有时回退到默认路由。 */
  pathOf: (pageKey: string) => string;
  /** 登录后默认进入的页面：第一个可见页面。 */
  homePath: string | null;
  /** 菜单里有没有这个页面（有就说明当前用户能打开）。 */
  hasPage: (pageKey: string) => boolean;
}

const Ctx = createContext<Menus | null>(null);

const bySort = (a: Menu, b: Menu) => a.sort - b.sort || a.id - b.id;

export function buildTree(menus: Menu[]): MenuNode[] {
  const top = menus.filter((m) => m.parent_id === null).sort(bySort);
  return top.map((m) => ({ ...m, children: menus.filter((c) => c.parent_id === m.id).sort(bySort) }));
}

export function MenuProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return <SessionMenus key={user?.id ?? "guest"} user={user}>{children}</SessionMenus>;
}

function SessionMenus({ user, children }: { user: Me | null; children: ReactNode }) {
  const request = useRef(0);
  const [menus, setMenus] = useState<Menu[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await api.myMenus();
      if (request.current !== current) return;
      setMenus(next);
      setError(null);
    } catch (e) {
      if (request.current !== current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request.current === current) setLoading(false);
    }
  }, []);

  // 换了登录用户（或角色权限刷新后 user 对象变化）就重新拉菜单；仅用于员工授权确认的受限会话不拉管理菜单
  useEffect(() => {
    if (!user || user.auth_only) {
      setMenus([]);
      setLoading(!user);
      setError(null);
      return;
    }
    void reload();
    return () => { request.current++; };
  }, [user, reload]);

  const value = useMemo<Menus>(() => {
    const tree = buildTree(menus);
    const pages = menus.filter((m) => m.kind === "page");
    const byKey = new Map<string, string>();
    for (const m of [...pages].sort(bySort)) if (!byKey.has(m.page_key)) byKey.set(m.page_key, m.path);
    const flatVisible = tree.flatMap((n) => (n.kind === "group" ? n.children : [n])).filter((m) => m.kind === "page" && m.visible);
    return {
      menus,
      tree,
      loading,
      error,
      reload,
      pathOf: (key) => byKey.get(key) ?? PAGE_META[key]?.defaultPath ?? "/",
      homePath: byKey.get("admin-dashboard") ?? byKey.get("admin-users") ?? byKey.get("admin-review") ?? flatVisible[0]?.path ?? null,
      hasPage: (key) => byKey.has(key),
    };
  }, [menus, loading, error, reload]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useMenus() {
  const m = useContext(Ctx);
  if (!m) throw new Error("useMenus must be used inside MenuProvider");
  return m;
}

/**
 * 菜单标题：还是默认值的页面与分组按当前语言显示；管理员改过的标题原样显示。
 */
export function useMenuTitle() {
  const { t } = useTranslation();
  return (m: Pick<Menu, "kind" | "title" | "page_key">) => {
    if (m.kind === "page" && PAGE_META[m.page_key]?.title === m.title) return t(`pages.${m.page_key as PageKey}`);
    if (m.kind === "group" && m.title in DEFAULT_GROUPS) return t(`menuGroups.${m.title as keyof typeof DEFAULT_GROUPS}`);
    return m.title;
  };
}

const DEFAULT_GROUPS = { 组织与员工: 1, 模型: 1, 应用管理: 1, 设置: 1 };

/** 按 page_key 链接站内页面；suffix 用于带查询参数等，例如 "?tab=x"。 */
export function PageLink({ page, suffix = "", ...rest }: Omit<LinkProps, "to"> & { page: string; suffix?: string }) {
  const { pathOf } = useMenus();
  return <Link to={pathOf(page) + suffix} {...rest} />;
}
