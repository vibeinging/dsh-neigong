import { createElement, useEffect, useRef, useState } from "react";
import { appsGallery, appsSection, heroStrip, inProgressItems, inProgressView, type AppsViewActions, type MenuAnchor, type StripPlace } from "./apps-view.js";
import { readSidebarMode, setSidebarMode, subscribeSidebarMode, type SidebarAppsMode } from "./sidebar-pref.js";
import { createSession, fillInput, openSession } from "./host-session.js";
import { createLauncher, singleFlight } from "./app-launcher.js";
import type { CatalogApp } from "./skills.js";
import type { AppBindingMap } from "./app-bindings.js";
import { createWebOpener } from "./web-link.js";
import { CapabilityCenter } from "./capability-center.js";
import { capabilityActions, useExpertLabel } from "./capability-actions.js";
import { applicationStatus, createSessionSnapshotAdapter, visibleAppStatus } from "./session-status.js";

interface AppsSnapshot {
  apps: CatalogApp[];
  available: CatalogApp[];
  bindings: AppBindingMap;
  sessionSnapshot?: any;
  busy: boolean;
}

/**
 * 会话状态源：dsh 0.2.2-rc.3 起 sessionStatus 是独立服务（uiSession.sessionStatus），
 * 从 uiSession 上取属性会撞上 inject 守卫（cannot get property "uiSession.sessionStatus" without inject），
 * 改用 ctx.get（不受 inject 门槛限制）按服务名直取；旧版宿主里它还是 uiSession 的普通属性，保留回退。
 */
const sessionStatusSource = (ctx: any): any => {
  const direct = ctx.get("uiSession.sessionStatus");
  if (direct) return direct;
  try {
    return ctx.get("uiSession")?.sessionStatus;
  } catch {
    // rc.3 之后 uiSession.sessionStatus 有访问守卫：服务存在时上面已经取到，这里只是兜旧版
    return undefined;
  }
};

