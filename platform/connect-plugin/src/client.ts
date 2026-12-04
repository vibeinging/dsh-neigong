import { createElement, useEffect, useState } from "react";
import { createTypertRemoteInfo } from "@deepseek-ai/dsh-typert-protocol";
import { z } from "zod";
import type { EnterpriseOverview, OverviewFailure } from "./overview.js";
import { enterpriseHeader, enterprisePanel, enterpriseTabId, registerEnterpriseStatus, type DoctorViewData } from "./status-view.js";
import { registerApps } from "./apps-client.js";
import { registerWorkbench } from "./workbench-client.js";
import { registerVotes } from "./votes.js";
import { registerEntSave } from "./ee-save.js";
import { registerServerSettings } from "./settings-view.js";
import { registerTurnWrites } from "./turn-writes-client.js";

export const inject = ["slots", "remote", "sidebarRightTabs", "sidebarRight", "sessions", "conversation", "workspaces"];

const jsonParameter = (name: string) => {
  const codec = { mode: "strict" as const, typeSymbol: "unknown", create: () => z.any() };
  return { name, source: "json" as const, codec, strictCodec: codec };
};

const clientRemote = createTypertRemoteInfo({
  package: "__ENT_CONNECT_PACKAGE__",
  methods: {
    "entEE/capabilities": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/connections": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/requestConnection": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/startExpert": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/expertLabel": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/setSkillSubscription": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/apps": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/availableApps": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/enableApp": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/disableApp": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/appBindings": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/bindApp": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/unbindApp": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/workbenchData": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/board": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/checklists": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/setChecklist": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/turnWrites": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/overview": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/login": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/doctor": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/serverSettings": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/testServer": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/saveServer": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/updatePlugin": { service: "entEE", parameters: [], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/webLink": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/insertFormRow": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/writeTableRow": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
    "entEE/vote": { service: "entEE", parameters: [jsonParameter("request")], result: { mode: "strict", typeSymbol: "unknown", create: () => z.any() }, invocation: { kind: "direct" } },
  },
}, z);

function unwrapRemote(result: any): any {
  if (result && typeof result === "object") {
    if (result.error) throw new Error(typeof result.error === "string" ? result.error : result.error.message || "企业远程调用失败");
    if (result.ok === false) throw new Error("企业远程调用失败");
    if ("value" in result) return result.value;
  }
  return result;
}

interface OverviewSnapshot {
  data?: EnterpriseOverview;
  failed: boolean;
  failure?: OverviewFailure;
  busy: boolean;
}

const OVERVIEW_TIMEOUT_MS = 20_000;
/** 没登录时每隔几秒看一次登录状态：在浏览器里确认授权后，不用重开终端就能看到已登录。 */
export const LOGIN_POLL_MS = 5_000;

function createOverviewStore(remote: any) {
  let snapshot: OverviewSnapshot = { failed: false, busy: false };
  let inflight = false;
  const listeners = new Set<() => void>();
  const loginListeners = new Set<() => void>();
  const update = (patch: Partial<OverviewSnapshot>) => {
    const wasIn = !!snapshot.data?.me;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
    if (!wasIn && snapshot.data?.me) for (const listener of loginListeners) listener();
  };
  /** quiet：后台轮询用，不把界面切到「忙」，免得按钮每 5 秒闪一下。 */
  const refresh = async (quiet = false) => {
    if (inflight) return;
    inflight = true;
    if (!quiet) update({ busy: true });
    try {
      const data = unwrapRemote(await Promise.race([
        remote.overview(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("读取企业账号超时")), OVERVIEW_TIMEOUT_MS)),
      ]));
      update(data?.me ? { data, failed: false, failure: undefined } : { failed: true, failure: data?.failure });
    } catch {
      update({ failed: true, failure: undefined });
    } finally {
      inflight = false;
      if (!quiet) update({ busy: false });
    }
  };
  /** 没登录、并且有界面在看时，静默再查一次；页面在后台时不查。 */
  const pollLogin = () => {
    if (snapshot.data?.me || !listeners.size) return;
    if (typeof document !== "undefined" && document.hidden) return;
    void refresh(true);
  };
  const use = () => {
    const [local, setLocal] = useState(snapshot);
    useEffect(() => {
      const listener = () => setLocal(snapshot);
      listeners.add(listener);
      listener();
      if (!snapshot.data) void refresh();
      return () => { listeners.delete(listener); };
    }, []);
    return { ...local, hasData: () => !!snapshot.data, setBusy: (busy: boolean) => update({ busy }), refresh: () => refresh() };
  };
  const onLogin = (listener: () => void) => {
    loginListeners.add(listener);
    return () => { loginListeners.delete(listener); };
  };
  return { use, refresh: () => refresh(), pollLogin, onLogin };
}

