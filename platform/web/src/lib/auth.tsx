import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { api, ApiError, setConsoleForbiddenHandler, setUnauthorizedHandler, type Me } from "./api";
import { useTranslation } from "react-i18next";

const AUTH_CHANNEL = "ent-auth";
const AUTH_STORAGE_KEY = "dsh-ent:auth-event";

type AuthSyncEvent = {
  type: "login" | "logout";
  tabId: string;
  at: number;
};

interface Auth {
  user: Me | null;
  /** 首次加载时正在确认会话。 */
  loading: boolean;
  /** 服务端连不上或降权退回等非 401 错误。 */
  error: string | null;
  /** 本次没有用户是因为主动退出：登录后不回到上一个人的页面。 */
  loggedOut: boolean;
  login: (username: string, password: string) => Promise<Me>;
  authorizeLogin: (username: string, password: string) => Promise<Me>;
  acceptSession: (user: Me) => void;
  /** 拥有任一权限点（超级管理员总是 true）；不传参数表示只要登录。 */
  can: (...codes: string[]) => boolean;
  /** 角色或权限被修改后重新拉取。 */
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  /** 会话已在服务端失效（如修改密码后），只清本地状态并广播给其他标签页。 */
  clear: () => void;
}

const Ctx = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loggedOut, setLoggedOut] = useState(false);
  const tabIdRef = useRef(`tab-${Math.random().toString(36).slice(2)}-${Date.now()}`);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const broadcast = useCallback((type: AuthSyncEvent["type"]) => {
    const payload: AuthSyncEvent = { type, tabId: tabIdRef.current, at: Date.now() };
    try {
      channelRef.current?.postMessage(payload);
    } catch {
      // BroadcastChannel 不可用时回退到 storage 事件
    }
    try {
      window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 隐私模式或受限环境忽略
    }
  }, []);

  const handleDemotedSession = useCallback(
    (msg: string) => {
      setUser(null);
      setLoggedOut(true);
      setError(msg);
      broadcast("logout");
      void api.logout().catch(() => {});
    },
    [broadcast],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    setConsoleForbiddenHandler(handleDemotedSession);
    api
      .me()
      .then((me) => {
        setUser(me);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) return;
        if (e instanceof ApiError && e.status === 403) {
          // 已被降权或无效的旧会话 Cookie，顺手清理掉，避免用户被困在登录错误里
          void api.logout().catch(() => {});
          setError(e.message);
          return;
        }
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setLoading(false));
    return () => {
      setUnauthorizedHandler(null);
      setConsoleForbiddenHandler(null);
    };
  }, [handleDemotedSession]);

  // 多标签页登录/退出同步：一个标签页登出或切换账号时，其余打开的后台标签页立即同步状态
  useEffect(() => {
    const onRemoteEvent = (ev: AuthSyncEvent | null) => {
      if (!ev || ev.tabId === tabIdRef.current) return;
      if (ev.type === "logout") {
        setLoggedOut(true);
        setUser(null);
        setError(null);
      } else if (ev.type === "login") {
        api
          .me()
          .then((me) => {
            setUser(me);
            setError(null);
            setLoggedOut(false);
          })
          .catch(() => {});
      }
    };

    let ch: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        ch = new BroadcastChannel(AUTH_CHANNEL);
        ch.onmessage = (msg) => onRemoteEvent((msg.data ?? null) as AuthSyncEvent | null);
        channelRef.current = ch;
      } catch {
        ch = null;
      }
    }

    const onStorage = (e: StorageEvent) => {
      if (e.key !== AUTH_STORAGE_KEY || !e.newValue) return;
      try {
        onRemoteEvent(JSON.parse(e.newValue) as AuthSyncEvent);
      } catch {
        // ignore malformed storage payloads
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      if (ch) {
        ch.close();
        if (channelRef.current === ch) channelRef.current = null;
      }
    };
  }, []);

  const acceptSession = useCallback(
    (u: Me) => {
      setUser(u);
      setError(null);
      setLoggedOut(false);
      broadcast("login");
    },
    [broadcast],
  );

  const login = useCallback(
    async (username: string, password: string) => {
      const u = await api.login(username, password);
      acceptSession(u);
      return u;
    },
    [acceptSession],
  );

  const authorizeLogin = useCallback(
    async (username: string, password: string) => {
      const u = await api.authorizeLogin(username, password);
      acceptSession(u);
      return u;
    },
    [acceptSession],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      setLoggedOut(true);
      setUser(null);
      setError(null);
      broadcast("logout");
    }
  }, [broadcast]);

  const clear = useCallback(() => {
    setUser(null);
    broadcast("logout");
  }, [broadcast]);

  const can = useCallback(
    (...codes: string[]) => !!user && !user.auth_only && (user.is_super || codes.length === 0 || codes.some((c) => user.permissions.includes(c))),
    [user],
  );

  const refresh = useCallback(async () => {
    setUser(await api.me());
  }, []);

  return (
    <Ctx.Provider value={{ user, loading, error, loggedOut, login, authorizeLogin, acceptSession, logout, clear, can, refresh }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const a = useContext(Ctx);
  if (!a) throw new Error("useAuth must be used inside AuthProvider");
  return a;
}

/** 未登录跳到登录页，登录后回到原地址。 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading, loggedOut } = useAuth();
  const loc = useLocation();
  const { t } = useTranslation();
  if (loading) {
    return <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">{t("shell.loadingAuth")}</div>;
  }
  if (!user) {
    if (loggedOut) return <Navigate to="/login" replace />;
    // 带上 #L5-8：从 Agent 终端里点文档出处进来、登录后还要高亮那几行
    const next = encodeURIComponent(loc.pathname + loc.search + loc.hash);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return children;
}
