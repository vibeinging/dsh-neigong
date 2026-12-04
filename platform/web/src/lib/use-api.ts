import { useCallback, useEffect, useRef, useState } from "react";

export const ADMIN_MUTATED_EVENT = "dsh-admin-mutated";

/** 通知当前页面的 useApi 静默刷新数据（例如 AI 助手确认执行写操作后）。 */
export function notifyAdminMutated() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ADMIN_MUTATED_EVENT));
  }
}

/** 加载一次接口数据，提供 reload；组件卸载或重新加载后，过期的响应会被丢弃。 */
export function useApi<T>(fn: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const fetchNow = useCallback((silent: boolean) => {
    const id = ++seq.current;
    if (!silent) setLoading(true);
    fnRef
      .current()
      .then((d) => {
        if (id === seq.current) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (id === seq.current && !silent) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (id === seq.current) setLoading(false);
      });
  }, []);

  const reload = useCallback(() => fetchNow(false), [fetchNow]);

  useEffect(() => {
    fetchNow(false);
    const onMutated = () => fetchNow(true);
    window.addEventListener(ADMIN_MUTATED_EVENT, onMutated);
    return () => {
      seq.current++;
      window.removeEventListener(ADMIN_MUTATED_EVENT, onMutated);
    };
  }, [fetchNow]);

  return { data, error, loading, reload };
}

/** 执行一个写操作，期间禁用按钮，失败时返回错误信息。 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
    setBusy(true);
    try {
      return { ok: true, value: await fn() };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, run };
}