export async function apply(ctx: any): Promise<void> {
  await ctx.remote.$mount(clientRemote);
  ctx.inject(["remote.entEE"], async (remoteCtx: any) => {
    const remote = remoteCtx.remote.entEE;
    const overview = createOverviewStore(remote);
    // 设置页不等品牌：连不上 dsh-neigong 时正是要靠它改地址
    registerServerSettings(ctx, { createElement, useState: useState as any, useEffect, remote, unwrapRemote, label: "dsh-ent", onSaved: () => void overview.refresh() });
    const useOverview = (_remote?: any) => overview.use();
    const apps = registerApps(ctx, remote, useOverview, unwrapRemote);
    // 登录状态轮询跟着插件生命周期走；一登录上就重新拉企业应用（不等 60 秒的目录轮询）
    ctx.effect(() => {
      const timer = setInterval(overview.pollLogin, LOGIN_POLL_MS);
      const off = overview.onLogin(() => void apps.loadApps());
      return () => { clearInterval(timer); off(); };
    });
    const { AppsPanel } = apps;
    const workbench = registerWorkbench(ctx, { remote, unwrapRemote, appsNow: apps.appsNow, appsLoaded: apps.appsLoaded, loadApps: apps.loadApps, subscribeApps: apps.subscribeApps });
    apps.setWorkbenchOpener(workbench.openWorkbench);
    registerVotes(ctx, remote, unwrapRemote);
    registerEntSave(ctx);
    // 一轮末尾的「已留痕」提示不能拖死后面的功能：宿主没有这个槽位时 inject 会一直等着，不会抛错
    try {
      registerTurnWrites(ctx, remote, unwrapRemote);
    } catch {
      // 宿主不认这个槽位
    }
    // 服务端不再下发 Agent 终端的品牌外观，面板标题用通用称呼
    const org = "企业";

    const EnterprisePanel = () => {
      const state = useOverview(remote);
      const [notice, setNotice] = useState("");
      const [doctor, setDoctor] = useState<DoctorViewData | undefined>(undefined);
      // 轮询发现已登录：去掉「请在浏览器确认」这类过时的提示
      const loggedIn = !!state.data?.me;
      useEffect(() => { if (loggedIn) setNotice(""); }, [loggedIn]);
      const login = async () => {
        state.setBusy(true);
        try {
          const result = unwrapRemote(await remote.login());
          setNotice(result?.text || "请在浏览器完成企业登录。");
          // 之后由全局的登录轮询（每 5 秒）发现登录成功
        } catch {
          setNotice("发起登录失败，请检查网络后重试。");
        } finally {
          state.setBusy(false);
        }
      };
      const diagnose = async () => {
        state.setBusy(true);
        try {
          setDoctor(unwrapRemote(await remote.doctor()));
        } catch {
          setNotice("诊断失败，请检查网络后重试。");
        } finally {
          state.setBusy(false);
        }
      };
      const refresh = () => {
        setNotice("");
        setDoctor(undefined);
        void state.refresh();
      };
      return enterprisePanel(createElement, org, { ...state, notice, doctor }, { login: () => void login(), refresh, doctor: () => void diagnose() }, AppsPanel);
    };
    const EnterpriseHeader = () => {
      const state = useOverview(remote);
      const onClick = () => {
        ctx.sidebarRight.openTab("ent-enterprise");
        if (state.failed) void remote.login().catch(() => undefined);
      };
      return enterpriseHeader(createElement, state.data, state.failed, onClick);
    };
    registerEnterpriseStatus(ctx, org, EnterprisePanel, EnterpriseHeader);
  });
}
