import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, toPlugin } from "./api";
import { useAuth } from "./auth";
import { org } from "./organization";
import type { Plugin, Settings } from "./types";
import i18n from "../i18n";

/** 与服务端 store.DefaultSettings 一致；登录前、或接口还没返回时用它。 */
export const defaultSettings: Settings = {
  orgName: "",
  baseUrl: "",
  scope: "@company",
  admissionMode: "allowlist",
  scoring: {
    enabled: true,
    showUpstreamScore: true,
    allowEmployeeRating: true,
    minPreloadScore: 60,
  },
  upstream: {
    mode: "online",
    dshfindFeed: true,
    registry: "npmmirror",
    customRegistry: "",
    readOnlySources: [],
    autoSync: "review",
  },
  distribution: {
    enabled: true,
    autoSync: "notify",
    keepVersions: 3,
    offerDmg: false,
    pushMode: "notify",
    pushNote: "",
  },
  brand: {
    enabled: false,
    name: "",
    logoRev: "",
    logoShape: "circle",
  },
  auth: "local",
  connect: {
    enabled: true,
    model: true,
    defaultModel: "",
    market: true,
    installRequired: true,
    pollSeconds: 60,
    deviceTokenDays: 7,
    allowManualTokens: true,
    agentEnabled: true,
    refreshTokens: false,
    upgradeRequired: true,
    requireSigned: false,
    refreshAccessMinutes: 60,
  },
  registry: {
    proxyMode: "cache",
    extraScopes: [],
    requireToken: true,
  },
};

interface Store {
  /** 系统设置（服务端）；修改后约 0.6 秒合并保存。 */
  settings: Settings;
  updateSettings: (patch: (s: Settings) => Settings) => void;
  /** 仅同步本地 settings 缓存，不触发 /api/admin/settings 防抖保存（用于专用子接口写回）。 */
  syncSettings: (patch: (s: Settings) => Settings) => void;
  resetSettings: () => void;
  /** 员工可见的已上架能力（/api/catalog）。 */
  plugins: Plugin[];
  pluginsLoading: boolean;
  reloadPlugins: () => void;
  /** 审核队列里的版本数（有审核权限时）。 */
  pendingCount: number;
  /** 待审批的功能权限申请数（有角色与权限管理权限时）。 */
  pendingFeatureRequestsCount: number;
  reloadPending: () => void;
  /** 员工访问 dsh-neigong 的地址：设置里填了就用它，否则用当前页面地址。 */
  baseUrl: string;
  notify: (msg: string) => void;
}

const Ctx = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user, can } = useAuth();
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(true);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingFeatureRequestsCount, setPendingFeatureRequestsCount] = useState(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSettings = useRef<Partial<Settings>>({});
  const latest = useRef(settings);
  latest.current = settings;

  const userId = user && !user.auth_only ? user.id : 0;
  const canPortal = can("portal.view");
  const canReview = can("plugins.manage");
  const canDepartmentReview = !!user && !user.auth_only && !!user.can_review_department_apps;
  const canRoles = can("roles.manage");
  const pendingSequence=useRef(0);

  useEffect(() => {
    if (!userId) return;
    api.settings().then(setSettings, () => {});
  }, [userId]);

  const reloadPlugins = useCallback(() => {
    if (!userId || !canPortal) {
      setPlugins([]);
      setPluginsLoading(false);
      return;
    }
    setPluginsLoading(true);
    api
      .catalog()
      .then((cs) => setPlugins(cs.map(toPlugin)))
      .catch(() => setPlugins([]))
      .finally(() => setPluginsLoading(false));
  }, [userId, canPortal]);

  const reloadPending = useCallback(() => {
    const sequence=++pendingSequence.current;
    if (!userId || !(canReview || canDepartmentReview || canRoles)) {
      setPendingCount(0);
      setPendingFeatureRequestsCount(0);
      return;
    }
    Promise.all([
      canReview ? api.reviewQueue().catch(() => []) : [],
      canReview ? api.hubReview().catch(() => ({items:[],scopes:[]})) : {items:[],scopes:[]},
      canDepartmentReview ? org.queue().catch(() => ({items:[]})) : {items:[]},
      canRoles ? api.adminFeatureRequests("pending").catch(() => []) : [],
    ]).then(
      ([q,h,d,fr]) => {
        if(sequence!==pendingSequence.current) return;
        setPendingCount(q.length+h.items.length+h.scopes.length+d.items.length);
        setPendingFeatureRequestsCount(fr.length);
      },
      () => {},
    );
  }, [userId, canReview, canDepartmentReview, canRoles]);

  useEffect(reloadPlugins, [reloadPlugins]);
  useEffect(reloadPending, [reloadPending]);

  const save = useCallback((next: Settings, previous: Settings) => {
    for (const key of Object.keys(next) as (keyof Settings)[]) {
      if (next[key] !== previous[key]) Object.assign(pendingSettings.current, { [key]: next[key] });
    }
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      const changes = pendingSettings.current;
      pendingSettings.current = {};
      if (Object.keys(changes).length === 0) return;
      api.saveSettings(changes).then(
        (saved) => {
          // 期间又改了别的就不覆盖，等下一次保存
          if (latest.current === next) {
            latest.current = saved;
            setSettings(saved);
          }
          toast(i18n.t("common.saved"), { id: "settings-saved", duration: 1800 });
        },
        (e: Error) => toast(i18n.t("registry.settingsSaveFailed", { msg: e.message })),
      );
    }, 600);
  }, []);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (saveTimer.current && Object.keys(pendingSettings.current).length > 0) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, []);

  const store: Store = {
    settings,
    updateSettings: (patch) => {
      const prev = latest.current;
      const next = patch(prev);
      latest.current = next;
      setSettings(next);
      save(next, prev);
    },
    syncSettings: (patch) => {
      const next = patch(latest.current);
      latest.current = next;
      setSettings(next);
    },
    resetSettings: () => {
      const prev = latest.current;
      latest.current = defaultSettings;
      setSettings(defaultSettings);
      save(defaultSettings, prev);
    },
    plugins,
    pluginsLoading,
    reloadPlugins,
    pendingCount,
    pendingFeatureRequestsCount,
    reloadPending,
    baseUrl: (settings.baseUrl || window.location.origin).replace(/\/$/, ""),
    notify: (msg) => void toast(msg),
  };

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

export function useStore() {
  const s = useContext(Ctx);
  if (!s) throw new Error("useStore must be used inside StoreProvider");
  return s;
}

/** 评分相关 UI 统一走这里判断，避免各页面各自读开关读出不一致。 */
export function useScoring() {
  const { scoring } = useStore().settings;
  return {
    upstream: scoring.enabled && scoring.showUpstreamScore,
    rating: scoring.enabled && scoring.allowEmployeeRating,
    any: scoring.enabled && (scoring.showUpstreamScore || scoring.allowEmployeeRating),
    minPreloadScore: scoring.minPreloadScore,
  };
}