export function registerApps(ctx: any, remote: any, useOverview: () => any, unwrapRemote: (result: any) => any) {
  let snapshot: AppsSnapshot = { apps: [], available: [], bindings: {}, busy: false };
  const adaptSessions = createSessionSnapshotAdapter();
  const seen = new Set<string>();
  let started = false;
  // 第一次拉目录是否已经结束：工作台标签页据此区分「还在加载」和「应用已经不在了」
  let loaded = false;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<AppsSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const refresh = singleFlight(async () => {
    update({ busy: true });
    try {
      const apps = unwrapRemote(await remote.apps());
      update({ apps: Array.isArray(apps) ? apps : [] });
    } catch {
      // 一次 5xx/断网不清空上次列表；保留快照，等下一轮刷新
    }
    try {
      // 旧版接入插件后端没有这个方法
      const available = typeof remote.availableApps === "function" ? unwrapRemote(await remote.availableApps()) : [];
      update({ available: Array.isArray(available) ? available : [] });
    } catch {
      // 保留上次可用应用列表
    }
    try {
      if (typeof remote.appBindings === "function") {
        const bindings = unwrapRemote(await remote.appBindings());
        if (bindings && typeof bindings === "object") update({ bindings });
      }
    } catch {
      // 保留上次绑定
    } finally {
      loaded = true;
      update({ busy: false });
    }
  });
  // 目录轮询跟着插件的生命周期走：插件卸载或热重载时撤销
  ctx.effect(() => {
    const timer = setInterval(() => { if (started) void refresh(); }, 60_000);
    return () => clearInterval(timer);
  });
  const readSessions = () => adaptSessions(ctx.sessions?.list?.getSnapshot?.(), sessionStatusSource(ctx));
  ctx.effect(() => {
    update({ sessionSnapshot: readSessions() });
    const disposals = [ctx.sessions?.list?.subscribe?.(() => update({ sessionSnapshot: readSessions() })), sessionStatusSource(ctx)?.subscribe?.(() => update({ sessionSnapshot: readSessions() }))];
    return () => { for (const dispose of disposals) if (typeof dispose === "function") dispose(); };
  });
  const useApps = () => {
    const [local, setLocal] = useState(snapshot);
    useEffect(() => {
      const listener = () => setLocal(snapshot);
      listeners.add(listener);
      listener();
      started = true;
      void refresh();
      return () => { listeners.delete(listener); };
    }, []);
    return local;
  };

  const copy = async (app: CatalogApp) => {
    const command = `/${app.name}`;
    await navigator.clipboard?.writeText(command);
    return `已复制 ${command}，粘贴到输入框发送`;
  };
  const fill = async (app: CatalogApp) => {
    if (fillInput(ctx, `/${app.name}`)) return "已填进输入框，确认后发送";
    return copy(app);
  };
  const bind = async (app: CatalogApp, id: string) => {
    const bindings = unwrapRemote(await remote.bindApp({ name: app.name, sessionId: id }));
    if (bindings && typeof bindings === "object") update({ bindings });
  };
  const markSeen = (app: CatalogApp) => {
    const id = snapshot.bindings[app.name]?.sessionId;
    if (id) seen.add(`${app.name}:${id}`);
    update({ sessionSnapshot: snapshot.sessionSnapshot });
  };
  // 应用启动后打开它的工作台；由 client.ts 在注册工作台以后设置
  let workbenchOpener: ((app: CatalogApp, sessionId: string, force?: boolean) => Promise<boolean>) | undefined;
  const launcher = createLauncher(ctx, { bind, afterLaunch: async (app, id) => { await workbenchOpener?.(app, id); } });
  const launchSidebar = async (app: CatalogApp) => {
    const id = snapshot.bindings[app.name]?.sessionId;
    const archived = ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds;
    const listed = !Array.isArray(snapshot.sessionSnapshot?.ids) || snapshot.sessionSnapshot.ids.includes(id);
    if (app.launch === "resume" && id && listed && snapshot.sessionSnapshot?.byId?.[id] && !archived?.includes?.(id)) {
      markSeen(app);
      await launcher.resume(app, id);
      return;
    }
    await launcher.launchNew(app);
  };
  const openWithFallback = (app: CatalogApp, launch: (app: CatalogApp) => Promise<void>) => launcher.run(() => launch(app), () => fill(app));
  const openWeb = createWebOpener(remote, unwrapRemote);
  const capabilities = capabilityActions(ctx, remote, unwrapRemote);
  const CapabilityPage = ({ children }: { children: any }) => {
    const me = useOverview().data?.me;
    return createElement(CapabilityCenter, {
      actions: capabilities, account: me?.username ?? '', key: me?.token_prefix || me?.username || '', openWeb,
    }, children);
  };
  const ExpertLabel = () => {
    const expert = useExpertLabel(ctx, remote, unwrapRemote);
    return expert ? createElement("span", { title: `专家版本 ${expert.version}` }, expert.title) : null;
  };
  const web = (app: CatalogApp) => {
    if (app.web_url) void openWeb(app.web_url);
  };

  const useActions = (setNotice: (notice: string) => void, launch: (app: CatalogApp) => Promise<void>, setConfirmDisable: (name: string) => void = () => {}): AppsViewActions => ({
    login: () => { void remote.login().then((result: any) => setNotice(unwrapRemote(result)?.text || "请在浏览器完成企业登录。")).catch(() => setNotice("发起登录失败，请稍后重试。")); },
    open: (app) => { markSeen(app); void openWithFallback(app, launch).then(setNotice); },
    newSession: (app) => { void openWithFallback(app, (target) => launcher.launchNew(target)).then(setNotice); },
    startWith: (app, starter) => { void openWithFallback(app, (target) => launcher.launchNew(target, starter)).then(setNotice); },
    openWorkbench: (app) => {
      const id = snapshot.bindings[app.name]?.sessionId;
      const current = ctx.sidebarRight?.mounted?.getSnapshot?.();
      if (!id || id !== current) {
        setNotice("先点应用回到它的会话，再打开工作台");
        return;
      }
      void workbenchOpener?.(app, id, true).then((opened) => { if (!opened) setNotice("工作台没有打开，请稍后再试"); });
    },
    enable: (app) => {
      void remote.enableApp({ name: app.name }).then(async (result: any) => {
        const value = unwrapRemote(result);
        if (!value?.ok) return setNotice(`启用失败：${value?.error || "请稍后重试"}`);
        await refresh();
        setNotice(`已启用「${app.title}」，点一下开始使用`);
      }).catch(() => setNotice("启用失败，请检查网络后重试。"));
    },
    disable: (app, confirmed) => {
      if (!confirmed) return setConfirmDisable(app.name);
      setConfirmDisable("");
      void remote.disableApp({ name: app.name }).then(async (result: any) => {
        const value = unwrapRemote(result);
        if (!value?.ok) return setNotice(`停用失败：${value?.error || "请稍后重试"}`);
        await refresh();
        setNotice(`已停用「${app.title}」`);
      }).catch(() => setNotice("停用失败，请检查网络后重试。"));
    },
    unbind: (app) => { void remote.unbindApp({ name: app.name }).then((result: any) => { const bindings = unwrapRemote(result); update({ bindings }); setNotice("已解除绑定"); }).catch(() => setNotice("解除绑定失败，请稍后重试。")); },
    fill: (app) => { void fill(app).then(setNotice); },
    web,
    details: (app) => { if (app.detail_url) void openWeb(app.detail_url); },
    search: () => {},
  });

  const useSidebarMode = () => {
    const [mode, setMode] = useState<SidebarAppsMode>(readSidebarMode());
    useEffect(() => subscribeSidebarMode(() => setMode(readSidebarMode())), []);
    return mode;
  };

  /** 「⋯」菜单与「查看更多」浮层的开合、Escape 关闭、滚动时关菜单。 */
  const useLayers = () => {
    const [galleryOpen, setGalleryOpen] = useState(false);
    const [menuFor, setMenuFor] = useState("");
    const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | undefined>(undefined);
    const [query, setQuery] = useState("");
    const closeMenu = () => { setMenuFor(""); setMenuAnchor(undefined); };
    const closeLayers = () => { closeMenu(); setGalleryOpen(false); setQuery(""); };
    // 「⋯」菜单用 fixed 定位贴着按钮：靠窗口下沿时向上展开，避免被窗口裁掉
    const toggleMenu = (name: string, event?: any) => {
      if (!name || name === menuFor) { closeMenu(); return; }
      const rect = event?.currentTarget?.getBoundingClientRect?.();
      const innerW = typeof window === "undefined" ? 360 : window.innerWidth;
      const innerH = typeof window === "undefined" ? 640 : window.innerHeight;
      const up = !rect || rect.bottom + 340 > innerH - 8;
      setMenuAnchor({ up, right: rect ? Math.max(8, innerW - rect.right) : 8, top: rect ? rect.bottom + 4 : undefined, bottom: rect ? innerH - rect.top + 4 : 64 });
      setMenuFor(name);
    };
    // Escape 关浮层；滚动/缩放后 fixed 菜单会失去锚点，直接关掉
    useEffect(() => {
      if (!menuFor && !galleryOpen) return;
      if (typeof window === "undefined") return;
      const onKey = (event: any) => { if (event?.key === "Escape") { if (menuFor) closeMenu(); else closeLayers(); } };
      const onScroll = (event: any) => { if (!event?.target?.closest?.('[data-ent-ui="apps-gallery"]') || menuFor) closeMenu(); };
      window.addEventListener("keydown", onKey);
      window.addEventListener("resize", onScroll);
      window.document?.addEventListener?.("scroll", onScroll, true);
      return () => {
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("resize", onScroll);
        window.document?.removeEventListener?.("scroll", onScroll, true);
      };
    }, [menuFor, galleryOpen]);
    return { galleryOpen, setGalleryOpen, menuFor, menuAnchor, query, setQuery, closeMenu, closeLayers, toggleMenu };
  };

  /** sidebar：左侧栏，最多列 6 个（与右侧企业面板一致）、可以收起和隐藏，偏好存在本机；panel：右侧企业面板里的那份，同样列 6 个、不能隐藏。 */
  const makeAppsSection = (placement: "sidebar" | "panel") => () => {
    const overview = useOverview();
    const state = useApps();
    const mode = useSidebarMode();
    const layers = useLayers();
    const [panelCollapsed, setPanelCollapsed] = useState(false);
    const [notice, setNotice] = useState("");
    const [availableOpen, setAvailableOpen] = useState(false);
    const [confirmDisable, setConfirmDisable] = useState("");
    if (!overview.data && !overview.failed) return null;
    const sidebar = placement === "sidebar";
    if (sidebar && mode === "hidden") return null;
    const collapsed = sidebar ? mode === "collapsed" : panelCollapsed;
    const actions = {
      ...useActions(setNotice, launchSidebar, setConfirmDisable),
      search: layers.setQuery,
      toggleAvailable: () => setAvailableOpen(!availableOpen),
      toggleCollapsed: () => { if (sidebar) setSidebarMode(collapsed ? "shown" : "collapsed"); else setPanelCollapsed(!collapsed); layers.closeMenu(); },
      toggleGallery: () => { layers.setGalleryOpen(!layers.galleryOpen); layers.closeMenu(); },
      toggleMenu: layers.toggleMenu,
      closeLayers: layers.closeLayers,
      setSidebarHidden: (hidden: boolean) => { setSidebarMode(hidden ? "hidden" : "shown"); if (hidden) layers.closeLayers(); },
    };
    const statuses = Object.fromEntries(state.apps.map((app) => {
      const id = state.bindings[app.name]?.sessionId;
      return [app.name, id ? visibleAppStatus(applicationStatus(state.sessionSnapshot, id), `${app.name}:${id}`, seen) : undefined];
    }));
    return appsSection(createElement, {
      apps: state.apps, available: state.available, availableOpen, confirmDisable, loggedIn: !!overview.data?.me, collapsed,
      galleryOpen: layers.galleryOpen, menuFor: layers.menuFor, menuAnchor: layers.menuAnchor, query: layers.query, notice, statuses,
      limit: 6, hideable: sidebar, sidebarHidden: mode === "hidden",
    }, actions);
  };
  const AppsSection = makeAppsSection("sidebar");
  const PanelAppsSection = makeAppsSection("panel");

  /**
   * 输入框所在的那一列：座位（seat）可能铺满整个主区，输入框在里面居中、有最大宽度。
   * 从输入框往上找，取座位里面最外层、又比座位窄的那个祖先；找不到（窄窗口里一样宽）就用座位本身。
   */
  const inputColumn = (seat: any): any => {
    const editor = seat.querySelector?.("textarea, [contenteditable='true'], [role='textbox']");
    const seatWidth = seat.getBoundingClientRect?.().width ?? 0;
    let column = seat;
    for (let node = editor?.parentElement; node && node !== seat; node = node.parentElement) {
      // display: contents 的包装层宽度是 0，跳过
      const width = node.getBoundingClientRect?.().width ?? 0;
      if (width > 0 && width < seatWidth - 1) column = node;
    }
    return column;
  };

  /**
   * 量输入框的位置，让首屏的横排贴在它正下方：输入框所在的 [data-composer-seat] 由宿主渲染，
   * 我们的组件在它上面一行（hero.options）里，所以用 fixed 定位；probe 是 fixed 在 (0,0) 的空元素，
   * 祖先有 transform 时 fixed 会相对那个祖先，减去 probe 的位置就对了。
   */
  const useBelowComposer = (anchor: { current: any }, probe: { current: any }, ready: boolean) => {
    const [place, setPlace] = useState<StripPlace | undefined>(undefined);
    const [missing, setMissing] = useState(false);
    useEffect(() => {
      if (!ready || typeof window === "undefined") return;
      const seat = anchor.current?.closest?.("[data-composer-seat]") ?? window.document?.querySelector?.("[data-composer-seat]");
      if (!seat) { setMissing(true); return; }
      let frame = 0;
      const measure = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const r = inputColumn(seat).getBoundingClientRect?.();
          const origin = probe.current?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
          if (!r || r.width < 200) return setPlace(undefined);
          const top = r.bottom + 18;
          const next = { left: Math.round(r.left - origin.left), top: Math.round(top - origin.top), width: Math.round(r.width), maxHeight: Math.round(window.innerHeight - top - 12) };
          setPlace((current) => (current && current.left === next.left && current.top === next.top && current.width === next.width && current.maxHeight === next.maxHeight ? current : next));
        });
      };
      measure();
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
      observer?.observe(seat);
      observer?.observe(window.document.body);
      window.addEventListener("resize", measure);
      window.document.addEventListener("scroll", measure, true);
      // 侧栏开合的动画只移动位置、不一定改变大小，低频兜底再量一次
      const timer = setInterval(measure, 800);
      return () => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
        window.removeEventListener("resize", measure);
        window.document.removeEventListener("scroll", measure, true);
        clearInterval(timer);
      };
    }, [ready]);
    return { place, missing };
  };

  /** 首屏：输入框下方一行横排的应用卡 +「查看更多」网格浮层。 */
  const HeroApps = () => {
    const state = useApps();
    const mode = useSidebarMode();
    const layers = useLayers();
    const [notice, setNotice] = useState("");
    const anchor = useRef<any>(null);
    const probe = useRef<any>(null);
    const { place, missing } = useBelowComposer(anchor, probe, state.apps.length > 0);
    const open = (app: CatalogApp) => { layers.closeLayers(); void openWithFallback(app, launcher.launchHero).then(setNotice); };
    const query = layers.query.trim().toLowerCase();
    const filtered = state.apps.filter((app) => !query || `${app.title} ${app.description} ${app.name}`.toLowerCase().includes(query));
    const gallery = appsGallery(createElement, { apps: state.apps, available: state.available, loggedIn: true, galleryOpen: layers.galleryOpen, query: layers.query, sidebarHidden: mode === "hidden" }, {
      ...useActions(setNotice, launcher.launchHero),
      open,
      search: layers.setQuery,
      closeLayers: layers.closeLayers,
      toggleGallery: () => layers.setGalleryOpen(!layers.galleryOpen),
      setSidebarHidden: (hidden: boolean) => setSidebarMode(hidden ? "hidden" : "shown"),
    }, filtered);
    if (!state.apps.length) return null;
    // 宿主没有输入框座位（旧版本）时退回一个按钮，点了打开网格浮层
    const fallback = missing ? createElement("button", { type: "button", onClick: () => layers.setGalleryOpen(true), "data-ent-ui": "hero-apps", style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12, padding: "4px 7px", whiteSpace: "nowrap" } }, "企业应用") : null;
    return createElement("span", { ref: anchor, "data-ent-ui": "hero-anchor", style: { display: "inline-flex", width: fallback ? undefined : 0, height: fallback ? undefined : 0 } },
      fallback,
      createElement("span", { ref: probe, style: { position: "fixed", left: 0, top: 0, width: 0, height: 0, zIndex: 4 } },
        heroStrip(createElement, state.apps, place, open, () => layers.setGalleryOpen(true), notice)),
      gallery);
  };
  const InProgress = () => {
    const state = useApps();
    const items = inProgressItems(state.apps, state.bindings, (id) => applicationStatus(state.sessionSnapshot, id));
    return inProgressView(createElement, items, (item) => { void openSession(ctx, item.sessionId).catch(() => undefined); });
  };
  const AppsPanel = () => createElement("div", null, createElement(InProgress), createElement(PanelAppsSection));
  const AppList = ({ mine, children }: { mine?: boolean; children?: any }) => {
    const state = useApps();
    const overview = useOverview();
    const [query, setQuery] = useState("");
    const [notice, setNotice] = useState("");
    const [confirmDisable, setConfirmDisable] = useState("");
    const [index, setIndex] = useState(false);
    const actions = useActions(setNotice, launchSidebar, setConfirmDisable);
    const apps = new Map(state.apps.map(app => [app.name, { app, enabled: true }]));
    if (!mine) {
      for (const app of state.available) if (!apps.has(app.name)) apps.set(app.name, { app, enabled: false });
    }
    apps.delete("workbench");
    const keyword = query.trim().toLocaleLowerCase();
    const visible = [...apps.values()].filter(({ app }) =>
      `${app.title} ${app.description} ${app.name}`.toLocaleLowerCase().includes(keyword));
    if (mine && (!overview.data?.me || !visible.length)) return null;
    const button = (label: string, onClick: () => void) => createElement("button", {
      type: "button", onClick, style: { padding: "5px 10px", color: "inherit", background: "var(--dsw-alias-bg-layer-2)",
        border: "1px solid var(--dsw-alias-border-l3)", borderRadius: 8, cursor: "pointer" },
    }, label);
    return createElement("section", { "aria-label": mine ? "企业提供的应用" : "应用商店", style: { padding: "14px 0" } },
      mine ? createElement("h2", null, "企业提供的应用") : createElement("div", { style: { display: "flex", gap: 10, marginBottom: 12 } },
        !index && createElement("input", { type: "search", placeholder: "搜索应用", "aria-label": "搜索应用", value: query, onChange: (e: any) => setQuery(e.target.value) }),
        button(index ? "返回应用商店" : "插件索引", () => setIndex(!index))),
      index ? children : !overview.data?.me
        ? createElement("p", null, "登录企业账号后可浏览公司提供的应用。", button("登录", actions.login))
        : createElement("ul", { style: { listStyle: "none", margin: 0, padding: 0 } },
          ...visible.map(({ app, enabled }) => createElement("li", { key: app.name, style: {
            display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "12px 0", borderBottom: "1px solid var(--dsw-alias-border-l3)",
          } },
          createElement("div", { style: { flex: "1 1 220px" } }, createElement("strong", null, app.title),
            createElement("p", { style: { margin: "4px 0 0", color: "var(--dsw-alias-label-secondary)" } }, app.description)),
          button(enabled ? "打开" : "启用", () => enabled ? actions.open(app) : actions.enable?.(app)),
          app.detail_url && button("查看详情", () => { void openWeb(app.detail_url!); }),
          enabled && app.delivery === "optional" && button(confirmDisable === app.name ? "确认停用" : "停用",
            () => actions.disable?.(app, confirmDisable === app.name))))),
      !mine && !index && !state.busy && overview.data?.me && !visible.length && createElement("p", null, "没有匹配的企业应用。"),
      notice && createElement("p", { role: "status" }, notice));
  };
  const StoreFront = ({ children }: { children: any }) => createElement(AppList, null, children);
  const InstalledApps = () => createElement(AppList, { mine: true });

  const WorkbenchPage = () => {
    const overview = useOverview();
    const connected = Boolean(overview.data?.me);
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const opening = useRef(false);
    const show = async () => {
      if (opening.current) return;
      opening.current = true;
      setNotice("");
      setBusy(true);
      try {
        await refresh();
        const layout = ctx.get("layout");
        if (layout?.panelInfo.getSnapshot().activePanelId !== "ent-workbench") return;
        const app = snapshot.apps.find(item => item.name === "workbench");
        if (!app) throw new Error("当前企业连接未提供工作台");
        const known = snapshot.bindings[app.name]?.sessionId;
        const sessions = ctx.sessions.list.getSnapshot();
        const archived = ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds;
        const id = known && sessions.byId?.[known] && !archived?.includes(known) ? known : await createSession(ctx);
        if (layout.panelInfo.getSnapshot().activePanelId !== "ent-workbench") return;
        if (id !== known) await bind(app, id);
        await openSession(ctx, id);
        if (!await workbenchOpener?.(app, id, true)) throw new Error("工作台没有打开，请重试");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "工作台没有打开");
      } finally {
        opening.current = false;
        setBusy(false);
      }
    };
    useEffect(() => { if (connected) void show(); }, [connected]);
    return createElement("section", { style: { padding: 28 } }, createElement("h1", null, "工作台"),
      busy ? createElement("p", { role: "status" }, "正在打开工作台…") : connected
        ? createElement("button", { type: "button", onClick: () => void show() }, "打开工作台")
        : createElement("p", null, "登录企业账号后可打开工作台。"),
      notice && createElement("p", { role: "alert" }, notice));
  };

  let capabilitySurface = false;
  ctx.slots.inject("plugins.page.content", () => {
    capabilitySurface = true;
    return ctx.slots.register({ name: "plugins.page.content", id: "ent-capability-center" }, CapabilityPage);
  });
  ctx.slots.inject("plugins.market.content", () => ctx.slots.register({
    name: "plugins.market.content", id: "ent-app-store",
  }, StoreFront));
  ctx.slots.inject("plugins.installed.extra", () => ctx.slots.register({
    name: "plugins.installed.extra", id: "ent-installed-apps",
  }, InstalledApps));
  ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "ent-workbench" }, WorkbenchPage));
  ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
    name: "sidebar.panellist", id: "ent-workbench", order: -10, label: "工作台",
  }, () => createElement("span", { "aria-hidden": true }, "◇")));
  ctx.slots.inject("conversation.header.leading", () => ctx.slots.register({
    name: "conversation.header.leading", id: "ent-expert-label",
  }, ExpertLabel));
  ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({ name: "sidebar.footer.action", id: "dsh-ent-apps", order: 30, label: "企业应用" },
    () => capabilitySurface ? null : createElement(AppsSection)));
  ctx.slots.inject("conversation.hero.options", () => ctx.slots.register({ name: "conversation.hero.options", id: "dsh-ent-apps", order: 100, label: "企业应用" },
    () => capabilitySurface ? null : createElement(HeroApps)));
  return {
    AppsPanel,
    appsNow: () => snapshot.apps,
    appsLoaded: () => loaded,
    loadApps: () => {
      started = true;
      return refresh();
    },
    subscribeApps: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setWorkbenchOpener: (opener: typeof workbenchOpener) => { workbenchOpener = opener; },
  };
}
