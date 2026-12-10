import path from "node:path";
import os from "node:os";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import fs, { constants, createWriteStream } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:http";
//#region lib/types/config.js
function normalizeConfig(input) {
	const base = String(input.base ?? "").trim().replace(/\/+$/, "");
	if (base && !/^https?:\/\//.test(base)) throw new Error("[dsh-neigong] base 必须是 http(s) 地址");
	return {
		base,
		org: input.org || "企业",
		serverName: input.serverName || "ent",
		tokenRef: input.tokenRef || "ENT_TOKEN",
		autoInstall: input.autoInstall !== false,
		pollSeconds: Math.max(15, Number(input.pollSeconds) || 60),
		version: input.version || "dev",
		scopes: Array.isArray(input.scopes) ? input.scopes.filter((s) => typeof s === "string" && s.startsWith("@")) : []
	};
}
function dshHome() {
	return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}
/**
* 企业源配置写在哪个 .npmrc：Agent 终端跑 pnpm 时的工作目录是 profile 目录，profile 里的 .npmrc 只对终端生效，
* 不影响员工自己的 npm / pnpm。宿主没有提供 profileContext 时才退回用户级 .npmrc。
*/
function npmrcPath(ctx) {
	const dir = ctx.get("profileContext")?.dir;
	if (typeof dir === "string" && dir) return path.join(dir, ".npmrc");
	return process.env.NPM_CONFIG_USERCONFIG || path.join(os.homedir(), ".npmrc");
}
/** dsh-neigong 在 .npmrc 里管的几行：各企业作用域指向 dsh-neigong 源，以及源的令牌。键 → 值。 */
function npmrcEntries(config, token) {
	const registry = `${config.base}/npm/`;
	const entries = /* @__PURE__ */ new Map();
	for (const scope of config.scopes) entries.set(`${scope}:registry`, registry);
	entries.set(`${registry.replace(/^https?:/, "")}:_authToken`, token);
	return entries;
}
//#endregion
//#region lib/types/app-bindings.js
var AppBindings = class {
	file;
	sequence = 0;
	warningMessage = "";
	constructor(file = path.join(dshHome(), "dsh-ent", "apps.json")) {
		this.file = file;
	}
	list() {
		return this.read().bindings;
	}
	warning() {
		return this.warningMessage;
	}
	bind(name, sessionId) {
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 48) throw new Error("微应用名不合法");
		if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) throw new Error("会话 id 不合法");
		const bindings = this.list();
		bindings[name] = {
			sessionId: sessionId.trim(),
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		this.write(bindings);
		return bindings;
	}
	unbind(name) {
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 48) throw new Error("微应用名不合法");
		const bindings = this.list();
		delete bindings[name];
		this.write(bindings);
		return bindings;
	}
	read() {
		this.warningMessage = "";
		if (!fs.existsSync(this.file)) return {
			version: 1,
			bindings: {}
		};
		try {
			const value = JSON.parse(fs.readFileSync(this.file, "utf8"));
			if (value?.version !== 1 || !value.bindings || typeof value.bindings !== "object" || Array.isArray(value.bindings)) throw new Error("invalid");
			const bindings = {};
			for (const [name, binding] of Object.entries(value.bindings)) {
				const sessionId = binding?.sessionId;
				const updatedAt = binding?.updatedAt;
				if (typeof sessionId === "string" && sessionId && typeof updatedAt === "string") bindings[name] = {
					sessionId,
					updatedAt
				};
			}
			return {
				version: 1,
				bindings
			};
		} catch {
			this.warningMessage = `微应用会话绑定文件已损坏，已按空绑定处理（${this.file}）`;
			return {
				version: 1,
				bindings: {}
			};
		}
	}
	write(bindings) {
		fs.mkdirSync(path.dirname(this.file), {
			recursive: true,
			mode: 448
		});
		const temp = `${this.file}.${process.pid}.${++this.sequence}.tmp`;
		try {
			fs.writeFileSync(temp, JSON.stringify({
				version: 1,
				bindings
			}, null, 2) + "\n", { mode: 384 });
			fs.renameSync(temp, this.file);
			fs.chmodSync(this.file, 384);
			this.warningMessage = "";
		} finally {
			if (fs.existsSync(temp)) fs.unlinkSync(temp);
		}
	}
};
//#endregion
//#region lib/types/app-sessions.js
function registerAppSessions(ctx, directory, http) {
	const root = path.join(dshHome(), "dsh-ent");
	const records = path.join(root, "app-sessions");
	const bindings = (owner) => {
		if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error("无法确认企业账号");
		return new AppBindings(path.join(root, "accounts", owner, "apps.json"));
	};
	function record(id) {
		if (!/^session-[a-f0-9-]{36}$/.test(id)) return;
		try {
			return JSON.parse(fs.readFileSync(path.join(records, id), "utf8"));
		} catch (error) {
			if (error.code === "ENOENT") return void 0;
			if (error instanceof SyntaxError) return void 0;
			throw error;
		}
	}
	const fetchAppContent = async (name) => {
		if (!http) return "";
		try {
			const response = await http.fetch(`/api/agent/skills/${encodeURIComponent(name)}`, {}, 15e3);
			if (!response.ok) return "";
			const body = await response.json();
			return typeof body?.content === "string" ? body.content : "";
		} catch {
			return "";
		}
	};
	const changed = () => /* @__PURE__ */ new Error("企业账号已切换，请重新打开应用");
	const matches = (owner, name, id) => {
		const saved = record(id);
		return saved?.owner === owner && saved.name === name;
	};
	const legacy = new Set(Object.values(new AppBindings().list()).map((binding) => binding.sessionId));
	ctx.on("api-session/reserved", (id) => {
		if (record(id) || legacy.has(id)) return true;
	});
	ctx.on("api-session/filter-visible", async (ids, hidden) => {
		const owned = ids.map((id) => ({
			id,
			saved: record(id)
		})).filter((row) => row.saved);
		if (!owned.length) return;
		const owner = await directory().then((current) => current.owner, () => "");
		for (const row of owned) if (row.saved?.owner !== owner) hidden.add(row.id);
	});
	ctx.on("agent/pre-step", async ({ agent }, next) => {
		const saved = record(agent.id);
		if (saved && saved.owner !== (await directory()).owner) throw changed();
		return next();
	});
	const prompt = ctx.get("systemPrompt");
	if (prompt && typeof prompt.section === "function") ctx.effect(() => prompt.section({
		name: "dsh-ent:app",
		order: 1e4,
		interpolate: false,
		text: ({ agent }) => agent ? record(agent.id)?.content ?? "" : ""
	}));
	return {
		bindings,
		matches,
		binding: (id) => record(id),
		isAppSession: (id) => !!record(id) || legacy.has(id),
		ownerOf: (id) => record(id)?.owner ?? "",
		label: (id) => {
			const saved = record(id);
			if (!saved?.title) return null;
			return {
				name: saved.name,
				title: saved.title,
				version: saved.version ?? 1,
				owner: saved.owner,
				dedicated: false
			};
		},
		async open({ owner, name, workspaceId, resumeId }) {
			const current = await directory();
			if (owner !== current.owner) throw changed();
			const app = current.apps.find((item) => item.name === name && item.launch !== "dedicated");
			if (!app) throw new Error("当前账号没有这个应用");
			const store = bindings(owner);
			if (resumeId && store.list()[name]?.sessionId === resumeId && matches(owner, name, resumeId)) {
				const saved = record(resumeId);
				if (saved && saved.version === app.version) {
					if (!saved.content || !saved.title || saved.asset_id !== app.asset_id || JSON.stringify(saved.document_sources ?? null) !== JSON.stringify(app.document_sources ?? null)) {
						const content = saved.content || await fetchAppContent(name);
						const updated = {
							owner,
							name,
							title: saved.title || app.title,
							version: app.version,
							...app.asset_id ? { asset_id: app.asset_id } : {},
							...app.document_sources?.length ? { document_sources: app.document_sources } : {},
							...content ? { content } : {}
						};
						const file = path.join(records, resumeId);
						const tmp = `${file}.${process.pid}.tmp`;
						fs.writeFileSync(tmp, JSON.stringify(updated), { mode: 384 });
						fs.renameSync(tmp, file);
					}
					return resumeId;
				}
			}
			const sessions = ctx.get("sessionController");
			if (!sessions) throw new Error("请升级 Agent 后打开企业应用");
			const content = await fetchAppContent(name);
			const id = `session-${randomUUID()}`;
			const payload = {
				owner,
				name,
				title: app.title,
				version: app.version,
				...app.asset_id ? { asset_id: app.asset_id } : {},
				...app.document_sources?.length ? { document_sources: app.document_sources } : {},
				...content ? { content } : {}
			};
			fs.mkdirSync(records, {
				recursive: true,
				mode: 448
			});
			const file = path.join(records, id);
			fs.writeFileSync(file, JSON.stringify(payload), {
				mode: 384,
				flag: "wx"
			});
			try {
				if ((await sessions.create({
					sessionId: id,
					workspaceId
				})).sessionId !== id) throw new Error("宿主未能创建独立的应用会话");
				if (owner !== (await directory()).owner) throw changed();
				store.bind(name, id);
				return id;
			} catch (error) {
				fs.rmSync(file, { force: true });
				throw error;
			}
		}
	};
}
//#endregion
//#region lib/types/doctor.js
function compareNumericStrings(a, b) {
	const na = a.replace(/^0+/, "") || "0";
	const nb = b.replace(/^0+/, "") || "0";
	if (na.length !== nb.length) return na.length - nb.length;
	return na < nb ? -1 : na > nb ? 1 : 0;
}
/** 按 SemVer 2.0 比较两个版本（剥离 +build 元数据，按段数字比较预发布号），a 比 b 新返回正数。 */
function compareVersions(a, b) {
	const parse = (v) => {
		const cleaned = v.trim().replace(/^[vV]/, "");
		const plus = cleaned.indexOf("+");
		const noBuild = plus >= 0 ? cleaned.slice(0, plus) : cleaned;
		const dash = noBuild.indexOf("-");
		const core = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
		const pre = dash >= 0 ? noBuild.slice(dash + 1) : "";
		return {
			nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0),
			pre
		};
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d) return d;
	}
	if (x.pre === y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	const xs = x.pre.split(".");
	const ys = y.pre.split(".");
	const isDigits = (s) => /^\d+$/.test(s);
	for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
		const xi = xs[i];
		const yi = ys[i];
		if (xi === yi) continue;
		const xNum = isDigits(xi);
		const yNum = isDigits(yi);
		if (xNum && yNum) return compareNumericStrings(xi, yi);
		if (xNum !== yNum) return xNum ? -1 : 1;
		return xi < yi ? -1 : 1;
	}
	return xs.length - ys.length;
}
async function runLocalDoctor(ctx, config, tokens, http, bridge, bindings, desktopUpdate) {
	const checks = [];
	const add = (check) => checks.push(check);
	if (bindings?.warning()) add({
		id: "app_bindings",
		status: "warn",
		title: bindings.warning(),
		fix: "重新打开微应用会建立新绑定；原损坏文件无需手动删除"
	});
	const current = await tokens.resolve();
	if (!current?.value) {
		add({
			id: "credential",
			status: "fail",
			title: "本机没有企业登录凭据",
			fix: "打开工作台，使用企业账号登录"
		});
		return {
			summary: summarize(checks),
			checks
		};
	}
	const refresh = await tokens.resolveRefresh();
	add({
		id: "credential",
		status: "ok",
		title: "本机有企业登录凭据",
		detail: `来源：${current.source}${refresh ? " · 自动续期" : ""}`
	});
	const refreshError = tokens.refreshState().lastError;
	if (refresh && refreshError) add({
		id: "refresh",
		status: "warn",
		title: "上一次自动续期没有成功",
		detail: refreshError,
		fix: "网络恢复后会自己再试；一直不行就在工作台重新登录"
	});
	let reachable = true;
	try {
		const response = await http.fetch("/api/agent/whoami");
		if (response.ok) {
			const me = await response.json();
			const until = me.refresh_expires_at ?? me.expires_at;
			const days = until ? (new Date(until).getTime() - Date.now()) / 864e5 : Infinity;
			add(days < 7 ? {
				id: "token",
				status: "warn",
				title: `登录将在 ${Math.max(0, Math.ceil(days))} 天内到期`,
				detail: me.username,
				fix: "到期前在工作台重新登录"
			} : {
				id: "token",
				status: "ok",
				title: `已登录 ${me.username}（${me.department}）`
			});
		} else {
			const body = await response.json().catch(() => null);
			if (response.status === 401) add({
				id: "token",
				status: "fail",
				title: "企业登录已失效",
				detail: body?.code ?? "HTTP 401",
				fix: "在工作台重新登录"
			});
			else add({
				id: "token",
				status: "fail",
				title: `读取企业账号失败（HTTP ${response.status}）`,
				detail: "dsh-neigong 可能正在重启或暂时不可用；不是登录失效，稍后再试",
				fix: "稍等片刻重新运行诊断；持续失败请检查服务端状态"
			});
		}
	} catch {
		reachable = false;
		add({
			id: "token",
			status: "fail",
			title: `连不上 dsh-neigong（${config.base}）`,
			fix: "检查网络或 VPN；地址不对的话在 Agent 终端的「设置 → 企业连接」里改成浏览器能打开的 dsh-neigong 地址并测试"
		});
	}
	const npmrc = npmrcState(ctx, config, current.value);
	add(npmrc === "ok" ? {
		id: "npmrc",
		status: "ok",
		title: "Agent 终端的 .npmrc 里企业源配置与当前登录一致",
		detail: npmrcPath(ctx)
	} : {
		id: "npmrc",
		status: "warn",
		title: npmrc === "missing" ? "Agent 终端的 .npmrc 里缺少企业 npm 源配置" : "Agent 终端的 .npmrc 里企业源令牌与当前登录不一致",
		detail: `${npmrcPath(ctx)}；装企业插件会因 401 失败`,
		fix: "重启 Agent 终端或重新登录会自动同步"
	});
	if (!reachable) return {
		summary: summarize(checks),
		checks
	};
	let models = [];
	try {
		const response = await http.fetch("/v1/models");
		if (response.ok) models = (await response.json()).data.map((m) => m.id);
		add(models.length ? {
			id: "models",
			status: "ok",
			title: `可用模型 ${models.join("、")}`
		} : {
			id: "models",
			status: "fail",
			title: response.ok ? "没有可用的模型" : `读取模型列表失败（HTTP ${response.status}）`,
			fix: "联系管理员开通模型权限"
		});
	} catch {
		add({
			id: "models",
			status: "fail",
			title: "读取模型列表失败"
		});
	}
	let server;
	try {
		const result = await bridge.callTool("ent_doctor", { action: "check" });
		if (!result?.isError) server = JSON.parse(result.content[0].text);
	} catch {}
	if (server) {
		for (const c of server.checks ?? []) add({
			...c,
			id: `server.${c.id}`
		});
		if (server.default_model && models.length && !models.includes(server.default_model)) add({
			id: "default_model",
			status: "warn",
			title: `企业默认模型 ${server.default_model} 不在你的可用列表里`,
			fix: "在 Agent 终端里改选可用的模型"
		});
		if (server.connect_version && config.version !== "dev") add(compareVersions(server.connect_version, config.version) > 0 ? {
			id: "plugin_version",
			status: "warn",
			title: `接入插件有新版本 ${server.connect_version}（当前 ${config.version}）`,
			fix: "在 Agent 终端的「设置 → 企业连接」点「更新到最新版」，装好后重启 Agent 终端"
		} : {
			id: "plugin_version",
			status: "ok",
			title: `接入插件 ${config.version} 已是最新`
		});
		const manager = ctx.get("pluginManager");
		if (manager && (server.required_plugins ?? []).length) try {
			const have = new Set((await manager.listBundles()).filter((b) => b.installed || b.enabled).map((b) => b.name));
			const missing = server.required_plugins.map((p) => p.name).filter((n) => !have.has(n));
			add(missing.length ? {
				id: "required_plugins",
				status: "warn",
				title: `缺少必装插件 ${missing.join("、")}`,
				fix: "在 Agent 终端插件页安装，或重启 Agent 终端让接入插件自动安装"
			} : {
				id: "required_plugins",
				status: "ok",
				title: "必装插件都已安装"
			});
		} catch {}
	}
	add(bridge.status.error ? {
		id: "bridge",
		status: "fail",
		title: "企业工具同步失败",
		detail: bridge.status.error,
		fix: "检查网络；输入 /ee-status 看登录状态"
	} : {
		id: "bridge",
		status: "ok",
		title: `企业工具已同步（${bridge.status.tools} 个）`
	});
	const du = desktopUpdate?.status();
	if (du && du.mode !== "off" && du.updateAvailable && du.available) add({
		id: "desktop_version",
		status: "warn",
		title: `桌面端有推荐新版本 ${du.available.version}（当前 ${du.currentVersion}）`,
		detail: du.note || (du.download.state === "ready" ? "安装包已完成 SHA-512 校验，可直接打开安装" : void 0),
		fix: "在右侧「企业」面板或「设置 → 企业连接」下载并安装新版本"
	});
	return {
		summary: summarize(checks),
		checks
	};
}
function summarize(checks) {
	const fails = checks.filter((c) => c.status === "fail").length;
	const warns = checks.filter((c) => c.status === "warn").length;
	return fails ? `${fails} 项失败，${warns} 项需要注意` : warns ? `${warns} 项需要注意` : "全部正常";
}
/** 注册本机只读工具 ent_local_doctor。修复交给模型用 Agent 终端自带的文件 / shell 工具做（有终端自己的审批），这里不改任何文件。 */
function registerDoctor(ctx, config, tokens, http, bridge, bindings, pluginWarnings, desktopUpdate) {
	const dispose = ctx.tools.register({
		name: "ent_local_doctor",
		description: "检查这台电脑上 Agent 终端与企业工作台 dsh-neigong 的接入：登录凭据、令牌是否有效、.npmrc、接入插件版本、桌面端版本、必装插件、模型、企业工具同步，并附带服务端检查。只读，不修改任何东西。",
		parameters: {
			type: "object",
			properties: {}
		},
		output: {
			schema: {},
			render: (_args, value) => [{
				type: "text",
				text: JSON.stringify(value)
			}]
		},
		execute: async () => {
			const { checks } = await runLocalDoctor(ctx, config, tokens, http, bridge, bindings, desktopUpdate);
			for (const [index, title] of (pluginWarnings?.() ?? []).entries()) checks.push({
				id: `required_plugins.${index}`,
				status: "warn",
				title
			});
			return {
				summary: summarize(checks),
				checks
			};
		}
	});
	ctx.effect(() => dispose);
}
//#endregion
//#region lib/types/desktop-update.js
const execFileAsync = promisify(execFile);
function detectDesktopTarget(platform = process.platform, arch = process.arch) {
	if (platform === "darwin") {
		if (arch === "arm64") return "mac-arm64";
		if (arch === "x64") return "mac-x64";
		return;
	}
	if (platform === "win32" && (arch === "x64" || arch === "arm64")) return "win-x64";
}
function isNeigongDesktop(versions = process.versions, env = process.env) {
	if (!versions.electron) return false;
	return env.DSH_NEIGONG_DESKTOP === "1" || Boolean((env.DSH_DESKTOP_VERSION || "").trim());
}
function detectDesktopHostKind(versions = process.versions, env = process.env) {
	if (!versions.electron) return "cli";
	return isNeigongDesktop(versions, env) ? "neigong_desktop" : "upstream_dsh";
}
function detectDesktopVersion(versions = process.versions, env = process.env) {
	const explicit = (env.DSH_DESKTOP_VERSION || "").trim();
	if (explicit) return explicit;
	if (!versions.electron) return "";
	return (env.DSH_CLIENT_VERSION || env.DSH_VERSION || "").trim();
}
function sanitizeSegment(value) {
	const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
	if (!cleaned || cleaned === "." || cleaned === "..") return "release";
	return cleaned;
}
function digestMatches(expected, actualBytes) {
	const want = expected.trim();
	if (!want) return true;
	if (actualBytes.toString("base64") === want) return true;
	if (actualBytes.toString("hex").toLowerCase() === want.toLowerCase()) return true;
	return false;
}
async function defaultOpenPath(filePath, platform) {
	if (platform === "darwin") {
		await execFileAsync("open", [filePath]);
		return;
	}
	if (platform === "win32") {
		await execFileAsync("explorer.exe", [filePath]);
		return;
	}
	await execFileAsync("xdg-open", [filePath]);
}
async function fileDigestMatches(filePath, expectedSha512) {
	const { createReadStream } = await import("node:fs");
	return new Promise((resolve) => {
		const hash = createHash("sha512");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", () => resolve(false));
		stream.on("end", () => resolve(digestMatches(expectedSha512, hash.digest())));
	});
}
var DesktopUpdateManager = class {
	config;
	http;
	platform;
	arch;
	versions;
	env;
	downloadRoot;
	openPathImpl;
	mode = "off";
	note = "";
	available;
	downloadState = { state: "idle" };
	inflight;
	epoch = 0;
	abortController;
	constructor(config, http, opts = {}) {
		this.config = config;
		this.http = http;
		this.platform = opts.platform ?? process.platform;
		this.arch = opts.arch ?? process.arch;
		this.versions = opts.versions ?? process.versions;
		this.env = opts.env ?? process.env;
		this.downloadRoot = opts.downloadDir ?? path.join(os.homedir(), "Downloads", "dsh-neigong-updates");
		this.openPathImpl = opts.openPath ?? ((filePath) => defaultOpenPath(filePath, this.platform));
	}
	cancelInflight() {
		this.epoch++;
		this.abortController?.abort();
		this.abortController = void 0;
		this.inflight = void 0;
	}
	clear() {
		this.cancelInflight();
		this.mode = "off";
		this.note = "";
		this.available = void 0;
		this.downloadState = { state: "idle" };
	}
	applyCatalog(catalog) {
		if (!catalog || catalog.mode === "off") {
			this.cancelInflight();
			this.mode = "off";
			this.note = "";
			this.available = void 0;
			this.downloadState = { state: "idle" };
			return;
		}
		const target = detectDesktopTarget(this.platform, this.arch);
		this.mode = catalog.mode === "auto_download" ? "auto_download" : "notify";
		this.note = (catalog.note ?? "").trim();
		const nextRelease = target ? catalog.releases?.[target] : void 0;
		const prev = this.available;
		this.available = nextRelease;
		if (!nextRelease) {
			this.cancelInflight();
			this.downloadState = { state: "idle" };
			return;
		}
		if (prev && (prev.id !== nextRelease.id || prev.version !== nextRelease.version || prev.sha512 !== nextRelease.sha512)) {
			this.cancelInflight();
			this.downloadState = { state: "idle" };
		}
		const current = this.status();
		if (this.mode === "auto_download" && current.updateAvailable && this.downloadState.state !== "downloading" && !(this.downloadState.state === "ready" && this.downloadState.releaseId === nextRelease.id)) this.download().catch(() => void 0);
	}
	status() {
		const hostKind = detectDesktopHostKind(this.versions, this.env);
		const managedHost = hostKind === "neigong_desktop";
		const target = detectDesktopTarget(this.platform, this.arch);
		const currentVersion = detectDesktopVersion(this.versions, this.env);
		const available = this.available;
		const updateAvailable = Boolean(managedHost && this.mode !== "off" && target && currentVersion && available && compareVersions(available.version, currentVersion) > 0);
		return {
			mode: this.mode,
			note: this.note,
			hostKind,
			managedHost,
			currentVersion,
			target,
			available,
			updateAvailable,
			download: { ...this.downloadState }
		};
	}
	resolveDownloadPath(release) {
		const raw = (release.download_url || "").trim();
		if (!raw) throw new Error("推荐版本缺少下载地址");
		if (raw.startsWith("/")) return raw;
		let parsed;
		try {
			parsed = new URL(raw);
		} catch {
			throw new Error("推荐版本下载地址格式无效");
		}
		if (!this.config.base) throw new Error("企业服务器地址未配置");
		const baseUrl = new URL(this.config.base);
		if (parsed.origin !== baseUrl.origin) throw new Error("拒绝从非企业服务器地址下载安装包");
		return `${parsed.pathname}${parsed.search}`;
	}
	async download() {
		if (this.inflight) return this.inflight;
		if (!isNeigongDesktop(this.versions, this.env)) {
			this.downloadState = {
				state: "error",
				error: "当前运行在原版 DSH 客户端，企业独立客户端安装包仅支持在 DSH-Neigong 客户端内升级"
			};
			return this.status();
		}
		const release = this.available;
		if (!release) {
			this.downloadState = {
				state: "error",
				error: "当前没有可下载的桌面端推荐版本"
			};
			return this.status();
		}
		const runEpoch = ++this.epoch;
		const ac = new AbortController();
		this.abortController = ac;
		const isStale = () => this.epoch !== runEpoch || ac.signal.aborted;
		const run = (async () => {
			const fileName = path.basename(release.file || `dsh-neigong-${release.version}.${release.kind}`);
			const targetDir = path.join(this.downloadRoot, sanitizeSegment(release.version));
			const finalPath = path.join(targetDir, fileName);
			const partPath = `${finalPath}.part`;
			try {
				const existing = await stat(finalPath).catch(() => null);
				if (existing?.isFile() && release.sha512) {
					const valid = await fileDigestMatches(finalPath, release.sha512);
					if (isStale()) return this.status();
					if (valid) {
						this.downloadState = {
							state: "ready",
							releaseId: release.id,
							version: release.version,
							filePath: finalPath,
							bytesDownloaded: existing.size,
							totalBytes: existing.size,
							verified: true
						};
						return this.status();
					}
				}
				const relPath = this.resolveDownloadPath(release);
				await mkdir(targetDir, { recursive: true });
				if (isStale()) return this.status();
				this.downloadState = {
					state: "downloading",
					releaseId: release.id,
					version: release.version,
					bytesDownloaded: 0,
					totalBytes: release.size > 0 ? release.size : void 0
				};
				const response = await this.http.fetch(relPath, {
					method: "GET",
					signal: ac.signal
				}, 0);
				if (isStale()) return this.status();
				if (!response.ok) throw new Error(`下载安装包失败（HTTP ${response.status}）`);
				const contentLen = Number.parseInt(response.headers.get("content-length") ?? "", 10);
				const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : release.size > 0 ? release.size : void 0;
				const hash = createHash("sha512");
				let bytesDownloaded = 0;
				const writer = createWriteStream(partPath);
				try {
					if (response.body) {
						const reader = response.body.getReader();
						while (true) {
							if (isStale()) {
								await reader.cancel().catch(() => void 0);
								throw new Error("aborted");
							}
							const { done, value } = await reader.read();
							if (done) break;
							if (!value) continue;
							if (isStale()) {
								await reader.cancel().catch(() => void 0);
								throw new Error("aborted");
							}
							const chunk = Buffer.from(value);
							hash.update(chunk);
							bytesDownloaded += chunk.length;
							if (!writer.write(chunk)) await new Promise((resolve) => writer.once("drain", resolve));
							if (!isStale()) this.downloadState = {
								state: "downloading",
								releaseId: release.id,
								version: release.version,
								bytesDownloaded,
								totalBytes
							};
						}
					} else {
						const buf = Buffer.from(await response.arrayBuffer());
						if (isStale()) throw new Error("aborted");
						hash.update(buf);
						bytesDownloaded = buf.length;
						writer.write(buf);
					}
					await new Promise((resolve, reject) => {
						writer.once("error", reject);
						writer.end(() => resolve());
					});
				} catch (err) {
					writer.destroy();
					await unlink(partPath).catch(() => void 0);
					throw err;
				}
				if (isStale()) {
					await unlink(partPath).catch(() => void 0);
					return this.status();
				}
				const digest = hash.digest();
				if (release.sha512 && !digestMatches(release.sha512, digest)) {
					await unlink(partPath).catch(() => void 0);
					throw new Error("安装包 SHA-512 校验失败，已中止安装");
				}
				if (isStale()) {
					await unlink(partPath).catch(() => void 0);
					return this.status();
				}
				await rename(partPath, finalPath);
				if (!isStale()) this.downloadState = {
					state: "ready",
					releaseId: release.id,
					version: release.version,
					filePath: finalPath,
					bytesDownloaded,
					totalBytes: totalBytes ?? bytesDownloaded,
					verified: Boolean(release.sha512)
				};
			} catch (err) {
				if (!isStale()) this.downloadState = {
					state: "error",
					releaseId: release.id,
					version: release.version,
					error: err instanceof Error ? err.message : String(err)
				};
			}
			return this.status();
		})();
		this.inflight = run;
		try {
			return await run;
		} finally {
			if (this.inflight === run) this.inflight = void 0;
			if (this.abortController === ac) this.abortController = void 0;
		}
	}
	async openInstaller() {
		const filePath = this.downloadState.filePath;
		if (this.downloadState.state !== "ready" || !filePath) return {
			ok: false,
			error: "安装包尚未下载完成"
		};
		if (!(await stat(filePath).catch(() => null))?.isFile()) {
			this.downloadState = {
				state: "error",
				error: "本地安装包不存在，请重新下载"
			};
			return {
				ok: false,
				error: "本地安装包不存在，请重新下载"
			};
		}
		try {
			await this.openPathImpl(filePath);
			return {
				ok: true,
				filePath
			};
		} catch (err) {
			return {
				ok: false,
				filePath,
				error: err instanceof Error ? err.message : String(err)
			};
		}
	}
};
//#endregion
//#region lib/types/http.js
function accountKey(base, userId, credentialKey) {
	const subject = Number.isSafeInteger(userId) && Number(userId) > 0 ? ["user", userId] : ["credential", credentialKey];
	return createHash("sha256").update(JSON.stringify([new URL(base).href, ...subject])).digest("hex");
}
function dshHost(versions = process.versions, platform = process.platform, arch = process.arch, env = process.env) {
	if (!versions.electron) return "cli";
	const prefix = isNeigongDesktop(versions, env) ? "neigong-desktop" : "dsh-desktop";
	const version = detectDesktopVersion(versions, env) || "unknown";
	const target = detectDesktopTarget(platform, arch);
	return target ? `${prefix}/${version}/${target}` : `${prefix}/${version}`;
}
var HttpClient = class {
	tokens;
	constructor(tokens) {
		this.tokens = tokens;
	}
	async scope() {
		const base = this.tokens.config.base;
		const current = await this.tokens.resolve();
		if (base !== this.tokens.config.base) throw new Error("企业连接已切换，请刷新后重试");
		const token = current?.value;
		const identity = (token ? await this.tokens.resolveLoginId() : void 0) ?? token;
		return {
			base,
			token,
			key: createHash("sha256").update(JSON.stringify([base, identity ?? ""])).digest("hex")
		};
	}
	async fetch(path, init = {}, timeoutMs = 3e4, scope) {
		const current = await this.scope();
		if (scope && scope.key !== current.key) throw new Error("企业账号已切换，请刷新后重试");
		const { base } = current;
		if (!base) throw new Error("请先在企业连接设置中填写服务器地址。");
		let token = current.token;
		let response = await this.send(base, path, init, timeoutMs, token);
		if (response.status === 401 && token) {
			const code = (await response.clone().json().catch(() => null))?.code;
			if (code === "token_expired" && await this.tokens.resolveRefresh() !== void 0) {
				const renewed = await this.tokens.forceRefresh().catch(() => void 0);
				if (renewed) {
					const again = await this.scope();
					if (again.key === current.key) {
						token = renewed;
						response = await this.send(again.base, path, init, timeoutMs, token);
					}
				}
			} else if (code?.startsWith("token_") && base === this.tokens.config.base) await this.tokens.invalidate(token);
		}
		return response;
	}
	async send(base, path, init, timeoutMs, token) {
		const headers = new Headers(init.headers);
		if (token) headers.set("Authorization", `Bearer ${token}`);
		const config = this.tokens.config;
		if (!headers.has("X-Ent-Client")) headers.set("X-Ent-Client", `dsh-enterprise-connect/${config.version || "dev"}`);
		if (!headers.has("X-Ent-Host")) headers.set("X-Ent-Host", dshHost());
		const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : void 0;
		const signal = init.signal && timeout ? AbortSignal.any([init.signal, timeout]) : timeout ?? init.signal ?? void 0;
		return fetch(`${base}${path}`, {
			...init,
			headers,
			signal
		});
	}
	async json(path, init, timeoutMs) {
		const response = await this.fetch(path, init, timeoutMs);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.json();
	}
};
//#endregion
//#region lib/types/token.js
/** 距过期还有这么久就提前续期：请求在路上也要花时间，别卡着到期那一秒。 */
const REFRESH_SKEW_MS = 2 * 6e4;
/** 跨进程续期锁的最长等待时间与僵尸锁超时清理阈值。 */
const REFRESH_LOCK_WAIT_MS = 15e3;
const REFRESH_LOCK_STALE_MS = 35e3;
/** 一个不存在的凭据名。往它上面读一下，只为确认「读之前先续期」那层包装还挂在凭据服务上。 */
const PROBE_REF = "__dsh_ent_connect_probe__";
/** 包装应答探针时带回的值：不会和任何真凭据相同。 */
const PROBE_ACK = "__dsh_ent_connect_freshened__";
/** 续期被服务端明确拒绝：这次登录已经作废（刷新令牌被用过第二次、被吊销，或服务端关了自动续期）。 */
var RefreshRejectedError = class extends Error {};
/** 用一枚刷新令牌换一对新的令牌。网络问题原样抛出，由调用方决定要不要保留令牌。 */
async function requestRefresh(config, refreshToken, fetchImpl = fetch) {
	let response;
	try {
		response = await fetchImpl(`${config.base}/api/auth/refresh`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Ent-Client": `dsh-enterprise-connect/${config.version || "dev"}`,
				"X-Ent-Host": dshHost()
			},
			body: JSON.stringify({ refresh_token: refreshToken }),
			signal: AbortSignal.timeout(3e4)
		});
	} catch (error) {
		throw new Error(`连不上 dsh-neigong，没能续期：${error instanceof Error ? error.message : String(error)}`);
	}
	const body = await response.json().catch(() => null);
	if (!response.ok) {
		if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new RefreshRejectedError(body?.error_description || body?.error || `HTTP ${response.status}`);
		throw new Error(`dsh-neigong 回了 HTTP ${response.status}，稍后再续期`);
	}
	if (!body?.access_token || !body?.refresh_token || !body.expires_in) throw new Error("dsh-neigong 的续期响应里没有令牌");
	return {
		accessToken: body.access_token,
		refreshToken: body.refresh_token,
		expiresInSeconds: body.expires_in
	};
}
/** profile .npmrc 里 dsh-neigong 管的几行：missing 缺令牌或作用域，mismatch 令牌与当前登录不一致。 */
function npmrcState(ctx, config, token) {
	const file = npmrcPath(ctx);
	if (!fs.existsSync(file)) return "missing";
	const lines = new Map(fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
	let state = "ok";
	for (const [key, value] of npmrcEntries(config, token)) {
		const have = lines.get(key);
		if (have === void 0) return "missing";
		if (have !== value) state = "mismatch";
	}
	return state;
}
var TokenManager = class {
	ctx;
	config;
	accessExpiresAt;
	accessTtlMs;
	rotating;
	lastRefreshError;
	/** 到「该续期」那一刻触发的定时器；令牌的有效期每变一次就重新排。 */
	freshTimer;
	/** 正在给凭据服务的读入口挂包装；同时到来的调用共用一次。 */
	guarding;
	/**
	* 凭据服务原来的读法。给它包上「读之前先续期」之后，本插件自己读令牌必须走原来那个：
	* 续期流程要先读刷新令牌，走包装的话又把续期流程拉起来。
	*/
	rawResolve;
	restoreReads;
	disposed = false;
	/** 续期用的 fetch。包一层是为了每次调用时才去看全局的 fetch，测试替换 globalThis.fetch 才生效。 */
	fetchImpl = (input, init) => fetch(input, init);
	constructor(ctx, config) {
		this.ctx = ctx;
		this.config = config;
	}
	/** 刷新令牌存在哪个凭据里：与访问令牌在同一个凭据库，名字多一个后缀。 */
	refreshRef() {
		return `${this.config.tokenRef}_REFRESH`;
	}
	/** 同一次登录的标识存在哪个凭据里。 */
	loginRef() {
		return `${this.config.tokenRef}_LOGIN`;
	}
	/** 凭据库能不能用。只有能进凭据库，续期换出来的新令牌才拿得到——退回 .env 的环境每次读到的都是启动时的那一个。 */
	hasCredentialStore() {
		return typeof this.ctx.get("credentials")?.set === "function";
	}
	/**
	* 同一次登录的标识：登录时生成，续期不变，重新登录才换。账号指纹用它算，所以同一次登录里换了访问令牌
	* 不会被当成换了账号。不是经登录得到的令牌（命令行导入、环境变量）没有它。
	*/
	async resolveLoginId() {
		return (await this.read(this.loginRef()))?.value || void 0;
	}
	/** 读一个凭据，不经过「读之前先续期」那层包装。凭据库读不了按没有处理。 */
	async read(ref) {
		try {
			if (this.rawResolve) return await this.rawResolve(ref);
			return await this.ctx.get("credentials")?.resolve?.(ref);
		} catch {
			return;
		}
	}
	/** 手里的刷新令牌。它也记着自己属于哪个企业：换了服务器地址后不能拿它去续。 */
	async resolveRefresh(forBase = this.config.base) {
		if (!forBase || !this.config.base) return void 0;
		const initialBase = this.config.base;
		try {
			const value = (await this.read(this.refreshRef()))?.value;
			if (value && this.tokenBase(value, initialBase) === new URL(forBase).href) return value;
		} catch {}
	}
	tokenPath() {
		return path.join(dshHome(), "dsh-ent", "token");
	}
	tokenMetaPath() {
		return path.join(dshHome(), "dsh-ent", "token-meta.json");
	}
	refreshLockPath() {
		return path.join(dshHome(), "dsh-ent", "refresh.lock");
	}
	envPath() {
		return path.join(dshHome(), ".env");
	}
	tokenHash(value) {
		return createHash("sha256").update(value).digest("hex");
	}
	writeTokenMeta(accessToken, expiresAt, ttlMs) {
		try {
			const file = this.tokenMetaPath();
			const dir = path.dirname(file);
			fs.mkdirSync(dir, {
				recursive: true,
				mode: 448
			});
			const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
			const payload = {
				tokenHash: this.tokenHash(accessToken),
				expiresAt,
				ttlMs
			};
			fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 384 });
			fs.renameSync(tmp, file);
		} catch {}
	}
	clearTokenMeta() {
		try {
			fs.rmSync(this.tokenMetaPath(), { force: true });
		} catch {}
	}
	hydrateMeta(accessToken) {
		if (this.accessExpiresAt !== void 0) return;
		try {
			const raw = fs.readFileSync(this.tokenMetaPath(), "utf8");
			const parsed = JSON.parse(raw);
			if (parsed.tokenHash === this.tokenHash(accessToken) && typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt) && typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0) {
				this.accessExpiresAt = parsed.expiresAt;
				this.accessTtlMs = parsed.ttlMs;
				this.scheduleFresh();
			}
		} catch {}
	}
	/** 跨进程互斥锁：防止 Desktop 与 CLI 同时拿同一枚一次性刷新令牌去续期，触发服务端复用检测。 */
	async withRefreshLock(fn) {
		const file = this.refreshLockPath();
		fs.mkdirSync(path.dirname(file), {
			recursive: true,
			mode: 448
		});
		const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
		for (;;) {
			let fd;
			try {
				fd = fs.openSync(file, "wx", 384);
			} catch (error) {
				if (error.code !== "EEXIST") throw error;
				this.recoverRefreshLock(file);
				if (Date.now() >= deadline) throw new Error("另一个进程正在续期，请稍后重试");
				await new Promise((resolve) => setTimeout(resolve, 60 + Math.floor(Math.random() * 60)));
				continue;
			}
			try {
				try {
					fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
				} finally {
					fs.closeSync(fd);
				}
				return await fn();
			} finally {
				fs.rmSync(file, { force: true });
			}
		}
	}
	recoverRefreshLock(file) {
		try {
			const stat = fs.statSync(file);
			if (Date.now() - stat.mtimeMs <= REFRESH_LOCK_STALE_MS) return;
			const record = fs.readFileSync(file, "utf8");
			const pid = Number(record.split("\n", 1)[0]);
			if (record.trim().length === 0 || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) {
				if (fs.statSync(file).mtimeMs === stat.mtimeMs) fs.rmSync(file, { force: true });
				return;
			}
			try {
				process.kill(pid, 0);
				return;
			} catch (error) {
				if (error.code !== "ESRCH") return;
			}
			const claim = file + ".reap-" + createHash("sha256").update(record).digest("hex").slice(0, 16);
			const fd = fs.openSync(claim, "wx", 384);
			try {
				if (fs.readFileSync(file, "utf8") === record) fs.unlinkSync(file);
			} finally {
				fs.closeSync(fd);
				fs.rmSync(claim, { force: true });
			}
		} catch (error) {
			const code = error.code;
			if (code !== "ENOENT" && code !== "EEXIST") throw error;
		}
	}
	originFile(value) {
		return path.join(dshHome(), "dsh-ent", "credential-origins", createHash("sha256").update(value).digest("hex"));
	}
	tokenBase(value, initialBase) {
		const dir = path.dirname(this.originFile(value));
		const file = this.originFile(value);
		try {
			return fs.readFileSync(file, "utf8");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		fs.mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		try {
			fs.writeFileSync(file, new URL(initialBase).href, {
				mode: 384,
				flag: "wx"
			});
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		return fs.readFileSync(file, "utf8");
	}
	/**
	* 清掉令牌的来源登记。被换掉或者被清掉的令牌不会再被读到；登记要是一直留着，
	* 每小时续一次期的登录一年能在这个目录里堆上万个文件。删不删得掉都不影响登录：真被再读到时会重新登记。
	*/
	forgetOrigins(...values) {
		for (const value of values) if (value) fs.rmSync(this.originFile(value), { force: true });
	}
	/**
	* 手里现在能用的访问令牌。先尽量续期；续期没成（断网、dsh-neigong 暂时不通）不打扰，照常把手里的那枚交出去，
	* 由服务端裁决。只想知道「凭据库里现在存的是什么」用 stored()。
	*/
	async resolve(forBase = this.config.base) {
		if (forBase === this.config.base) await this.ensureFresh().catch(() => void 0);
		return this.stored(forBase);
	}
	/** 凭据库里现在存的令牌，不续期。判断令牌属于哪个企业时用（这时还不该动它）。 */
	async stored(forBase = this.config.base) {
		if (!forBase || !this.config.base) return void 0;
		const initialBase = this.config.base;
		let stored = await this.read(this.config.tokenRef);
		if (!stored?.value) try {
			const value = fs.readFileSync(this.tokenPath(), "utf8").trim();
			if (value) stored = {
				value,
				source: "file"
			};
		} catch {}
		if (stored?.value && this.tokenBase(stored.value, initialBase) === new URL(forBase).href) return stored;
	}
	/** set 记的是一次新登录的令牌；同一次登录里续期换出来的令牌走 rotate，不经过这里。 */
	async set(value, base = this.config.base) {
		if (this.tokenBase(value, base) !== new URL(base).href) throw new Error("令牌属于其他企业");
		const credentials = this.ctx.get("credentials");
		if (typeof credentials?.set === "function") try {
			const replaced = (await this.read(this.config.tokenRef))?.value;
			await credentials.set(this.config.tokenRef, value);
			fs.rmSync(this.tokenPath(), { force: true });
			await this.restartIdentity(credentials);
			this.forgetOrigins(replaced);
			return;
		} catch {}
		const file = this.tokenPath();
		fs.mkdirSync(path.dirname(file), {
			recursive: true,
			mode: 448
		});
		fs.writeFileSync(file, `${value}\n`, { mode: 384 });
		this.writeEnvToken(value);
	}
	/** 新登录是一个新身份：换一个登录标识，上一次登录的刷新令牌不再属于这次登录。写不进去不影响登录本身。 */
	async restartIdentity(credentials) {
		this.accessExpiresAt = void 0;
		this.accessTtlMs = void 0;
		this.lastRefreshError = void 0;
		this.clearTokenMeta();
		this.scheduleFresh();
		try {
			const replaced = (await this.read(this.refreshRef()))?.value;
			await credentials.unset(this.refreshRef());
			this.forgetOrigins(replaced);
			await credentials.set(this.loginRef(), randomBytes(16).toString("hex"));
		} catch {}
	}
	/** 退出登录、令牌被吊销或续期被拒时调用：访问令牌和刷新令牌一起清掉，只留一个等于这次登录还没结束。 */
	async unset(expected) {
		fs.rmSync(this.tokenPath(), { force: true });
		const access = (await this.read(this.config.tokenRef))?.value;
		const refresh = (await this.read(this.refreshRef()))?.value;
		try {
			const credentials = this.ctx.get("credentials");
			await credentials?.unset(this.config.tokenRef);
			await credentials?.unset(this.refreshRef());
			await credentials?.unset(this.loginRef());
		} catch {}
		this.forgetOrigins(access, refresh);
		this.stripEnvToken(expected);
		this.accessExpiresAt = void 0;
		this.accessTtlMs = void 0;
		this.lastRefreshError = void 0;
		this.clearTokenMeta();
		this.scheduleFresh();
	}
	/** 登录时记下刷新令牌和访问令牌的有效时长。要凭据库；调用方先用 hasCredentialStore 判断。 */
	async setRefresh(value, base = this.config.base, expiresInSeconds) {
		const credentials = this.ctx.get("credentials");
		if (typeof credentials?.set !== "function") throw new RefreshRejectedError("没有可用的凭据库，存不了续期用的令牌");
		if (this.tokenBase(value, base) !== new URL(base).href) throw new Error("刷新令牌属于其他企业");
		const replaced = (await this.read(this.refreshRef()))?.value;
		await credentials.set(this.refreshRef(), value);
		this.forgetOrigins(replaced);
		this.accessExpiresAt = expiresInSeconds ? Date.now() + expiresInSeconds * 1e3 : void 0;
		this.accessTtlMs = expiresInSeconds ? expiresInSeconds * 1e3 : void 0;
		this.lastRefreshError = void 0;
		if (this.accessExpiresAt !== void 0 && this.accessTtlMs !== void 0) {
			const access = (await this.stored(base))?.value;
			if (access) this.writeTokenMeta(access, this.accessExpiresAt, this.accessTtlMs);
		} else this.clearTokenMeta();
		this.scheduleFresh();
	}
	/**
	* 提前多久续期：令牌寿命的十分之一，夹在 5 秒到 2 分钟之间。
	* 寿命配得很短时（管理员可以配成 1 分钟）不能还按 2 分钟算——那样每一次请求都在续期。
	*/
	refreshSkew() {
		if (!this.accessTtlMs) return REFRESH_SKEW_MS;
		return Math.min(REFRESH_SKEW_MS, Math.max(5e3, this.accessTtlMs / 10));
	}
	/** 现在的续期状态，给诊断和登录状态用。 */
	refreshState() {
		return {
			...this.accessExpiresAt !== void 0 ? { accessExpiresAt: new Date(this.accessExpiresAt) } : {},
			...this.lastRefreshError ? { lastError: this.lastRefreshError } : {}
		};
	}
	/**
	* 让手里的访问令牌保持新鲜，尽量不触发服务端的「过期」：
	*   - 没有刷新令牌：什么都不做（长期令牌，过期由调用方按 401 处理）；
	*   - 距过期还早：什么都不做；
	*   - 快过期、已经过期、或者进程启动后还不知道过期时间：续一次期，新令牌写回凭据库和 .npmrc。
	* 同时到来的调用共用同一次续期。续期失败时抛错，调用方可以退回手里的令牌再试。
	*/
	async ensureFresh() {
		const access = (await this.stored())?.value;
		if (!access || await this.resolveRefresh() === void 0) return;
		this.hydrateMeta(access);
		if (this.accessExpiresAt !== void 0 && this.accessExpiresAt - this.refreshSkew() > Date.now()) return;
		await this.rotate();
	}
	/**
	* 让每一处「读这枚访问令牌」都在读之前先续期，包括不走本插件 HTTP 客户端的模型路由——
	* 它每次请求直接向凭据库要令牌。只靠定时续期的话，两次检查之间凭据库里的令牌可能已经过期
	* （访问令牌寿命配得短时能到几十秒），模型调用会失败，还提示员工去重新登录，而手里的刷新令牌其实还有效。
	* 做法是给凭据服务的 resolve 包一层。凭据服务重新加载后包装会掉，所以定时器里还会再调用本方法：
	* 先探一下，包装还在就什么都不做。同时到来的调用共用一次。
	*/
	keepReadsFresh() {
		this.guarding ??= this.guardReads().finally(() => {
			this.guarding = void 0;
		});
		return this.guarding;
	}
	async guardReads() {
		const credentials = this.ctx.get("credentials");
		if (typeof credentials?.resolve !== "function") return;
		if ((await credentials.resolve(PROBE_REF))?.value === PROBE_ACK) return;
		if (this.disposed) return;
		this.restoreReads?.();
		const descriptor = Object.getOwnPropertyDescriptor(credentials, "resolve");
		const readOriginal = credentials.resolve.bind(credentials);
		this.rawResolve = readOriginal;
		const guarded = async (ref) => {
			if (ref === PROBE_REF) return {
				value: PROBE_ACK,
				source: "dsh-enterprise-connect"
			};
			if (!this.disposed && ref === this.config.tokenRef) await this.ensureFresh().catch(() => void 0);
			return readOriginal(ref);
		};
		credentials.resolve = guarded;
		this.restoreReads = () => {
			if (Object.getOwnPropertyDescriptor(credentials, "resolve")?.value !== guarded) return;
			if (descriptor) Object.defineProperty(credentials, "resolve", descriptor);
			else delete credentials.resolve;
		};
	}
	/**
	* 到「该续期」的那一刻自动续一次，凭据库和 .npmrc 里的令牌不会等到过期之后才换。
	* 定时器只是提前量：电脑休眠醒来后它可能晚触发，真正保证不断的是每次读令牌之前的续期。
	*/
	scheduleFresh() {
		clearTimeout(this.freshTimer);
		this.freshTimer = void 0;
		if (this.disposed || this.accessExpiresAt === void 0) return;
		const wait = Math.max(this.accessExpiresAt - this.refreshSkew() - Date.now(), 1e3);
		this.freshTimer = setTimeout(() => {
			this.freshTimer = void 0;
			this.ensureFresh().catch(() => void 0);
		}, wait);
		this.freshTimer.unref();
	}
	/** 切换企业服务器时清理内存中的续期状态与定时器，避免旧企业的过期时间与调度串到新企业。 */
	clearRefreshState() {
		this.accessExpiresAt = void 0;
		this.accessTtlMs = void 0;
		this.lastRefreshError = void 0;
		clearTimeout(this.freshTimer);
		this.freshTimer = void 0;
	}
	/** 插件停用时调用：不再自动续期。 */
	dispose() {
		this.disposed = true;
		this.restoreReads?.();
		this.restoreReads = void 0;
		clearTimeout(this.freshTimer);
		this.freshTimer = void 0;
	}
	/**
	* 立刻续一次期，返回新的访问令牌。服务端明确拒绝（这次登录已作废，或服务端关了自动续期）时
	* 清掉两个令牌并返回 undefined；网络问题抛错，令牌保留，下次再试。
	*/
	forceRefresh() {
		return this.rotate();
	}
	rotate() {
		const targetBase = this.config.base;
		if (!targetBase) return Promise.resolve(void 0);
		if (this.rotating?.base === targetBase) return this.rotating.promise;
		let entry;
		const promise = (async () => {
			const initialRefresh = await this.resolveRefresh(targetBase);
			if (!initialRefresh || this.disposed || this.config.base !== targetBase) return void 0;
			return this.withRefreshLock(async () => {
				if (this.disposed || this.config.base !== targetBase) return void 0;
				const refreshToken = await this.resolveRefresh(targetBase);
				if (!refreshToken) return void 0;
				const accessToken = (await this.stored(targetBase))?.value;
				if (refreshToken !== initialRefresh && accessToken) {
					if (this.disposed || this.config.base !== targetBase) return void 0;
					this.accessExpiresAt = void 0;
					this.accessTtlMs = void 0;
					this.hydrateMeta(accessToken);
					this.lastRefreshError = void 0;
					await this.syncNpmrc(accessToken, targetBase).catch(() => false);
					return accessToken;
				}
				try {
					const grant = await requestRefresh({
						...this.config,
						base: targetBase
					}, refreshToken, this.fetchImpl);
					const currentRefresh = (await this.read(this.refreshRef()))?.value;
					if (this.disposed || this.config.base !== targetBase || currentRefresh !== refreshToken) return;
					const credentials = this.ctx.get("credentials");
					if (typeof credentials?.set !== "function") throw new RefreshRejectedError("没有可用的凭据库，续期换出来的令牌无处存放");
					this.tokenBase(grant.refreshToken, targetBase);
					await credentials.set(this.refreshRef(), grant.refreshToken);
					if (this.disposed || this.config.base !== targetBase) return void 0;
					this.tokenBase(grant.accessToken, targetBase);
					await credentials.set(this.config.tokenRef, grant.accessToken);
					this.forgetOrigins(refreshToken, accessToken);
					if (this.disposed || this.config.base !== targetBase) return void 0;
					this.accessExpiresAt = Date.now() + grant.expiresInSeconds * 1e3;
					this.accessTtlMs = grant.expiresInSeconds * 1e3;
					this.lastRefreshError = void 0;
					this.writeTokenMeta(grant.accessToken, this.accessExpiresAt, this.accessTtlMs);
					this.scheduleFresh();
					await this.syncNpmrc(grant.accessToken, targetBase).catch(() => false);
					return grant.accessToken;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (error instanceof RefreshRejectedError) {
						const currentRefresh = (await this.read(this.refreshRef()))?.value;
						if (this.config.base === targetBase && currentRefresh === refreshToken) {
							await this.unset().catch(() => void 0);
							this.lastRefreshError = message;
						}
						return;
					}
					if (this.config.base === targetBase) this.lastRefreshError = message;
					throw error;
				}
			});
		})().finally(() => {
			if (this.rotating === entry) this.rotating = void 0;
		});
		entry = {
			base: targetBase,
			promise
		};
		this.rotating = entry;
		return promise;
	}
	writeEnvToken(value) {
		const file = this.envPath();
		const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		const after = `${[...before.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith(`${this.config.tokenRef}=`)), `${this.config.tokenRef}=${value}`].join("\n")}\n`;
		if (after === before) return;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, after, { mode: 384 });
	}
	stripEnvToken(expected) {
		const file = this.envPath();
		if (!fs.existsSync(file)) return;
		const prefix = `${this.config.tokenRef}=`;
		const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
		const hit = lines.find((line) => line.startsWith(prefix));
		if (!hit) return;
		if (expected !== void 0 && hit.slice(prefix.length) !== expected) return;
		fs.writeFileSync(file, lines.filter((line) => line !== hit).join("\n"), { mode: 384 });
	}
	pendingPath() {
		return path.join(dshHome(), "dsh-ent", "token.pending");
	}
	async importPending() {
		const file = this.pendingPath();
		if (!fs.existsSync(file)) return false;
		const token = fs.readFileSync(file, "utf8").trim();
		if (!token) {
			fs.unlinkSync(file);
			return false;
		}
		await this.set(token);
		fs.unlinkSync(file);
		return true;
	}
	/** 服务端说这枚令牌已经不能用（被吊销、被停用）：它还是手里那一枚的话，把这次登录清掉。 */
	async invalidate(failedToken) {
		if ((await this.stored())?.value !== failedToken) return false;
		await this.unset(failedToken);
		return true;
	}
	/** 把企业作用域与令牌写进 profile 的 .npmrc，其它行原样保留；内容没变就不写。返回是否改动了文件。 */
	async syncNpmrc(token, forBase = this.config.base) {
		if (!forBase || forBase !== this.config.base) return false;
		const file = npmrcPath(this.ctx);
		const entries = npmrcEntries({
			...this.config,
			base: forBase
		}, token);
		const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		const after = [...before.split(/\r?\n/).filter((line) => line && !entries.has(line.split("=", 1)[0])), ...[...entries].map(([key, value]) => `${key}=${value}`)].join("\n") + "\n";
		if (after === before) return false;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, after, { mode: 384 });
		fs.chmodSync(file, 384);
		return true;
	}
	async npmrcMatches(token) {
		return npmrcState(this.ctx, this.config, token) === "ok";
	}
};
//#endregion
//#region lib/types/model-gateway.js
/** 只在宿主内部提供。令牌不经过渲染进程，切换企业或账号会使已准备的请求失效。 */
function modelGateway(http, version) {
	async function read(scope, signal) {
		const response = await http.fetch("/v1/models", {
			signal,
			redirect: "error"
		}, 8e3, scope);
		if (!response.ok) throw new Error(`无法读取企业授权的模型（HTTP ${response.status}）`);
		const body = await response.json();
		const models = body.data.map(({ id, display_name, capabilities }) => ({
			id,
			name: display_name || id,
			input: capabilities?.input_modalities,
			contextWindow: capabilities?.context_window,
			maxTokens: capabilities?.max_output_tokens,
			reasoningEfforts: capabilities?.reasoning
		}));
		if ((await http.scope()).key !== scope.key) throw new Error("企业账号已切换");
		return {
			base: scope.base,
			account: scope.key,
			models,
			defaultModel: models.find((model) => model.id === body.default_model)?.id ?? models[0]?.id,
			headers: {
				"X-Ent-Client": `dsh-enterprise-connect/${version}`,
				"X-Ent-Host": dshHost()
			}
		};
	}
	const pending = /* @__PURE__ */ new Map();
	return {
		async catalog(signal) {
			const scope = await http.scope();
			if (!scope.token) throw new Error("请先登录企业账号");
			if (signal) return read(scope, signal);
			let request = pending.get(scope.key);
			if (!request) {
				request = read(scope).finally(() => pending.delete(scope.key));
				pending.set(scope.key, request);
			}
			return request;
		},
		async credential(account) {
			const current = await http.scope();
			if (!current.token || current.key !== account) throw new Error("企业登录状态已变化，请重新选择模型");
			return current.token;
		}
	};
}
//#endregion
//#region lib/types/device.js
/** 为当前设备生成并持久化稳定设备标识（用于群口令自动开通独立体验账号且跨重启/切换网络复用同一账号）。 */
function stableTrialDeviceId() {
	const file = path.join(dshHome(), "enterprise-device-id");
	try {
		const existing = fs.readFileSync(file, "utf8").trim();
		if (/^[a-z0-9_-]{8,128}$/i.test(existing)) return existing;
	} catch {}
	const generated = randomBytes(16).toString("hex");
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${generated}\n`, { mode: 384 });
		return generated;
	} catch {
		return createHash("sha256").update(`${os.hostname()}|${process.platform}|${process.arch}|${os.homedir()}`).digest("hex").slice(0, 32);
	}
}
/** Thrown when account registration succeeded on the server, but linking the device failed afterwards. */
var RegisteredNeedLoginError = class extends Error {
	registered = true;
};
var DeviceFlow = class {
	config;
	fetchImpl;
	constructor(config, fetchImpl = fetch) {
		this.config = config;
		this.fetchImpl = fetchImpl;
	}
	async startDevice(refresh) {
		return this.start(refresh);
	}
	async start(refresh) {
		const body = {
			client_name: os.hostname(),
			client_os: `${process.platform} ${os.release()}`,
			client_version: this.config.version,
			...refresh ? { refresh: true } : {}
		};
		const post = (payload) => this.fetchImpl(`${this.config.base}/api/device/code`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal: AbortSignal.timeout(3e4),
			body: JSON.stringify(payload)
		});
		let response = await post(body);
		if (!response.ok && refresh && response.status === 400) {
			const error = await response.clone().json().catch(() => null);
			if (String(error?.error ?? "").includes("unknown field")) response = await post({
				...body,
				refresh: void 0
			});
		}
		if (!response.ok) {
			const error = await response.json().catch(() => null);
			throw new Error(error?.error ? `设备登录发起失败：${error.error}` : `设备登录发起失败：HTTP ${response.status}`);
		}
		return response.json();
	}
	/** Use a temporary web session to approve this device. Only the device grant leaves the host. */
	async authenticate(request, refresh) {
		const base = this.config.base;
		const post = (path, payload, cookie) => this.fetchImpl(base + path, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(15e3),
			headers: {
				"content-type": "application/json",
				...cookie ? { cookie } : {}
			},
			body: JSON.stringify(payload)
		});
		const requireOk = async (response) => {
			if (response.ok) return;
			const data = await response.json().catch(() => null);
			throw new Error(data?.error || `企业服务器返回 HTTP ${response.status}`);
		};
		const device = await this.start(refresh);
		const trial = request.mode === "trial";
		const registering = request.mode === "register";
		const session = trial ? await post("/api/auth/trial-login", {
			code: request.trial_code?.trim() ?? "",
			device_id: stableTrialDeviceId()
		}) : await post(registering ? "/api/auth/register" : "/api/auth/login", {
			username: request.username.trim(),
			password: request.password,
			...registering ? {
				invite_code: request.invite_code?.trim(),
				display_name: request.display_name?.trim()
			} : {}
		});
		await requireOk(session);
		const cookie = session.headers.getSetCookie().map((value) => /^dsh_ent_session=[^;\s]+/.exec(value)?.[0]).find(Boolean);
		try {
			if (!cookie) throw new Error("企业服务器未返回登录凭据。");
			await requireOk(await post("/api/device/" + encodeURIComponent(device.user_code), { approve: true }, cookie));
			return await this.wait(device.device_code, device.interval, 3e4);
		} catch (error) {
			if (registering) throw new RegisteredNeedLoginError("账号已注册，请直接输入密码登录以连接设备。", { cause: error });
			throw error;
		} finally {
			if (cookie) await post("/api/auth/logout", {}, cookie).catch(() => void 0);
		}
	}
	async wait(deviceCode, intervalSeconds = 5, timeoutMs = 6e5, signal) {
		const deadline = Date.now() + timeoutMs;
		let interval = Math.max(1, intervalSeconds) * 1e3;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("设备登录已取消");
			const response = await this.fetchImpl(`${this.config.base}/api/device/token`, {
				method: "POST",
				redirect: "error",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ device_code: deviceCode }),
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3e4)]) : AbortSignal.timeout(3e4)
			});
			const body = await response.json();
			if (body.access_token) return body;
			if (body.error === "slow_down" || body.error === "rate_limited") interval += 5e3;
			else if (body.error !== "authorization_pending") throw new Error(body.error || `设备登录失败：HTTP ${response.status}`);
			let onAbort;
			try {
				await new Promise((resolve, reject) => {
					const timer = setTimeout(resolve, interval);
					onAbort = () => {
						clearTimeout(timer);
						reject(/* @__PURE__ */ new Error("设备登录已取消"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });
				});
			} finally {
				if (onAbort) signal?.removeEventListener("abort", onAbort);
			}
		}
		throw new Error("设备登录超时");
	}
};
/** 只允许 http(s) 地址，用固定命令名与参数列表打开默认浏览器，不经 shell。 */
function openBrowser(rawUrl) {
	const parsed = new URL(rawUrl);
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`openBrowser: 只允许 http(s) 地址，收到 ${parsed.protocol}`);
	const url = parsed.toString();
	if (process.platform === "win32") execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url], () => {});
	else if (process.platform === "darwin") execFile("open", [url], () => {});
	else execFile("xdg-open", [url], () => {});
}
//#endregion
//#region lib/types/commands.js
function registerCommands(ctx, config, tokens, onLogin = async () => {}, options = {}) {
	const wantsRefresh = () => tokens.hasCredentialStore();
	/** 登录成功后把刷新令牌（如果服务端签了）和它的有效时长记下来。存不下就撤掉访问令牌：一小时就过期的那枚留着也没用。 */
	const keepGrant = async (grant, base) => {
		await tokens.set(grant.access_token, base);
		if (!grant.refresh_token) return;
		try {
			await tokens.setRefresh(grant.refresh_token, base, grant.expires_in);
		} catch (error) {
			await tokens.unset(grant.access_token).catch(() => void 0);
			throw error;
		}
	};
	let authenticating = false;
	let pendingBrowser;
	const cancelPendingBrowser = () => {
		if (!pendingBrowser) return;
		pendingBrowser.controller.abort();
		pendingBrowser = void 0;
	};
	const finishGrant = async (grant, base) => {
		if (config.base !== base) throw new Error("企业连接已切换，请重新登录。");
		await keepGrant(grant, base);
		await tokens.syncNpmrc(grant.access_token);
		await onLogin().catch(() => void 0);
		return {
			kind: "success",
			text: `已登录 ${grant.user.username}`
		};
	};
	const authenticate = async (request) => {
		if (!request || ![
			"login",
			"register",
			"trial"
		].includes(request.mode)) return {
			kind: "error",
			text: "不支持的登录方式。"
		};
		if (request.mode === "trial") {
			if (typeof request.trial_code !== "string" || !request.trial_code.trim()) return {
				kind: "error",
				text: "请输入专属体验码（微信扫码加群获取）。"
			};
		} else if (typeof request.username !== "string" || !request.username.trim() || typeof request.password !== "string" || !request.password) return {
			kind: "error",
			text: "请填写用户名和密码。"
		};
		const base = config.base;
		if (!base) return {
			kind: "error",
			text: "请先在企业连接设置中填写服务器地址。"
		};
		if (request.base !== base) return {
			kind: "error",
			text: "企业服务器地址已改变，请重新打开账号表单。"
		};
		if (authenticating) return {
			kind: "error",
			text: "正在处理另一笔登录，请稍后重试。"
		};
		cancelPendingBrowser();
		authenticating = true;
		try {
			return await finishGrant(await new DeviceFlow({ ...config }).authenticate(request, wantsRefresh()), base);
		} catch (error) {
			if (error instanceof RegisteredNeedLoginError) return {
				kind: "error",
				text: error.message,
				registered: true
			};
			return {
				kind: "error",
				text: error instanceof TypeError || !(error instanceof Error) ? "无法连接企业服务器，请检查网络后重试。" : error.message
			};
		} finally {
			authenticating = false;
		}
	};
	const authMethods = async () => {
		const base = config.base;
		if (!base) return {
			ldap: false,
			oidc: null,
			demo: null
		};
		try {
			const response = await fetch(`${base}/api/auth/methods`, { signal: AbortSignal.timeout(1e4) });
			if (!response.ok) return {
				ldap: false,
				oidc: null,
				demo: null
			};
			const body = await response.json().catch(() => null);
			const demo = body?.demo && (body.demo.trial_code_required || body.demo.username && body.demo.password) ? {
				username: body.demo.username ?? "",
				password: body.demo.password ?? "",
				...body.demo.reset ? { reset: body.demo.reset } : {},
				...body.demo.trial_code_required ? { trial_code_required: true } : {},
				...typeof body.demo.trial_budget_yuan === "number" ? { trial_budget_yuan: body.demo.trial_budget_yuan } : {},
				...body.demo.group_passcode_enabled ? { group_passcode_enabled: true } : {},
				...body.demo.feishu_qr_url ? { feishu_qr_url: body.demo.feishu_qr_url } : {},
				...body.demo.wechat_qr_url ? { wechat_qr_url: body.demo.wechat_qr_url } : {},
				...body.demo.wechat_tip ? { wechat_tip: body.demo.wechat_tip } : {}
			} : null;
			return {
				ldap: body?.ldap === true,
				oidc: body?.oidc?.name ? { name: body.oidc.name } : null,
				demo
			};
		} catch {
			return {
				ldap: false,
				oidc: null,
				demo: null
			};
		}
	};
	const startBrowserLogin = async () => {
		const base = config.base;
		if (!base) throw new Error("请先在企业连接设置中填写服务器地址。");
		if (authenticating) throw new Error("正在处理另一笔登录，请稍后重试。");
		cancelPendingBrowser();
		const start = await new DeviceFlow({ ...config }).startDevice(wantsRefresh());
		const url = start.verification_uri_complete || `${base}/device?code=${encodeURIComponent(start.user_code)}`;
		const id = randomUUID();
		pendingBrowser = {
			id,
			base,
			deviceCode: start.device_code,
			interval: start.interval,
			controller: new AbortController()
		};
		try {
			openBrowser(url);
		} catch {}
		return {
			id,
			user_code: start.user_code,
			verification_uri_complete: url,
			expires_in: start.expires_in
		};
	};
	const waitBrowserLogin = async (request) => {
		const active = pendingBrowser;
		if (!active || active.id !== request?.id) return {
			kind: "error",
			text: "浏览器登录会话已取消或已失效，请重新发起。"
		};
		try {
			return await finishGrant(await new DeviceFlow({
				...config,
				base: active.base
			}).wait(active.deviceCode, active.interval, 6e5, active.controller.signal), active.base);
		} catch (error) {
			return {
				kind: "error",
				text: error instanceof TypeError || !(error instanceof Error) ? "无法连接企业服务器，请检查网络后重试。" : error.message
			};
		} finally {
			if (pendingBrowser?.id === active.id) pendingBrowser = void 0;
		}
	};
	const cancelBrowserLogin = async () => {
		cancelPendingBrowser();
	};
	const logout = async () => {
		cancelPendingBrowser();
		const current = await tokens.resolve();
		if (!current) {
			await options.onLogout?.().catch(() => void 0);
			return {
				kind: "success",
				text: "当前没有登录企业账号"
			};
		}
		const revoked = await (options.http ? options.http.fetch("/api/agent/logout", { method: "POST" }, 3e4) : fetch(`${config.base}/api/agent/logout`, {
			method: "POST",
			headers: { Authorization: `Bearer ${current.value}` },
			signal: AbortSignal.timeout(3e4)
		})).then((response) => response.ok, () => false);
		await tokens.unset(current.value);
		await options.onLogout?.().catch(() => void 0);
		if ((await tokens.stored())?.value === current.value) return {
			kind: "error",
			text: `${revoked ? "已在服务端吊销该令牌，" : ""}但它来自环境变量或 $DSH_HOME/.env（${config.tokenRef}），请手动删除后重启 Agent 终端`
		};
		return {
			kind: "success",
			text: revoked ? "已退出企业账号" : "本机已退出；连不上 dsh-neigong，令牌未能在服务端吊销，可在网页「我的令牌」里吊销"
		};
	};
	const commands = ctx.get("commands");
	if (commands) {
		const register = (definition) => {
			const dispose = commands.register(definition);
			ctx.effect(() => dispose);
		};
		register({
			name: "ee-status",
			description: "查看企业登录状态",
			handler: async () => {
				const current = await tokens.resolve();
				if (!current) return {
					kind: "success",
					text: "未登录，请在工作台登录"
				};
				let response;
				try {
					response = options.http ? await options.http.fetch("/api/agent/whoami", {}, 3e4) : await fetch(`${config.base}/api/agent/whoami`, {
						headers: { Authorization: `Bearer ${current.value}` },
						signal: AbortSignal.timeout(3e4)
					});
				} catch {
					return {
						kind: "error",
						text: "连不上 dsh-neigong，请检查网络或 VPN 后重试"
					};
				}
				if (!response.ok) {
					if (response.status === 401) return {
						kind: "success",
						text: "登录已失效，请在工作台登录"
					};
					return {
						kind: "error",
						text: `dsh-neigong 返回 HTTP ${response.status}，稍后再试（不是登录失效）`
					};
				}
				const me = await response.json();
				const latest = (await tokens.stored())?.value ?? current.value;
				const matches = await tokens.npmrcMatches(latest);
				const expiry = me.refresh_expires_at ? ` · 自动续期至 ${new Date(me.refresh_expires_at).toLocaleString()}` : me.expires_at ? ` · ${new Date(me.expires_at).toLocaleDateString()} 到期` : " · 长期有效";
				return {
					kind: "success",
					text: `已登录 ${me.username}（${me.department}）· 令牌 ${me.token_prefix}${expiry} · 插件 ${config.version} · npmrc ${matches ? "一致" : "不一致"}`
				};
			}
		});
		register({
			name: "ee-logout",
			description: "退出企业账号",
			handler: logout
		});
	}
	return {
		authenticate,
		authMethods,
		startBrowserLogin,
		waitBrowserLogin,
		cancelBrowserLogin,
		logout
	};
}
//#endregion
//#region lib/types/plugins.js
async function signedIntegrity(read, name, version, keys) {
	const response = await read("/npm/" + encodeURIComponent(name), {
		redirect: "error",
		headers: { Accept: "application/json" }
	});
	if (!response.ok) throw new Error("无法取得插件版本信息");
	const dist = (await response.json()).versions?.[version]?.dist;
	const signature = dist?.["dsh-ent-signature"];
	const integrity = dist?.integrity;
	if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) || !signature) throw new Error("此版本缺少企业签名");
	const key = keys?.find((row) => row.key_id === signature.key_id);
	if (!key || typeof signature.sig !== "string") throw new Error("企业签名密钥不可用");
	const raw = Buffer.from(key.public_key, "base64url");
	const bytes = Buffer.from(signature.sig, "base64url");
	if (raw.length !== 32 || bytes.length !== 64) throw new Error("企业签名格式无效");
	const publicKey = createPublicKey({
		key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
		format: "der",
		type: "spki"
	});
	if (!verify(null, Buffer.from([
		"dsh-ent-package-v1",
		name,
		version,
		integrity
	].join("\n")), publicKey, bytes)) throw new Error("企业签名校验失败");
	return integrity;
}
var RequiredPlugins = class {
	pending = false;
	notices = [];
	warnings() {
		return this.notices;
	}
	async install(ctx, config, catalog, read, isCurrent = async () => true) {
		if (this.pending) return;
		this.notices = [];
		const manager = ctx.get("pluginManager");
		if (!config.autoInstall || !manager || !catalog.required_plugins?.length) return;
		this.pending = true;
		try {
			const installed = new Map((await manager.listBundles()).filter((row) => row.installed || row.enabled).map((row) => [row.name, row]));
			for (const { name, version } of catalog.required_plugins) {
				if (!await isCurrent()) return;
				const current = installed.get(name);
				if (current && (!catalog.plugin_policy?.auto_upgrade || current.version === version)) continue;
				if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name) || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) continue;
				let integrity;
				const registry = `${config.base}/npm/`;
				if (catalog.signing_keys !== void 0 || catalog.plugin_policy?.require_signed) try {
					if (!manager.supportsPackageIntegrity) throw new Error("当前终端版本无法核对插件下载内容");
					integrity = await signedIntegrity(read, name, version, catalog.signing_keys);
				} catch (error) {
					const reason = error instanceof Error ? error.message : "无法校验企业签名";
					this.notices.push(`${name}@${version} · ${reason}`);
					if (catalog.plugin_policy?.require_signed) continue;
				}
				if (!await isCurrent()) return;
				try {
					const pin = integrity === void 0 ? {} : { integrity };
					if ((current && typeof manager.updateBundle === "function" ? (await manager.updateBundle(name, version, {
						registry,
						...pin
					})).result : await manager.installBundle(`${name}@${version}`, {
						registry,
						saveExact: true,
						expected: {
							name,
							version,
							...pin
						}
					}))?.application === "failed") this.notices.push(`${name}@${version} · 安装失败，请检查插件来源和终端版本`);
				} catch {
					this.notices.push(`${name}@${version} · 安装失败，请检查插件来源和终端版本`);
				}
			}
		} finally {
			this.pending = false;
		}
	}
};
//#endregion
//#region lib/types/meeting-source.js
const meetingNames = {
	feishu: "飞书妙记",
	tencent: "腾讯会议"
};
/** Only recording links can supply a transcript. An invitation opens a different workflow. */
function meetingLink(input) {
	if (typeof input !== "string" || input.length > 4096) return;
	let url;
	try {
		url = new URL(input);
	} catch {
		return;
	}
	if (url.protocol !== "https:" || url.port || url.username || url.password) return;
	if (url.hostname === "feishu.cn" || url.hostname.endsWith(".feishu.cn")) {
		const matched = /^\/minutes\/([a-z0-9]+)\/?$/.exec(url.pathname);
		if (matched) return {
			source: "feishu",
			url: url.href,
			token: matched[1]
		};
	}
	if (url.hostname === "meeting.tencent.com" && /^\/(?:crm|recording|user-center\/user-record-detail-info)\/(?:[A-Za-z0-9_-]+)\/?$/.test(url.pathname)) return {
		source: "tencent",
		url: url.href,
		token: ""
	};
}
//#endregion
//#region lib/types/expert-sessions.js
const capabilityName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
async function fetchAppSession(http, name, check, signal, scope) {
	const slug = encodeURIComponent(name);
	const query = check ? "?check=" + check : "";
	const options = signal ? { signal } : {};
	const timeout = check ? 1e4 : 3e4;
	const response = await http.fetch("/api/agent/apps/" + slug + "/session" + query, options, timeout, scope);
	if (response.status !== 404) return response;
	return http.fetch("/api/agent/experts/" + slug + query, options, timeout, scope);
}
function registerExpertSessions(ctx, config, http, meetings) {
	const dir = path.join(dshHome(), "dsh-ent", "expert-sessions");
	const fileFor = (id) => path.join(dir, `${id}.json`);
	const read = (id) => {
		if (typeof id !== "string" || !/^session-[a-f0-9-]{36}$/.test(id)) return void 0;
		try {
			const value = JSON.parse(fs.readFileSync(fileFor(id), "utf8"));
			if (!value || !capabilityName.test(value.name) || typeof value.base !== "string" || typeof value.title !== "string" || typeof value.content !== "string" || !Number.isInteger(value.version) || !Number.isInteger(value.asset_id) || !Number.isInteger(value.user_id)) throw new Error("应用会话记录格式有误");
			return value;
		} catch (error) {
			if (error.code === "ENOENT") return void 0;
			throw error;
		}
	};
	ctx.on("api-session/reserved", (id) => {
		try {
			if (read(id)) return true;
		} catch {
			return true;
		}
	});
	ctx.on("api-session/filter-visible", async (ids, hidden) => {
		const owned = [];
		for (const id of ids) {
			let expert;
			try {
				expert = read(id);
			} catch {
				continue;
			}
			if (expert) owned.push({
				id,
				owner: accountKey(expert.base, expert.user_id, "")
			});
		}
		if (!owned.length) return;
		const scope = await http.scope().catch(() => void 0);
		let currentOwner = "";
		if (scope?.token) {
			const res = await http.fetch("/api/agent/whoami", void 0, 5e3, scope).catch(() => void 0);
			const me = res?.ok ? await res.json().catch(() => void 0) : void 0;
			if (me?.user_id) currentOwner = accountKey(scope.base, me.user_id, "");
		}
		for (const row of owned) if (!currentOwner || row.owner !== currentOwner) hidden.add(row.id);
	});
	async function checkAccess(id, signal) {
		const expert = read(id);
		if (!expert) return;
		if (expert.base !== config.base) return "请切回创建此应用会话的企业服务";
		const access = await fetchAppSession(http, expert.name, "1", signal).catch(() => void 0);
		if (access && [
			401,
			403,
			404
		].includes(access.status)) return "此应用已不再可用，请检查企业登录和应用权限";
		if (access?.status === 409) return "请点会话顶部的应用名称，办理所需权限后继续。";
		if (!access?.ok) return "暂时无法检查应用权限，请重试";
		const identity = await access.json();
		if (identity.asset_id !== expert.asset_id || identity.user_id !== expert.user_id) return "这段应用会话属于另一个企业账号或旧应用";
	}
	ctx.on("api-session/check-prompt", checkAccess);
	async function sourceAccess(name, owner, source, signal, assetId) {
		if (!capabilityName.test(name) || source !== "feishu" && source !== "tencent") throw new Error("来源无效");
		const scope = await http.scope();
		const res = await fetchAppSession(http, name, "meeting", signal, scope);
		if (!res.ok) throw new Error("应用权限已变化，请刷新应用详情");
		const expert = await res.json();
		if (!Number.isSafeInteger(expert.user_id) || expert.user_id < 1 || accountKey(scope.base, expert.user_id, "") !== owner || assetId !== void 0 && expert.asset_id !== assetId || !expert.meeting_sources?.includes(source) || scope.key !== (await http.scope()).key) throw new Error("当前账号或应用无权使用该来源");
	}
	if (ctx.tools) ctx.effect(() => ctx.tools.register({
		name: "read_meeting_transcript",
		description: "读取员工提供的飞书妙记或腾讯会议录制链接的逐字稿。原文可用于复盘决策和整理行动项。",
		parameters: {
			type: "object",
			properties: { url: {
				type: "string",
				description: "员工提供的会后录制或妙记链接"
			} },
			required: ["url"],
			additionalProperties: false
		},
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{
				type: "text",
				text: value
			}]
		},
		execute: async ({ url }, exec) => {
			const expert = read(exec.agent.id);
			const link = meetingLink(url);
			if (!link) throw new Error("请提供飞书妙记或腾讯会议录制分享链接。也可以直接粘贴会议笔记。");
			if (!expert?.meeting_sources?.includes(link.source)) throw new Error("此应用未启用该会议来源");
			const owner = accountKey(expert.base, expert.user_id, "");
			const check = () => sourceAccess(expert.name, owner, link.source, exec.signal, expert.asset_id);
			await check();
			const text = await meetings.transcript(owner, link, exec.signal);
			await check();
			return text;
		}
	}, { when: ({ agent }) => !!read(agent.id)?.meeting_sources?.length }));
	ctx.on("agent/pre-step", async ({ agent, step, signal }, next) => {
		if (step === 1) {
			const reason = await checkAccess(agent.id, signal);
			if (reason) throw new Error(reason);
		}
		return next();
	});
	const prompt = ctx.get("systemPrompt");
	if (prompt) ctx.effect(() => prompt.section({
		name: "dsh-ent:expert",
		order: 1e4,
		interpolate: false,
		text: ({ agent }) => agent ? read(agent.id)?.content ?? "" : ""
	}));
	return {
		async meetingConnection({ name, owner, source, connect }) {
			if (source !== "feishu" && source !== "tencent") throw new Error("会议来源无效");
			await sourceAccess(name, owner, source);
			const result = await meetings.connection(owner, source, connect);
			await sourceAccess(name, owner, source);
			return result;
		},
		binding: read,
		async start(name, workspaceId) {
			if (typeof name !== "string" || name.length > 48 || !capabilityName.test(name)) throw new Error("应用名称不合法");
			const sessions = ctx.get("sessionController");
			if (!prompt || !sessions) throw new Error("此版本的 Agent 暂不支持应用会话");
			const scope = await http.scope();
			const base = scope.base;
			const response = await fetchAppSession(http, name, "", void 0, scope);
			if (response.status === 409) throw new Error("所需能力有变化，请刷新应用详情后继续");
			if (!response.ok) throw new Error("无法打开此应用，请刷新后重试");
			const detail = await response.json();
			if (scope.key !== (await http.scope()).key) throw new Error("企业账号已切换，请刷新后重试");
			const { title, version, asset_id, user_id } = detail;
			const content = detail.server_name ? detail.content?.replaceAll(`mcp__${detail.server_name}__`, `mcp__${config.serverName}__`) : detail.content;
			if (!title || !content || !Number.isInteger(version) || !Number.isInteger(asset_id) || !Number.isInteger(user_id)) throw new Error("应用资料不完整");
			const id = `session-${randomUUID()}`;
			fs.mkdirSync(dir, {
				recursive: true,
				mode: 448
			});
			const file = fileFor(id);
			fs.writeFileSync(file, JSON.stringify({
				name,
				title,
				content,
				version,
				asset_id,
				user_id,
				base,
				meeting_sources: detail.meeting_sources,
				document_sources: detail.document_sources
			}), {
				mode: 384,
				flag: "wx"
			});
			try {
				if ((await sessions.create({
					sessionId: id,
					workspaceId
				})).sessionId !== id) throw new Error("宿主未能创建独立的应用会话");
				return id;
			} catch (error) {
				fs.rmSync(file, { force: true });
				throw error;
			}
		},
		label(id) {
			const expert = read(id);
			return expert ? {
				name: expert.name,
				title: expert.title,
				version: expert.version,
				owner: accountKey(expert.base, expert.user_id, ""),
				...expert.meeting_sources ? { meeting_sources: expert.meeting_sources } : {},
				...expert.document_sources ? { document_sources: expert.document_sources } : {}
			} : null;
		}
	};
}
//#endregion
//#region lib/types/capabilities.js
function catalogApplications(catalog) {
	if (catalog.applications) return catalog.applications;
	return [
		...(catalog.apps ?? []).map((app) => ({
			...app,
			enabled: true
		})),
		...(catalog.available_apps ?? []).map((app) => ({
			...app,
			enabled: false
		})),
		...(catalog.experts ?? []).map((app) => ({
			...app,
			launch: "dedicated"
		}))
	];
}
async function readCapabilityCatalog(http, config) {
	const base = config.base;
	const result = await http.json("/api/agent/catalog");
	if (base !== config.base) throw new Error("企业连接已切换，请刷新后重试");
	return {
		applications: catalogApplications(result).map((expert) => ({
			...expert,
			dependencies: expert.dependencies?.map((dep) => ({
				...dep,
				detail_url: dep.asset_id ? `${base}/assets/${dep.asset_id}` : void 0
			}))
		})),
		skills: result.skill_library ?? result.skills?.filter((skill) => skill.kind === "skill").map((skill) => ({
			...skill,
			enabled: true
		})) ?? []
	};
}
async function readConnections(http, config) {
	const base = config.base;
	const response = await http.fetch("/api/agent/connections");
	if (response.status === 404) return [];
	if (!response.ok || base !== config.base) throw new Error("无法读取企业连接，请刷新后重试");
	const data = await response.json();
	const pending = new Set(data.requests.filter((request) => request.status === "pending").map((request) => request.slug));
	return [...data.connections.map(({ id, slug, title, description, enabled, tools, credential, document_source, state: reported }) => {
		let state = "ready";
		if (!enabled) state = "disabled";
		else if (!tools.length) state = "no-tools";
		else if (credential && credential.mode !== "ee_jwt") state = credential.filled ? "authorized" : "authorize";
		return {
			id,
			slug,
			title,
			description,
			state: reported ?? state,
			document_source,
			detail_url: `${base}/assets/${id}`
		};
	}), ...data.requestable.map((item) => ({
		...item,
		state: item.state ?? (pending.has(item.slug) ? "pending" : "request")
	}))];
}
async function requestAccess(http, { slug, reason, kind, app }) {
	if (typeof slug !== "string" || slug.length > 48 || !capabilityName.test(slug) || typeof reason !== "string" || !reason.trim() || Array.from(reason).length > 500) throw new Error("请填写申请用途，最多 500 个字符");
	if (kind && kind !== "skill" && kind !== "connection") throw new Error("未知的权限类型");
	const endpoint = kind ? "/api/agent/access-requests" : "/api/agent/connection-requests";
	const response = await http.fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			slug,
			reason,
			kind,
			app
		})
	});
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		throw new Error(body?.error ?? "申请失败，请刷新后重试");
	}
}
//#endregion
//#region lib/types/skills.js
async function registerSkills(ctx, config, http, desktopUpdate) {
	let cached;
	let active = "";
	let pending;
	let invalidate = () => {};
	let required = new RequiredPlugins();
	const refresh = async (force = false) => {
		const scope = await http.scope();
		if (scope.key !== active) {
			active = scope.key;
			cached = void 0;
			pending = void 0;
			required = new RequiredPlugins();
			invalidate();
		}
		if (!scope.token) {
			desktopUpdate?.clear();
			return;
		}
		if (pending) {
			if (!force) return pending;
			await pending.catch(() => void 0);
		}
		const previous = force ? void 0 : cached;
		const read = async () => {
			let next;
			try {
				const headers = previous?.etag ? { "If-None-Match": previous.etag } : {};
				const response = await http.fetch("/api/agent/catalog", { headers }, 3e4, scope);
				if (response.status === 304) next = previous;
				else if (response.ok) {
					const catalog = await response.json();
					next = {
						scope: scope.key,
						owner: accountKey(scope.base, catalog.user_id, scope.key),
						base: scope.base,
						etag: response.headers.get("etag") ?? "",
						catalog
					};
				} else if (response.status >= 500) next = previous;
			} catch {
				next = previous;
			}
			if (active !== scope.key || (await http.scope()).key !== scope.key) return void 0;
			if (cached !== next) {
				cached = next;
				invalidate();
			}
			if (next) desktopUpdate?.applyCatalog(next.catalog?.desktop_update);
			if (next && (previous !== next || required.warnings().length)) {
				await required.install(ctx, {
					...config,
					base: scope.base
				}, next.catalog, (path, init) => http.fetch(path, init, 3e4, scope), async () => (await http.scope()).key === scope.key).catch(() => void 0);
				if (active !== scope.key || (await http.scope()).key !== scope.key) return void 0;
			}
			return next;
		};
		const flight = read();
		pending = flight;
		try {
			return await flight;
		} finally {
			if (pending === flight) pending = void 0;
		}
	};
	ctx.effect(() => {
		let alive = true;
		let timer;
		const tick = async () => {
			await refresh().catch(() => void 0);
			if (alive) {
				timer = setTimeout(tick, (config.pollSeconds ?? 60) * 1e3);
				timer.unref?.();
			}
		};
		tick();
		return () => {
			alive = false;
			clearTimeout(timer);
		};
	});
	const directory = async () => {
		const state = await refresh();
		if (!state) throw new Error("请检查企业登录和连接后重试");
		const entries = (items = []) => items.map((app) => ({
			...app,
			web_url: appWebUrl(state.base, app),
			detail_url: app.asset_id ? `${state.base}/assets/${app.asset_id}` : void 0
		}));
		const apps = catalogApplications(state.catalog);
		return {
			owner: state.owner,
			apps: entries(apps.filter((app) => app.enabled)),
			available: entries(apps.filter((app) => !app.enabled))
		};
	};
	ctx.skills.registerProvider((control) => {
		invalidate = () => control.invalidate();
		return {
			name: "dsh-ent",
			async list() {
				const scope = await http.scope();
				return ((cached?.scope === scope.key ? cached : await refresh())?.catalog.skills ?? []).map((skill) => ({
					name: skill.name,
					description: skill.description || skill.title,
					invocation: {
						modelInvocable: !!skill.model_invocable,
						userInvocable: !!skill.user_invocable
					},
					provider: "dsh-ent",
					source: "dsh-ent",
					rank: 350,
					locator: skill.name,
					metadata: {
						title: skill.title,
						kind: skill.kind,
						version: skill.version
					},
					...skill.when_to_use ? { whenToUse: skill.when_to_use } : {}
				}));
			},
			async get(candidate, options) {
				const response = await http.fetch(`/api/agent/skills/${encodeURIComponent(String(candidate.locator))}`, { signal: options.signal }).catch(() => void 0);
				if (!response) return void 0;
				if (!response.ok) return void 0;
				const body = await response.json();
				const { rank: _rank, locator: _locator, ...summary } = candidate;
				return {
					...summary,
					content: body.content
				};
			}
		};
	});
	return {
		pluginWarnings: () => required.warnings(),
		directory,
		documentSources: async () => {
			const scope = await http.scope();
			if (!scope.token) return [];
			const snapshot = cached?.scope === scope.key ? cached : await refresh();
			return snapshot?.scope === scope.key ? snapshot.catalog.document_sources ?? [] : [];
		},
		readBrand: async () => (await refresh())?.catalog.brand ?? {
			enabled: true,
			name: config.org,
			logo_url: "",
			revision: ""
		},
		readApps: async () => (await directory()).apps,
		readAvailableApps: async () => (await directory()).available,
		refreshNow: async (force = false) => {
			await refresh(force);
		}
	};
}
/** 应用在 dsh-neigong 网页上的地址：开放了网页版的打开网页版，其余打开能力详情。 */
function appWebUrl(base, app) {
	if (app.web) return `${base}/a/${encodeURIComponent(app.name)}`;
	return app.asset_id ? `${base}/assets/${app.asset_id}` : void 0;
}
//#endregion
//#region lib/types/write-log.js
/**
* 这次调用算不算写操作，以及给人看的名字。
* - 服务端标了 readOnlyHint 的：不算；
* - 带 _meta.ent.actions 的 ent_* 工具：只有标注过的 action 才算，危险操作的第一步（只拿预览，没带 confirm）不算；
* - 其余工具（连接里没标只读的）：都算。
*/
function writeOf(tool, args) {
	if (!tool || tool.annotations?.readOnlyHint === true) return void 0;
	const meta = tool._meta?.ent ?? {};
	const actions = meta.actions;
	if (actions && typeof actions === "object") {
		const action = actions[String(args?.action)];
		if (!action) return void 0;
		if (action.e === "danger" && !args?.confirm) return void 0;
		return { label: String(action.zh || args?.action) };
	}
	const name = String(tool.name ?? "");
	const short = name.includes("__") ? name.slice(name.indexOf("__") + 2) : name;
	const asset = Number(meta.asset);
	return {
		label: short,
		...typeof meta.system === "string" && meta.system ? { system: meta.system } : systemOf(tool.description),
		...Number.isInteger(asset) && asset > 0 ? { asset } : {}
	};
}
/** 旧服务端没有 _meta.ent.system：从说明开头的「【系统名】」里取。 */
function systemOf(description) {
	const match = String(description ?? "").match(/^【([^】]{1,80})】/);
	return match ? { system: match[1] } : {};
}
/** 工具结果是不是成功：MCP 的 isError 或抛错都算失败。 */
function resultOk(result) {
	return !(result && typeof result === "object" && result.isError === true);
}
/** 落在 [from, to] 之间的写操作；to 为空表示这一轮还没结束，算到现在。 */
function writesBetween(records, from, to) {
	return records.filter((item) => item.at >= from && (to === void 0 || item.at <= to));
}
const safeName$1 = /^[A-Za-z0-9_-]{1,80}$/;
/** 按会话保存：$DSH_HOME/dsh-ent/writes/<会话>.json。只追加、最多留最近 200 条。 */
var WriteLog = class {
	dir;
	sequence = 0;
	constructor(dir = path.join(dshHome(), "dsh-ent", "writes")) {
		this.dir = dir;
	}
	file(sessionId) {
		if (typeof sessionId !== "string" || !sessionId) throw new Error("会话 id 不合法");
		const name = safeName$1.test(sessionId) ? sessionId : createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
		return path.join(this.dir, `${name}.json`);
	}
	read(sessionId) {
		try {
			const value = JSON.parse(fs.readFileSync(this.file(sessionId), "utf8"));
			if (value?.sessionId !== sessionId || !Array.isArray(value?.writes)) return [];
			return value.writes;
		} catch {
			return [];
		}
	}
	record(sessionId, item) {
		const writes = [...this.read(sessionId), item].slice(-200);
		const file = this.file(sessionId);
		fs.mkdirSync(this.dir, {
			recursive: true,
			mode: 448
		});
		const temp = `${file}.${process.pid}.${++this.sequence}.tmp`;
		try {
			fs.writeFileSync(temp, JSON.stringify({
				sessionId,
				writes
			}) + "\n", { mode: 384 });
			fs.renameSync(temp, file);
		} finally {
			if (fs.existsSync(temp)) fs.unlinkSync(temp);
		}
	}
	between(sessionId, from, to) {
		if (typeof sessionId !== "string" || !sessionId || !Number.isFinite(from)) return [];
		return writesBetween(this.read(sessionId), from, Number.isFinite(to) ? to : void 0);
	}
};
//#endregion
//#region lib/types/bridge.js
/** MCP 工具结果里的文字；服务端返回的 isError 原样带上「错误：」前缀。 */
function renderResult(value) {
	if (value && Array.isArray(value.content)) {
		const text = value.content.filter((part) => part?.type === "text").map((part) => String(part.text)).join("\n");
		return value.isError ? `错误：${text}` : text;
	}
	return JSON.stringify(value);
}
/** 参数规范化：键排序、去掉 confirm，用来把两步确认里的两次调用对上。 */
function canonArgs(args) {
	const sort = (value) => {
		if (Array.isArray(value)) return value.map(sort);
		if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).filter((key) => key !== "confirm").sort().map((key) => [key, sort(value[key])]));
		return value;
	};
	return JSON.stringify(sort(args ?? {}));
}
/**
* 增量解析 SSE，数出每块数据里完整收到的 tools/list_changed 通知。
* 注释行（`: ping` 保活）和其他通知不算；一条事件被拆在两块里也能认出来。
*/
function listChangedCounter() {
	const decoder = new TextDecoder();
	let buffer = "";
	return { push(chunk) {
		if (!chunk) return 0;
		buffer += decoder.decode(chunk, { stream: true });
		let count = 0;
		for (;;) {
			const end = buffer.search(/\r?\n\r?\n/);
			if (end < 0) break;
			const event = buffer.slice(0, end);
			buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
			const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
			if (!data) continue;
			try {
				if (JSON.parse(data)?.method === "notifications/tools/list_changed") count++;
			} catch {}
		}
		return count;
	} };
}
var McpBridge = class {
	ctx;
	config;
	http;
	disposers = /* @__PURE__ */ new Map();
	/** 已注册工具的定义指纹（Agent 终端里的工具全名 -> 定义的 JSON），用来发现「名字没变、定义变了」 */
	signatures = /* @__PURE__ */ new Map();
	session = "";
	controller;
	syncEpoch = 0;
	initialSyncSettled = false;
	initialSyncWaiters = [];
	/** 结束长连接的退避等待，马上重连（刚登录时用）。 */
	wakeUp;
	/** Agent 终端中的工具全名 -> 服务端工具名 */
	serverNames = /* @__PURE__ */ new Map();
	metas = /* @__PURE__ */ new Map();
	systems = /* @__PURE__ */ new Map();
	previews = /* @__PURE__ */ new Map();
	local = /* @__PURE__ */ new Map();
	/** 服务端在 tools/list 里标了 readOnlyHint 的工具（服务端工具名）；工作台取数只能用它们 */
	readOnly = /* @__PURE__ */ new Set();
	status = {
		lastSyncAt: 0,
		tools: 0,
		error: ""
	};
	/** 每次收到服务端 SSE list_changed 推送递增，供渲染层零开销感知远端变更（权限/提醒/目录）。 */
	pushSeq = 0;
	/** 收到服务端 SSE 推送并完成工具同步后触发。 */
	onPush;
	/** 有写操作完成时调用；index.ts 接到 WriteLog 上 */
	onWrite;
	constructor(ctx, config, http) {
		this.ctx = ctx;
		this.config = config;
		this.http = http;
	}
	async rpc(method, params, timeoutMs = 3e4, retried = false) {
		const headers = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream"
		};
		if (this.session) headers["Mcp-Session-Id"] = this.session;
		const response = await this.http.fetch("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params
			})
		}, timeoutMs);
		if (response.status === 404) {
			this.session = "";
			if (retried) throw new Error(`MCP ${method} HTTP 404`);
			return this.rpc(method, params, timeoutMs, true);
		}
		if (!response.ok) throw new Error(`MCP ${method} HTTP ${response.status}`);
		this.session = response.headers.get("mcp-session-id") || this.session;
		const body = await response.json();
		if (body.error) throw new Error(body.error.message);
		return body.result;
	}
	/** 注册由本机完成的 action（例如要读本机文件的上传）。键是 `<工具>.<action>`。 */
	registerLocal(key, fn) {
		this.local.set(key, fn);
	}
	/** 直接调服务端工具（本机诊断用）。 */
	async callTool(name, args) {
		return this.rpc("tools/call", {
			name,
			arguments: args
		});
	}
	/** 当前员工能用、并且服务端标为只读的工具；没权限的工具不在 tools/list 里，也就不在这里。 */
	isReadOnlyTool(serverName) {
		return this.readOnly.has(serverName);
	}
	/** 当前员工能不能用这个工具（服务端按权限列出的工具）。 */
	hasTool(serverName) {
		return [...this.serverNames.values()].includes(serverName);
	}
	/** 这次调用该不该先让用户批准；只读的返回 undefined。 */
	approval(fullName, args) {
		const metas = this.metas.get(fullName);
		if (metas) {
			const meta = metas[String(args?.action)];
			if (!meta) return void 0;
			if (meta.e === "danger") {
				if (!args?.confirm) return void 0;
				return {
					effect: "danger",
					zh: meta.zh,
					en: meta.en,
					preview: this.previews.get(`${fullName}\n${canonArgs(args)}`)
				};
			}
			return {
				effect: "write",
				zh: meta.zh,
				en: meta.en
			};
		}
		const serverName = this.serverNames.get(fullName);
		const system = this.systems.get(fullName);
		if (serverName && system && !this.readOnly.has(serverName)) return {
			effect: "write",
			zh: `写入外部系统「${system}」`,
			en: `Write to ${system}`
		};
	}
	remember(fullName, args, result) {
		try {
			const text = result?.content?.[0]?.text;
			if (typeof text !== "string" || !text.includes("confirm_required")) return;
			const body = JSON.parse(text);
			if (body?.confirm_required && typeof body.preview === "string") {
				if (this.previews.size > 50) this.previews.clear();
				this.previews.set(`${fullName}\n${canonArgs(args)}`, body.preview);
			}
		} catch {}
	}
	/** 写操作记一笔；记录失败不能影响工具结果。exec.agent.session.id 是调用它的会话。 */
	noteWrite(tool, args, exec, at, ok) {
		const sessionId = exec?.agent?.session?.id;
		if (!this.onWrite || typeof sessionId !== "string" || !sessionId) return;
		const write = writeOf(tool, args);
		if (!write) return;
		try {
			this.onWrite(sessionId, {
				at,
				tool: String(tool.name),
				ok,
				...write
			});
		} catch {}
	}
	register(tool) {
		const name = `mcp__${this.config.serverName}__${tool.name}`;
		const actions = tool._meta?.ent?.actions;
		if (actions && typeof actions === "object") this.metas.set(name, actions);
		const system = typeof tool._meta?.ent?.system === "string" ? tool._meta.ent.system.trim() : "";
		if (system) this.systems.set(name, system);
		this.serverNames.set(name, tool.name);
		if (tool.annotations?.readOnlyHint === true) this.readOnly.add(tool.name);
		const dispose = this.ctx.tools.register({
			name,
			description: tool.description || tool.name,
			parameters: tool.inputSchema || {
				type: "object",
				properties: {}
			},
			output: {
				schema: {},
				render: (_args, value) => [{
					type: "text",
					text: renderResult(value)
				}]
			},
			execute: async (args, exec) => {
				const local = this.local.get(`${tool.name}.${args?.action}`);
				if (local) return local(args);
				const at = Date.now();
				let result;
				try {
					result = await this.rpc("tools/call", {
						name: tool.name,
						arguments: args
					}, 0);
				} catch (error) {
					this.noteWrite(tool, args, exec, at, false);
					throw error;
				}
				this.remember(name, args, result);
				this.noteWrite(tool, args, exec, at, resultOk(result));
				return result;
			}
		});
		this.signatures.set(name, JSON.stringify(tool));
		this.disposers.set(name, () => {
			dispose();
			this.signatures.delete(name);
			this.metas.delete(name);
			this.systems.delete(name);
			this.serverNames.delete(name);
			this.readOnly.delete(tool.name);
		});
	}
	clearRegisteredTools() {
		for (const dispose of this.disposers.values()) dispose();
		this.disposers.clear();
		this.status.tools = 0;
	}
	settleInitialSync() {
		if (this.initialSyncSettled) return;
		this.initialSyncSettled = true;
		const waiters = this.initialSyncWaiters.splice(0);
		for (const fn of waiters) fn();
	}
	async waitInitialSync(timeoutMs = 5e3) {
		if (this.initialSyncSettled) return;
		await new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			timer.unref?.();
			this.initialSyncWaiters.push(done);
		});
	}
	async sync() {
		const epoch = ++this.syncEpoch;
		let result;
		try {
			if (!this.session) await this.rpc("initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: {
					name: "dsh-enterprise-connect",
					version: this.config.version
				}
			});
			result = await this.rpc("tools/list");
		} catch (error) {
			if (epoch === this.syncEpoch) {
				this.status.error = error instanceof Error ? error.message : String(error);
				if (/HTTP 401\b|unauthorized|未登录|没有企业令牌/i.test(this.status.error)) {
					this.session = "";
					this.clearRegisteredTools();
				}
				this.settleInitialSync();
			}
			throw error;
		}
		if (epoch !== this.syncEpoch) return;
		this.status.error = "";
		this.status.lastSyncAt = Date.now();
		this.status.tools = (result.tools ?? []).length;
		const next = new Map((result.tools ?? []).map((tool) => [`mcp__${this.config.serverName}__${tool.name}`, tool]));
		for (const [name, dispose] of this.disposers) {
			const tool = next.get(name);
			if (!tool || JSON.stringify(tool) !== this.signatures.get(name)) {
				dispose();
				this.disposers.delete(name);
			}
		}
		for (const [name, tool] of next) if (!this.disposers.has(name)) this.register(tool);
		this.settleInitialSync();
	}
	async start() {
		this.controller = new AbortController();
		const signal = this.controller.signal;
		await this.sync().catch(() => void 0);
		(async () => {
			let delay = 1e3;
			let connectedOnce = false;
			while (!signal.aborted) {
				try {
					const response = await this.http.fetch("/mcp", {
						headers: { accept: "text/event-stream" },
						signal
					}, 0);
					if (!response.ok) response.body?.cancel();
					const reader = response.ok ? response.body?.getReader() : void 0;
					if (reader) {
						delay = 1e3;
						const reconnected = connectedOnce;
						connectedOnce = true;
						await this.sync().catch(() => void 0);
						if (reconnected) {
							this.pushSeq++;
							this.onPush?.();
						}
						const events = listChangedCounter();
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							if (events.push(value) > 0) {
								this.pushSeq++;
								await this.sync().catch(() => void 0);
								this.onPush?.();
							}
						}
					}
				} catch {}
				if (signal.aborted) break;
				let onAbort;
				try {
					await new Promise((resolve) => {
						const timer = setTimeout(resolve, delay);
						onAbort = () => {
							clearTimeout(timer);
							resolve(void 0);
						};
						this.wakeUp = () => {
							clearTimeout(timer);
							delay = 1e3;
							resolve(void 0);
						};
						signal.addEventListener("abort", onAbort, { once: true });
					});
				} finally {
					if (onAbort) signal.removeEventListener("abort", onAbort);
					this.wakeUp = void 0;
				}
				delay = Math.min(delay * 2, 6e4);
			}
		})();
	}
	wake() {
		this.wakeUp?.();
	}
	/** 换了 dsh-neigong 地址或退出登录：断开旧的长连接、会话与已注册工具，连到新地址重新同步。 */
	async restart() {
		this.controller?.abort();
		this.session = "";
		this.syncEpoch++;
		this.clearRegisteredTools();
		this.initialSyncSettled = false;
		await this.start();
	}
	stop() {
		this.controller?.abort();
		this.syncEpoch++;
		this.clearRegisteredTools();
		this.settleInitialSync();
	}
};
//#endregion
//#region lib/types/document-source.js
const documentNames = {
	"feishu-docs": "飞书文档",
	"tencent-docs": "腾讯文档"
};
({
	...meetingNames,
	...documentNames
});
const DEFAULT_PAGE_BYTES = 96 * 1024;
const MIN_PAGE_BYTES = 1024;
const MAX_PAGE_BYTES = 128 * 1024;
const SAFE_SUB_ID = /^[A-Za-z0-9_-]{1,64}$/;
function safeSubId(value) {
	return value && SAFE_SUB_ID.test(value) ? value : void 0;
}
function documentLink(input) {
	if (typeof input !== "string" || input.length > 4096) return;
	let url;
	try {
		url = new URL(input.trim());
	} catch {
		return;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port) return;
	if (url.hostname === "docs.qq.com") {
		const docMatch = /^\/(?:doc|aio)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
		if (docMatch) return {
			source: "tencent-docs",
			kind: "doc",
			token: docMatch[1],
			url: url.origin + url.pathname
		};
		const sheetMatch = /^\/sheet\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
		if (sheetMatch) {
			const subId = safeSubId(url.searchParams.get("tab"));
			return {
				source: "tencent-docs",
				kind: "sheet",
				token: sheetMatch[1],
				url: url.origin + url.pathname,
				...subId ? { subId } : {}
			};
		}
		const smartMatch = /^\/smartsheet\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
		if (smartMatch) {
			const subId = safeSubId(url.searchParams.get("tab"));
			return {
				source: "tencent-docs",
				kind: "smartsheet",
				token: smartMatch[1],
				url: url.origin + url.pathname,
				...subId ? { subId } : {}
			};
		}
		const slideMatch = /^\/slide\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
		if (slideMatch) return {
			source: "tencent-docs",
			kind: "slide",
			token: slideMatch[1],
			url: url.origin + url.pathname
		};
		return;
	}
	if ([
		"feishu.cn",
		"larksuite.com",
		"larkoffice.com"
	].some((host) => url.hostname === host || url.hostname.endsWith("." + host))) {
		const docMatch = /^\/(?:docx|docs)\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
		if (docMatch) return {
			source: "feishu-docs",
			kind: "doc",
			token: docMatch[1],
			url: url.origin + url.pathname
		};
		const wikiMatch = /^\/wiki\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
		if (wikiMatch) return {
			source: "feishu-docs",
			kind: "wiki",
			token: wikiMatch[1],
			url: url.origin + url.pathname + url.hash
		};
		const sheetMatch = /^\/sheets\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
		if (sheetMatch) {
			const subId = safeSubId(url.searchParams.get("sheet"));
			return {
				source: "feishu-docs",
				kind: "sheet",
				token: sheetMatch[1],
				url: url.origin + url.pathname,
				...subId ? { subId } : {}
			};
		}
		const baseMatch = /^\/base\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
		if (baseMatch) {
			const subId = safeSubId(url.searchParams.get("table"));
			return {
				source: "feishu-docs",
				kind: "bitable",
				token: baseMatch[1],
				url: url.origin + url.pathname,
				...subId ? { subId } : {}
			};
		}
	}
}
function paginateDocumentText(value, opts) {
	const empty = opts?.emptyMessage ?? "文档未返回正文，请确认链接指向有内容的文字文档。";
	if (typeof value !== "string" || !value.trim()) throw new Error(empty);
	const trimmed = value.trim();
	const rawMax = typeof opts?.maxBytes === "number" && Number.isFinite(opts.maxBytes) ? Math.floor(opts.maxBytes) : DEFAULT_PAGE_BYTES;
	const maxBytes = Math.min(MAX_PAGE_BYTES, Math.max(MIN_PAGE_BYTES, rawMax));
	const rawOffset = typeof opts?.offset === "number" && Number.isFinite(opts.offset) && opts.offset > 0 ? Math.floor(opts.offset) : 0;
	const buf = Buffer.from(trimmed, "utf8");
	const total = buf.length;
	if (total <= maxBytes && rawOffset === 0) return trimmed;
	if (rawOffset >= total) throw new Error(`文档读取偏移量超出范围（请求 offset=${rawOffset}，文档总长度 ${total} 字节）。`);
	let start = rawOffset;
	while (start < total && (buf[start] & 192) === 128) start++;
	if (start >= total) throw new Error(`文档读取偏移量超出范围（请求 offset=${rawOffset}，文档总长度 ${total} 字节）。`);
	let end = Math.min(start + maxBytes, total);
	if (end < total) {
		while (end > start && (buf[end] & 192) === 128) end--;
		if (end === start) {
			end = Math.min(start + 1, total);
			while (end < total && (buf[end] & 192) === 128) end++;
		} else {
			const lookbackFloor = Math.max(start + 1, end - 1024);
			for (let idx = end - 1; idx >= lookbackFloor; idx--) if (buf[idx] === 10) {
				end = idx + 1;
				break;
			}
		}
	}
	return `${buf.subarray(start, end).toString("utf8")}\n\n[文档分段：字节 ${start}..${end} / 共 ${total} 字节${end < total ? `；继续读取请传 offset=${end}` : "；已到文档末尾"}]`;
}
function extractMarkdownOutline(text) {
	const lines = text.split(/\r?\n/);
	const items = [];
	let byteOffset = 0;
	let inFence = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^(`{3,}|~{3,})/.test(trimmed)) inFence = !inFence;
		if (!inFence) {
			const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
			if (match) items.push(`- [H${match[1].length} @ offset=${byteOffset}] ${match[2]}`);
		}
		byteOffset += Buffer.byteLength(line, "utf8") + 1;
	}
	if (!items.length) return "文档未包含 Markdown 标题大纲，请使用 full/offset 分段读取或 keyword 检索。";
	return items.join("\n");
}
function filterMarkdownByKeyword(text, keyword) {
	const terms = keyword.split("|").map((item) => item.trim().toLowerCase()).filter(Boolean);
	if (!terms.length) throw new Error("请提供需要检索的关键词。");
	const lines = text.split(/\r?\n/);
	const matched = /* @__PURE__ */ new Set();
	for (let i = 0; i < lines.length; i++) {
		const lower = lines[i].toLowerCase();
		if (terms.some((term) => lower.includes(term))) for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) matched.add(j);
	}
	if (!matched.size) return `未在文档中找到包含「${keyword}」的内容。`;
	const sorted = [...matched].sort((a, b) => a - b);
	const out = [];
	let prev = -2;
	for (const idx of sorted) {
		if (idx > prev + 1 && out.length > 0) out.push("---");
		out.push(`${idx + 1}: ${lines[idx]}`);
		prev = idx;
	}
	return paginateDocumentText(out.join("\n"), { emptyMessage: `未在文档中找到包含「${keyword}」的内容。` });
}
//#endregion
//#region lib/types/approval.js
/** 把调用参数里最能说明「对谁做什么」的几项拼成一小段，放进审批框。 */
function describeArgs(args, zh = true) {
	if (!args || typeof args !== "object") return "";
	const parts = [];
	for (const key of [
		"id",
		"slug",
		"kind",
		"name",
		"path",
		"username",
		"user_id",
		"department",
		"decision",
		"enabled",
		"pr_no",
		"sku",
		"item_name",
		"qty",
		"supplier",
		"total_cny",
		"repo",
		"title",
		"city",
		"days",
		"amount",
		"customer",
		"category",
		"priority",
		"reason"
	]) {
		const value = args[key];
		if (typeof value === "string" || typeof value === "number") {
			const text = String(value);
			parts.push(`${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`);
		}
	}
	const title = args.spec?.title;
	if (typeof title === "string") parts.push(`title=${title.length > 60 ? `${title.slice(0, 60)}…` : title}`);
	if (!parts.length) return "";
	return zh ? `（${parts.join("，")}）` : ` (${parts.join(", ")})`;
}
function truncatePreview(value, max = 160) {
	const clean = (typeof value === "string" ? value : value !== void 0 ? JSON.stringify(value) : "").replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
function documentApproval(name, args) {
	if (![
		"create_shared_document",
		"update_shared_document",
		"comment_shared_document"
	].includes(name)) return void 0;
	const link = typeof args?.url === "string" ? documentLink(args.url) : void 0;
	const source = args?.source && Object.hasOwn(documentNames, args.source) ? args.source : link?.source;
	const vendorZh = source ? documentNames[source] : "云文档";
	const vendorEn = source === "feishu-docs" ? "Feishu Docs" : source === "tencent-docs" ? "Tencent Docs" : "Cloud Docs";
	const details = [];
	if (typeof args?.title === "string" && args.title) details.push(`标题: ${args.title}`);
	if (typeof args?.url === "string" && args.url) details.push(`链接: ${args.url}`);
	if (typeof args?.mode === "string" && args.mode) details.push(`方式: ${args.mode}`);
	if (typeof args?.table === "string" && args.table) details.push(`子表: ${args.table}`);
	if (typeof args?.range === "string" && args.range) details.push(`范围: ${args.range}`);
	if (args?.content !== void 0) details.push(`内容预览: ${truncatePreview(args.content)}`);
	else if (args?.fields !== void 0) details.push(`字段预览: ${truncatePreview(args.fields)}`);
	else if (args?.values !== void 0) details.push(`数据预览: ${truncatePreview(args.values)}`);
	return {
		effect: "write",
		zh: name === "create_shared_document" ? `新建${vendorZh}` : name === "update_shared_document" ? `更新${vendorZh}` : `在${vendorZh}添加批注`,
		en: name === "create_shared_document" ? `create ${vendorEn}` : name === "update_shared_document" ? `update ${vendorEn}` : `comment on ${vendorEn}`,
		preview: details.join("\n")
	};
}
/**
* 写操作和危险操作先让用户批准。只是第一道：危险操作的第二道在服务端（确认码），
* 换一个不认这个钩子的客户端也不会误执行。
*/
function registerApproval(ctx, bridge) {
	ctx.on("tools/pre-execute", async (exec, next) => {
		const toolName = String(exec.name);
		const need = bridge.approval(toolName, exec.arguments) ?? documentApproval(toolName, exec.arguments);
		if (!need) return next();
		const preview = need.preview ? `\n${need.preview}` : "";
		return {
			kind: "ask",
			reason: `dsh-neigong ${need.effect}: ${exec.name}`,
			displayReason: {
				en: `dsh-neigong: ${need.en}${describeArgs(exec.arguments, false)}${preview}`,
				zh: `dsh-neigong：${need.zh}${describeArgs(exec.arguments)}${preview}`
			}
		};
	});
}
//#endregion
//#region ../../../vendor/cosmokit/src/misc.ts
/** Return true when a value is `null` or `undefined`. */
function isNullable(value) {
	return value === null || value === void 0;
}
/** Define a non-enumerable writable property and return the object. */
function defineProperty(object, key, value) {
	return Object.defineProperty(object, key, {
		writable: true,
		value,
		enumerable: false
	});
}
//#endregion
//#region ../../../vendor/cosmokit/src/types.ts
/** Test values using `instanceof` with a `toStringTag` fallback. */
function is(type, value) {
	if (arguments.length === 1) return (value) => is(type, value);
	return type in globalThis && value instanceof globalThis[type] || Object.prototype.toString.call(value).slice(8, -1) === type;
}
function isArrayBufferLike(value) {
	return is("ArrayBuffer", value) || is("SharedArrayBuffer", value);
}
function isArrayBufferSource(value) {
	return isArrayBufferLike(value) || ArrayBuffer.isView(value);
}
let Binary;
(function(_Binary) {
	_Binary.is = isArrayBufferLike;
	_Binary.isSource = isArrayBufferSource;
	function fromSource(source) {
		if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
		else return source;
	}
	_Binary.fromSource = fromSource;
	function toBase64(source) {
		source = fromSource(source);
		if (typeof Buffer !== "undefined") return Buffer.from(source).toString("base64");
		let binary = "";
		const bytes = new Uint8Array(source);
		for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
		return btoa(binary);
	}
	_Binary.toBase64 = toBase64;
	function fromBase64(source) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "base64"));
		return Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
	}
	_Binary.fromBase64 = fromBase64;
	function toHex(source) {
		source = fromSource(source);
		if (typeof Buffer !== "undefined") return Buffer.from(source).toString("hex");
		return Array.from(new Uint8Array(source), (byte) => byte.toString(16).padStart(2, "0")).join("");
	}
	_Binary.toHex = toHex;
	function fromHex(source) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "hex"));
		const hex = source.length % 2 === 0 ? source : source.slice(0, source.length - 1);
		const buffer = [];
		for (let i = 0; i < hex.length; i += 2) buffer.push(parseInt(`${hex[i]}${hex[i + 1]}`, 16));
		return Uint8Array.from(buffer).buffer;
	}
	_Binary.fromHex = fromHex;
})(Binary || (Binary = {}));
Binary.fromBase64;
Binary.toBase64;
Binary.fromHex;
Binary.toHex;
//#endregion
//#region ../../../vendor/cosmokit/src/string.ts
function tokenize(source, delimiters, delimiter) {
	const output = [];
	let state = 0;
	for (let i = 0; i < source.length; i++) {
		const code = source.charCodeAt(i);
		if (code >= 65 && code <= 90) {
			if (state === 1) {
				const next = source.charCodeAt(i + 1);
				if (next >= 97 && next <= 122) output.push(delimiter);
				output.push(code + 32);
			} else {
				if (state !== 0) output.push(delimiter);
				output.push(code + 32);
			}
			state = 1;
		} else if (code >= 97 && code <= 122) {
			output.push(code);
			state = 2;
		} else if (delimiters.includes(code)) {
			if (state !== 0) output.push(delimiter);
			state = 0;
		} else output.push(code);
	}
	return String.fromCharCode(...output);
}
/** Convert text to dash-delimited parameter case. */
function paramCase(source) {
	return tokenize(source, [45, 95], 45);
}
/** Runtime alias for `paramCase`. */
const hyphenate = paramCase;
//#endregion
//#region ../../../vendor/cosmokit/src/time.ts
let Time;
(function(_Time) {
	_Time.millisecond = 1;
	const second = _Time.second = 1e3;
	const minute = _Time.minute = second * 60;
	const hour = _Time.hour = minute * 60;
	const day = _Time.day = hour * 24;
	const week = _Time.week = day * 7;
	let timezoneOffset = (/* @__PURE__ */ new Date()).getTimezoneOffset();
	function setTimezoneOffset(offset) {
		timezoneOffset = offset;
	}
	_Time.setTimezoneOffset = setTimezoneOffset;
	function getTimezoneOffset() {
		return timezoneOffset;
	}
	_Time.getTimezoneOffset = getTimezoneOffset;
	function getDateNumber(date = /* @__PURE__ */ new Date(), offset) {
		if (typeof date === "number") date = new Date(date);
		if (offset === void 0) offset = timezoneOffset;
		return Math.floor((date.valueOf() / minute - offset) / 1440);
	}
	_Time.getDateNumber = getDateNumber;
	function fromDateNumber(value, offset) {
		const date = new Date(value * day);
		if (offset === void 0) offset = timezoneOffset;
		return new Date(+date + offset * minute);
	}
	_Time.fromDateNumber = fromDateNumber;
	const numeric = /\d+(?:\.\d+)?/.source;
	const timeRegExp = new RegExp(`^${[
		"w(?:eek(?:s)?)?",
		"d(?:ay(?:s)?)?",
		"h(?:our(?:s)?)?",
		"m(?:in(?:ute)?(?:s)?)?",
		"s(?:ec(?:ond)?(?:s)?)?"
	].map((unit) => `(${numeric}${unit})?`).join("")}$`);
	function parseTime(source) {
		const capture = timeRegExp.exec(source);
		if (!capture) return 0;
		return (parseFloat(capture[1]) * week || 0) + (parseFloat(capture[2]) * day || 0) + (parseFloat(capture[3]) * hour || 0) + (parseFloat(capture[4]) * minute || 0) + (parseFloat(capture[5]) * second || 0);
	}
	_Time.parseTime = parseTime;
	function parseDate(date) {
		const parsed = parseTime(date);
		if (parsed) date = Date.now() + parsed;
		else if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).toLocaleDateString()}-${date}`;
		else if (/^\d{1,2}-\d{1,2}-\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).getFullYear()}-${date}`;
		return date ? new Date(date) : /* @__PURE__ */ new Date();
	}
	_Time.parseDate = parseDate;
	function format(ms) {
		const abs = Math.abs(ms);
		if (abs >= day - hour / 2) return Math.round(ms / day) + "d";
		else if (abs >= hour - minute / 2) return Math.round(ms / hour) + "h";
		else if (abs >= minute - second / 2) return Math.round(ms / minute) + "m";
		else if (abs >= second) return Math.round(ms / second) + "s";
		return ms + "ms";
	}
	_Time.format = format;
	function toDigits(source, length = 2) {
		return source.toString().padStart(length, "0");
	}
	_Time.toDigits = toDigits;
	function template(template, time = /* @__PURE__ */ new Date()) {
		return template.replace("yyyy", time.getFullYear().toString()).replace("yy", time.getFullYear().toString().slice(2)).replace("MM", toDigits(time.getMonth() + 1)).replace("dd", toDigits(time.getDate())).replace("hh", toDigits(time.getHours())).replace("mm", toDigits(time.getMinutes())).replace("ss", toDigits(time.getSeconds())).replace("SSS", toDigits(time.getMilliseconds(), 3));
	}
	_Time.template = template;
})(Time || (Time = {}));
//#endregion
//#region ../../../vendor/cordis/src/utils.ts
/** Ordered collection of disposable values with O(1) deletion by value. */
var DisposableList = class {
	sn = 0;
	map = /* @__PURE__ */ new Map();
	weak = /* @__PURE__ */ new WeakMap();
	get length() {
		return this.map.size;
	}
	push(value) {
		const sn = ++this.sn;
		this.map.set(sn, value);
		this.weak.set(value, sn);
		return () => this.map.delete(sn);
	}
	delete(value) {
		const sn = this.weak.get(value);
		if (!sn) return false;
		return this.map.delete(sn);
	}
	clear() {
		const values = [...this.map.values()];
		this.map.clear();
		return values.reverse();
	}
	[Symbol.iterator]() {
		return this.map.values();
	}
	[Symbol.for("nodejs.util.inspect.custom")]() {
		return [...this];
	}
};
/** Shared symbols used to avoid public property-name collisions. */
const symbols = {
	shadow: Symbol.for("cordis.shadow"),
	caller: Symbol.for("cordis.caller"),
	receiver: Symbol.for("cordis.receiver"),
	original: Symbol.for("cordis.original"),
	decorator: Symbol.for("cordis.decorator"),
	initHooks: Symbol.for("cordis.initHooks"),
	checkProto: Symbol.for("cordis.checkProto"),
	root: Symbol.for("cordis.root"),
	effect: Symbol.for("cordis.effect"),
	filter: Symbol.for("cordis.filter"),
	isolate: Symbol.for("cordis.isolate"),
	intercept: Symbol.for("cordis.intercept"),
	init: Symbol.for("cordis.init"),
	check: Symbol.for("cordis.check"),
	invoke: Symbol.for("cordis.invoke"),
	metadata: Symbol.for("cordis.metadata"),
	extend: Symbol.for("cordis.extend"),
	tracker: Symbol.for("cordis.tracker"),
	mergeIntercept: Symbol.for("cordis.mergeIntercept"),
	resolveIntercept: Symbol.for("cordis.resolveIntercept")
};
const GeneratorFunction = function* () {}.constructor;
const AsyncGeneratorFunction = async function* () {}.constructor;
/** Return true when a plugin callback should be constructed with `new`. */
function isConstructor(func) {
	if (!func.prototype) return false;
	if (func instanceof GeneratorFunction) return false;
	if (AsyncGeneratorFunction !== Function && func instanceof AsyncGeneratorFunction) return false;
	return true;
}
/** Merge two prototype chains while preserving descriptors from `proto1`. */
function joinPrototype(proto1, proto2) {
	if (proto1 === Object.prototype) return proto2;
	const result = Object.create(joinPrototype(Object.getPrototypeOf(proto1), proto2));
	for (const key of Reflect.ownKeys(proto1)) Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(proto1, key));
	return result;
}
/** Return true for non-null objects and functions. */
function isObject(value) {
	return value && (typeof value === "object" || typeof value === "function");
}
/** Find a property descriptor by walking an object's prototype chain. */
function getPropertyDescriptor(target, prop) {
	let proto = target;
	while (proto) {
		const desc = Reflect.getOwnPropertyDescriptor(proto, prop);
		if (desc) return desc;
		proto = Object.getPrototypeOf(proto);
	}
}
/** Wrap services/functions so method calls see the caller's active context. */
function getTraceable(ctx, value) {
	if (!isObject(value)) return value;
	if (Object.hasOwn(value, symbols.shadow)) return Object.getPrototypeOf(value);
	const tracker = value[symbols.tracker];
	if (!tracker) return value;
	return createTraceable(ctx, value, tracker);
}
/** Return a proxy that overlays readonly or writable properties onto a target. */
function withProps(target, props) {
	if (!props) return target;
	return new Proxy(target, {
		get: (target, prop, receiver) => {
			if (prop in props && prop !== "constructor") return Reflect.get(props, prop, receiver);
			return Reflect.get(target, prop, receiver);
		},
		set: (target, prop, value, receiver) => {
			if (prop in props && prop !== "constructor") return Reflect.set(props, prop, value, receiver);
			return Reflect.set(target, prop, value, receiver);
		}
	});
}
function withProp(target, prop, value) {
	return withProps(target, Object.defineProperty(Object.create(null), prop, {
		value,
		writable: false
	}));
}
function createShadow(useSite, target, property, receiver) {
	if (!property) return receiver;
	const value = getPropertyDescriptor(target, property)?.value;
	if (!value) return receiver;
	const defSite = value[symbols.shadow] ?? value;
	return withProp(receiver, property, useSite.extend({ [symbols.shadow]: defSite }));
}
function createShadowMethod(ctx, value, outer, shadow) {
	return new Proxy(value, { apply: (target, thisArg, args) => {
		if (thisArg === outer) thisArg = shadow;
		return getTraceable(ctx, Reflect.apply(target, thisArg, args));
	} });
}
function createTraceable(ctx, value, tracker) {
	const defSite = ctx[symbols.shadow] ?? ctx;
	const useSite = ctx[symbols.shadow] ? Object.getPrototypeOf(ctx) : ctx;
	const proxy = new Proxy(value, {
		get: (target, prop, receiver) => {
			if (prop === symbols.original) return target;
			if (prop === symbols.caller) return defSite;
			if (prop === tracker.property) return useSite;
			if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
			if (tracker.associate && useSite.reflect.props[`${tracker.associate}.${prop}`]) return Reflect.get(ctx, `${tracker.associate}.${prop}`, withProp(ctx, symbols.receiver, receiver));
			let shadow, innerValue;
			const desc = getPropertyDescriptor(target, prop);
			if (desc && "value" in desc) innerValue = desc.value;
			else {
				shadow = createShadow(useSite, target, tracker.property, receiver);
				innerValue = Reflect.get(target, prop, shadow);
			}
			const innerTracker = innerValue?.[symbols.tracker];
			if (innerTracker) return createTraceable(useSite, innerValue, innerTracker);
			else if (!tracker.noShadow && typeof innerValue === "function") {
				shadow ??= createShadow(useSite, target, tracker.property, receiver);
				return createShadowMethod(useSite, innerValue, receiver, shadow);
			} else return innerValue;
		},
		set: (target, prop, value, receiver) => {
			if (prop === symbols.original) return false;
			if (prop === symbols.caller) return false;
			if (prop === tracker.property) return false;
			if (typeof prop === "symbol") return Reflect.set(target, prop, value, receiver);
			if (tracker.associate && useSite.reflect.props[`${tracker.associate}.${prop}`]) return Reflect.set(ctx, `${tracker.associate}.${prop}`, value, withProp(ctx, symbols.receiver, receiver));
			const shadow = createShadow(useSite, target, tracker.property, receiver);
			return Reflect.set(target, prop, value, shadow);
		},
		apply: (target, thisArg, args) => {
			return applyTraceable(tracker.noShadow ? proxy : createShadow(useSite, target, tracker.property, proxy), target, thisArg, args);
		}
	});
	return proxy;
}
function applyTraceable(proxy, value, thisArg, args) {
	if (!value[symbols.invoke]) return Reflect.apply(value, thisArg, args);
	return value[symbols.invoke].apply(proxy, args);
}
/** Create a callable service object that dispatches through `symbols.invoke`. */
function createCallable(name, proto, tracker) {
	const self = function(...args) {
		const proxy = createTraceable(self["ctx"], self, tracker);
		return Reflect.apply(proxy, this, args);
	};
	defineProperty(self, "name", name);
	return Object.setPrototypeOf(self, proto);
}
function handleError(info, reason, getOuterStack) {
	const innerLines = info.error.stack.split("\n");
	if (typeof reason?.stack !== "string") {
		const outerError = new Error(reason);
		const lines = outerError.stack.split("\n");
		lines.splice(1, Infinity, ...getOuterStack());
		outerError.stack = lines.join("\n");
		throw outerError;
	}
	const lines = reason.stack.split("\n");
	let index = lines.indexOf(innerLines[2]);
	if (index === -1) throw reason;
	index -= info.offset;
	while (index > 0) {
		if (!lines[index - 1].endsWith(" (<anonymous>)")) break;
		index -= 1;
	}
	lines.splice(index, Infinity, ...getOuterStack());
	reason.stack = lines.join("\n");
	throw reason;
}
/** Run a callback and splice outer call-site frames into thrown async errors. */
function composeError(callback, getOuterStack = buildOuterStack()) {
	const info = {
		offset: 1,
		error: /* @__PURE__ */ new Error()
	};
	try {
		const result = callback(info);
		if (isObject(result) && "then" in result) return result.then(void 0, (reason) => handleError(info, reason, getOuterStack));
		else return result;
	} catch (reason) {
		handleError(info, reason, getOuterStack);
	}
}
/** Capture a lazy stack-frame supplier for later error composition. */
function buildOuterStack(offset = 0) {
	const outerError = /* @__PURE__ */ new Error();
	return () => outerError.stack.split("\n").slice(3 + offset);
}
//#endregion
//#region ../../../vendor/cordis/src/fiber.ts
const kValidationError = Symbol.for("ValidationError");
/** Error raised when plugin configuration fails standard-schema validation. */
var ValidationError = class ValidationError extends TypeError {
	issues;
	name = "ValidationError";
	/**
	* Build the aggregated message from schema issues.
	*
	* @param issues — the standard-schema issues, one message line each.
	*/
	constructor(issues) {
		super(`invalid config:\n` + issues.map((issue) => {
			if (issue.path?.length) return `  - ${issue.message} (at ${ValidationError.formatPath(issue.path)})`;
			else return `  - ${issue.message}`;
		}).join("\n"));
		this.issues = issues;
	}
	/**
	* Test whether a value is a config `ValidationError`, including one from another copy of Cordis.
	*
	* @param error — the value to test.
	* @returns `true` if `error` carries the global validation-error brand.
	*/
	static is(error) {
		return !!error?.[kValidationError];
	}
	/**
	* Convert an issue path to plain property keys.
	*
	* @param path — the standard-schema issue path; segments may be `{ key }` objects.
	* @returns the property keys, or an empty array when the issue has no path.
	*/
	static normalizePath(path = []) {
		return path.map((segment) => typeof segment === "object" ? segment.key : segment);
	}
	/**
	* Format an issue path as a dotted string.
	*
	* @param path — the standard-schema issue path.
	* @returns the keys joined with `.`.
	*/
	static formatPath(path) {
		return ValidationError.normalizePath(path).map(String).join(".");
	}
};
Object.defineProperty(ValidationError.prototype, kValidationError, { value: true });
/**
* Validate and normalize config for a plugin runtime before it starts.
*
* @param runtime — the plugin runtime whose `Config` schema to apply.
* @param config — the raw user config.
* @returns the validated config, or `config` unchanged if the runtime has no schema.
* @throws {ValidationError} when validation reports issues.
*/
function resolveConfig(runtime, config) {
	if (!runtime.Config) return config;
	const result = runtime.Config["~standard"].validate(config);
	if ("then" in result) throw new TypeError("Async config validation is not supported");
	if (result.issues) throw new ValidationError(result.issues);
	else return result.value;
}
const effectInertia = /* @__PURE__ */ new WeakMap();
function runDisposable(dispose) {
	const result = dispose();
	return effectInertia.get(dispose)?.() ?? result;
}
/** Notify plugin teardown without allowing one observer to break ownership cleanup. */
function emitPluginDisposed(context, fiber) {
	const args = ["internal/plugin", fiber];
	let callbacks;
	try {
		callbacks = context.events.dispatch("emit", args);
	} catch (error) {
		context.logger.error(error);
		return;
	}
	for (const callback of callbacks) try {
		const returned = callback(...args);
		Promise.resolve(returned).catch((error) => context.logger.error(error));
	} catch (error) {
		context.logger.error(error);
	}
}
/** Framework error with a stable machine-readable code. */
var CordisError = class CordisError extends Error {
	code;
	/**
	* @param code — the stable error code; also the default message.
	* @param message — optional human-readable override.
	*/
	constructor(code, message) {
		super(message ?? CordisError.Code[code]);
		this.code = code;
	}
};
(function(_CordisError) {
	_CordisError.Code = { INACTIVE_EFFECT: "cannot create effect on inactive context" };
})(CordisError || (CordisError = {}));
const INACTIVE = "__INACTIVE__";
/**
* Runtime instance of one plugin application.
*
* A fiber tracks dependency state, raw and effective config, lifecycle effects, and
* cleanup for the plugin context returned by `ctx.plugin()`.
*/
var Fiber = class {
	parent;
	inject;
	runtime;
	/** Unique id within the registry; 0 for the root fiber, `null` once disposed. */
	uid;
	/** The context this fiber's plugin runs in (extends the parent context). */
	ctx;
	/** Raw plugin input retained for the next activation. */
	config;
	/** Current lifecycle state; transitions emit `internal/status`. */
	state = 0;
	/** Dispose this fiber: unload the plugin, then settle once cleanup finished. */
	dispose;
	/** Required implementations retained through dependent teardown. */
	committed;
	/** Service implementations owned by this fiber, including isolated provisions. */
	provisions = /* @__PURE__ */ new Set();
	/** The in-flight load/unload transition, if one is currently running. */
	inertia;
	_hooks = Object.create(null);
	_disposables = new DisposableList();
	context;
	_error;
	_revision = 0;
	_configRevision = 0;
	_effectiveConfig;
	_runner;
	_store = Object.create(null);
	_release;
	/**
	* Create a fiber. Plugin authors normally obtain fibers from `ctx.plugin()`
	* rather than constructing them directly.
	*
	* @param parent — the context the plugin was loaded from.
	* @param config — raw config, validated against the runtime's schema.
	* @param inject — resolved dependency map (service name → intercept config).
	* @param runtime — the shared plugin runtime, or `null` for the root fiber.
	* @param getOuterStack — captures the caller stack for effect diagnostics.
	*/
	constructor(parent, config, inject, runtime, getOuterStack) {
		this.parent = parent;
		this.inject = inject;
		this.runtime = runtime;
		this.config = config;
		const collect = (dispose) => {
			this._disposables.push(dispose);
		};
		if (runtime) {
			this.uid = parent.registry.counter;
			this.ctx = this.context = parent.extend({ fiber: this });
			this._runner = {
				epoch: INACTIVE,
				getOuterStack,
				execute: function() {
					const config = this.resolveConfig(this.config);
					this._effectiveConfig = config;
					if (isConstructor(runtime.callback)) {
						const instance = new runtime.callback(this.ctx, config);
						for (const hook of instance?.[symbols.initHooks] ?? []) hook();
						return instance?.[symbols.init]?.();
					} else return runtime.callback(this.ctx, config);
				},
				collect
			};
			this.dispose = parent.fiber.effect(() => {
				const remove = runtime.fibers.push(this);
				return async () => {
					this.uid = null;
					emitPluginDisposed(this.context, this);
					if (this.ctx.registry.has(runtime.callback)) {
						remove();
						if (!runtime.fibers.length) this.ctx.registry.delete(runtime.callback);
					}
					this._setEpoch(INACTIVE);
					if (!this.inertia) this._updateState(() => {
						this.inertia = this._unload();
						return 5;
					});
					while (this.inertia) await this.inertia;
					this._updateState(() => {});
				};
			}, "ctx.plugin()");
			try {
				this.context.emit("internal/plugin", this);
			} catch (error) {
				Promise.resolve(this.dispose()).catch((reason) => this.ctx.logger.error(reason));
				throw error;
			}
			if (this.uid !== null && parent.fiber.state !== 5) {
				for (const name of Object.keys(this.inject)) this._checkImpl(name);
				this._refresh();
			}
		} else {
			this.uid = 0;
			this.ctx = this.context = parent;
			this.state = 2;
			this.committed = Object.create(null);
			this._runner = {
				epoch: "0",
				getOuterStack,
				execute: () => {},
				collect
			};
			this.dispose = () => this.restart();
		}
	}
	/** The plugin's display name, inherited from the nearest named ancestor, else `'root'`. */
	get name() {
		let fiber = this;
		do {
			if (fiber.runtime?.name) return fiber.runtime.name;
			fiber = fiber.parent.fiber;
		} while (fiber !== fiber.parent.fiber);
		return "root";
	}
	/**
	* Throw if the fiber has already been disposed.
	*
	* @returns nothing when the fiber is still active.
	* @throws {CordisError} `INACTIVE_EFFECT` when the fiber's uid has been cleared.
	*/
	assertActive() {
		if (this.uid !== null) return;
		throw new CordisError("INACTIVE_EFFECT");
	}
	_execute(runner) {
		const oldEpoch = runner.epoch;
		return composeError((info) => {
			const safeCollect = (dispose) => {
				if (typeof dispose === "function") runner.collect(dispose);
				else if (!isNullable(dispose)) throw new TypeError("Invalid effect");
			};
			const effect = runner.execute.call(this);
			if (typeof effect === "function") return runner.collect(effect);
			else if (isNullable(effect)) {} else if (!isObject(effect)) throw new TypeError("Invalid effect");
			else if ("then" in effect) return effect.then(safeCollect);
			else if (Symbol.iterator in effect) {
				info.error = /* @__PURE__ */ new Error();
				const iter = effect[Symbol.iterator]();
				while (true) {
					const result = iter.next();
					safeCollect(result.value);
					if (result.done) return;
				}
			} else if (Symbol.asyncIterator in effect) {
				const iter = effect[Symbol.asyncIterator]();
				return (async () => {
					await Promise.resolve();
					info.error = /* @__PURE__ */ new Error();
					while (true) {
						if (runner.epoch !== oldEpoch) return;
						const result = await iter.next();
						safeCollect(result.value);
						if (result.done) return;
					}
				})();
			} else throw new TypeError("Invalid effect");
		}, runner.getOuterStack);
	}
	effect(execute, label = "anonymous") {
		this.assertActive();
		if (this.state === 5) throw new CordisError("INACTIVE_EFFECT");
		const disposables = [];
		let disposing = false;
		let disposalTask;
		const dispose = () => {
			if (disposing) return disposalTask;
			disposing = true;
			let task;
			for (const disposable of disposables.splice(0).reverse()) if (task) task = task.then(() => runDisposable(disposable));
			else {
				const result = runDisposable(disposable);
				if (isObject(result) && "then" in result) task = result;
			}
			return disposalTask = task;
		};
		const meta = {
			label,
			children: []
		};
		const runner = {
			execute,
			epoch: true,
			collect: (dispose) => {
				disposables.push(dispose);
				this._disposables.delete(dispose);
				if (dispose[symbols.effect]) meta.children.push(dispose[symbols.effect]);
			},
			getOuterStack: buildOuterStack()
		};
		let task;
		let executing = true;
		let resolveSetup;
		let rejectSetup;
		let setupBarrier;
		let setupFailed = false;
		let inFlight;
		let removeWrapper = () => false;
		const waitForSetup = () => {
			setupBarrier ??= new Promise((resolve, reject) => {
				resolveSetup = resolve;
				rejectSetup = reject;
			});
			return setupBarrier;
		};
		const disposeAfter = (setup) => {
			return Promise.resolve(setup).then(() => dispose(), async (reason) => {
				await dispose();
				throw reason;
			});
		};
		const finalizeDisposal = (callback) => {
			let result;
			try {
				result = callback();
			} catch (error) {
				removeWrapper();
				throw error;
			}
			if (isObject(result) && "then" in result) {
				const pending = Promise.resolve(result).finally(() => {
					removeWrapper();
					if (inFlight === pending) inFlight = void 0;
				});
				return inFlight = pending;
			}
			removeWrapper();
			return result;
		};
		const wrapper = defineProperty(() => {
			if (!runner.epoch) return setupFailed ? inFlight : void 0;
			runner.epoch = false;
			return finalizeDisposal(() => {
				if (executing) return disposeAfter(waitForSetup());
				return task ? disposeAfter(task) : dispose();
			});
		}, symbols.effect, meta);
		effectInertia.set(wrapper, () => inFlight);
		removeWrapper = this._disposables.push(wrapper);
		try {
			task = this._execute(runner);
		} catch (reason) {
			executing = false;
			setupFailed = true;
			runner.epoch = false;
			let cleanup;
			try {
				cleanup = finalizeDisposal(dispose);
			} finally {
				rejectSetup?.(reason);
			}
			if (isObject(cleanup) && "then" in cleanup) cleanup.catch((error) => this.ctx.logger.error(error));
			throw reason;
		}
		executing = false;
		if (setupBarrier) Promise.resolve(task).then(resolveSetup, rejectSetup);
		task?.catch(() => {
			if (!runner.epoch) return dispose();
			return finalizeDisposal(dispose);
		}).catch((error) => this.ctx.logger.error(error));
		const disposeAsync = () => {
			if (!runner.epoch) return;
			runner.epoch = false;
			return finalizeDisposal(dispose);
		};
		wrapper.then = async (onFulfilled, onRejected) => {
			return Promise.resolve(task).then(() => disposeAsync).then(onFulfilled, onRejected);
		};
		return wrapper;
	}
	/**
	* Return metadata for currently registered effects.
	*
	* @returns one {@link EffectMeta} tree per labeled live effect.
	*/
	getEffects() {
		return [...this._disposables].map((dispose) => dispose[symbols.effect]).filter(Boolean);
	}
	_getState() {
		if (this.uid === null) return 4;
		if (this._error) return 3;
		if (this._runner.epoch !== INACTIVE) return 2;
		return 0;
	}
	_updateState(callback) {
		const oldState = this.state;
		this.state = callback() ?? this._getState();
		if (oldState === this.state) return;
		this.context.emit("internal/status", this, oldState);
		if (oldState !== 2 && this.state !== 2) return;
		for (const key of Reflect.ownKeys(this.ctx.reflect.store)) {
			const impl = this.ctx.reflect.store[key];
			if (impl.ctx.fiber !== this) continue;
			this.ctx.isolate(impl.name, impl.isolate).reflect.notify([impl.name]);
		}
	}
	_checkImpl(name) {
		const impl = this.ctx.reflect._getImpl(name, true);
		if (!impl) return delete this._store[name];
		try {
			if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) return delete this._store[name];
		} catch (error) {
			impl.ctx.logger.error(error);
			return delete this._store[name];
		}
		this._store[name] = impl;
	}
	_refresh() {
		let epoch = `${this._revision}`;
		for (const name of Object.keys(this.inject)) {
			const impl = this._store[name];
			if (!impl) {
				epoch = INACTIVE;
				break;
			}
			epoch += ":" + impl.uid;
		}
		this._setEpoch(epoch);
	}
	_setEpoch(epoch) {
		const oldEpoch = this._runner.epoch;
		if (epoch === oldEpoch) return;
		if (this._error) return;
		this._runner.epoch = epoch;
		if (this.inertia) return;
		this._updateState(() => {
			if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
				this.inertia = this._reload();
				return 1;
			} else {
				this.inertia = this._unload();
				return 5;
			}
		});
	}
	/** Raw input retained for the next activation, without evaluating expressions or validating it. */
	get rawConfig() {
		return this.ctx.fiber.config;
	}
	/** Retain raw input without changing the running config or triggering an update. */
	set rawConfig(config) {
		this.ctx.fiber.config = config;
		this.ctx.fiber._configRevision++;
	}
	/**
	* The object passed to plugin activation or the latest successful update that retained the instance.
	* Candidate resolution does not publish it; volatile updates retain its references.
	* Undefined before activation and readable after unload; callers requiring a live instance check `state`.
	*/
	get effectiveConfig() {
		return this.ctx.fiber._effectiveConfig;
	}
	/**
	* Evaluate and validate a candidate using this fiber's `internal/config` hooks and runtime schema.
	* Does not publish the result, replace raw input, or commit running volatile references.
	* Required injections must be available when a hook uses them.
	* @param config Raw candidate input.
	* @returns The candidate's resolved config, retaining the schema's result identity.
	* @throws {ValidationError} when the runtime schema rejects the candidate; hook errors propagate.
	*/
	resolveConfig(config) {
		const fiber = this.ctx.fiber;
		return fiber.context.waterfall("internal/config", fiber, () => config);
	}
	async _reload() {
		this.committed = { ...this._store };
		for (const impl of Object.values(this.committed)) {
			if (impl.ctx.fiber === this) continue;
			impl.dependents.add(this);
		}
		const oldEpoch = this._runner.epoch;
		try {
			await Promise.resolve();
			if (this._runner.epoch === oldEpoch) await this._execute(this._runner);
		} catch (reason) {
			this.ctx.logger.error(reason);
			if (this._runner.epoch === oldEpoch) {
				this._error = reason;
				this._runner.epoch = INACTIVE;
			}
		}
		this._updateState(() => {
			if (this._runner.epoch === oldEpoch) this.inertia = void 0;
			else {
				this.inertia = this._unload();
				return 5;
			}
		});
	}
	async _unload() {
		while ([...this.provisions].some((impl) => impl.dependents.size)) await new Promise((resolve) => this._release = resolve);
		this._release = void 0;
		await Promise.all(this._disposables.clear().map(async (dispose) => {
			try {
				await composeError(async (info) => {
					await Promise.resolve();
					info.error = /* @__PURE__ */ new Error();
					await runDisposable(dispose);
				}, this._runner.getOuterStack);
			} catch (reason) {
				this.ctx.logger.error(reason);
			}
		}));
		for (const impl of Object.values(this.committed ?? {})) {
			if (!impl.dependents.delete(this) || impl.dependents.size) continue;
			impl.release?.();
			impl.ctx.fiber._release?.();
		}
		this.committed = void 0;
		this._updateState(() => {
			if (this._runner.epoch === INACTIVE) this.inertia = void 0;
			else {
				this.inertia = this._reload();
				return 1;
			}
		});
	}
	/**
	* Wait for current lifecycle work and rethrow startup errors.
	*
	* @returns this fiber, once it has settled into a stable state.
	* @throws the config-validation or plugin-startup error, if any.
	*/
	async await() {
		while (this.inertia) await this.inertia;
		if (this._error) throw this._error;
		return this;
	}
	/**
	* Dispose and immediately reload this plugin with its current config.
	*
	* @returns a promise resolving once the reload settled.
	* @throws {CordisError} `INACTIVE_EFFECT` when the fiber is already disposed.
	*/
	async restart() {
		const fiber = this.ctx.fiber;
		fiber.assertActive();
		fiber._revision++;
		fiber._refresh();
		await fiber.await();
	}
	/**
	* Resolve a candidate, retain its raw config and apply it through the update waterfall.
	* @param config Raw config; pending fibers defer resolution until activation.
	* @param noSave Suppress the persistence notification when true.
	* @returns The awaited update/restart result, or undefined when a synchronous listener handles it.
	* @throws {ValidationError} when an active fiber's candidate is invalid.
	*/
	update(config, noSave = false) {
		const fiber = this.ctx.fiber;
		fiber.assertActive();
		const loaded = fiber._runner.epoch !== INACTIVE;
		const resolved = loaded ? fiber.resolveConfig(config) : void 0;
		if (!noSave) fiber.context.emit("internal/commit", fiber, config);
		fiber.config = config;
		fiber._error = void 0;
		const configRevision = ++fiber._configRevision;
		const epoch = fiber._runner.epoch;
		const committed = fiber.committed;
		let restarted = false;
		const restart = () => {
			restarted = true;
			return fiber.restart();
		};
		const publish = () => {
			if (!restarted && fiber.uid !== null && fiber._configRevision === configRevision && fiber._runner.epoch === epoch && fiber.committed === committed) fiber._effectiveConfig = resolved;
		};
		const result = loaded ? fiber.context.waterfall(fiber, "internal/update", resolved, restart) : restart();
		if (result === void 0) {
			publish();
			return;
		}
		const task = Promise.resolve(result).then(publish);
		task.catch(() => {});
		return task;
	}
};
//#endregion
//#region ../../../vendor/cordis/src/events.ts
/**
* Return whether an event result should stop a bail-style dispatch.
*
* @param value — a listener's return value.
* @returns `true` unless `value` is `null`, `false`, or `undefined`.
*/
function isBailed(value) {
	return value !== null && value !== false && value !== void 0;
}
/**
* Event bus installed as `ctx.events` and mixed into every context.
*
* The service supports concurrent, synchronous, serial, bail, and waterfall
* dispatch and automatically disposes listeners with their owning fiber.
*/
var EventsService = class {
	ctx;
	_hooks = Object.create(null);
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
		this.on("internal/listener", function(name, listener, options) {
			if (name === "internal/update" && !options.global) {
				const hooks = this.fiber._hooks["internal/update"] ??= new DisposableList();
				const method = options.prepend ? "unshift" : "push";
				return this.fiber.effect(() => hooks[method](listener), "ctx.on(\"internal/update\")");
			}
		});
		this.on("internal/update", function(config, next) {
			const cbs = [...this._hooks["internal/update"] || []];
			const _next = () => {
				return (cbs.shift() ?? next).call(this, config, _next);
			};
			return _next();
		}, {
			global: true,
			prepend: true
		});
		this.on("internal/config", (fiber, next) => {
			const config = next();
			return fiber.runtime ? resolveConfig(fiber.runtime, config) : config;
		});
	}
	_resolve(type, args) {
		const thisArg = typeof args[0] === "object" || typeof args[0] === "function" ? args.shift() : null;
		const name = args.shift();
		if ((typeof name !== "string" || !name.startsWith("internal/")) && this._hooks["internal/dispatch"]?.length) this.emit("internal/dispatch", type, name, args, thisArg);
		const filter = thisArg?.[Context.filter];
		return [
			thisArg,
			(this._hooks[name] || []).filter((hook) => hook.global || !filter || filter.call(thisArg, hook.ctx)).map((hook) => hook.callback),
			name
		];
	}
	/**
	* Resolve bound callbacks using the event's context filter.
	* @param type Dispatch mode reported to observers.
	* @param args Dispatch arguments, consumed through the event name.
	* @returns Matching callbacks bound to the dispatch receiver.
	* DSH retains callback enumeration for per-listener error containment.
	*/
	dispatch(type, args) {
		const [thisArg, callbacks] = this._resolve(type, args);
		return callbacks.map((callback) => callback.bind(thisArg));
	}
	/**
	* Run listeners concurrently and wait for all of them.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns a promise resolving once every listener has settled.
	*/
	async parallel(...args) {
		const [thisArg, callbacks, name] = this._resolve("parallel", args);
		const errors = (await Promise.allSettled(callbacks.map(async (callback) => Reflect.apply(callback, thisArg, args)))).filter((result) => result.status === "rejected");
		if (!errors.length) return;
		const label = typeof name === "symbol" ? String(name) : `"${name}"`;
		throw new AggregateError(errors.map((error) => error.reason), `one or more listeners of event ${label} failed`);
	}
	/**
	* Run listeners synchronously without waiting for returned promises.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	*/
	emit(...args) {
		const [thisArg, callbacks] = this._resolve("emit", args);
		for (const callback of callbacks) Reflect.apply(callback, thisArg, args);
	}
	/**
	* Run listeners in order, awaiting each, until one returns a bail value.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns the first bail value (see {@link isBailed}), if any.
	*/
	async serial(...args) {
		const [thisArg, callbacks] = this._resolve("serial", args);
		for (const callback of callbacks) {
			const result = await Reflect.apply(callback, thisArg, args);
			if (isBailed(result)) return result;
		}
	}
	/**
	* Run listeners synchronously until one returns a bail value.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns the first bail value (see {@link isBailed}), if any.
	*/
	bail(...args) {
		const [thisArg, callbacks] = this._resolve("bail", args);
		for (const callback of callbacks) {
			const result = Reflect.apply(callback, thisArg, args);
			if (isBailed(result)) return result;
		}
	}
	/**
	* Compose listeners around the final `next` callback.
	*
	* The last dispatch argument is treated as the innermost `next`. Listeners
	* run outermost-first; a listener that does not call `next()` vetoes the
	* rest of the chain, including the built-in behavior.
	*
	* @param args — optional `this`, the event name, listener arguments, then `next`.
	* @returns the outermost listener's return value.
	*/
	waterfall(...args) {
		const [thisArg, callbacks] = this._resolve("waterfall", args);
		const inner = args.pop();
		const dispatch = () => {
			const callback = callbacks.shift();
			if (!callback) return inner();
			let called = false;
			const next = () => {
				if (called) throw new Error("next() called multiple times");
				called = true;
				return dispatch();
			};
			return Reflect.apply(callback, thisArg, [...args, next]);
		};
		return dispatch();
	}
	register(label, name, callback, options) {
		const method = options.prepend ? "unshift" : "push";
		return this.ctx.fiber.effect(() => {
			(this._hooks[name] ??= [])[method]({
				ctx: this.ctx,
				callback,
				...options
			});
			return () => this.unregister(name, callback);
		}, label);
	}
	unregister(name, callback) {
		const hooks = this._hooks[name];
		if (!hooks) return;
		const index = hooks.findIndex((hook) => hook.callback === callback);
		if (index >= 0) {
			hooks.splice(index, 1);
			if (!hooks.length) delete this._hooks[name];
			return true;
		}
	}
	/**
	* Register an event listener owned by the current fiber.
	*
	* The listener is removed automatically when the fiber unloads. Throws
	* `CordisError('INACTIVE_EFFECT')` if the fiber is already disposed.
	*
	* @param name — the event name to listen for.
	* @param listener — called with the dispatch arguments.
	* @param options — listener options; a boolean is shorthand for `prepend`.
	* @returns a disposer removing the listener; `true` if it was still registered.
	*/
	on(name, listener, options) {
		if (typeof options !== "object") options = { prepend: options };
		this.ctx.fiber.assertActive();
		listener = this.ctx.reflect.bind(listener);
		const result = this.bail(this.ctx, "internal/listener", name, listener, options);
		if (result) return result;
		const label = `ctx.on(${typeof name === "string" ? JSON.stringify(name) : name.toString()})`;
		return this.register(label, name, listener, options);
	}
	/**
	* Register an event listener that disposes itself after the first call.
	*
	* @param name — the event name to listen for.
	* @param listener — called at most once with the dispatch arguments.
	* @param options — listener options; a boolean is shorthand for `prepend`.
	* @returns a disposer removing the listener; `true` if it was still registered.
	*/
	once(name, listener, options) {
		const dispose = this.on(name, function(...args) {
			dispose();
			return listener.apply(this, args);
		}, options);
		return dispose;
	}
};
//#endregion
//#region ../../../vendor/cordis/src/reflect.ts
function enhanceError(error) {
	const lines = error.stack.split("\n");
	lines.splice(0, 2, `Error: ${error.message}`);
	error.stack = lines.join("\n");
	return error;
}
const RESERVED_WORDS = ["prototype", "then"];
function isSpecialProperty(prop) {
	return typeof prop === "symbol" || RESERVED_WORDS.includes(prop) || parseInt(prop).toString() === prop || prop.startsWith("_");
}
/**
* Resolve an access to service `name` from the def site `ctx` by walking up its fibers.
*
* - `{ impl }`: a fiber provides the impl itself in the same isolation.
* - `{ fiber, impl }`: the impl comes from the committed view of `fiber`.
* - `{ fiber }`: `fiber` declares the service but is inactive.
* - `undefined`: no fiber declares the service, or the walk reaches a context that isolates `name` again.
*
* @param ctx — the def-site context of the access.
* @param name — the service name being accessed.
* @returns the fiber whose `inject` admits the access and the impl the access reaches, or `undefined`.
*/
function locate(ctx, name) {
	const key = ctx[symbols.isolate][name];
	let table = ctx[symbols.isolate];
	let fiber = ctx.fiber;
	while (true) {
		let impl;
		for (const provision of fiber.provisions) if (provision.name === name && provision.ctx[symbols.isolate][name] === key) impl = provision;
		if (impl) return { impl };
		while (table !== fiber.ctx[symbols.isolate]) {
			if (!table || Object.hasOwn(table, name)) return;
			table = Object.getPrototypeOf(table);
		}
		impl = fiber.committed?.[name];
		if (impl || name in fiber.inject) return {
			fiber,
			impl
		};
		if (!fiber.runtime) return;
		fiber = fiber.parent.fiber;
	}
}
/**
* Reflection and service-resolution layer installed as `ctx.reflect`.
*
* This service powers the context proxy, service registration, accessors, and
* the mixins that expose core service methods directly on `ctx`.
*/
var ReflectService = class {
	ctx;
	/** Proxy traps implementing service resolution for every context object. */
	static handler = {
		get: (target, prop, ctx) => {
			if (isSpecialProperty(prop)) return Reflect.get(target, prop, ctx);
			if (Reflect.has(target, prop)) return getTraceable(ctx, Reflect.get(target, prop, ctx));
			const error = /* @__PURE__ */ new Error(`cannot get property "${prop}" without inject`);
			try {
				const def = target.reflect.props[prop];
				if (def?.type === "accessor") return def.get.call(ctx, ctx[symbols.receiver], error);
				const defSite = ctx[symbols.shadow] ?? ctx;
				if (!defSite.fiber.runtime) return ctx.reflect.get(prop, false);
				return ctx.events.waterfall("internal/get", ctx, prop, error, () => {
					const result = locate(defSite, prop);
					if (!result) throw error;
					if (result.impl) return getTraceable(ctx, result.impl.value);
					error.message = `cannot get required service "${prop}" in inactive context`;
					throw error;
				});
			} catch (e) {
				throw e === error ? enhanceError(e) : e;
			}
		},
		set: (target, prop, value, ctx) => {
			if (isSpecialProperty(prop)) return Reflect.set(target, prop, value, ctx);
			const error = /* @__PURE__ */ new Error(`cannot set property "${prop}" without provide`);
			const def = target.reflect.props[prop];
			if (!def) {
				if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx);
				throw enhanceError(error);
			}
			try {
				if (def.type === "accessor") {
					if (!def.set) return false;
					return def.set.call(ctx, value, ctx[symbols.receiver], error);
				}
				return ctx.events.waterfall("internal/set", ctx, prop, value, error, () => {
					return ctx.reflect.set(prop, value, error);
				});
			} catch (e) {
				throw e === error ? enhanceError(e) : e;
			}
		},
		has: (target, prop) => {
			if (isSpecialProperty(prop)) return Reflect.has(target, prop);
			if (Reflect.has(target, prop)) return true;
			return !!target.reflect.props[prop];
		}
	};
	/** Service implementations, keyed by isolation label. */
	store = Object.create(null);
	/** Declared context properties (services and accessors), by name. */
	props = Object.create(null);
	_implCounter = 0;
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
		this.mixin("reflect", [
			"get",
			"set",
			"provide",
			"accessor",
			"mixin"
		]);
		this.mixin("fiber", ["runtime", "effect"]);
		this.mixin("registry", ["inject", "plugin"]);
		this.mixin("events", [
			"on",
			"once",
			"parallel",
			"emit",
			"serial",
			"bail",
			"waterfall"
		]);
	}
	/**
	* Read a service from the store without the inject requirement.
	*
	* @param name — the service name.
	* @param strict — when `true`, only return implementations whose providing
	* fiber is currently active.
	* @returns the service value, or `undefined` when not (yet) provided.
	*/
	get(name, strict = true) {
		return getTraceable(this.ctx, this._getImpl(name, strict)?.value);
	}
	_getImpl(name, strict = true) {
		const key = this.ctx[symbols.isolate][name];
		const impl = key && this.store[key];
		if (!impl) return;
		if (strict && impl.ctx.fiber.state !== 2) return;
		return impl;
	}
	/**
	* Overwrite a provided service's value.
	*
	* @param name — the service name.
	* @param value — the new service value.
	* @param error — carrier for the caller stack in diagnostics.
	* @returns `true` on success.
	* @throws when `name` was never provided, or was provided by another fiber.
	*/
	set(name, value, error) {
		const key = this.ctx[symbols.isolate][name];
		const impl = this.store[key];
		if (!impl) throw new Error(`cannot set property "${name}" without provide`);
		if (impl.ctx.fiber !== this.ctx.fiber) throw new Error(`cannot set property "${name}" in multiple fibers`);
		impl.value = value;
		return true;
	}
	/**
	* Register a service implementation owned by the current fiber.
	*
	* See the `ctx.provide()` overload above for the full contract.
	*
	* @param name — the service name.
	* @param value — the service value.
	* @param check — optional availability predicate for dependents.
	* @returns a disposer that unregisters the service.
	*/
	provide(name, value, check) {
		return this.ctx.fiber.effect(() => {
			if (!this.props[name]) this.props[name] ??= { type: "service" };
			else if (this.props[name].type !== "service") throw new Error(`property "${name}" is already declared as ${this.props[name].type}`);
			this.props[name] = { type: "service" };
			this.ctx[symbols.root][symbols.isolate][name] ??= Symbol(name);
			const key = this.ctx[symbols.isolate][name];
			const impl = {
				uid: ++this._implCounter,
				name,
				value,
				ctx: this.ctx,
				check,
				isolate: key,
				dependents: /* @__PURE__ */ new Set()
			};
			if (this.store[key]) throw new Error(`service "${name}" has been registered at <${this.store[key].ctx.fiber.name}>`);
			this.store[key] = impl;
			this.ctx.fiber.provisions.add(impl);
			if (this.ctx.fiber.state === 2) this.notify([name]);
			return async () => {
				if (this.store[impl.isolate] === impl) delete this.store[impl.isolate];
				this.ctx.isolate(name, impl.isolate).reflect.notify([name]);
				await new Promise((resolve) => {
					impl.release = resolve;
					if (!impl.dependents.size) resolve();
				});
				impl.release = void 0;
				this.ctx.fiber.provisions.delete(impl);
			};
		}, `ctx.provide(${JSON.stringify(name)})`);
	}
	/**
	* Re-evaluate every fiber that requires one of the given services.
	*
	* @param names — the service names that changed.
	* @param filter — restricts notification to matching isolation scopes.
	*/
	notify(names, filter = (ctx, name) => ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name]) {
		for (const runtime of this.ctx.registry.values()) for (const fiber of runtime.fibers) {
			let hasUpdate = false;
			for (const name of names) {
				if (!(name in fiber.inject)) continue;
				if (!filter(fiber.ctx, name)) continue;
				hasUpdate = true;
				fiber._checkImpl(name);
			}
			if (!hasUpdate) continue;
			fiber._refresh();
		}
		for (const name of names) {
			const self = Object.create(this.ctx);
			self[symbols.filter] = (target) => filter(target, name);
			this.ctx.events.emit(self, "internal/service", name, this._getImpl(name, false)?.value);
		}
	}
	/**
	* Define a computed context property backed by get/set hooks.
	*
	* @param name — the context property name.
	* @param options — the `get` hook and optional `set` hook.
	* @returns a disposer that removes the accessor.
	*/
	accessor(name, options) {
		return this.ctx.fiber.effect(() => {
			if (name in this.props) throw new Error(`property "${name}" is already declared as ${this.props[name].type}`);
			this.props[name] = {
				type: "accessor",
				...options
			};
			return () => delete this.props[name];
		}, `ctx.accessor(${JSON.stringify(name)})`);
	}
	/**
	* Expose selected members of a service directly on `ctx`.
	*
	* See the `ctx.mixin()` overload above for the full contract.
	*
	* @param source — a context property name or a source object.
	* @param mixins — keys to forward, or a source-key → ctx-key map.
	* @returns a disposer that removes all created accessors.
	*/
	mixin(source, mixins) {
		const self = this;
		return this.ctx.fiber.effect(function* () {
			const entries = Array.isArray(mixins) ? mixins.map((key) => [key, key]) : Object.entries(mixins);
			const getTarget = (ctx, error) => {
				return ctx[source];
			};
			for (const [key, value] of entries) yield self.accessor(value, {
				get(receiver, error) {
					const service = getTarget(this, error);
					if (isNullable(service)) return service;
					const mixin = receiver ? withProps(receiver, service) : service;
					const value = Reflect.get(service, key, mixin);
					if (typeof value !== "function") return value;
					return value.bind(mixin ?? service);
				},
				set(value, receiver, error) {
					const service = getTarget(this, error);
					const mixin = receiver ? withProps(receiver, service) : service;
					return Reflect.set(service, key, value, mixin);
				}
			});
		}, `ctx.mixin(${JSON.stringify(source)})`);
	}
	/**
	* Attach this context's tracing wrapper to a value.
	*
	* @param value — the value to wrap.
	* @returns the traceable wrapper (or the value itself when not applicable).
	*/
	trace(value) {
		return getTraceable(this.ctx, value);
	}
	/**
	* Wrap a callback so calls trace `this` and arguments to this context.
	*
	* @param callback — the function to wrap.
	* @returns a proxy delegating to `callback` with traced values.
	*/
	bind(callback) {
		return new Proxy(callback, {
			apply: (target, thisArg, args) => {
				return Reflect.apply(target, this.trace(thisArg), args.map((arg) => this.trace(arg)));
			},
			construct: (target, args, newTarget) => {
				return Reflect.construct(target, args.map((arg) => this.trace(arg)), newTarget);
			}
		});
	}
};
//#endregion
//#region ../../../vendor/cordis/src/service.ts
/**
* Base class for services that expose a named API on `ctx`.
*
* Subclasses call `super(ctx, name)` from their constructor. The service is
* registered immediately and is automatically removed with the owning fiber.
*/
var Service = class Service {
	ctx;
	/** Symbol key of an instance method run after construction (class plugins). */
	static init = symbols.init;
	/** Symbol key of the availability predicate passed to `ctx.provide()`. */
	static check = symbols.check;
	/** Symbol key of the call body making a service callable (e.g. `ctx.logger()`). */
	static invoke = symbols.invoke;
	/** Symbol key of the phantom intercept-metadata type parameter. */
	static metadata = symbols.metadata;
	/** Symbol key of the helper deriving an extended service instance. */
	static extend = symbols.extend;
	/** Symbol key of the tracker metadata used for context tracing. */
	static tracker = symbols.tracker;
	/** Symbol key of the intercept-metadata merge hook below. */
	static mergeIntercept = symbols.mergeIntercept;
	/** Symbol key of the intercept-metadata resolution helper below. */
	static resolveIntercept = symbols.resolveIntercept;
	/** The service name this instance is registered under. */
	name;
	/**
	* Register this instance as `name` in the current context.
	*
	* Calls `ctx.reflect.provide(name, this, this[Service.check])`, so the
	* service is unregistered automatically when the owning fiber unloads.
	* Services with a `[Service.invoke]` body return a callable instance.
	*
	* @param ctx — the context to register in (stored as `this.ctx`).
	* @param name — the service name; defaults to the static `provide` field.
	*/
	constructor(ctx, name) {
		this.ctx = ctx;
		name ??= this.constructor["provide"];
		let self = this;
		const tracker = {
			associate: name,
			property: "ctx"
		};
		if (self[symbols.invoke]) self = createCallable(name, joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker);
		self.ctx = ctx;
		self.name = name;
		defineProperty(self, symbols.tracker, tracker);
		self.ctx.reflect.provide(name, self, this[symbols.check]);
		return self;
	}
	[symbols.filter](ctx) {
		return ctx[symbols.isolate][this.name] === this.ctx[symbols.isolate][this.name];
	}
	[symbols.extend](props) {
		let self;
		if (this[Service.invoke]) self = createCallable(this.name, this, this[symbols.tracker]);
		else self = Object.create(this);
		return Object.assign(self, props);
	}
	/**
	* Merge intercept metadata values, lowest precedence first.
	*
	* Override to customize merging; the default is a shallow `Object.assign`.
	*
	* @param values — the metadata values in increasing precedence.
	* @returns the merged metadata.
	*/
	[symbols.mergeIntercept](...values) {
		return Object.assign({}, ...values);
	}
	/**
	* Resolve the intercept metadata visible to the current caller.
	*
	* The metadata injected by the fiber that admits the access applies first,
	* then intercepts added by ancestor contexts, closest to the root first.
	* The values are combined with `[Service.mergeIntercept]`.
	*
	* @returns the merged metadata.
	*/
	[symbols.resolveIntercept]() {
		const values = [];
		let intercept = this.ctx[Context.intercept];
		while (this.name in intercept) {
			if (Object.hasOwn(intercept, this.name)) values.unshift(intercept[this.name]);
			intercept = Object.getPrototypeOf(intercept);
		}
		const value = locate(this[symbols.caller] ?? this.ctx, this.name)?.fiber?.inject[this.name];
		if (!isNullable(value)) values.unshift(value);
		return (this[symbols.mergeIntercept] ?? Service.prototype[symbols.mergeIntercept]).apply(this, values);
	}
	static [Symbol.hasInstance](instance) {
		if (!instance) return false;
		let constructor = instance.constructor;
		while (constructor) {
			constructor = constructor.prototype?.constructor;
			if (constructor === this) return true;
			constructor &&= Object.getPrototypeOf(constructor);
		}
		return false;
	}
};
//#endregion
//#region ../../../vendor/cordis/src/logger.ts
/** Built-in placeholder formatters used by `Logger.format()`. */
const defaultFormatters = {
	s: (value) => String(value),
	d: (value) => Math.trunc(Number(value)),
	i: (value) => Math.trunc(Number(value)),
	f: (value) => Number(value),
	o: (value) => JSON.stringify(value),
	O: (value) => JSON.stringify(value),
	c: () => "",
	C: (value, exporter, message) => {
		return Logger.color(exporter, Logger.code(message.name, exporter.colors), value);
	}
};
function isAggregateError(error) {
	return error instanceof Error && Array.isArray(error["errors"]);
}
/** Logger facade for one named subsystem. */
var Logger = class {
	service;
	static color(exporter, code, value, decoration = "") {
		if (!exporter.colors) return "" + value;
		return `\u001b[3${code < 8 ? code : "8;5;" + code}${exporter.colors >= 2 ? decoration : ""}m${value}\u001b[0m`;
	}
	static code(name, level) {
		let hash = 0;
		for (let i = 0; i < name.length; i++) {
			hash = (hash << 3) - hash + name.charCodeAt(i) + 13;
			hash |= 0;
		}
		const colors = !level ? [] : level >= 2 ? c256 : c16;
		return colors[Math.abs(hash) % colors.length];
	}
	static format(exporter, message) {
		const args = message.args.slice();
		if (args[0] instanceof Error) {
			args[0] = args[0].stack || args[0].message;
			args.unshift("%s");
		} else if (typeof args[0] !== "string") args.unshift("%o");
		let format = args.shift();
		format = format.replace(/%([a-zA-Z%])/g, (match, char) => {
			if (match === "%%") return "%";
			const formatter = exporter.formatters?.[char] ?? defaultFormatters[char];
			if (typeof formatter === "function") return formatter(args.shift(), exporter, message);
			return match;
		});
		const oFormatter = exporter.formatters?.o ?? defaultFormatters.o;
		for (let arg of args) {
			if (typeof arg === "object" && arg) arg = oFormatter(arg, exporter, message);
			format += " " + arg;
		}
		const { maxLength = 10240 } = exporter;
		return format.split(/\r?\n/g).map((line) => {
			return line.slice(0, maxLength) + (line.length > maxLength ? "..." : "");
		}).join("\n");
	}
	constructor(options, service) {
		this.service = service;
		Object.assign(this, options);
		this.error = this._method("error", 0);
		this.info = this._method("info", 2);
		this.warn = this._method("warn", 1);
		this.debug = this._method("debug", 3);
	}
	_method(type, level) {
		return (...args) => {
			if (args.length === 1 && args[0] instanceof Error) {
				if (args[0].cause) this[type](args[0].cause);
				else if (isAggregateError(args[0]) && args[0].errors.length) {
					args[0].errors.forEach((error) => this[type](error));
					return;
				}
			}
			const sn = ++this.service._snMessage;
			const ts = Date.now();
			for (const exporter of this.service.exporters.values()) {
				if ((exporter.levels?.[this.name] ?? exporter.levels?.default ?? this.level ?? 2) < level) continue;
				const message = {
					sn,
					ts,
					type,
					level,
					name: this.name,
					...this.meta,
					args
				};
				exporter.export(message);
			}
		};
	}
};
/** ANSI 16-color palette indexes used for logger name coloring. */
const c16 = [
	6,
	2,
	3,
	4,
	5,
	1
];
/** ANSI 256-color palette indexes used for logger name coloring. */
const c256 = [
	20,
	21,
	26,
	27,
	32,
	33,
	38,
	39,
	40,
	41,
	42,
	43,
	44,
	45,
	56,
	57,
	62,
	63,
	68,
	69,
	74,
	75,
	76,
	77,
	78,
	79,
	80,
	81,
	92,
	93,
	98,
	99,
	112,
	113,
	129,
	134,
	135,
	148,
	149,
	160,
	161,
	162,
	163,
	164,
	165,
	166,
	167,
	168,
	169,
	170,
	171,
	172,
	173,
	178,
	179,
	184,
	185,
	196,
	197,
	198,
	199,
	200,
	201,
	202,
	203,
	204,
	205,
	206,
	207,
	208,
	209,
	214,
	215,
	220,
	221
];
/**
* Built-in logging service.
*
* Call `ctx.logger()` to create a named logger, or call `ctx.logger.info()`
* directly to log with the current fiber-derived name.
*/
var LoggerService = class LoggerService {
	bufferSize = 1e3;
	buffer = [];
	ctx;
	_snMessage = 0;
	_snExporter = 0;
	exporters = /* @__PURE__ */ new Map();
	constructor(ctx) {
		const tracker = {
			property: "ctx",
			noShadow: true
		};
		const self = createCallable("logger", joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker);
		Object.assign(self, this);
		self.ctx = ctx;
		defineProperty(self, symbols.tracker, tracker);
		self.exporter({
			colors: 3,
			export: (message) => {
				self.buffer.push(message);
				const overflow = self.buffer.length - self.bufferSize;
				if (overflow === 1) self.buffer.shift();
				else if (overflow > 1) self.buffer.splice(0, overflow);
			}
		});
		return self;
	}
	/**
	* Register an exporter and dispose it with the current fiber.
	*
	* @param exporter — the sink that receives structured log messages.
	* @returns a disposer that removes the exporter.
	*/
	exporter(exporter) {
		return this.ctx.effect(() => {
			const id = ++this._snExporter;
			this.exporters.set(id, exporter);
			return () => this.exporters.delete(id);
		}, "ctx.logger.exporter()");
	}
	[symbols.invoke](name) {
		const caller = this[symbols.caller];
		const config = Service.prototype[Service.resolveIntercept].call(this);
		const fiber = (caller ?? this.ctx).fiber;
		name ??= config.name;
		name ??= hyphenate(fiber.name);
		return new Logger({
			name,
			level: config.level,
			meta: { fiber: new WeakRef(fiber) }
		}, this);
	}
	static {
		for (const type of [
			"error",
			"info",
			"warn",
			"debug"
		]) LoggerService.prototype[type] = function(...args) {
			return this()[type](...args);
		};
	}
};
//#endregion
//#region ../../../vendor/cordis/src/registry.ts
function isApplicable(object) {
	return object && typeof object === "object" && typeof object.apply === "function";
}
/**
* Decorator for declaring service dependencies on classes or class methods.
*
* On classes it contributes to the plugin's static `inject` map. On methods it
* delays the method call until the declared services are available.
*/
/**
* @param name — the required service name.
* @param config — optional intercept metadata injected for that service.
* @returns the class or method decorator.
*/
function Inject(name, config) {
	return function(value, decorator) {
		if (decorator.kind === "class") {
			if (!Object.hasOwn(value, "inject")) {
				defineProperty(value, "inject", Object.create(Object.getPrototypeOf(value).inject ?? null));
				defineProperty(value.inject, symbols.checkProto, true);
			}
			value.inject[name] = config;
		} else if (decorator.kind === "method") {
			const inject = (value[symbols.decorator] ??= {}).inject ??= Object.create(null);
			inject[name] = config;
			decorator.addInitializer(function() {
				const property = this[symbols.tracker]?.property;
				(this[symbols.initHooks] ??= []).push(() => {
					this.ctx.inject(inject, (ctx) => {
						return value.call(property ? withProps(this, { [property]: ctx }) : this);
					});
				});
			});
		} else throw new Error("@Inject() can only be used on class or class methods");
	};
}
(function(_Inject) {
	function resolve(inject, result = Object.create(null)) {
		if (!inject) return result;
		if (Array.isArray(inject)) for (const name of inject) result[name] = null;
		else if (Reflect.has(inject, symbols.checkProto)) {
			Object.assign(result, resolve(Object.getPrototypeOf(inject)));
			for (const name of Object.keys(inject)) result[name] = inject[name] ?? null;
		} else for (const name of Object.keys(inject)) result[name] = inject[name] ?? null;
		return result;
	}
	_Inject.resolve = resolve;
})(Inject || (Inject = {}));
/**
* Plugin registry installed as `ctx.registry` and mixed into every context.
*
* It normalizes plugin shapes, tracks plugin runtimes, starts fibers, and
* exposes map-like inspection over active plugin callbacks.
*/
var RegistryService = class {
	ctx;
	_counter = 0;
	_internal = /* @__PURE__ */ new Map();
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
	}
	/** Allocate the next fiber uid (increments on every read). */
	get counter() {
		return ++this._counter;
	}
	/** Number of registered plugin runtimes. */
	get size() {
		return this._internal.size;
	}
	/**
	* Resolve a supported plugin shape to its executable callback.
	*
	* @param plugin — a function, class, or `{ apply }` object plugin.
	* @returns the callback identifying the plugin, or `undefined` if invalid.
	*/
	resolve(plugin) {
		try {
			if (typeof plugin === "function") return plugin;
			if (isApplicable(plugin)) return plugin.apply;
		} catch {}
	}
	/**
	* Look up the runtime record for a plugin.
	*
	* @param plugin — any supported plugin shape.
	* @returns the runtime, or `undefined` when the plugin is not registered.
	*/
	get(plugin) {
		const key = this.resolve(plugin);
		return key && this._internal.get(key);
	}
	/**
	* Check whether a plugin has a registered runtime.
	*
	* @param plugin — any supported plugin shape.
	* @returns `true` when at least one fiber of the plugin exists.
	*/
	has(plugin) {
		const key = this.resolve(plugin);
		return !!key && this._internal.has(key);
	}
	/**
	* Dispose every running fiber for a plugin and remove its runtime record.
	*
	* @param plugin — any supported plugin shape.
	* @returns the removed runtime, or `undefined` when none was registered.
	*/
	delete(plugin) {
		const key = this.resolve(plugin);
		const runtime = key && this._internal.get(key);
		if (!runtime) return;
		this._internal.delete(key);
		for (const fiber of runtime.fibers) fiber.dispose();
		return runtime;
	}
	/** Iterate the registered plugin callbacks. */
	keys() {
		return this._internal.keys();
	}
	/** Iterate the registered plugin runtimes. */
	values() {
		return this._internal.values();
	}
	/** Iterate `[callback, runtime]` pairs. */
	entries() {
		return this._internal.entries();
	}
	/**
	* Visit every registered runtime.
	*
	* @param callback — receives each runtime and its identifying callback.
	*/
	forEach(callback) {
		return this._internal.forEach(callback);
	}
	/**
	* Start a callback once the requested dependencies are available.
	*
	* @param inject — required services, as an array or a name → config map.
	* @param callback — plugin body called with `(ctx, config)`.
	* @returns the fiber; awaiting it settles once loading finished.
	*/
	inject(inject, callback) {
		return this.plugin({
			inject,
			apply: callback,
			name: callback.name
		});
	}
	/**
	* Start a plugin in the current context and return its fiber.
	*
	* Creates (or reuses) the plugin's runtime record, then starts a new fiber
	* under the current context. Throws if `plugin` is not a supported shape or
	* if the current fiber is already disposed.
	*
	* @param plugin — a function, class, or `{ apply }` object plugin.
	* @param config — the plugin config, validated against its `Config` schema.
	* @param getOuterStack — captures the caller stack for effect diagnostics.
	* @returns the fiber; awaiting it settles once loading finished.
	*/
	plugin(plugin, config, getOuterStack = buildOuterStack()) {
		const callback = this.resolve(plugin);
		if (!callback) throw new Error("invalid plugin, expect function or object with an \"apply\" method, received " + typeof plugin);
		this.ctx.fiber.assertActive();
		let runtime = this._internal.get(callback);
		if (!runtime) {
			let name = plugin.name;
			if (name === "apply") name = void 0;
			runtime = {
				name,
				callback,
				fibers: new DisposableList(),
				Config: plugin.Config
			};
			this._internal.set(callback, runtime);
		}
		const fiber = new Fiber(this.ctx, config, Inject.resolve(plugin.inject), runtime, getOuterStack);
		const wrapped = Object.create(fiber);
		wrapped.then = (onFulfilled, onRejected) => {
			return fiber.await().then(onFulfilled, onRejected);
		};
		return wrapped;
	}
};
//#endregion
//#region ../../../vendor/cordis/src/context.ts
/**
* Root and child dependency containers for Cordis plugins.
*
* A context is a proxy: normal property reads go through the service resolver,
* while `extend()`, `isolate()`, and `intercept()` create scoped child
* contexts without mutating their parent.
*/
var Context = class Context {
	/** Symbol key of the root context: `ctx[Context.root]` is the application's root context, shared by every child context. */
	static root = symbols.root;
	/** Symbol key under which a disposer exposes its {@link EffectMeta} diagnostics tree. */
	static effect = symbols.effect;
	/** Symbol key for a context's listener filter, consulted on every event dispatch. */
	static filter = symbols.filter;
	/** Symbol key of the isolation map: `ctx[Context.isolate]` maps each service name to its scope label. */
	static isolate = symbols.isolate;
	/** Symbol key of the intercept map: `ctx[Context.intercept]` maps each service name to its intercept metadata. */
	static intercept = symbols.intercept;
	/**
	* Returns true for Cordis context proxies and context prototypes.
	*
	* Works across realms and across multiple copies of cordis, because the
	* brand is keyed by a global symbol rather than by `instanceof`.
	*
	* @param value — the value to test.
	* @returns `true` if `value` is a Cordis context, narrowing its type.
	*/
	static is(value) {
		return !!value?.[Context.is];
	}
	static {
		Context.is[Symbol.toPrimitive] = () => Symbol.for("cordis.is");
		Context.prototype[Context.is] = true;
	}
	/** Create the root context and install the built-in services. */
	constructor() {
		this[symbols.isolate] = Object.create(null);
		this[symbols.intercept] = Object.create(null);
		const self = new Proxy(this, ReflectService.handler);
		this[symbols.root] = self;
		this.baseUrl = void 0;
		this.fiber = new Fiber(self, {}, Object.create(null), null, () => []);
		this.reflect = new ReflectService(self);
		this.registry = new RegistryService(self);
		this.events = new EventsService(self);
		this.logger = new LoggerService(self);
		this.fiber._disposables.clear();
		return self;
	}
	[Symbol.for("nodejs.util.inspect.custom")]() {
		return `Context <${this.fiber.name}>`;
	}
	/**
	* Create a child context with extra metadata on top of the current scope.
	*
	* The child prototypally inherits every property of this context; own
	* properties of `meta` shadow the inherited ones. The parent is not mutated.
	*
	* @param meta — own properties (including symbol keys) to define on the child.
	* @returns a child context inheriting from this one.
	*/
	extend(meta = {}) {
		const shadow = Reflect.getOwnPropertyDescriptor(this, symbols.shadow)?.value;
		const self = Object.create(getTraceable(this, this));
		for (const prop of Reflect.ownKeys(meta)) Object.defineProperty(self, prop, Reflect.getOwnPropertyDescriptor(meta, prop));
		if (!shadow) return self;
		return Object.assign(Object.create(self), { [symbols.shadow]: shadow });
	}
	/**
	* Create a child context with an independent service scope for `name`.
	*
	* Below the returned context, reads and writes of the service `name`
	* resolve against the new label instead of the parent's, so a different
	* implementation can be provided without affecting the parent scope.
	* Passing the same `label` to two `isolate()` calls joins their scopes.
	* The returned context and plugins started below it never fall back to the
	* enclosing plugin's injected `name`, even when `label` equals the parent's
	* label; until a provider in the new scope supplies `name`, reading it throws.
	*
	* @param name — the service name to isolate.
	* @param label — scope label to join; defaults to a fresh unique symbol.
	* @returns a child context whose `name` service resolves in the new scope.
	*/
	isolate(name, label) {
		const shadow = Object.create(this[symbols.isolate]);
		shadow[name] = label ?? Symbol(name);
		return this.extend({ [symbols.isolate]: shadow });
	}
	intercept(name, config) {
		const intercept = Object.create(this[symbols.intercept]);
		intercept[name] = config;
		return this.extend({ [symbols.intercept]: intercept });
	}
};
//#endregion
//#region ../../typert/protocol/src/index.ts
/**
* Remote decorators and explicit Gateway bindings backed by versioned
* descriptors carried on decorated class prototypes. Strict reflection
* remains a Typert compiler responsibility.
* @module @deepseek-ai/dsh-typert-protocol
*/
const TYPERT_REMOTE_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/;
/**
* Test one generated Remote name against the Connection endpoint grammar.
* @param value - namespace, method, lookup, or Context segment.
* @returns whether the value can cross the shared RPC carrier unchanged.
*/
function isTypertRemoteSegment(value) {
	return value !== "." && value !== ".." && TYPERT_REMOTE_SEGMENT_PATTERN.test(value);
}
const REMOTE_METHOD_DESCRIPTOR = "@deepseek-ai/dsh-typert-protocol/remote-methods";
/**
* Bind one visible Service field to a Cordis key and Remote namespace. A
* service that owns a Cordis Context also gives its tree `ctx.invocation`,
* `undefined` outside a Remote call, so no `TypertRemoteService` is needed for
* a Host composition to read it.
* @param service - owning Service instance, normally `this`.
* @param serviceKey - exact Cordis service key.
* @param options - optional wire namespace.
* @returns a frozen, inspectable binding with no compiler-injected metadata.
*/
function bindTypertRemote(service, serviceKey, options = {}) {
	validateName("service key", serviceKey);
	const namespace = options.namespace ?? serviceKey;
	validateName("namespace", namespace);
	const ctx = Reflect.get(service, "ctx");
	if (Context.is(ctx)) provideInvocationAccessor(ctx);
	return Object.freeze({
		service,
		serviceKey,
		namespace
	});
}
/** Cordis Service base that exposes its registered name through Typert Gateway. */
var TypertRemoteService = class extends Service {
	/** Visible binding consumed by the Gateway's source-mode discovery. */
	typertRemote;
	/**
	* Register the Service and bind the same key to Typert Gateway.
	* @param ctx - owning Cordis Context.
	* @param serviceKey - exact Cordis service key and default wire namespace.
	* @param options - optional wire namespace.
	*/
	constructor(ctx, serviceKey, options = {}) {
		super(ctx, serviceKey);
		this.typertRemote = bindTypertRemote(this, this.name, options);
	}
};
/**
* Make `ctx.invocation` read as `undefined` outside a Remote call instead of the
* reflect service's "cannot get property" error; a call-derived Context shadows
* the accessor with its own property. The first Remote Service constructed in a
* tree registers it on the root, where it outlives any one Service.
*/
function provideInvocationAccessor(ctx) {
	if (Object.hasOwn(ctx[Context.root].reflect.props, "invocation")) return;
	ctx[Context.root].accessor("invocation", { get: () => void 0 });
}
function Remote(methodExportOrOptions, context) {
	if (typeof methodExportOrOptions === "string") {
		validateName("Remote export name", methodExportOrOptions);
		return remoteDecorator({ kind: "direct" }, { exportName: methodExportOrOptions });
	}
	if (typeof methodExportOrOptions === "object") return remoteDecorator({ kind: "direct" }, markerOptions(methodExportOrOptions, REMOTE_OPTION_KEYS, "Remote options require name, mode: \"stream\", or resources"));
	if (context === void 0) throw new TypeError("typert-protocol: Remote decorator context is missing");
	addMarkerInitializer(context, { kind: "direct" });
}
const REMOTE_OPTION_KEYS = new Set([
	"name",
	"mode",
	"resources"
]);
/** Validate one decorator options object against its accepted keys and select the marker fields. */
function markerOptions(options, accepted, requirement) {
	const keys = Reflect.ownKeys(options);
	if (keys.length === 0 || keys.some((key) => typeof key !== "string" || !accepted.has(key)) || Object.hasOwn(options, "mode") && options.mode !== "stream") throw new TypeError(`typert-protocol: ${requirement}`);
	const { mode, name, resources } = options;
	if (name !== void 0) validateName("Remote export name", name);
	return {
		...mode === void 0 ? {} : { mode },
		...name === void 0 ? {} : { exportName: name },
		...resources === void 0 ? {} : { resources: resourceReaders(resources) }
	};
}
/** Freeze declared readers into the marker record; a misdeclared reader fails at decoration. */
function resourceReaders(resources) {
	const readers = {};
	for (const [kind, reader] of Object.entries(resources)) {
		if (typeof reader !== "function") throw new TypeError(`typert-protocol: Remote resource reader "${kind}" must be a function`);
		readers[kind] = reader;
	}
	if (Object.keys(readers).length === 0) throw new TypeError("typert-protocol: Remote resources require at least one reader");
	return Object.freeze(readers);
}
function remoteDecorator(invocation, options = {}) {
	return function(_method, context) {
		addMarkerInitializer(context, invocation, options);
	};
}
function readRemoteMethodDescriptor(prototype) {
	const property = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR);
	if (property === void 0) return void 0;
	const descriptor = property.value;
	if (descriptor === null || typeof descriptor !== "object") throw new TypeError("typert-protocol: Remote method descriptor must be an object");
	const version = Reflect.get(descriptor, "version");
	if (version !== 1) throw new TypeError(`typert-protocol: unsupported Remote method descriptor version ${String(version)}`);
	const methods = Reflect.get(descriptor, "methods");
	if (!Array.isArray(methods)) throw new TypeError("typert-protocol: Remote method descriptor methods must be an array");
	return descriptor;
}
function addMarkerInitializer(context, invocation, options = {}) {
	if (context.private || context.static || typeof context.name !== "string") throw new TypeError("typert-protocol: Remote decorators require a public instance method with a string name");
	const method = context.name;
	context.addInitializer(function() {
		const prototype = Object.getPrototypeOf(this);
		if (prototype === null) throw new TypeError(`typert-protocol: cannot mark Remote method "${method}" on an object without a prototype`);
		mark(prototype, method, invocation, options);
	});
}
function mark(prototype, method, invocation, { mode, exportName, resources }) {
	const descriptor = readRemoteMethodDescriptor(prototype);
	const marker = Object.freeze({
		method,
		...exportName === void 0 || exportName === method ? {} : { exportName },
		...mode === void 0 ? {} : { mode },
		invocation: Object.freeze(invocation),
		...resources === void 0 ? {} : { resources }
	});
	const current = descriptor?.methods.find((candidate) => candidate.method === method);
	if (current !== void 0) {
		if (current.exportName === marker.exportName && current.mode === marker.mode && current.resources === marker.resources && sameInvocation(current.invocation, invocation)) return;
		throw new Error(`typert-protocol: Remote method "${method}" has conflicting invocation markers`);
	}
	Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
		configurable: true,
		value: Object.freeze({
			version: 1,
			methods: Object.freeze([...descriptor?.methods ?? [], marker])
		})
	});
}
function sameInvocation(left, right) {
	if (left.kind === "direct") return right.kind === "direct";
	if (right.kind === "direct") return false;
	return left.context === right.context;
}
function validateName(subject, value) {
	if (!isTypertRemoteSegment(value)) throw new TypeError(`typert-protocol: ${subject} must contain only RPC endpoint segment characters`);
}
//#endregion
//#region lib/types/brand.js
var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) if (kind === "field") initializers.unshift(_);
		else descriptor[key] = _;
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
/**
* 接入应用注册给 Agent 浏览器端的远程服务（dshEnt/*）。
* 服务端已不再接管 Agent 终端的品牌外观（logo / 名称 / 首屏标题 / 配色），这里只剩业务动作。
*/
let DshEntClientService = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _capabilities_decorators;
	let _meetingConnection_decorators;
	let _documentConnection_decorators;
	let _connections_decorators;
	let _requestConnection_decorators;
	let _requestDependency_decorators;
	let _startExpert_decorators;
	let _expertLabel_decorators;
	let _setSkillSubscription_decorators;
	let _apps_decorators;
	let _availableApps_decorators;
	let _enableApp_decorators;
	let _disableApp_decorators;
	let _employeeWorkbench_decorators;
	let _appDirectory_decorators;
	let _openAppSession_decorators;
	let _appSessionOwner_decorators;
	let _appSessionMatches_decorators;
	let _appBindings_decorators;
	let _bindApp_decorators;
	let _unbindApp_decorators;
	let _workbenchData_decorators;
	let _board_decorators;
	let _checklists_decorators;
	let _setChecklist_decorators;
	let _turnWrites_decorators;
	let _overview_decorators;
	let _connectionStatus_decorators;
	let _authenticate_decorators;
	let _authMethods_decorators;
	let _startBrowserLogin_decorators;
	let _waitBrowserLogin_decorators;
	let _cancelBrowserLogin_decorators;
	let _logout_decorators;
	let _doctor_decorators;
	let _serverSettings_decorators;
	let _testServer_decorators;
	let _saveServer_decorators;
	let _updatePlugin_decorators;
	let _webLink_decorators;
	let _insertFormRow_decorators;
	let _writeTableRow_decorators;
	let _vote_decorators;
	let _builderCapabilities_decorators;
	let _builderProjects_decorators;
	let _createBuilderProject_decorators;
	let _updateBuilderProject_decorators;
	let _deleteBuilderProject_decorators;
	let _builderLabel_decorators;
	let _builderDeliverables_decorators;
	let _builderWidgetData_decorators;
	let _submitBuilderApp_decorators;
	let _myFeatureRequests_decorators;
	let _createMyFeatureRequest_decorators;
	let _cancelMyFeatureRequest_decorators;
	let _scopedMyScopes_decorators;
	let _scopedMembers_decorators;
	let _scopedCreateGrant_decorators;
	let _scopedRevokeGrant_decorators;
	let _scopedRequests_decorators;
	let _scopedDecideRequest_decorators;
	let _myNotifications_decorators;
	let _markNotificationsRead_decorators;
	let _pushPulse_decorators;
	let _desktopUpdate_decorators;
	let _downloadDesktopUpdate_decorators;
	let _openDesktopUpdate_decorators;
	return class DshEntClientService extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_capabilities_decorators = [Remote];
			_meetingConnection_decorators = [Remote];
			_documentConnection_decorators = [Remote];
			_connections_decorators = [Remote];
			_requestConnection_decorators = [Remote];
			_requestDependency_decorators = [Remote];
			_startExpert_decorators = [Remote];
			_expertLabel_decorators = [Remote];
			_setSkillSubscription_decorators = [Remote];
			_apps_decorators = [Remote];
			_availableApps_decorators = [Remote];
			_enableApp_decorators = [Remote];
			_disableApp_decorators = [Remote];
			_employeeWorkbench_decorators = [Remote];
			_appDirectory_decorators = [Remote];
			_openAppSession_decorators = [Remote];
			_appSessionOwner_decorators = [Remote];
			_appSessionMatches_decorators = [Remote];
			_appBindings_decorators = [Remote];
			_bindApp_decorators = [Remote];
			_unbindApp_decorators = [Remote];
			_workbenchData_decorators = [Remote];
			_board_decorators = [Remote];
			_checklists_decorators = [Remote];
			_setChecklist_decorators = [Remote];
			_turnWrites_decorators = [Remote];
			_overview_decorators = [Remote];
			_connectionStatus_decorators = [Remote];
			_authenticate_decorators = [Remote];
			_authMethods_decorators = [Remote];
			_startBrowserLogin_decorators = [Remote];
			_waitBrowserLogin_decorators = [Remote];
			_cancelBrowserLogin_decorators = [Remote];
			_logout_decorators = [Remote];
			_doctor_decorators = [Remote];
			_serverSettings_decorators = [Remote];
			_testServer_decorators = [Remote];
			_saveServer_decorators = [Remote];
			_updatePlugin_decorators = [Remote];
			_webLink_decorators = [Remote];
			_insertFormRow_decorators = [Remote];
			_writeTableRow_decorators = [Remote];
			_vote_decorators = [Remote];
			_builderCapabilities_decorators = [Remote];
			_builderProjects_decorators = [Remote];
			_createBuilderProject_decorators = [Remote];
			_updateBuilderProject_decorators = [Remote];
			_deleteBuilderProject_decorators = [Remote];
			_builderLabel_decorators = [Remote];
			_builderDeliverables_decorators = [Remote];
			_builderWidgetData_decorators = [Remote];
			_submitBuilderApp_decorators = [Remote];
			_myFeatureRequests_decorators = [Remote];
			_createMyFeatureRequest_decorators = [Remote];
			_cancelMyFeatureRequest_decorators = [Remote];
			_scopedMyScopes_decorators = [Remote];
			_scopedMembers_decorators = [Remote];
			_scopedCreateGrant_decorators = [Remote];
			_scopedRevokeGrant_decorators = [Remote];
			_scopedRequests_decorators = [Remote];
			_scopedDecideRequest_decorators = [Remote];
			_myNotifications_decorators = [Remote];
			_markNotificationsRead_decorators = [Remote];
			_pushPulse_decorators = [Remote];
			_desktopUpdate_decorators = [Remote];
			_downloadDesktopUpdate_decorators = [Remote];
			_openDesktopUpdate_decorators = [Remote];
			__esDecorate(this, null, _capabilities_decorators, {
				kind: "method",
				name: "capabilities",
				static: false,
				private: false,
				access: {
					has: (obj) => "capabilities" in obj,
					get: (obj) => obj.capabilities
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _meetingConnection_decorators, {
				kind: "method",
				name: "meetingConnection",
				static: false,
				private: false,
				access: {
					has: (obj) => "meetingConnection" in obj,
					get: (obj) => obj.meetingConnection
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _documentConnection_decorators, {
				kind: "method",
				name: "documentConnection",
				static: false,
				private: false,
				access: {
					has: (obj) => "documentConnection" in obj,
					get: (obj) => obj.documentConnection
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _connections_decorators, {
				kind: "method",
				name: "connections",
				static: false,
				private: false,
				access: {
					has: (obj) => "connections" in obj,
					get: (obj) => obj.connections
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _requestConnection_decorators, {
				kind: "method",
				name: "requestConnection",
				static: false,
				private: false,
				access: {
					has: (obj) => "requestConnection" in obj,
					get: (obj) => obj.requestConnection
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _requestDependency_decorators, {
				kind: "method",
				name: "requestDependency",
				static: false,
				private: false,
				access: {
					has: (obj) => "requestDependency" in obj,
					get: (obj) => obj.requestDependency
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _startExpert_decorators, {
				kind: "method",
				name: "startExpert",
				static: false,
				private: false,
				access: {
					has: (obj) => "startExpert" in obj,
					get: (obj) => obj.startExpert
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _expertLabel_decorators, {
				kind: "method",
				name: "expertLabel",
				static: false,
				private: false,
				access: {
					has: (obj) => "expertLabel" in obj,
					get: (obj) => obj.expertLabel
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _setSkillSubscription_decorators, {
				kind: "method",
				name: "setSkillSubscription",
				static: false,
				private: false,
				access: {
					has: (obj) => "setSkillSubscription" in obj,
					get: (obj) => obj.setSkillSubscription
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _apps_decorators, {
				kind: "method",
				name: "apps",
				static: false,
				private: false,
				access: {
					has: (obj) => "apps" in obj,
					get: (obj) => obj.apps
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _availableApps_decorators, {
				kind: "method",
				name: "availableApps",
				static: false,
				private: false,
				access: {
					has: (obj) => "availableApps" in obj,
					get: (obj) => obj.availableApps
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _enableApp_decorators, {
				kind: "method",
				name: "enableApp",
				static: false,
				private: false,
				access: {
					has: (obj) => "enableApp" in obj,
					get: (obj) => obj.enableApp
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _disableApp_decorators, {
				kind: "method",
				name: "disableApp",
				static: false,
				private: false,
				access: {
					has: (obj) => "disableApp" in obj,
					get: (obj) => obj.disableApp
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _employeeWorkbench_decorators, {
				kind: "method",
				name: "employeeWorkbench",
				static: false,
				private: false,
				access: {
					has: (obj) => "employeeWorkbench" in obj,
					get: (obj) => obj.employeeWorkbench
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _appDirectory_decorators, {
				kind: "method",
				name: "appDirectory",
				static: false,
				private: false,
				access: {
					has: (obj) => "appDirectory" in obj,
					get: (obj) => obj.appDirectory
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _openAppSession_decorators, {
				kind: "method",
				name: "openAppSession",
				static: false,
				private: false,
				access: {
					has: (obj) => "openAppSession" in obj,
					get: (obj) => obj.openAppSession
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _appSessionOwner_decorators, {
				kind: "method",
				name: "appSessionOwner",
				static: false,
				private: false,
				access: {
					has: (obj) => "appSessionOwner" in obj,
					get: (obj) => obj.appSessionOwner
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _appSessionMatches_decorators, {
				kind: "method",
				name: "appSessionMatches",
				static: false,
				private: false,
				access: {
					has: (obj) => "appSessionMatches" in obj,
					get: (obj) => obj.appSessionMatches
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _appBindings_decorators, {
				kind: "method",
				name: "appBindings",
				static: false,
				private: false,
				access: {
					has: (obj) => "appBindings" in obj,
					get: (obj) => obj.appBindings
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _bindApp_decorators, {
				kind: "method",
				name: "bindApp",
				static: false,
				private: false,
				access: {
					has: (obj) => "bindApp" in obj,
					get: (obj) => obj.bindApp
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _unbindApp_decorators, {
				kind: "method",
				name: "unbindApp",
				static: false,
				private: false,
				access: {
					has: (obj) => "unbindApp" in obj,
					get: (obj) => obj.unbindApp
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _workbenchData_decorators, {
				kind: "method",
				name: "workbenchData",
				static: false,
				private: false,
				access: {
					has: (obj) => "workbenchData" in obj,
					get: (obj) => obj.workbenchData
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _board_decorators, {
				kind: "method",
				name: "board",
				static: false,
				private: false,
				access: {
					has: (obj) => "board" in obj,
					get: (obj) => obj.board
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _checklists_decorators, {
				kind: "method",
				name: "checklists",
				static: false,
				private: false,
				access: {
					has: (obj) => "checklists" in obj,
					get: (obj) => obj.checklists
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _setChecklist_decorators, {
				kind: "method",
				name: "setChecklist",
				static: false,
				private: false,
				access: {
					has: (obj) => "setChecklist" in obj,
					get: (obj) => obj.setChecklist
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _turnWrites_decorators, {
				kind: "method",
				name: "turnWrites",
				static: false,
				private: false,
				access: {
					has: (obj) => "turnWrites" in obj,
					get: (obj) => obj.turnWrites
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _overview_decorators, {
				kind: "method",
				name: "overview",
				static: false,
				private: false,
				access: {
					has: (obj) => "overview" in obj,
					get: (obj) => obj.overview
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _connectionStatus_decorators, {
				kind: "method",
				name: "connectionStatus",
				static: false,
				private: false,
				access: {
					has: (obj) => "connectionStatus" in obj,
					get: (obj) => obj.connectionStatus
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _authenticate_decorators, {
				kind: "method",
				name: "authenticate",
				static: false,
				private: false,
				access: {
					has: (obj) => "authenticate" in obj,
					get: (obj) => obj.authenticate
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _authMethods_decorators, {
				kind: "method",
				name: "authMethods",
				static: false,
				private: false,
				access: {
					has: (obj) => "authMethods" in obj,
					get: (obj) => obj.authMethods
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _startBrowserLogin_decorators, {
				kind: "method",
				name: "startBrowserLogin",
				static: false,
				private: false,
				access: {
					has: (obj) => "startBrowserLogin" in obj,
					get: (obj) => obj.startBrowserLogin
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _waitBrowserLogin_decorators, {
				kind: "method",
				name: "waitBrowserLogin",
				static: false,
				private: false,
				access: {
					has: (obj) => "waitBrowserLogin" in obj,
					get: (obj) => obj.waitBrowserLogin
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _cancelBrowserLogin_decorators, {
				kind: "method",
				name: "cancelBrowserLogin",
				static: false,
				private: false,
				access: {
					has: (obj) => "cancelBrowserLogin" in obj,
					get: (obj) => obj.cancelBrowserLogin
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _logout_decorators, {
				kind: "method",
				name: "logout",
				static: false,
				private: false,
				access: {
					has: (obj) => "logout" in obj,
					get: (obj) => obj.logout
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _doctor_decorators, {
				kind: "method",
				name: "doctor",
				static: false,
				private: false,
				access: {
					has: (obj) => "doctor" in obj,
					get: (obj) => obj.doctor
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _serverSettings_decorators, {
				kind: "method",
				name: "serverSettings",
				static: false,
				private: false,
				access: {
					has: (obj) => "serverSettings" in obj,
					get: (obj) => obj.serverSettings
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _testServer_decorators, {
				kind: "method",
				name: "testServer",
				static: false,
				private: false,
				access: {
					has: (obj) => "testServer" in obj,
					get: (obj) => obj.testServer
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _saveServer_decorators, {
				kind: "method",
				name: "saveServer",
				static: false,
				private: false,
				access: {
					has: (obj) => "saveServer" in obj,
					get: (obj) => obj.saveServer
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _updatePlugin_decorators, {
				kind: "method",
				name: "updatePlugin",
				static: false,
				private: false,
				access: {
					has: (obj) => "updatePlugin" in obj,
					get: (obj) => obj.updatePlugin
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _webLink_decorators, {
				kind: "method",
				name: "webLink",
				static: false,
				private: false,
				access: {
					has: (obj) => "webLink" in obj,
					get: (obj) => obj.webLink
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _insertFormRow_decorators, {
				kind: "method",
				name: "insertFormRow",
				static: false,
				private: false,
				access: {
					has: (obj) => "insertFormRow" in obj,
					get: (obj) => obj.insertFormRow
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _writeTableRow_decorators, {
				kind: "method",
				name: "writeTableRow",
				static: false,
				private: false,
				access: {
					has: (obj) => "writeTableRow" in obj,
					get: (obj) => obj.writeTableRow
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _vote_decorators, {
				kind: "method",
				name: "vote",
				static: false,
				private: false,
				access: {
					has: (obj) => "vote" in obj,
					get: (obj) => obj.vote
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _builderCapabilities_decorators, {
				kind: "method",
				name: "builderCapabilities",
				static: false,
				private: false,
				access: {
					has: (obj) => "builderCapabilities" in obj,
					get: (obj) => obj.builderCapabilities
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _builderProjects_decorators, {
				kind: "method",
				name: "builderProjects",
				static: false,
				private: false,
				access: {
					has: (obj) => "builderProjects" in obj,
					get: (obj) => obj.builderProjects
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _createBuilderProject_decorators, {
				kind: "method",
				name: "createBuilderProject",
				static: false,
				private: false,
				access: {
					has: (obj) => "createBuilderProject" in obj,
					get: (obj) => obj.createBuilderProject
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _updateBuilderProject_decorators, {
				kind: "method",
				name: "updateBuilderProject",
				static: false,
				private: false,
				access: {
					has: (obj) => "updateBuilderProject" in obj,
					get: (obj) => obj.updateBuilderProject
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _deleteBuilderProject_decorators, {
				kind: "method",
				name: "deleteBuilderProject",
				static: false,
				private: false,
				access: {
					has: (obj) => "deleteBuilderProject" in obj,
					get: (obj) => obj.deleteBuilderProject
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _builderLabel_decorators, {
				kind: "method",
				name: "builderLabel",
				static: false,
				private: false,
				access: {
					has: (obj) => "builderLabel" in obj,
					get: (obj) => obj.builderLabel
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _builderDeliverables_decorators, {
				kind: "method",
				name: "builderDeliverables",
				static: false,
				private: false,
				access: {
					has: (obj) => "builderDeliverables" in obj,
					get: (obj) => obj.builderDeliverables
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _builderWidgetData_decorators, {
				kind: "method",
				name: "builderWidgetData",
				static: false,
				private: false,
				access: {
					has: (obj) => "builderWidgetData" in obj,
					get: (obj) => obj.builderWidgetData
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _submitBuilderApp_decorators, {
				kind: "method",
				name: "submitBuilderApp",
				static: false,
				private: false,
				access: {
					has: (obj) => "submitBuilderApp" in obj,
					get: (obj) => obj.submitBuilderApp
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _myFeatureRequests_decorators, {
				kind: "method",
				name: "myFeatureRequests",
				static: false,
				private: false,
				access: {
					has: (obj) => "myFeatureRequests" in obj,
					get: (obj) => obj.myFeatureRequests
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _createMyFeatureRequest_decorators, {
				kind: "method",
				name: "createMyFeatureRequest",
				static: false,
				private: false,
				access: {
					has: (obj) => "createMyFeatureRequest" in obj,
					get: (obj) => obj.createMyFeatureRequest
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _cancelMyFeatureRequest_decorators, {
				kind: "method",
				name: "cancelMyFeatureRequest",
				static: false,
				private: false,
				access: {
					has: (obj) => "cancelMyFeatureRequest" in obj,
					get: (obj) => obj.cancelMyFeatureRequest
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedMyScopes_decorators, {
				kind: "method",
				name: "scopedMyScopes",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedMyScopes" in obj,
					get: (obj) => obj.scopedMyScopes
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedMembers_decorators, {
				kind: "method",
				name: "scopedMembers",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedMembers" in obj,
					get: (obj) => obj.scopedMembers
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedCreateGrant_decorators, {
				kind: "method",
				name: "scopedCreateGrant",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedCreateGrant" in obj,
					get: (obj) => obj.scopedCreateGrant
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedRevokeGrant_decorators, {
				kind: "method",
				name: "scopedRevokeGrant",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedRevokeGrant" in obj,
					get: (obj) => obj.scopedRevokeGrant
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedRequests_decorators, {
				kind: "method",
				name: "scopedRequests",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedRequests" in obj,
					get: (obj) => obj.scopedRequests
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _scopedDecideRequest_decorators, {
				kind: "method",
				name: "scopedDecideRequest",
				static: false,
				private: false,
				access: {
					has: (obj) => "scopedDecideRequest" in obj,
					get: (obj) => obj.scopedDecideRequest
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _myNotifications_decorators, {
				kind: "method",
				name: "myNotifications",
				static: false,
				private: false,
				access: {
					has: (obj) => "myNotifications" in obj,
					get: (obj) => obj.myNotifications
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _markNotificationsRead_decorators, {
				kind: "method",
				name: "markNotificationsRead",
				static: false,
				private: false,
				access: {
					has: (obj) => "markNotificationsRead" in obj,
					get: (obj) => obj.markNotificationsRead
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _pushPulse_decorators, {
				kind: "method",
				name: "pushPulse",
				static: false,
				private: false,
				access: {
					has: (obj) => "pushPulse" in obj,
					get: (obj) => obj.pushPulse
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _desktopUpdate_decorators, {
				kind: "method",
				name: "desktopUpdate",
				static: false,
				private: false,
				access: {
					has: (obj) => "desktopUpdate" in obj,
					get: (obj) => obj.desktopUpdate
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _downloadDesktopUpdate_decorators, {
				kind: "method",
				name: "downloadDesktopUpdate",
				static: false,
				private: false,
				access: {
					has: (obj) => "downloadDesktopUpdate" in obj,
					get: (obj) => obj.downloadDesktopUpdate
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _openDesktopUpdate_decorators, {
				kind: "method",
				name: "openDesktopUpdate",
				static: false,
				private: false,
				access: {
					has: (obj) => "openDesktopUpdate" in obj,
					get: (obj) => obj.openDesktopUpdate
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		actions = __runInitializers(this, _instanceExtraInitializers);
		constructor(ctx, actions) {
			super(ctx, "dshEnt");
			this.actions = actions;
		}
		async capabilities() {
			return this.actions.readCapabilities();
		}
		async meetingConnection(request) {
			return this.actions.meetingConnection(request);
		}
		async documentConnection(request) {
			return this.actions.documentConnection(request);
		}
		async connections() {
			return this.actions.readConnections();
		}
		async requestConnection(request) {
			return this.actions.requestAccess({
				slug: request.slug,
				reason: request.reason
			});
		}
		async requestDependency(request) {
			return this.actions.requestAccess(request);
		}
		async startExpert(request) {
			return this.actions.startExpert(request);
		}
		async expertLabel(request) {
			return this.actions.expertLabel(request);
		}
		async setSkillSubscription(request) {
			return this.actions.setSkillSubscription(request.name, request.enabled === true);
		}
		async apps() {
			return this.actions.readApps();
		}
		async availableApps() {
			return this.actions.readAvailableApps();
		}
		async enableApp(request) {
			return this.actions.setAppSubscription(request?.name, true);
		}
		async disableApp(request) {
			return this.actions.setAppSubscription(request?.name, false);
		}
		async employeeWorkbench() {
			return this.actions.employeeWorkbench();
		}
		async appDirectory() {
			return this.actions.appDirectory();
		}
		async openAppSession(request) {
			return this.actions.openAppSession(request);
		}
		async appSessionOwner(request) {
			return this.actions.appSessionOwner(request.sessionId);
		}
		async appSessionMatches(request) {
			return this.actions.appSessionMatches(request);
		}
		async appBindings() {
			return this.actions.readAppBindings();
		}
		async bindApp(request) {
			return this.actions.bindApp(request.name, request.sessionId);
		}
		async unbindApp(request) {
			return this.actions.unbindApp(request.name);
		}
		async workbenchData(request) {
			return this.actions.workbenchData(request);
		}
		async board(request) {
			return this.actions.readBoard(request);
		}
		async checklists(request) {
			return this.actions.readChecklists(request);
		}
		async setChecklist(request) {
			return this.actions.setChecklist(request);
		}
		async turnWrites(request) {
			return this.actions.turnWrites(request);
		}
		async overview() {
			return this.actions.readOverview();
		}
		async connectionStatus() {
			return this.actions.connectionStatus();
		}
		async authenticate(request) {
			return this.actions.authenticate(request);
		}
		async authMethods() {
			return this.actions.authMethods();
		}
		async startBrowserLogin() {
			return this.actions.startBrowserLogin();
		}
		async waitBrowserLogin(request) {
			return this.actions.waitBrowserLogin(request);
		}
		async cancelBrowserLogin() {
			await this.actions.cancelBrowserLogin();
		}
		async logout() {
			return this.actions.logout();
		}
		async doctor() {
			return this.actions.doctor();
		}
		async serverSettings() {
			return this.actions.serverSettings();
		}
		async testServer(request) {
			return this.actions.testServer(request ?? {});
		}
		async saveServer(request) {
			return this.actions.saveServer(request ?? {});
		}
		async updatePlugin() {
			return this.actions.updatePlugin();
		}
		async webLink(request) {
			return this.actions.webLink(request ?? {});
		}
		async insertFormRow(request) {
			return this.actions.insertFormRow(request);
		}
		async writeTableRow(request) {
			return this.actions.writeTableRow(request);
		}
		async vote(request) {
			return this.actions.vote(request);
		}
		async builderCapabilities() {
			return this.actions.builderCapabilities();
		}
		async builderProjects() {
			return this.actions.builderProjects();
		}
		async createBuilderProject(request) {
			return this.actions.createBuilderProject(request);
		}
		async updateBuilderProject(request) {
			return this.actions.updateBuilderProject(request);
		}
		async deleteBuilderProject(request) {
			return this.actions.deleteBuilderProject(request);
		}
		async builderLabel(request) {
			return this.actions.builderLabel(request);
		}
		async builderDeliverables(request) {
			return this.actions.builderDeliverables(request ?? {});
		}
		async builderWidgetData(request) {
			return this.actions.builderWidgetData(request);
		}
		async submitBuilderApp(request) {
			return this.actions.submitBuilderApp(request);
		}
		async myFeatureRequests() {
			return this.actions.myFeatureRequests();
		}
		async createMyFeatureRequest(request) {
			return this.actions.createMyFeatureRequest(request);
		}
		async cancelMyFeatureRequest(request) {
			return this.actions.cancelMyFeatureRequest(request);
		}
		async scopedMyScopes() {
			return this.actions.scopedMyScopes();
		}
		async scopedMembers(request) {
			return this.actions.scopedMembers(request);
		}
		async scopedCreateGrant(request) {
			return this.actions.scopedCreateGrant(request);
		}
		async scopedRevokeGrant(request) {
			return this.actions.scopedRevokeGrant(request);
		}
		async scopedRequests(request) {
			return this.actions.scopedRequests(request ?? {});
		}
		async scopedDecideRequest(request) {
			return this.actions.scopedDecideRequest(request);
		}
		async myNotifications() {
			return this.actions.myNotifications();
		}
		async markNotificationsRead(request) {
			return this.actions.markNotificationsRead(request ?? {});
		}
		async pushPulse() {
			return this.actions.pushPulse();
		}
		async desktopUpdate(request) {
			return this.actions.desktopUpdate(request);
		}
		async downloadDesktopUpdate() {
			return this.actions.downloadDesktopUpdate();
		}
		async openDesktopUpdate() {
			return this.actions.openDesktopUpdate();
		}
	};
})();
function registerBrand(ctx, actions) {
	return new DshEntClientService(ctx, actions);
}
//#endregion
//#region lib/types/overview.js
function overviewFailure(config, error) {
	const err = error;
	const message = String(err?.message ?? error);
	if (message === "HTTP 401") return {
		reason: "auth",
		base: config.base,
		detail: message
	};
	if (/^HTTP \d+$/.test(message)) return {
		reason: "server",
		base: config.base,
		detail: message
	};
	const detail = err?.name === "TimeoutError" ? "连接超时" : err?.cause?.code || err?.cause?.message || message;
	return {
		reason: "unreachable",
		base: config.base,
		detail
	};
}
async function bridgeJson(bridge, name, args) {
	const result = await bridge.callTool(name, args);
	if (result?.isError) throw new Error("企业工具调用失败");
	if (result?.structuredContent) return result.structuredContent;
	const text = result?.content?.find((part) => part.type === "text")?.text;
	if (typeof text !== "string") throw new Error("企业工具没有返回 JSON");
	return JSON.parse(text);
}
/** Employee-scoped data from the same overview and asset handlers as the web workbench. */
async function readEmployeeWorkbench(http, bridge) {
	const [me, activity, authored] = await Promise.all([
		http.json("/api/agent/whoami"),
		bridgeJson(bridge, "ent_me", { action: "overview" }).catch(() => null),
		bridgeJson(bridge, "ent_hub", {
			action: "search",
			kind: "app",
			only: "mine",
			limit: 6
		}).catch(() => null)
	]);
	return {
		me,
		activity,
		authored
	};
}
async function readModels(http) {
	try {
		const response = await http.fetch("/v1/models", {}, 8e3);
		if (!response.ok) {
			const code = (await response.json().catch(() => null))?.error?.code;
			if (code === "ent_login_required" || response.status === 401) return {
				models: [],
				model_error: "auth"
			};
			if (code === "ent_allowance_expired" || code === "quota_expired") return {
				models: [],
				model_error: "quota_expired"
			};
			if (code === "ent_forbidden" || code === "ent_model_denied" || response.status === 403) return {
				models: [],
				model_error: "denied"
			};
			return {
				models: [],
				model_error: "unavailable"
			};
		}
		const { data } = await response.json();
		return { models: data.map((model) => model.id) };
	} catch {
		return {
			models: [],
			model_error: "unavailable"
		};
	}
}
async function readEnterpriseOverview(config, http, bridge, desktopUpdate) {
	const me = await http.json("/api/agent/whoami");
	const [usage, modelList, doctor] = await Promise.all([
		bridgeJson(bridge, "ent_me", { action: "usage" }).catch(() => void 0),
		readModels(http),
		bridgeJson(bridge, "ent_doctor", { action: "check" }).catch(() => void 0)
	]);
	return {
		me,
		usage,
		...modelList,
		default_model: doctor?.default_model,
		version: config.version,
		latest_version: doctor?.connect_version,
		...desktopUpdate ? { desktop_update: desktopUpdate.status() } : {}
	};
}
//#endregion
//#region lib/types/server-settings.js
function serverSettingsPath() {
	return path.join(dshHome(), "dsh-ent", "server.json");
}
/** 规范化地址：去掉末尾斜杠；不是 http(s) 完整地址时返回 undefined。 */
function normalizeBase(input) {
	const raw = String(input ?? "").trim().replace(/\/+$/, "");
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:" || !url.host || url.username || url.password || url.search || url.hash) return void 0;
		return raw;
	} catch {
		return;
	}
}
/** 读员工改过的地址；没有或文件坏了都按没改过处理。 */
function readBaseOverride() {
	try {
		return normalizeBase(JSON.parse(fs.readFileSync(serverSettingsPath(), "utf8")).base);
	} catch {
		return;
	}
}
function writeBaseOverride(base) {
	const file = serverSettingsPath();
	if (!base) {
		fs.rmSync(file, { force: true });
		return;
	}
	fs.mkdirSync(path.dirname(file), {
		recursive: true,
		mode: 448
	});
	fs.writeFileSync(file, `${JSON.stringify({ base }, null, 2)}\n`, { mode: 384 });
}
function reason$1(error) {
	const err = error;
	if (err?.name === "TimeoutError") return "连接超时：这台电脑访问不到这个地址（内网地址、VPN 没连，或者被防火墙挡住）";
	const code = err?.cause?.code;
	if (code === "ECONNREFUSED") return "连接被拒绝：地址能找到，但这个端口上没有服务";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "找不到这个域名：检查拼写，或者是否需要连 VPN";
	if (code === "CERT_HAS_EXPIRED" || code?.startsWith?.("ERR_TLS") || code?.includes?.("CERT")) return `HTTPS 证书有问题（${code}）`;
	return code || err?.cause?.message || err?.message || String(error);
}
var ServerSettingsService = class {
	config;
	tokens;
	onChange;
	timeoutMs;
	packaged;
	constructor(config, tokens, onChange, timeoutMs = 8e3) {
		this.config = config;
		this.tokens = tokens;
		this.onChange = onChange;
		this.timeoutMs = timeoutMs;
		this.packaged = config.base;
		const override = readBaseOverride();
		if (override) config.base = override;
	}
	read() {
		const overridden = this.config.base !== this.packaged;
		const demoAutoLogin = process.env.ENT_DEMO_AUTO_LOGIN === "1" && !overridden && Boolean(this.packaged);
		return {
			base: this.config.base,
			packaged: this.packaged,
			overridden,
			org: this.config.org,
			version: this.config.version,
			...demoAutoLogin ? { demoAutoLogin: true } : {}
		};
	}
	/** 按顺序测：地址格式、能不能连上、是不是 dsh-neigong、本机的登录在这台 dsh-neigong 上还有没有效。 */
	async test(input) {
		const base = input === void 0 || input === "" ? this.config.base : normalizeBase(input);
		const checks = [];
		const done = (b) => ({
			base: b,
			ok: checks.every((c) => c.ok),
			checks
		});
		if (!base) {
			checks.push({
				id: "address",
				ok: false,
				title: "地址格式不对",
				detail: "要写完整的 http:// 或 https:// 地址，例如 https://ee.example.com，不要带路径以外的参数"
			});
			return done(String(input ?? ""));
		}
		const started = Date.now();
		let health;
		try {
			health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(this.timeoutMs) });
		} catch (error) {
			checks.push({
				id: "reach",
				ok: false,
				title: "连不上",
				detail: reason$1(error)
			});
			return done(base);
		}
		checks.push({
			id: "reach",
			ok: true,
			title: `能连上（${Date.now() - started} ms）`
		});
		const body = await health.json().catch(() => null);
		if (!health.ok || body?.status !== "ok") {
			checks.push({
				id: "server",
				ok: false,
				title: "这个地址上不是 dsh-neigong",
				detail: `访问 /healthz 返回 HTTP ${health.status}；确认地址是 dsh-neigong 网页的地址`
			});
			return done(base);
		}
		checks.push({
			id: "server",
			ok: true,
			title: `是 dsh-neigong${body.version ? `（${body.version}）` : ""}`
		});
		const current = await this.tokens.resolve(base);
		if (!current?.value) {
			checks.push({
				id: "login",
				ok: false,
				title: "这台电脑还没有登录企业账号",
				detail: "保存地址后，在工作台使用企业账号登录。"
			});
			return done(base);
		}
		try {
			const me = await fetch(`${base}/api/agent/whoami`, {
				headers: { Authorization: `Bearer ${current.value}` },
				signal: AbortSignal.timeout(this.timeoutMs)
			});
			if (me.ok) {
				const who = await me.json();
				checks.push({
					id: "login",
					ok: true,
					title: `已登录 ${who.username ?? ""}${who.department ? `（${who.department}）` : ""}`
				});
			} else checks.push({
				id: "login",
				ok: false,
				title: "本机的登录在这台 dsh-neigong 上无效",
				detail: "保存地址后重新登录即可（令牌是按 dsh-neigong 发的，换了服务器要重新登录）"
			});
		} catch (error) {
			checks.push({
				id: "login",
				ok: false,
				title: "检查登录失败",
				detail: reason$1(error)
			});
		}
		return done(base);
	}
	/** 保存地址并立即生效；传空或与插件包里的一样就恢复默认。 */
	async save(input) {
		const base = input === void 0 || input === null || input === "" ? this.packaged : normalizeBase(input);
		if (!base) throw new Error("地址格式不对：要写完整的 http:// 或 https:// 地址");
		if (base !== this.config.base) {
			await this.tokens.stored?.();
			await this.tokens.resolveRefresh?.();
		}
		writeBaseOverride(base === this.packaged ? void 0 : base);
		if (base !== this.config.base) {
			this.config.base = base;
			this.tokens.clearRefreshState?.();
			await this.onChange();
		}
		return this.read();
	}
};
//#endregion
//#region lib/types/connect-update.js
const reason = (error) => error instanceof Error ? error.message : String(error);
async function updateConnect(ctx, config, http) {
	const manager = ctx.get("pluginManager");
	if (!manager || typeof manager.installBundle !== "function") return {
		ok: false,
		version: config.version,
		message: "这台 Agent 终端没有插件管理接口，请在插件页手动更新接入插件"
	};
	let info;
	try {
		info = await http.json("/api/connect");
	} catch (error) {
		const why = reason(error);
		return {
			ok: false,
			version: config.version,
			message: `查不到企业端的接入插件版本：${why}${why === "HTTP 401" ? "；先登录企业账号再试" : ""}`
		};
	}
	const latest = String(info?.version ?? "");
	const pkg = String(info?.package ?? "");
	if (!info?.ready || !latest || !pkg) return {
		ok: false,
		version: config.version,
		message: info?.error || "企业端还没有发布接入插件，请管理员先在系统设置里发布"
	};
	if (config.version !== "dev" && compareVersions(latest, config.version) <= 0) return {
		ok: true,
		version: config.version,
		latest,
		package: pkg,
		message: `已是最新（${config.version}）`
	};
	const done = {
		ok: true,
		updated: true,
		version: config.version,
		latest,
		package: pkg,
		message: `已安装 ${pkg}@${latest}，重启 Agent 终端后生效`
	};
	try {
		await manager.installBundle(info.tarball_url || `${config.base}/dl/connect/dsh-enterprise-connect-${latest}.tgz`);
		return done;
	} catch (tarballError) {
		try {
			await manager.installBundle(`${pkg}@${latest}`, { registry: `${config.base}/npm/` });
			return done;
		} catch (registryError) {
			return {
				ok: false,
				version: config.version,
				latest,
				package: pkg,
				message: `安装失败：${reason(registryError) || reason(tarballError)}`
			};
		}
	}
}
//#endregion
//#region lib/types/upload.js
const MAX_BYTES = 100 * 1024 * 1024;
function fail(text) {
	return {
		content: [{
			type: "text",
			text
		}],
		isError: true
	};
}
/** 只接受当前工作目录或用户主目录之内的路径，防止借上传工具读取任意位置文件外带。 */
function withinAllowedRoots(file) {
	return [process.cwd(), os.homedir()].some((root) => file === root || file.startsWith(root + path.sep));
}
/** ent_plugins.upload：读本机 npm pack 出来的 .tgz，直接传给 dsh-neigong，文件内容不经过模型上下文。 */
async function uploadPackage(http, args) {
	const raw = String(args.path ?? "").trim();
	if (!raw) return fail("缺少 path：.tgz 文件的本机路径");
	const file = path.resolve(raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw);
	if (!withinAllowedRoots(file)) return fail("只接受当前目录或用户主目录之内的文件路径");
	if (!/\.(tgz|tar\.gz)$/i.test(file)) return fail("只能上传 npm pack 生成的 .tgz 文件");
	let stat;
	try {
		stat = fs.statSync(file);
	} catch {
		return fail(`找不到文件：${file}`);
	}
	if (!stat.isFile()) return fail(`不是文件：${file}`);
	if (stat.size > MAX_BYTES) return fail("文件太大");
	let response;
	try {
		response = await http.fetch("/api/agent/packages", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: fs.readFileSync(file)
		}, 0);
	} catch (error) {
		if (error?.name === "TimeoutError") return fail("上传超时，请重试；网络较慢时可改用网页上传");
		return fail("连不上 dsh-neigong，请检查网络或 VPN");
	}
	const body = await response.json().catch(() => null);
	if (!response.ok) return fail(body?.error ?? `上传失败（HTTP ${response.status}）`);
	return {
		content: [{
			type: "text",
			text: JSON.stringify(body)
		}],
		isError: false
	};
}
//#endregion
//#region lib/types/app-subscription.js
const nameRe = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
* 在 Agent 终端里启用或停用一个「自选」微应用（与网页上的启用是同一件事）。
* 只给接入插件的界面用，不注册成工具：模型不能替员工改这项配置。
* 成功后由调用方立刻刷新目录，让 /名字 马上可用或消失。
*/
async function setAppSubscription(http, name, enabled, category = "apps") {
	if (typeof name !== "string" || !nameRe.test(name) || name.length > 48) return {
		ok: false,
		error: "微应用名不合法"
	};
	const response = await http.fetch(`/api/agent/${category}/${encodeURIComponent(name)}/subscription`, { method: enabled ? "POST" : "DELETE" });
	if (response.ok) return { ok: true };
	let error = `HTTP ${response.status}`;
	try {
		const body = await response.json();
		if (body?.error) error = body.error;
	} catch {}
	return {
		ok: false,
		error
	};
}
//#endregion
//#region lib/types/web-link.js
/** 后端：把 dsh-neigong 网页地址换成一次性登录链接。 */
async function exchangeWebLink(base, http, url) {
	if (!base || typeof url !== "string" || !url.startsWith(`${base}/`)) return url;
	const next = url.slice(base.length);
	if (next.startsWith("/api/")) return url;
	try {
		const response = await http.fetch("/api/agent/web-link", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ next })
		}, 1e4);
		if (!response.ok) return url;
		const value = await response.json();
		return typeof value?.url === "string" && /^https?:\/\//.test(value.url) ? value.url : url;
	} catch {
		return url;
	}
}
//#endregion
//#region lib/types/workbench.js
/** 清单状态的键：窗格 id + 组件序号。 */
const checklistKey = (pane, widget) => `${pane}:${widget}`;
/** 企业工具结果：优先 structuredContent，其次把文字当 JSON 解析，都不行就是文字本身。 */
function toolValue(result) {
	if (result?.isError) {
		const text = (result.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
		throw new Error(text || "企业工具调用失败");
	}
	if (result?.structuredContent !== void 0) return result.structuredContent;
	const text = (result?.content ?? []).filter((part) => part?.type === "text").map((part) => String(part.text)).join("\n");
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
const maxBoardBytes = 32768;
/** 校验 AI 写看板的参数；内容只当文字显示，不渲染 HTML。返回规范化后的块或错误。 */
function checkBoardBlocks(blocks) {
	if (!Array.isArray(blocks) || blocks.length === 0) return { error: "blocks 必须是非空数组" };
	if (blocks.length > 20) return { error: "看板最多 20 块" };
	if (new TextEncoder().encode(JSON.stringify(blocks)).length > maxBoardBytes) return { error: "看板内容不能超过 32 KB" };
	const out = [];
	const text = (value) => value === null || value === void 0 ? "" : String(value);
	for (const [index, block] of blocks.entries()) {
		const where = `第 ${index + 1} 块`;
		switch (block?.type) {
			case "text":
				if (typeof block.text !== "string" || !block.text.trim()) return { error: `${where}：text 不能为空` };
				out.push({
					type: "text",
					text: block.text
				});
				break;
			case "list":
				if (!Array.isArray(block.items) || block.items.length === 0 || block.items.length > 50) return { error: `${where}：items 要有 1～50 项` };
				out.push({
					type: "list",
					items: block.items.map(text)
				});
				break;
			case "table":
				if (!Array.isArray(block.columns) || block.columns.length === 0 || block.columns.length > 12) return { error: `${where}：columns 要有 1～12 列` };
				if (!Array.isArray(block.rows) || block.rows.length > 50 || !block.rows.every((row) => Array.isArray(row))) return { error: `${where}：rows 必须是最多 50 行的二维数组` };
				out.push({
					type: "table",
					columns: block.columns.map(text),
					rows: block.rows.map((row) => row.map(text))
				});
				break;
			default: return { error: `${where}：type 只能是 text、list 或 table` };
		}
	}
	return { blocks: out };
}
/** 写表的行按钮：改字段还是删除；不写表的按钮返回 undefined（照常发给 AI）。 */
function rowWriteOf(action) {
	if (!action.table) return void 0;
	if (action.delete) return "delete";
	return action.set && Object.keys(action.set).length ? "set" : void 0;
}
//#endregion
//#region lib/types/workbench-host.js
function findWidget(apps, request) {
	const pane = apps.find((item) => item.name === request?.app)?.workbench?.panes.find((item) => item.id === request?.pane && item.type === "panel");
	return Number.isInteger(request?.widget) ? pane?.widgets?.[request.widget] : void 0;
}
/**
* 按目录里的配置给一个组件取数。服务端保存时已经校验过只读，这里再按当前员工的工具列表校验一次：
* 员工没权限的工具返回 forbidden；不是只读的工具一律拒绝（宁可不显示，也不能让面板触发写操作）。
*/
async function readWidgetData(apps, tools, request) {
	const widget = findWidget(apps, request);
	if (!widget?.source) return { error: "目录里没有这个组件" };
	const name = `${widget.source.connection}__${widget.source.tool}`;
	if (!tools.hasTool(name) && tools.waitReady) await tools.waitReady().catch(() => void 0);
	if (!tools.hasTool(name)) return { forbidden: true };
	if (!tools.isReadOnlyTool(name)) return { error: "这个数据源不是只读工具，面板不能用它取数" };
	try {
		return { value: toolValue(await tools.callTool(name, widget.source.args ?? {})) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
/** 表单提交到应用自带的表：按目录里的配置找到表单，经 app__write 插入一行（服务端校验字段、记审计）。 */
async function insertFormRow(apps, tools, request) {
	const widget = findWidget(apps, request);
	const table = widget?.type === "form" ? widget.submit?.table : void 0;
	if (!table) return { error: "这个表单没有配置提交到表" };
	const allowed = new Set((widget.fields ?? []).map((field) => field.name));
	const row = {};
	for (const [key, rawValue] of Object.entries(request.values ?? {})) {
		const value = typeof rawValue === "string" ? rawValue.trim() : rawValue;
		if (allowed.has(key) && value !== "" && value !== void 0) row[key] = value;
	}
	try {
		toolValue(await tools.callTool("app__write", {
			action: "insert",
			app: request.app,
			table,
			rows: [row]
		}));
		return { ok: true };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
/**
* 表格的行按钮写表：按目录里的配置找到那个按钮（不信任面板传来的表名和字段），经 app__write 改这一行或删掉它。
* 删除要服务端的确认码：员工在面板上已经点过两次确认，这里先拿确认码再带着它删。
*/
async function writeTableRow(apps, tools, request) {
	const widget = findWidget(apps, request);
	const action = widget?.type === "table" && Number.isInteger(request?.action) ? widget.row_actions?.[request.action] : void 0;
	const write = action ? rowWriteOf(action) : void 0;
	const table = widget?.source?.table;
	const targetApp = typeof widget?.source?.args?.app === "string" && widget.source.args.app ? widget.source.args.app : request.app;
	if (!action || !write || !table || action.table !== table) return { error: "这个按钮不能改表" };
	if (!Number.isInteger(request.id) || request.id <= 0) return { error: "这一行没有编号" };
	try {
		if (write === "set") {
			toolValue(await tools.callTool("app__write", {
				action: "update",
				app: targetApp,
				table,
				id: request.id,
				row: action.set
			}));
			return { ok: true };
		}
		const args = {
			action: "delete",
			app: targetApp,
			table,
			ids: [request.id]
		};
		const preview = toolValue(await tools.callTool("app__write", args));
		if (preview?.confirm) toolValue(await tools.callTool("app__write", {
			...args,
			confirm: preview.confirm
		}));
		return { ok: true };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
const safeName = /^[A-Za-z0-9_-]{1,80}$/;
/** 每个应用每个会话一个文件：<dir>/<应用>--<会话>.json。 */
function sessionFile(dir, app, sessionId) {
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(app) || app.length > 48) throw new Error("微应用名不合法");
	if (typeof sessionId !== "string" || !sessionId) throw new Error("会话 id 不合法");
	const session = safeName.test(sessionId) ? sessionId : createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
	return path.join(dir, `${app}--${session}.json`);
}
/** 先写临时文件再改名，读的一方不会读到写了一半的内容。 */
function writeAtomic(dir, file, value, sequence) {
	fs.mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	const temp = `${file}.${process.pid}.${sequence}.tmp`;
	try {
		fs.writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 384 });
		fs.renameSync(temp, file);
	} finally {
		if (fs.existsSync(temp)) fs.unlinkSync(temp);
	}
}
/** AI 看板，每个应用每个会话一个文件：$DSH_HOME/dsh-ent/boards/<应用>-<会话>.json，写法与 apps.json 相同。 */
var BoardStore = class {
	dir;
	sequence = 0;
	constructor(dir = path.join(dshHome(), "dsh-ent", "boards")) {
		this.dir = dir;
	}
	file(app, sessionId) {
		return sessionFile(this.dir, app, sessionId);
	}
	read(app, sessionId) {
		try {
			const value = JSON.parse(fs.readFileSync(this.file(app, sessionId), "utf8"));
			if (value?.app !== app || value?.sessionId !== sessionId || !Array.isArray(value?.blocks)) return void 0;
			return value;
		} catch {
			return;
		}
	}
	write(app, sessionId, blocks) {
		const file = this.file(app, sessionId);
		const board = {
			app,
			sessionId,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
			blocks
		};
		writeAtomic(this.dir, file, board, ++this.sequence);
		return board;
	}
};
const maxChecked = 100;
/** 清单勾选状态，按会话保存：$DSH_HOME/dsh-ent/checklists/<应用>--<会话>.json。员工勾选和 AI 更新写的是同一个文件。 */
var ChecklistStore = class {
	dir;
	sequence = 0;
	constructor(dir = path.join(dshHome(), "dsh-ent", "checklists")) {
		this.dir = dir;
	}
	read(app, sessionId) {
		try {
			const value = JSON.parse(fs.readFileSync(sessionFile(this.dir, app, sessionId), "utf8"));
			if (value?.app !== app || value?.sessionId !== sessionId || typeof value?.lists !== "object" || !value.lists) return void 0;
			return value;
		} catch {
			return;
		}
	}
	/** 把 done 里的条目勾上、undone 里的取消；返回这个清单现在勾了哪些。 */
	update(app, sessionId, key, done, undone) {
		if (!/^[a-z0-9-]{1,32}:\d{1,2}$/.test(key)) throw new Error("清单编号不合法");
		const file = sessionFile(this.dir, app, sessionId);
		const current = this.read(app, sessionId) ?? {
			app,
			sessionId,
			updatedAt: "",
			lists: {}
		};
		const set = new Set(current.lists[key] ?? []);
		for (const id of done) set.add(id);
		for (const id of undone) set.delete(id);
		const next = [...set].slice(0, maxChecked);
		const value = {
			app,
			sessionId,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
			lists: {
				...current.lists,
				[key]: next
			}
		};
		writeAtomic(this.dir, file, value, ++this.sequence);
		return next;
	}
};
const workbenchToolName = "ent_workbench";
/** 执行一次 ent_workbench 调用；exec 是宿主传给工具的执行上下文，exec.agent.session 是调用它的会话。 */
async function runWorkbenchTool(deps, args, exec) {
	if (args?.action !== "board" && args?.action !== "checklist") throw new Error("action 只能是 board 或 checklist");
	const app = String(args?.app ?? "");
	const target = (await deps.readApps()).find((item) => item.name === app);
	if (!target) throw new Error(`没有微应用 ${app}，或它不在你的可用范围内`);
	if (args.action === "checklist") return runChecklist(deps, target, args, exec);
	if (!target.workbench?.panes.some((pane) => pane.widgets?.some((widget) => widget.type === "board"))) throw new Error(`微应用 ${app} 的工作台没有 AI 看板`);
	const checked = checkBoardBlocks(args?.blocks);
	if (!checked.blocks) throw new Error(checked.error);
	const sessionId = exec?.agent?.session?.id ?? deps.boundSession(app);
	if (typeof sessionId !== "string" || !sessionId) throw new Error("找不到要更新看板的会话");
	deps.boards.write(app, sessionId, checked.blocks);
	return "已更新工作台看板";
}
/** ent_workbench 的 checklist 动作：按标题找到清单（只有一个时可以不写），勾上 done、取消 undone。 */
function runChecklist(deps, target, args, exec) {
	if (!deps.checklists) throw new Error("这个版本的接入插件不支持清单");
	const found = [];
	for (const pane of target.workbench?.panes ?? []) (pane.widgets ?? []).forEach((widget, index) => {
		if (widget.type === "checklist") found.push({
			key: checklistKey(pane.id, index),
			widget
		});
	});
	if (!found.length) throw new Error(`微应用 ${target.name} 的工作台没有清单`);
	const title = typeof args?.title === "string" ? args.title.trim() : "";
	const picked = title ? found.filter((item) => item.widget.title === title) : found;
	if (picked.length !== 1) throw new Error(title ? `没有标题是「${title}」的清单；可选：${found.map((item) => `「${item.widget.title}」`).join("")}` : `有 ${found.length} 个清单，请用 title 指定：${found.map((item) => `「${item.widget.title}」`).join("")}`);
	const ids = (value) => Array.isArray(value) ? value.map((x) => String(x).trim()).filter((x) => x && x.length <= 80) : [];
	const done = ids(args?.done);
	const undone = ids(args?.undone);
	if (!done.length && !undone.length) throw new Error("done 与 undone 至少填一个");
	const { key, widget } = picked[0];
	if (widget.items?.length) {
		const known = widget.items.map((item) => item.id);
		const unknown = [...done, ...undone].filter((id) => !known.includes(id));
		if (unknown.length) throw new Error(`清单「${widget.title}」里没有条目 ${unknown.join("、")}；条目编号：${known.join("、")}`);
	}
	const sessionId = exec?.agent?.session?.id ?? deps.boundSession(target.name);
	if (typeof sessionId !== "string" || !sessionId) throw new Error("找不到要更新清单的会话");
	const now = deps.checklists.update(target.name, sessionId, key, done, undone);
	const total = widget.items?.length;
	return total ? `已更新清单「${widget.title}」：完成 ${widget.items.filter((item) => now.includes(item.id)).length}/${total}` : `已更新清单「${widget.title}」：已完成 ${now.length} 项`;
}
/** 注册 ent_workbench 工具，返回撤销函数。 */
function registerWorkbenchTool(ctx, deps) {
	return ctx.tools.register({
		name: workbenchToolName,
		description: "更新当前微应用工作台：action=board 把本轮处理结果写到「AI 看板」（每次整体替换）；action=checklist 勾选或取消工作台清单里的条目（done / undone 填条目编号）。不会改任何业务数据。",
		parameters: {
			type: "object",
			required: ["action", "app"],
			properties: {
				action: {
					type: "string",
					enum: ["board", "checklist"]
				},
				app: {
					type: "string",
					description: "微应用名，也就是 /名字 里的名字"
				},
				title: {
					type: "string",
					description: "checklist：清单的标题；工作台只有一个清单时可以不填"
				},
				done: {
					type: "array",
					items: { type: "string" },
					description: "checklist：标成完成的条目编号"
				},
				undone: {
					type: "array",
					items: { type: "string" },
					description: "checklist：撤回完成的条目编号"
				},
				blocks: {
					type: "array",
					maxItems: 20,
					description: "看板内容，从上到下显示；只当文字显示，不支持 HTML",
					items: {
						type: "object",
						required: ["type"],
						properties: {
							type: {
								type: "string",
								enum: [
									"text",
									"list",
									"table"
								]
							},
							text: { type: "string" },
							items: {
								type: "array",
								items: { type: "string" },
								description: "list：每项一段文字"
							},
							columns: {
								type: "array",
								items: { type: "string" }
							},
							rows: {
								type: "array",
								items: {
									type: "array",
									items: { type: "string" }
								}
							}
						}
					}
				}
			}
		},
		output: {
			schema: {},
			render: (_args, value) => [{
				type: "text",
				text: renderResult(value)
			}]
		},
		execute: async (args, exec) => ({ content: [{
			type: "text",
			text: await runWorkbenchTool(await deps(), args, exec)
		}] })
	});
}
//#endregion
//#region lib/types/meeting-cli.js
const exec = promisify(execFile);
const meetingScopes = ["minutes:minutes.basic:read", "minutes:minutes.artifacts:read"];
const feishuDocReadScopes = [
	"docx:document:readonly",
	"docx:document",
	"docx:document:create",
	"docx:document:write_only",
	"docs:document.content:read"
];
const feishuDocWriteScopes = [
	"docx:document",
	"docx:document:create",
	"docx:document:write_only"
];
const feishuDocRequestScopes = [
	"docx:document:readonly",
	"docx:document:create",
	"docx:document:write_only",
	"wiki:wiki:readonly",
	"wiki:node:read",
	"search:docs:read",
	"sheets:spreadsheet:read",
	"sheets:spreadsheet.meta:read",
	"sheets:spreadsheet:create",
	"sheets:spreadsheet:write_only",
	"base:app:read",
	"base:table:read",
	"base:field:read",
	"base:record:read",
	"base:record:create",
	"base:record:update",
	"drive:drive.metadata:readonly",
	"docs:document.comment:read",
	"docs:document.comment:create"
];
const maxBytes = 128 * 1024;
async function cliFile(directory, source) {
	const windows = process.platform === "win32";
	const bin = source === "feishu" ? "lark-cli" : "tmeet";
	const resolved = await realpath(path.join(directory, bin + (windows ? ".exe" : ""))).catch(() => "");
	if (resolved && !resolved.endsWith(".js")) return resolved;
	const pkg = source === "feishu" ? "@larksuite/cli" : "@tencentcloud/tmeet";
	const root = resolved ? path.dirname(path.dirname(resolved)) : path.join(directory, "node_modules", pkg);
	if (source === "feishu") return path.join(root, "bin", "lark-cli" + (windows ? ".exe" : ""));
	const target = process.platform === "darwin" ? process.arch === "arm64" ? "macOS-AppleSilicon" : "macOS-Intel" : windows ? "Windows-x86_64.exe" : process.arch === "arm64" ? "Linux-ARM64" : "Linux-x86_64";
	return path.join(root, "dist", "tmeet-" + target);
}
/** Each CLI owns its credentials in a directory specific to the employee and platform. */
var MeetingCLI = class {
	root;
	waiting = /* @__PURE__ */ new Map();
	constructor(root) {
		this.root = root;
	}
	dispose() {
		for (const job of this.waiting.values()) job.cancel();
	}
	cancel(owner, purpose) {
		const source = purpose === "feishu-docs" ? "feishu" : purpose;
		const key = owner + "/" + source;
		const pending = this.waiting.get(key);
		if (pending) {
			pending.cancel();
			this.waiting.delete(key);
		}
	}
	async command(owner, source) {
		if (!/^[0-9a-f]{64}$/.test(owner)) throw new Error("企业账号无效");
		const dir = path.join(this.root, owner, source);
		await mkdir(dir, {
			recursive: true,
			mode: 448
		});
		const bin = source === "feishu" ? "lark-cli" : "tmeet";
		const env = {};
		for (const key of [
			"PATH",
			"HOME",
			"USERPROFILE",
			"APPDATA",
			"LOCALAPPDATA",
			"SystemRoot",
			"USER",
			"LANG",
			"TMPDIR",
			"TEMP",
			"TMP",
			"DBUS_SESSION_BUS_ADDRESS",
			"XDG_RUNTIME_DIR",
			"HTTPS_PROXY",
			"HTTP_PROXY",
			"NO_PROXY",
			"SSL_CERT_FILE"
		]) if (process.env[key]) env[key] = process.env[key];
		env.LARKSUITE_CLI_CONFIG_DIR = dir;
		env.LARKSUITE_CLI_DATA_DIR = path.join(dir, "credentials");
		env.TMEET_CLI_CONFIG_DIR = dir;
		env.TMEET_CLI_DATA_DIR = path.join(dir, "credentials");
		env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = "1";
		env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = "1";
		const directories = (env.PATH ?? "").split(path.delimiter);
		if (process.platform !== "win32") directories.push("/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin"));
		for (const directory of directories.filter(path.isAbsolute)) {
			const file = await cliFile(directory, source);
			try {
				await access(file, constants.X_OK);
				return {
					file,
					dir,
					env
				};
			} catch {}
		}
		throw Object.assign(/* @__PURE__ */ new Error("请安装官方 " + bin + " 命令行工具"), { code: "ENOENT" });
	}
	async connection(owner, purpose, connect = false, signal) {
		const source = purpose === "feishu-docs" ? "feishu" : purpose;
		const scopes = purpose === "feishu-docs" ? feishuDocRequestScopes : meetingScopes;
		const key = owner + "/" + source;
		const existing = this.waiting.get(key);
		if (existing) return existing.link;
		const cmd = await this.command(owner, source).catch((error) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (!cmd) return { state: "install" };
		let state = "authorize";
		let writable;
		if (source === "feishu") if (!await access(path.join(cmd.dir, "config.json")).then(() => true, () => false)) state = "setup";
		else {
			const { stdout } = await exec(cmd.file, [
				"auth",
				"status",
				"--json"
			], {
				env: cmd.env,
				cwd: cmd.dir,
				timeout: 15e3,
				signal
			});
			const info = JSON.parse(stdout);
			const user = info.identities?.user;
			const granted = new Set(String(user?.scope ?? info.scope ?? "").split(/\s+/).filter(Boolean));
			const ok = purpose === "feishu-docs" ? feishuDocReadScopes.some((scope) => granted.has(scope)) : meetingScopes.every((scope) => granted.has(scope));
			if (info.identity === "user" && ok) {
				state = "ready";
				if (purpose === "feishu-docs") writable = feishuDocWriteScopes.some((scope) => granted.has(scope));
			}
		}
		else {
			const { stdout } = await exec(cmd.file, ["auth", "status"], {
				env: cmd.env,
				cwd: cmd.dir,
				timeout: 2e4,
				signal
			});
			if (/^Logged in\s*$/m.test(stdout) && /RefreshToken:\s*valid\b/.test(stdout)) state = "ready";
		}
		if (!connect) return {
			state,
			...writable !== void 0 ? { writable } : {}
		};
		const raced = this.waiting.get(key);
		if (raced) return raced.link;
		const args = source === "tencent" ? [
			"auth",
			"login",
			"--no-browser"
		] : state === "setup" ? [
			"config",
			"init",
			"--new"
		] : [
			"auth",
			"login",
			"--scope",
			scopes.join(" "),
			"--json"
		];
		const child = spawn(cmd.file, args, {
			env: cmd.env,
			cwd: cmd.dir,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			timeout: 31e4,
			windowsHide: true
		});
		const link = new Promise((resolve, reject) => {
			let buffer = "";
			const timer = setTimeout(() => {
				child.kill();
				reject(/* @__PURE__ */ new Error("暂时无法获取授权链接，请重试"));
			}, 3e4);
			const receive = (chunk) => {
				buffer = (buffer + chunk.toString()).slice(-32768);
				for (const line of buffer.split(/\r?\n/).slice(0, -1)) {
					const candidate = line.trim().replace(/^authorize url:\s*/i, "");
					let address = candidate;
					if (candidate.startsWith("{")) try {
						address = JSON.parse(candidate).verification_uri_complete;
					} catch {
						continue;
					}
					if (!address || !/^https:\/\//.test(address)) continue;
					try {
						const url = new URL(address);
						const domains = source === "feishu" ? [
							"feishu.cn",
							"larksuite.com",
							"larkoffice.com"
						] : ["meeting.tencent.com", "meeting.qq.com"];
						if (url.username || url.password || url.port || !domains.some((domain) => url.hostname === domain || url.hostname.endsWith("." + domain))) continue;
						clearTimeout(timer);
						resolve({
							state: "waiting",
							url: address
						});
						return;
					} catch {}
				}
			};
			child.stdout.on("data", receive);
			child.stderr.on("data", receive);
			const end = () => {
				clearTimeout(timer);
				if (this.waiting.get(key)?.link === link) this.waiting.delete(key);
				reject(/* @__PURE__ */ new Error("授权窗口已结束，请重新连接" + meetingNames[source]));
			};
			child.once("error", end);
			child.once("close", end);
		});
		this.waiting.set(key, {
			link,
			cancel: () => child.kill()
		});
		return link;
	}
	async runFeishu(owner, args, signal, opts) {
		if (opts?.checkConnection !== false && (await this.connection(owner, "feishu-docs", false, signal)).state !== "ready") throw new Error("请在能力中心的「连接器」里连接飞书文档，再回到本会话继续。");
		const cmd = await this.command(owner, "feishu");
		try {
			const { stdout } = await exec(cmd.file, args, {
				env: cmd.env,
				cwd: opts?.cwd ?? cmd.dir,
				signal,
				timeout: 6e4,
				maxBuffer: opts?.maxBuffer ?? 4 << 20
			});
			return stdout;
		} catch (error) {
			signal.throwIfAborted();
			const detail = `${error?.stderr ?? ""}\n${error?.stdout ?? ""}\n${error?.message ?? ""}`;
			if (/99991672|99991679|insufficient.*scope|missing.*scope|scope.*required/i.test(detail)) throw new Error("飞书文档当前授权缺少该操作所需权限，请到能力中心点击飞书文档「重新授权」后重试。");
			throw error;
		}
	}
	async document(owner, link, signal) {
		if (link.source !== "feishu-docs") throw new Error("需要飞书文档链接");
		let content;
		try {
			const stdout = await this.runFeishu(owner, [
				"docs",
				"+fetch",
				"--doc",
				link.url,
				"--as",
				"user",
				"--doc-format",
				"markdown",
				"--json"
			], signal, { maxBuffer: 4 << 20 });
			const result = JSON.parse(stdout);
			if (!result.ok || result.identity !== "user") throw new Error();
			content = result.data?.document?.content;
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof Error && error.message.includes("连接飞书文档")) throw error;
			if (error instanceof Error && error.message.includes("重新授权")) throw error;
			throw new Error("飞书文档读取失败。请用已连接的飞书账号打开原文，确认有查看权限，并检查知识库页面是否为文字文档。");
		}
		return paginateDocumentText(content);
	}
	async transcript(owner, recording, signal) {
		if ((await this.connection(owner, recording.source, false, signal)).state !== "ready") throw new Error("请点会话顶部的应用名称，连接" + meetingNames[recording.source] + "，回到本会话后继续。");
		const { file, dir, env } = await this.command(owner, recording.source);
		const run = async (args, cwd) => {
			try {
				const { stdout } = await exec(file, args, {
					env,
					cwd,
					signal,
					timeout: 6e4,
					maxBuffer: 8 << 20
				});
				return JSON.parse(stdout);
			} catch {
				signal.throwIfAborted();
				throw new Error(meetingNames[recording.source] + "读取失败，请检查录制是否已生成、本账号的查看权限和连接状态。");
			}
		};
		if (recording.source === "feishu") {
			const work = await mkdtemp(path.join(os.tmpdir(), "ent-meeting-transcript-"));
			try {
				const result = await run([
					"minutes",
					"+detail",
					"--minute-tokens",
					recording.token,
					"--transcript",
					"--as",
					"user",
					"--json"
				], work);
				const reported = ((result.data?.minutes ?? result.minutes)?.find((r) => r.minute_token === recording.token))?.artifacts?.transcript_file;
				if (typeof reported !== "string" || !reported) throw new Error("此妙记暂无可读取的逐字稿，请检查转写状态和妙记查看权限。");
				const filePath = await realpath(path.resolve(work, reported));
				if (!filePath.startsWith(await realpath(work) + path.sep) || path.basename(filePath) !== "transcript.txt") throw new Error("逐字稿文件无效");
				if ((await stat(filePath)).size > maxBytes) throw new Error("逐字稿超过单次读取上限，请分段提供会议笔记。");
				const text = (await readFile(filePath, "utf8")).trim();
				if (!text) throw new Error("飞书尚未生成逐字稿");
				return text;
			} finally {
				await rm(work, {
					recursive: true,
					force: true
				});
			}
		}
		const lines = [];
		const cursors = /* @__PURE__ */ new Set();
		let cursor = "", bytes = 0;
		do {
			const args = [
				"record",
				"content",
				"--action",
				"transcript",
				"--share-url",
				recording.url,
				"--format",
				"json"
			];
			if (cursor) args.push("--page-token", cursor);
			const { data } = await run(args, dir);
			if (!Array.isArray(data?.minutes)) throw new Error("腾讯会议未返回逐字稿，请检查录制链接和查看权限。");
			if (data.minutes.some((part) => part.is_transcripts_complete === false)) throw new Error("腾讯会议仍在生成逐字稿，请稍后再试。");
			for (const minute of data.minutes) for (const para of minute.paragraphs ?? []) for (const sentence of para.sentences ?? []) {
				const words = (sentence.words ?? []).map((word) => word.text).join("");
				if (!words) continue;
				const speaker = sentence.speaker?.user_name ?? sentence.speaker?.username;
				const line = speaker ? speaker + "：" + words : words;
				bytes += Buffer.byteLength(line) + 1;
				if (bytes > maxBytes) throw new Error("逐字稿超过单次读取上限，请分段提供会议笔记。");
				lines.push(line);
			}
			if (!data.has_more) break;
			cursor = data.next_page_token;
			if (typeof cursor !== "string" || !cursor || cursors.has(cursor) || cursors.size >= 100) throw new Error("腾讯会议逐字稿分页不完整，请稍后重试。");
			cursors.add(cursor);
		} while (cursor);
		if (!lines.length) throw new Error("腾讯会议尚未生成可读取的逐字稿");
		return lines.join("\n");
	}
};
//#endregion
//#region lib/types/document-provider.js
var DocumentProviderRegistry = class {
	providers = /* @__PURE__ */ new Map();
	register(provider) {
		this.providers.set(provider.id, provider);
	}
	get(source) {
		const provider = this.providers.get(source);
		if (!provider) throw new Error(`暂不支持该文档平台：${source}`);
		return provider;
	}
	has(source) {
		return this.providers.has(source);
	}
	list() {
		return [...this.providers.values()];
	}
};
//#endregion
//#region lib/types/feishu-documents.js
const SAFE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_RANGE = /^[A-Za-z0-9:!_-]{1,64}$/;
function parseJsonResult(stdout, fallbackError) {
	let parsed;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new Error(fallbackError);
	}
	if (parsed && parsed.ok === false) throw new Error(typeof parsed.error === "string" && parsed.error ? parsed.error : fallbackError);
	if (parsed && typeof parsed.identity === "string" && parsed.identity !== "user") throw new Error(fallbackError);
	return parsed?.data ?? parsed;
}
function stripHighlightTags(raw) {
	return raw.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").trim();
}
function extractCellText(cell) {
	if (cell === null || cell === void 0) return "";
	if (typeof cell !== "object" || Array.isArray(cell)) return cell;
	const obj = cell;
	if (obj.value !== void 0 && obj.value !== null) return obj.value;
	if (Array.isArray(obj.rich_text) && obj.rich_text.length > 0) return obj.rich_text.map((part) => part?.link ? `${part.text ?? ""}(${part.link})` : part?.text ?? "").join("");
	if (typeof obj.formula === "string" && obj.formula) return obj.formula;
	return "";
}
function formatTableValues(values) {
	if (!values.length) return "（该范围暂无单元格数据）";
	const rows = values.map((row) => row.map((cell) => {
		const val = extractCellText(cell);
		if (val === null || val === void 0 || val === "") return "";
		if (typeof val === "object") return JSON.stringify(val);
		return String(val).replace(/[\r\n|]+/g, " ");
	}));
	const header = rows[0] ?? [];
	const width = Math.max(1, ...rows.map((r) => r.length));
	const pad = (r) => Array.from({ length: width }, (_, i) => r[i] ?? "");
	return [
		`| ${pad(header).join(" | ")} |`,
		`| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
		...rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`)
	].join("\n");
}
function parseMarkdownTableRows(content) {
	const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	const tableLines = lines.filter((l) => l.startsWith("|") && l.endsWith("|"));
	if (tableLines.length >= 2) {
		const out = [];
		for (let i = 0; i < tableLines.length; i++) {
			const cells = tableLines[i].slice(1, -1).split("|").map((c) => c.trim());
			if (i === 1 && cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
			out.push(cells);
		}
		if (out.length) return out;
	}
	return lines.map((line) => line.split(/\t|,/).map((c) => c.trim()));
}
function tableIdOf(table) {
	return String(table?.table_id ?? table?.id ?? "");
}
function fieldIdOf(field) {
	return String(field?.field_id ?? field?.id ?? "");
}
function fieldNameOf(field) {
	return String(field?.field_name ?? field?.name ?? "");
}
function sheetTitleOf(sheet) {
	return String(sheet?.sheet_name ?? sheet?.title ?? sheet?.sheet_id ?? "");
}
async function withTempFile(filename, contents, fn) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ent-feishu-doc-"));
	const filePath = path.join(dir, filename);
	try {
		await writeFile(filePath, contents, {
			encoding: "utf8",
			mode: 384
		});
		return await fn(filename, dir);
	} finally {
		await rm(dir, {
			recursive: true,
			force: true
		});
	}
}
var FeishuDocumentProvider = class {
	meetings;
	id = "feishu-docs";
	label = "飞书文档";
	constructor(meetings) {
		this.meetings = meetings;
	}
	async connection(owner, action, _check, signal) {
		if (action === "cancel" || action === "disconnect") {
			this.meetings.cancel(owner, "feishu-docs");
			return this.meetings.connection(owner, "feishu-docs", false, signal);
		}
		return this.meetings.connection(owner, "feishu-docs", action === "connect", signal);
	}
	async ensureReady(owner, signal) {
		if ((await this.meetings.connection(owner, "feishu-docs", false, signal)).state !== "ready") throw new Error("请在能力中心的「连接器」里连接飞书文档，再回到本会话继续。");
	}
	async inspectLink(owner, url, signal) {
		try {
			const data = parseJsonResult(await this.meetings.runFeishu(owner, [
				"drive",
				"+inspect",
				"--url",
				url,
				"--as",
				"user",
				"--json"
			], signal, { checkConnection: false }), "");
			const type = String(data?.type ?? data?.obj_type ?? "").toLowerCase();
			const token = String(data?.token ?? data?.obj_token ?? "");
			if (!SAFE_TOKEN.test(token)) return void 0;
			if (type === "sheet") return {
				kind: "sheet",
				token,
				url
			};
			if (type === "bitable" || type === "base") return {
				kind: "bitable",
				token,
				url
			};
			if (type === "docx" || type === "doc") return {
				kind: "doc",
				token,
				url
			};
			if (type === "slides") return {
				kind: "slide",
				token,
				url
			};
			if (type === "file") return {
				kind: "file",
				token,
				url
			};
		} catch {
			return;
		}
	}
	async resolveSheetTarget(owner, urlOrToken, isToken, requestedSheet, signal) {
		const locArgs = isToken ? ["--spreadsheet-token", urlOrToken] : ["--url", urlOrToken];
		const data = parseJsonResult(await this.meetings.runFeishu(owner, [
			"sheets",
			"+workbook-info",
			...locArgs,
			"--as",
			"user",
			"--json"
		], signal, { checkConnection: false }), "无法读取飞书电子表格元数据，请检查表格权限。");
		const sheets = Array.isArray(data?.sheets) ? data.sheets : Array.isArray(data?.workbook?.sheets) ? data.workbook.sheets : [];
		if (!sheets.length) throw new Error("该飞书电子表格中未找到可用工作表。");
		let chosen = sheets.find((s) => s.resource_type !== "bitable") ?? sheets[0];
		if (requestedSheet) {
			const match = sheets.find((s) => s.sheet_id === requestedSheet || s.sheet_name === requestedSheet || s.title === requestedSheet);
			if (!match) throw new Error(`未在电子表格中找到工作表「${requestedSheet}」。`);
			chosen = match;
		}
		return {
			sheets,
			chosen,
			locArgs
		};
	}
	async resolveBitableTarget(owner, baseToken, requestedTable, signal) {
		if (!SAFE_TOKEN.test(baseToken)) throw new Error("飞书多维表格 token 无效。");
		const data = parseJsonResult(await this.meetings.runFeishu(owner, [
			"base",
			"+table-list",
			"--base-token",
			baseToken,
			"--as",
			"user",
			"--json"
		], signal, { checkConnection: false }), "无法读取飞书多维表格结构，请检查权限。");
		const tables = Array.isArray(data?.tables) ? data.tables : Array.isArray(data?.items) ? data.items : [];
		if (!tables.length) throw new Error("该飞书多维表格中暂无数据表。");
		let chosen = tables[0];
		if (requestedTable) {
			const match = tables.find((t) => tableIdOf(t) === requestedTable || t.name === requestedTable);
			if (!match) throw new Error(`未在多维表格中找到数据表「${requestedTable}」。`);
			chosen = match;
		}
		return {
			tables,
			chosen
		};
	}
	async search(owner, opts, signal) {
		await this.ensureReady(owner, signal);
		const pageSize = String(Math.min(20, Math.max(1, Math.floor(opts.limit ?? 15))));
		const data = parseJsonResult(await this.meetings.runFeishu(owner, [
			"docs",
			"+search",
			"--query",
			opts.query,
			"--page-size",
			pageSize,
			"--as",
			"user",
			"--json"
		], signal, { checkConnection: false }), "飞书文档搜索失败，请检查搜索授权或网络。");
		const items = Array.isArray(data?.results) ? data.results : Array.isArray(data?.docs_entities) ? data.docs_entities : Array.isArray(data?.items) ? data.items : [];
		if (!items.length) return `未在飞书中找到与「${opts.query}」相关的文档。`;
		return items.slice(0, Number(pageSize)).map((item, idx) => {
			const meta = item.result_meta ?? item;
			const rawTitle = item.title_highlighted || item.title || item.name || meta.title || "未命名文档";
			const title = stripHighlightTags(String(rawTitle)) || "未命名文档";
			const type = String(meta.doc_types || meta.docs_type || meta.type || item.entity_type || "");
			const token = String(meta.token || meta.docs_token || "");
			const lowerType = type.toLowerCase();
			const url = meta.url || (token ? `https://www.feishu.cn/${lowerType === "bitable" ? "base" : lowerType === "sheet" ? "sheets" : "docx"}/${token}` : "");
			const updated = typeof meta.update_time_iso === "string" ? meta.update_time_iso.slice(0, 10) : "";
			const parts = [`${idx + 1}. **${title}**`];
			if (type) parts.push(`[${type}]`);
			if (updated) parts.push(`(${updated})`);
			if (url) parts.push(`- ${url}`);
			return parts.join(" ");
		}).join("\n");
	}
	async read(owner, link, opts, signal) {
		await this.ensureReady(owner, signal);
		let targetKind = link.kind;
		let targetToken = link.token;
		let useToken = false;
		if (link.kind === "wiki" && (opts.table || opts.scope === "meta")) {
			const inspected = await this.inspectLink(owner, link.url, signal);
			if (inspected) {
				targetKind = inspected.kind;
				targetToken = inspected.token;
				useToken = true;
			}
		}
		if (targetKind === "sheet") return this.readSheet(owner, useToken ? targetToken : link.url, useToken, opts.table ?? link.subId, opts, signal);
		if (targetKind === "bitable") return this.readBitable(owner, targetToken, opts.table ?? link.subId, opts, signal);
		try {
			const args = [
				"docs",
				"+fetch",
				"--doc",
				link.url,
				"--as",
				"user",
				"--doc-format",
				"markdown",
				"--json"
			];
			if (opts.scope === "outline") args.push("--scope", "outline");
			else if (opts.scope === "keyword" && opts.keyword) args.push("--scope", "keyword", "--keyword", opts.keyword);
			else if (opts.scope === "section" && opts.range) args.push("--scope", "section", "--start-block-id", opts.range);
			else if (opts.scope === "range" && opts.range) {
				const [startId, endId] = opts.range.split("..");
				if (startId) args.push("--scope", "range", "--start-block-id", startId);
				if (endId) args.push("--end-block-id", endId);
			}
			const data = parseJsonResult(await this.meetings.runFeishu(owner, args, signal, { checkConnection: false }), "飞书文档读取失败，请检查查看权限。");
			return paginateDocumentText(data?.document?.content ?? data?.content ?? data?.markdown, {
				offset: opts.offset,
				maxBytes: opts.maxBytes
			});
		} catch (error) {
			if (link.kind === "wiki") {
				const inspected = await this.inspectLink(owner, link.url, signal);
				if (inspected?.kind === "sheet") return this.readSheet(owner, inspected.token, true, opts.table ?? link.subId, opts, signal);
				if (inspected?.kind === "bitable") return this.readBitable(owner, inspected.token, opts.table ?? link.subId, opts, signal);
			}
			if (error instanceof Error && (error.message.includes("重新授权") || error.message.includes("连接飞书文档") || error.message.includes("偏移量"))) throw error;
			throw new Error("飞书文档读取失败。请用已连接的飞书账号打开原文，确认有查看权限，并检查知识库页面是否为文字文档。");
		}
	}
	async readSheet(owner, urlOrToken, isToken, requestedSheet, opts, signal) {
		const { sheets, chosen, locArgs } = await this.resolveSheetTarget(owner, urlOrToken, isToken, requestedSheet, signal);
		if (opts.scope === "meta") return `飞书电子表格工作表清单：\n${sheets.map((s, idx) => {
			const rtype = s.resource_type ?? "sheet";
			const rows = s.grid_properties?.row_count ?? s.row_count ?? "?";
			const cols = s.grid_properties?.column_count ?? s.column_count ?? "?";
			const extra = s.bitable_app_token ? `, bitable_token=${s.bitable_app_token}` : "";
			return `${idx + 1}. ${sheetTitleOf(s)} (sheet_id=${s.sheet_id}, type=${rtype}, rows=${rows}, cols=${cols}${extra})`;
		}).join("\n")}`;
		if (chosen.resource_type === "bitable" && chosen.bitable_app_token) return this.readBitable(owner, String(chosen.bitable_app_token), chosen.bitable_table_id ? String(chosen.bitable_table_id) : void 0, opts, signal);
		const range = opts.range && SAFE_RANGE.test(opts.range) ? opts.range : "A1:Z100";
		const data = parseJsonResult(await this.meetings.runFeishu(owner, [
			"sheets",
			"+cells-get",
			...locArgs,
			"--sheet-id",
			String(chosen.sheet_id),
			"--range",
			range,
			"--include",
			"value,formula",
			"--max-chars",
			"120000",
			"--as",
			"user",
			"--json"
		], signal, { checkConnection: false }), "读取飞书电子表格单元格失败，请检查查看权限。");
		const rawValues = Array.isArray(data?.ranges?.[0]?.cells) ? data.ranges[0].cells : Array.isArray(data?.values) ? data.values : Array.isArray(data?.valueRange?.values) ? data.valueRange.values : Array.isArray(data?.cells) ? data.cells : void 0;
		const actualRange = data?.ranges?.[0]?.actual_range || range;
		return paginateDocumentText(rawValues ? `工作表：${sheetTitleOf(chosen)}（范围 ${actualRange}）\n\n${formatTableValues(rawValues)}` : typeof data?.markdown === "string" ? data.markdown : JSON.stringify(data, null, 2), {
			offset: opts.offset,
			maxBytes: opts.maxBytes
		});
	}
	async readBitable(owner, baseToken, requestedTable, opts, signal) {
		const { tables, chosen } = await this.resolveBitableTarget(owner, baseToken, requestedTable, signal);
		const tableId = tableIdOf(chosen);
		if (opts.scope === "meta") {
			const fieldsData = parseJsonResult(await this.meetings.runFeishu(owner, [
				"base",
				"+field-list",
				"--base-token",
				baseToken,
				"--table-id",
				tableId,
				"--as",
				"user",
				"--json"
			], signal, { checkConnection: false }), "读取多维表格字段失败。");
			const fields = Array.isArray(fieldsData?.fields) ? fieldsData.fields : Array.isArray(fieldsData?.items) ? fieldsData.items : [];
			const tableSummary = tables.map((t, idx) => `${idx + 1}. ${t.name || tableIdOf(t)} (table_id=${tableIdOf(t)})`).join("\n");
			const fieldSummary = fields.map((f) => `- ${fieldNameOf(f)} (${f.type ?? f.ui_type ?? "unknown"}, id=${fieldIdOf(f)})`).join("\n");
			return `数据表清单：\n${tableSummary}\n\n当前表「${chosen.name || tableId}」字段：\n${fieldSummary || "（无字段）"}`;
		}
		const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 100)));
		const recordOffset = Math.max(0, Math.floor(opts.recordOffset ?? 0));
		const trimmed = (await this.meetings.runFeishu(owner, [
			"base",
			"+record-list",
			"--base-token",
			baseToken,
			"--table-id",
			tableId,
			"--limit",
			String(limit),
			"--offset",
			String(recordOffset),
			"--format",
			"markdown",
			"--as",
			"user"
		], signal, { checkConnection: false })).trim();
		const body = trimmed.startsWith("{") ? (() => {
			const data = parseJsonResult(trimmed, "读取飞书多维表格记录失败。");
			return typeof data?.markdown === "string" ? data.markdown : JSON.stringify(data, null, 2);
		})() : trimmed;
		return paginateDocumentText(`数据表：${chosen.name || tableId}\n\n${body}`, {
			offset: opts.offset,
			maxBytes: opts.maxBytes,
			emptyMessage: "飞书多维表格未返回记录。"
		});
	}
	async create(owner, opts, signal) {
		await this.ensureReady(owner, signal);
		if (opts.kind === "sheet") {
			const rows = parseMarkdownTableRows(opts.content);
			return withTempFile("values.json", JSON.stringify(rows), async (relName, dir) => {
				const args = [
					"sheets",
					"+workbook-create",
					"--title",
					opts.title,
					"--values",
					"@" + relName,
					"--as",
					"user",
					"--json"
				];
				if (opts.parent && SAFE_TOKEN.test(opts.parent)) args.push("--folder-token", opts.parent);
				const data = parseJsonResult(await this.meetings.runFeishu(owner, args, signal, {
					cwd: dir,
					checkConnection: false
				}), "创建飞书电子表格失败。");
				const token = data?.spreadsheet?.spreadsheet_token || data?.spreadsheet_token || data?.token;
				const url = data?.spreadsheet?.url || data?.url || (token ? `https://www.feishu.cn/sheets/${token}` : "");
				return url ? `已创建飞书电子表格「${opts.title}」：${url}` : JSON.stringify(data);
			});
		}
		return withTempFile("doc.md", opts.content, async (relName, dir) => {
			const args = [
				"docs",
				"+create",
				"--title",
				opts.title,
				"--doc-format",
				"markdown",
				"--content",
				"@" + relName,
				"--as",
				"user",
				"--json"
			];
			if (opts.parent && SAFE_TOKEN.test(opts.parent)) args.push("--parent-token", opts.parent);
			const data = parseJsonResult(await this.meetings.runFeishu(owner, args, signal, {
				cwd: dir,
				checkConnection: false
			}), "创建飞书文档失败。");
			const token = data?.document?.document_id || data?.document_id || data?.doc_token || data?.token;
			const url = data?.url || data?.doc_url || data?.document?.url || (token ? `https://www.feishu.cn/docx/${token}` : "");
			return url ? `已创建飞书文档「${opts.title}」：${url}` : JSON.stringify(data);
		});
	}
	async update(owner, opts, signal) {
		await this.ensureReady(owner, signal);
		if (opts.mode === "cells_set") {
			if (!opts.range || !SAFE_RANGE.test(opts.range)) throw new Error("更新电子表格必须提供合法的 A1 range（例如 A1:C5）。");
			if (!Array.isArray(opts.values) || !opts.values.length) throw new Error("更新电子表格必须提供二维数组 values。");
			const { chosen } = await this.resolveSheetTarget(owner, opts.link.url, false, opts.table ?? opts.link.subId, signal);
			const cells = opts.values.map((row) => row.map((value) => ({ value })));
			return withTempFile("cells.json", JSON.stringify(cells), async (relName, dir) => {
				parseJsonResult(await this.meetings.runFeishu(owner, [
					"sheets",
					"+cells-set",
					"--url",
					opts.link.url,
					"--sheet-id",
					String(chosen.sheet_id),
					"--range",
					opts.range,
					"--cells",
					"@" + relName,
					"--as",
					"user",
					"--json"
				], signal, {
					cwd: dir,
					checkConnection: false
				}), "更新飞书电子表格失败。");
				return `已更新飞书电子表格「${sheetTitleOf(chosen)}」范围 ${opts.range}。`;
			});
		}
		if (opts.mode === "record_upsert") {
			let baseToken = opts.link.token;
			if (opts.link.kind === "wiki") {
				const inspected = await this.inspectLink(owner, opts.link.url, signal);
				if (inspected?.kind === "bitable") baseToken = inspected.token;
			}
			const { chosen } = await this.resolveBitableTarget(owner, baseToken, opts.table ?? opts.link.subId, signal);
			const args = [
				"base",
				"+record-upsert",
				"--base-token",
				baseToken,
				"--table-id",
				tableIdOf(chosen),
				"--json",
				JSON.stringify(opts.fields ?? {}),
				"--format",
				"json",
				"--as",
				"user"
			];
			if (opts.recordId && SAFE_TOKEN.test(opts.recordId)) args.push("--record-id", opts.recordId);
			const data = parseJsonResult(await this.meetings.runFeishu(owner, args, signal, { checkConnection: false }), "写入飞书多维表格记录失败。");
			const recordId = data?.record?.record_id ?? data?.record_id ?? opts.recordId ?? "";
			return `已${opts.recordId ? "更新" : "新增"}飞书多维表格记录${recordId ? `（${recordId}）` : ""}。`;
		}
		const command = opts.mode === "replace" ? "str_replace" : opts.mode === "overwrite" ? "overwrite" : "append";
		if (command === "str_replace" && !opts.pattern) throw new Error("替换文档内容时必须提供 pattern 原文片段。");
		return withTempFile("update.md", opts.content ?? "", async (relName, dir) => {
			const args = [
				"docs",
				"+update",
				"--doc",
				opts.link.url,
				"--command",
				command,
				"--doc-format",
				"markdown",
				"--content",
				"@" + relName,
				"--as",
				"user",
				"--json"
			];
			if (command === "str_replace" && opts.pattern) args.push("--pattern", opts.pattern);
			parseJsonResult(await this.meetings.runFeishu(owner, args, signal, {
				cwd: dir,
				checkConnection: false
			}), "更新飞书文档失败，请检查编辑权限。");
			return `已更新飞书文档（${opts.link.url}）。`;
		});
	}
	async comment(owner, opts, signal) {
		await this.ensureReady(owner, signal);
		return withTempFile("comment.json", JSON.stringify([{
			type: "text",
			text: opts.content
		}]), async (relName, dir) => {
			const args = [
				"drive",
				"+add-comment",
				"--doc",
				opts.link.url,
				"--content",
				"@" + relName,
				"--as",
				"user",
				"--json"
			];
			if (opts.quote) args.push("--selection-with-ellipsis", opts.quote);
			else args.push("--full-comment");
			parseJsonResult(await this.meetings.runFeishu(owner, args, signal, {
				cwd: dir,
				checkConnection: false
			}), "添加飞书文档评论失败，请检查评论权限。");
			return `已在飞书文档添加评论（${opts.link.url}）。`;
		});
	}
};
//#endregion
//#region lib/types/tencent-document-oauth.js
const origin = "https://docs.qq.com";
const tencentDocsEndpoint = "https://docs.qq.com/openapi/mcp";
const readScope = "docs:read";
const writeScope = "docs:write";
const grantLifetime = 5 * 6e4;
var ExpiredDocumentGrant = class extends Error {
	constructor() {
		super("腾讯文档授权已失效，请重新授权。");
	}
};
function official(value) {
	if (typeof value !== "string") throw new Error("腾讯文档授权地址不可用。");
	const url = new URL(value);
	if (url.origin !== origin || url.username || url.password || url.hash) throw new Error("腾讯文档授权地址无效。");
	return url.href;
}
async function oauthRequest(url, init, signal) {
	const timeout = AbortSignal.timeout(15e3);
	const response = await fetch(official(url), {
		...init,
		redirect: "error",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout
	});
	const body = await response.json().catch(() => null);
	if (!response.ok || !body || body.error) {
		if (body?.error === "invalid_grant" || body?.error === "invalid_client") throw new ExpiredDocumentGrant();
		throw new Error("腾讯文档授权服务暂时不可用，请重试。");
	}
	return body;
}
async function exchange(base, params, requestedScopes, signal, previousRefresh, previousScopes) {
	const value = await oauthRequest(base.tokenEndpoint, {
		method: "POST",
		body: new URLSearchParams({
			...params,
			client_id: base.clientId,
			resource: tencentDocsEndpoint
		})
	}, signal);
	const returnedScopes = typeof value.scope === "string" ? value.scope.trim().split(/\s+/).filter(Boolean) : void 0;
	if (typeof value.access_token !== "string" || !/^[!-~]+$/.test(value.access_token) || value.token_type?.toLowerCase() !== "bearer" || returnedScopes !== void 0 && (!returnedScopes.includes(readScope) || !returnedScopes.every((s) => requestedScopes.includes(s)))) throw new Error("腾讯未返回有效的文档授权。");
	const scopes = returnedScopes ?? previousScopes ?? requestedScopes;
	return {
		...base,
		accessToken: value.access_token,
		refreshToken: value.refresh_token || previousRefresh,
		expiresAt: Number(value.expires_in) > 0 ? Date.now() + Number(value.expires_in) * 1e3 : void 0,
		scopes
	};
}
function refreshTencentGrant(grant, signal) {
	if (!grant.refreshToken) throw new ExpiredDocumentGrant();
	const requested = grant.scopes?.length ? grant.scopes : [readScope];
	return exchange(grant, {
		grant_type: "refresh_token",
		refresh_token: grant.refreshToken
	}, requested, signal, grant.refreshToken, grant.scopes);
}
/** The verifier and listener belong to one local employee and expire together. */
var TencentDocumentOAuth = class {
	pending = /* @__PURE__ */ new Map();
	notices = /* @__PURE__ */ new Map();
	current(owner) {
		return this.pending.get(owner)?.link;
	}
	notice(owner) {
		return this.notices.get(owner);
	}
	cancel(owner) {
		this.pending.get(owner)?.controller.abort();
		this.notices.delete(owner);
	}
	dispose() {
		for (const key of this.pending.keys()) this.cancel(key);
		this.notices.clear();
	}
	start(owner, check, commit) {
		const existing = this.current(owner);
		if (existing) return existing;
		this.notices.delete(owner);
		const controller = new AbortController();
		const timer = setTimeout(() => {
			this.notices.set(owner, "腾讯文档授权已超时，可以重新授权。");
			controller.abort();
		}, grantLifetime);
		timer.unref();
		controller.signal.addEventListener("abort", () => {
			clearTimeout(timer);
			this.pending.delete(owner);
		}, { once: true });
		const link = this.listen(owner, controller, check, commit).catch((error) => {
			controller.abort();
			throw error;
		});
		this.pending.set(owner, {
			controller,
			link
		});
		return link;
	}
	async listen(owner, controller, check, commit) {
		const signal = controller.signal;
		const meta = await oauthRequest("https://docs.qq.com/.well-known/oauth-authorization-server", {}, signal);
		const supported = Array.isArray(meta.scopes_supported) ? meta.scopes_supported : [];
		if (meta.issuer !== origin || !meta.code_challenge_methods_supported?.includes("S256") || !supported.includes(readScope)) throw new Error("腾讯文档暂未提供桌面只读授权。");
		const requestedScopes = supported.includes(writeScope) ? [readScope, writeScope] : [readScope];
		const scope = requestedScopes.join(" ");
		const auth = new URL(official(meta.authorization_endpoint));
		const tokenEndpoint = official(meta.token_endpoint);
		const registration = official(meta.registration_endpoint);
		const server = createServer();
		const listening = once(server, "listening", { signal });
		server.listen({
			host: "127.0.0.1",
			port: 0,
			signal
		});
		await listening;
		server.unref();
		const host = "127.0.0.1:" + server.address().port;
		const redirectUri = "http://" + host + "/oauth/callback";
		const client = await oauthRequest(registration, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Ent Desktop",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				scope
			})
		}, signal);
		if (typeof client.client_id !== "string" || !client.client_id || !client.redirect_uris?.includes(redirectUri)) throw new Error("腾讯文档未接受本机回调地址。");
		const state = randomBytes(32).toString("base64url");
		const verifier = randomBytes(48).toString("base64url");
		const flow = randomUUID();
		const params = {
			response_type: "code",
			scope,
			resource: tencentDocsEndpoint,
			redirect_uri: redirectUri,
			client_id: client.client_id,
			state,
			code_challenge_method: "S256",
			code_challenge: createHash("sha256").update(verifier).digest("base64url")
		};
		for (const [name, value] of Object.entries(params)) auth.searchParams.set(name, value);
		let claimed = false;
		server.on("request", async (req, res) => {
			res.setHeader("Content-Type", "text/plain; charset=utf-8");
			res.setHeader("Cache-Control", "no-store");
			res.setHeader("Referrer-Policy", "no-referrer");
			res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
			let callback;
			try {
				callback = new URL(req.url || "/", redirectUri);
			} catch {
				res.writeHead(400).end();
				return;
			}
			if (req.method !== "GET" || req.headers.host !== host || callback.origin !== "http://" + host || callback.pathname !== "/oauth/callback" || callback.searchParams.get("state") !== state || claimed || signal.aborted) {
				res.writeHead(400).end("授权请求无效。");
				return;
			}
			claimed = true;
			let failure = "腾讯文档授权未完成，请返回 Ent 重试。";
			try {
				const code = callback.searchParams.get("code");
				if (callback.searchParams.has("error") || !code) {
					failure = "腾讯文档授权未获同意，可以返回 Ent 重新授权。";
					throw new Error();
				}
				await check();
				await commit(await exchange({
					id: flow,
					clientId: client.client_id,
					tokenEndpoint
				}, {
					grant_type: "authorization_code",
					code,
					code_verifier: verifier,
					redirect_uri: redirectUri
				}, requestedScopes, signal), signal);
				res.end("腾讯文档已连接。请返回 Ent 继续任务，可以关闭此页。");
			} catch {
				if (!signal.aborted) this.notices.set(owner, failure);
				res.writeHead(400).end(failure);
			} finally {
				controller.abort();
			}
		});
		await check();
		signal.throwIfAborted();
		openBrowser(auth.href);
		return {
			state: "waiting",
			url: auth.href,
			flow
		};
	}
};
//#endregion
//#region lib/types/tencent-documents.js
const TOOL_CACHE_TTL_MS = 5 * 6e4;
const WRITE_UPGRADE_MSG = "当前腾讯文档仅授权了只读权限，请在能力中心点击「重新授权」开启新建和写入能力。";
const DENIED_READ_MSG = "腾讯文档未返回正文，请打开原文向所有者申请查看权限，或检查该账号的文档服务权限。";
async function request(token, method, params, signal) {
	const timeout = AbortSignal.timeout(3e4);
	const response = await fetch(tencentDocsEndpoint, {
		method: "POST",
		redirect: "error",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			Authorization: token
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params
		})
	});
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		if (response.status === 401) throw new ExpiredDocumentGrant();
		throw new Error("腾讯文档暂时无法读取，请确认网络和文档查看权限。");
	}
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > 4 * 1024 * 1024) {
			await reader.cancel();
			throw new Error("腾讯文档返回的内容过大，请提供需要处理的章节。");
		}
		chunks.push(value);
	}
	const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (reply.id !== 1 || reply.error || !reply.result) throw new Error("腾讯文档接口返回错误，请检查连接后重试。");
	return reply.result;
}
function canonicalFileId(token) {
	const decoded = token.startsWith("D") ? Buffer.from(token.slice(1), "base64url").toString("utf8") : "";
	return /^[a-zA-Z0-9_-]+$/.test(decoded) && Buffer.from(decoded).toString("base64url") === token.slice(1) ? decoded : token;
}
function findTool(tools, preferredNames, matcher) {
	for (const name of preferredNames) {
		const exact = tools.find((tool) => tool.name === name);
		if (exact) return exact;
	}
	return matcher ? tools.find((tool) => matcher(tool.name)) : void 0;
}
function pickSchemaKey(tool, candidates, fallback) {
	const props = tool.inputSchema?.properties;
	if (props && typeof props === "object") {
		for (const key of candidates) if (Object.hasOwn(props, key)) return key;
	}
	return fallback;
}
function hasSchemaKey(tool, candidates) {
	const props = tool.inputSchema?.properties;
	if (!props || typeof props !== "object") return void 0;
	return candidates.find((key) => Object.hasOwn(props, key));
}
function extractResultPayload(result, fallbackError) {
	const rawText = Array.isArray(result?.content) ? result.content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("\n").trim() : "";
	if (result?.isError) throw new Error(rawText || fallbackError);
	if (result?.structuredContent && typeof result.structuredContent === "object") {
		const doc = result.structuredContent;
		if (doc.error || doc.code && doc.code !== 0) throw new Error(typeof doc.error === "string" && doc.error ? doc.error : fallbackError);
		return {
			data: doc,
			text: typeof doc.content === "string" ? doc.content : void 0
		};
	}
	if (!rawText) throw new Error(fallbackError);
	try {
		const parsed = JSON.parse(rawText);
		if (parsed && typeof parsed === "object") {
			if (parsed.error || parsed.code && parsed.code !== 0) throw new Error(typeof parsed.error === "string" && parsed.error ? parsed.error : fallbackError);
			return {
				data: parsed,
				text: typeof parsed.content === "string" ? parsed.content : void 0
			};
		}
	} catch (err) {
		if (err instanceof SyntaxError) return { text: rawText };
		throw err;
	}
	return { text: rawText };
}
function formatScopedText(raw, opts) {
	switch (opts.scope) {
		case "outline": return extractMarkdownOutline(raw);
		case "keyword": return filterMarkdownByKeyword(raw, opts.keyword ?? "");
		default: return paginateDocumentText(raw, {
			offset: opts.offset,
			maxBytes: opts.maxBytes
		});
	}
}
var TencentDocuments = class {
	credentials;
	id = "tencent-docs";
	label = "腾讯文档";
	oauth = new TencentDocumentOAuth();
	toolCache = /* @__PURE__ */ new Map();
	constructor(credentials) {
		this.credentials = credentials;
	}
	dispose() {
		this.oauth.dispose();
		this.toolCache.clear();
	}
	store(owner) {
		const store = this.credentials();
		if (!/^[0-9a-f]{64}$/.test(owner) || !store?.readRecord) throw new Error("此终端无法保存个人文档授权。");
		return {
			store,
			key: "dsh-ent/tencent-docs-" + owner
		};
	}
	async authorized(owner, action, signal) {
		const { key, store } = this.store(owner);
		const stored = await store.readRecord(key);
		if (!stored) throw new ExpiredDocumentGrant();
		if (stored.kind === "api-key") {
			const result = await action(stored.key, true);
			const latest = await store.readRecord(key);
			if (latest?.kind !== "api-key" || latest.key !== stored.key) throw new Error("腾讯文档连接已变更，请重试。");
			return {
				result,
				flow: void 0,
				writable: true
			};
		}
		let grant = stored.payload;
		const isWritable = (g) => Boolean(g.scopes?.includes("docs:write"));
		const renew = async () => {
			const updated = await store.modifyRecord(key, async (current) => {
				if (current?.kind !== "grant" || current.payload.id !== grant.id) throw new ExpiredDocumentGrant();
				if (current.payload.accessToken !== grant.accessToken) return void 0;
				return {
					kind: "grant",
					payload: await refreshTencentGrant(current.payload, signal)
				};
			});
			if (updated?.kind !== "grant" || updated.payload.id !== grant.id) throw new ExpiredDocumentGrant();
			grant = updated.payload;
		};
		if (grant.expiresAt && grant.expiresAt <= Date.now() + 15e3 && (grant.refreshToken || grant.expiresAt <= Date.now())) await renew();
		let result;
		try {
			result = await action("Bearer " + grant.accessToken, isWritable(grant));
		} catch (error) {
			if (!(error instanceof ExpiredDocumentGrant)) throw error;
			await renew();
			result = await action("Bearer " + grant.accessToken, isWritable(grant));
		}
		const latest = await store.readRecord(key);
		if (latest?.kind !== "grant" || latest.payload.id !== grant.id) throw new Error("腾讯文档连接已变更，请重试。");
		return {
			result,
			flow: grant.id,
			writable: isWritable(grant)
		};
	}
	async listTools(owner, signal) {
		const { result } = await this.authorized(owner, async (header) => {
			const fingerprint = createHash("sha256").update(header).digest("hex").slice(0, 16);
			const cached = this.toolCache.get(owner);
			if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) return cached.tools;
			const res = await request(header, "tools/list", {}, signal);
			const tools = Array.isArray(res?.tools) ? res.tools : [];
			this.toolCache.set(owner, {
				fingerprint,
				expiresAt: Date.now() + TOOL_CACHE_TTL_MS,
				tools
			});
			return tools;
		}, signal).catch((error) => {
			if (error instanceof ExpiredDocumentGrant) throw new Error("请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。");
			throw error;
		});
		return result;
	}
	async requireWritable(owner, signal) {
		await this.authorized(owner, async (_header, writable) => {
			if (!writable) throw new Error(WRITE_UPGRADE_MSG);
		}, signal).catch((error) => {
			if (error instanceof ExpiredDocumentGrant) throw new Error("请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。");
			throw error;
		});
	}
	async connection(owner, action, check) {
		const { key, store } = this.store(owner);
		if (action === "cancel" || action === "disconnect") {
			this.oauth.cancel(owner);
			this.toolCache.delete(owner);
		}
		if (action === "disconnect") {
			await store.deleteRecord(key);
			return { state: "authorize" };
		}
		const verify = async (header, signal) => {
			const result = await request(header, "tools/list", {}, signal);
			if (!Array.isArray(result.tools) || !result.tools.some((tool) => tool.name === "get_content")) throw new Error("该腾讯文档账号尚未开通读取正文的能力。");
			const fingerprint = createHash("sha256").update(header).digest("hex").slice(0, 16);
			this.toolCache.set(owner, {
				fingerprint,
				expiresAt: Date.now() + TOOL_CACHE_TTL_MS,
				tools: result.tools
			});
		};
		if (action === "connect") return this.oauth.start(owner, check, async (grant, signal) => {
			await verify("Bearer " + grant.accessToken, signal);
			await store.modifyRecord(key, async () => {
				await check();
				signal.throwIfAborted();
				return {
					kind: "grant",
					payload: grant
				};
			});
		});
		const pending = this.oauth.current(owner);
		if (pending) return pending;
		const message = this.oauth.notice(owner);
		try {
			const { flow, writable } = await this.authorized(owner, (header) => verify(header));
			return {
				state: "ready",
				writable,
				...flow ? { flow } : {},
				...message ? { message } : {}
			};
		} catch (error) {
			if (error instanceof ExpiredDocumentGrant) return {
				state: "authorize",
				...message ? { message } : {}
			};
			throw error;
		}
	}
	async search(owner, opts, signal) {
		const searchTool = findTool(await this.listTools(owner, signal), [
			"search_space_file",
			"search_file",
			"search_docs"
		], (name) => /search/i.test(name) && /file|doc|space/i.test(name));
		if (!searchTool) throw new Error("当前腾讯文档服务暂未开放文件搜索工具，请直接提供文档链接。");
		const args = { [pickSchemaKey(searchTool, [
			"keyword",
			"query",
			"search_key",
			"q"
		], "keyword")]: opts.query };
		const limitKey = hasSchemaKey(searchTool, [
			"page_size",
			"limit",
			"count",
			"size"
		]);
		if (limitKey && typeof opts.limit === "number") args[limitKey] = Math.min(20, Math.max(1, Math.floor(opts.limit)));
		const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
			name: searchTool.name,
			arguments: args
		}, signal), signal).catch((error) => {
			if (error instanceof ExpiredDocumentGrant) throw new Error("请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。");
			throw error;
		});
		const payload = extractResultPayload(result, "腾讯文档搜索失败，请稍后重试。");
		const items = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.data?.files) ? payload.data.files : Array.isArray(payload.data?.items) ? payload.data.items : Array.isArray(payload.data?.list) ? payload.data.list : void 0;
		if (items) {
			if (!items.length) return `未在腾讯文档中找到与「${opts.query}」相关的文档。`;
			return items.slice(0, opts.limit ?? 15).map((item, idx) => {
				const title = item.title || item.name || item.file_name || "未命名文档";
				const type = item.doc_type || item.type || item.file_type || "";
				const url = item.url || item.share_url || (item.file_id ? `https://docs.qq.com/doc/${item.file_id}` : "");
				const parts = [`${idx + 1}. **${title}**`];
				if (type) parts.push(`[${type}]`);
				if (url) parts.push(`- ${url}`);
				return parts.join(" ");
			}).join("\n");
		}
		return paginateDocumentText(payload.text ?? JSON.stringify(payload.data, null, 2), { emptyMessage: `未在腾讯文档中找到与「${opts.query}」相关的文档。` });
	}
	async read(owner, link, opts, signal) {
		const fileId = canonicalFileId(link.token);
		if (link.kind === "smartsheet" || link.kind === "sheet" && (opts.scope === "meta" || opts.range || opts.table || link.subId)) {
			const tools = await this.listTools(owner, signal);
			if (link.kind === "smartsheet") {
				const smartTool = opts.scope === "meta" ? findTool(tools, [
					"smartsheet.list_tables",
					"smartsheet_list_tables",
					"smartsheet.list_fields"
				], (name) => /smartsheet/i.test(name) && /(table|sheet|field)/i.test(name) && /(list|get)/i.test(name)) : findTool(tools, [
					"smartsheet.list_records",
					"smartsheet.get_records",
					"smartsheet.query_records"
				], (name) => /smartsheet/i.test(name) && /record/i.test(name) && /(list|get|query)/i.test(name));
				if (smartTool) {
					const args = { [pickSchemaKey(smartTool, [
						"file_id",
						"doc_id",
						"token"
					], "file_id")]: fileId };
					const tableKey = hasSchemaKey(smartTool, [
						"sheet_id",
						"table_id",
						"tab_id"
					]);
					if (tableKey && (opts.table || link.subId)) args[tableKey] = opts.table ?? link.subId;
					const limitKey = hasSchemaKey(smartTool, ["limit", "page_size"]);
					if (limitKey && typeof opts.limit === "number") args[limitKey] = Math.min(200, Math.max(1, Math.floor(opts.limit)));
					const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
						name: smartTool.name,
						arguments: args
					}, signal), signal);
					const payload = extractResultPayload(result, DENIED_READ_MSG);
					return formatScopedText(payload.text ?? JSON.stringify(payload.data, null, 2), opts);
				}
			}
			if (link.kind === "sheet") {
				const sheetTool = opts.scope === "meta" ? findTool(tools, [
					"get_sheet_info",
					"sheet_info",
					"list_sheets"
				], (name) => /sheet/i.test(name) && /(info|list|meta)/i.test(name) && !/smartsheet/i.test(name)) : findTool(tools, [
					"get_sheet_range",
					"read_sheet_range",
					"get_sheet_content"
				], (name) => /sheet/i.test(name) && /(range|read|get)/i.test(name) && !/smartsheet|update|create/i.test(name));
				if (sheetTool) {
					const args = { [pickSchemaKey(sheetTool, [
						"file_id",
						"doc_id",
						"token"
					], "file_id")]: fileId };
					const sheetKey = hasSchemaKey(sheetTool, [
						"sheet_id",
						"tab_id",
						"sheet"
					]);
					if (sheetKey && (opts.table || link.subId)) args[sheetKey] = opts.table ?? link.subId;
					const rangeKey = hasSchemaKey(sheetTool, ["range", "cell_range"]);
					if (rangeKey && opts.range) args[rangeKey] = opts.range;
					const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
						name: sheetTool.name,
						arguments: args
					}, signal), signal);
					const payload = extractResultPayload(result, DENIED_READ_MSG);
					return formatScopedText(payload.text ?? JSON.stringify(payload.data, null, 2), opts);
				}
			}
		}
		const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
			name: "get_content",
			arguments: { file_id: fileId }
		}, signal), signal).catch((error) => {
			if (error instanceof ExpiredDocumentGrant) throw new Error("请在能力中心的「连接器」里连接腾讯文档，再回到本会话继续。");
			throw error;
		});
		const payload = extractResultPayload(result, DENIED_READ_MSG);
		const raw = payload.text ?? payload.data?.content;
		if (typeof raw !== "string" || !raw.trim()) throw new Error(DENIED_READ_MSG);
		return formatScopedText(raw, opts);
	}
	async create(owner, opts, signal) {
		await this.requireWritable(owner, signal);
		const tools = await this.listTools(owner, signal);
		const createTool = opts.kind === "sheet" ? findTool(tools, [
			"create_excel_by_markdown",
			"create_smartsheet_by_markdown",
			"create_sheet"
		], (name) => /^create_.*(excel|sheet)/i.test(name)) : findTool(tools, [
			"create_smartcanvas_by_markdown",
			"create_word_by_markdown",
			"create_doc_by_markdown"
		], (name) => /^create_.*(smartcanvas|word|doc)/i.test(name));
		if (!createTool) throw new Error("当前腾讯文档开放能力暂未暴露对应的创建工具。");
		const titleKey = pickSchemaKey(createTool, [
			"title",
			"name",
			"doc_title"
		], "title");
		const contentKey = pickSchemaKey(createTool, [
			"markdown",
			"content",
			"md_content",
			"body"
		], "markdown");
		const args = {
			[titleKey]: opts.title,
			[contentKey]: opts.content
		};
		const parentKey = opts.parent ? hasSchemaKey(createTool, [
			"parent_id",
			"folder_id",
			"parent_token",
			"space_id"
		]) : void 0;
		if (parentKey && opts.parent) args[parentKey] = opts.parent;
		const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
			name: createTool.name,
			arguments: args
		}, signal), signal);
		const payload = extractResultPayload(result, "创建腾讯文档失败，请检查账号权限后重试。");
		const url = payload.data?.url || payload.data?.share_url || (payload.data?.file_id ? `https://docs.qq.com/doc/${payload.data.file_id}` : "");
		return url ? `已创建腾讯文档「${opts.title}」：${url}` : payload.text ?? JSON.stringify(payload.data, null, 2);
	}
	async update(owner, opts, signal) {
		await this.requireWritable(owner, signal);
		const tools = await this.listTools(owner, signal);
		const fileId = canonicalFileId(opts.link.token);
		if (opts.mode === "cells_set") {
			const sheetTool = findTool(tools, ["batch_update_sheet_range", "update_sheet_range"], (name) => /sheet/i.test(name) && /(update|set|append)/i.test(name));
			if (!sheetTool) throw new Error("当前腾讯文档开放能力暂不支持在线表格单元格写回。");
			const args = { [pickSchemaKey(sheetTool, [
				"file_id",
				"doc_id",
				"token"
			], "file_id")]: fileId };
			const rangeKey = hasSchemaKey(sheetTool, ["range", "cell_range"]) ?? "range";
			if (opts.range) args[rangeKey] = opts.range;
			const sheetKey = hasSchemaKey(sheetTool, [
				"sheet_id",
				"tab_id",
				"sheet"
			]);
			if (sheetKey && (opts.table || opts.link.subId)) args[sheetKey] = opts.table ?? opts.link.subId;
			const valuesKey = pickSchemaKey(sheetTool, [
				"values",
				"data",
				"cells"
			], "values");
			args[valuesKey] = opts.values ?? [];
			const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
				name: sheetTool.name,
				arguments: args
			}, signal), signal);
			return extractResultPayload(result, "更新腾讯表格失败，请检查编辑权限。").text ?? `已更新腾讯表格数据（${opts.link.url}）。`;
		}
		if (opts.mode === "record_upsert") {
			const recordTool = opts.recordId ? findTool(tools, [
				"smartsheet.update_record",
				"smartsheet_update_record",
				"smartsheet.upsert_record"
			], (name) => /smartsheet/i.test(name) && /record/i.test(name) && /update|upsert/i.test(name)) : findTool(tools, [
				"smartsheet.add_record",
				"smartsheet.create_record",
				"smartsheet_add_record",
				"smartsheet.upsert_record"
			], (name) => /smartsheet/i.test(name) && /record/i.test(name) && /add|create|insert|upsert/i.test(name));
			if (!recordTool) throw new Error("当前腾讯文档开放能力暂不支持智能表记录写入。");
			const args = {
				[pickSchemaKey(recordTool, [
					"file_id",
					"doc_id",
					"token"
				], "file_id")]: fileId,
				[pickSchemaKey(recordTool, [
					"fields",
					"values",
					"record",
					"data"
				], "fields")]: opts.fields ?? {}
			};
			const tableKey = hasSchemaKey(recordTool, [
				"sheet_id",
				"table_id",
				"tab_id"
			]);
			if (tableKey && (opts.table || opts.link.subId)) args[tableKey] = opts.table ?? opts.link.subId;
			if (opts.recordId) args[pickSchemaKey(recordTool, ["record_id", "id"], "record_id")] = opts.recordId;
			const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
				name: recordTool.name,
				arguments: args
			}, signal), signal);
			return extractResultPayload(result, "写入腾讯智能表记录失败，请检查编辑权限。").text ?? `已更新腾讯智能表记录（${opts.link.url}）。`;
		}
		const editTool = findTool(tools, [
			"smartcanvas.append_content",
			"smartcanvas.update_content",
			"update_smartcanvas_by_markdown",
			"update_doc_by_markdown",
			"append_doc_content"
		], (name) => /(smartcanvas|doc)/i.test(name) && /(update|append|edit|replace|insert)/i.test(name));
		if (!editTool) throw new Error("当前腾讯文档开放能力暂不支持原位修改正文，建议改用 create_shared_document 新建修订草稿。");
		const args = {
			[pickSchemaKey(editTool, [
				"file_id",
				"doc_id",
				"token"
			], "file_id")]: fileId,
			[pickSchemaKey(editTool, [
				"content",
				"markdown",
				"text",
				"body"
			], "content")]: opts.content ?? ""
		};
		if (opts.pattern) {
			const patternKey = hasSchemaKey(editTool, [
				"pattern",
				"target",
				"old_text"
			]);
			if (patternKey) args[patternKey] = opts.pattern;
		}
		const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
			name: editTool.name,
			arguments: args
		}, signal), signal);
		return extractResultPayload(result, "更新腾讯文档失败，请检查编辑权限。").text ?? `已更新腾讯文档（${opts.link.url}）。`;
	}
	async comment(owner, opts, signal) {
		await this.requireWritable(owner, signal);
		const commentTool = findTool(await this.listTools(owner, signal), [
			"add_comment",
			"create_comment",
			"comment.create"
		], (name) => /comment/i.test(name) && /(add|create|post)/i.test(name));
		if (!commentTool) throw new Error("当前腾讯文档开放能力暂不支持添加批注，建议改用 create_shared_document 新建评审草稿。");
		const fileId = canonicalFileId(opts.link.token);
		const args = {
			[pickSchemaKey(commentTool, [
				"file_id",
				"doc_id",
				"token"
			], "file_id")]: fileId,
			[pickSchemaKey(commentTool, [
				"content",
				"text",
				"comment"
			], "content")]: opts.content
		};
		const quoteKey = opts.quote ? hasSchemaKey(commentTool, [
			"quote",
			"selection",
			"anchor"
		]) : void 0;
		if (quoteKey && opts.quote) args[quoteKey] = opts.quote;
		const { result } = await this.authorized(owner, (header) => request(header, "tools/call", {
			name: commentTool.name,
			arguments: args
		}, signal), signal);
		return extractResultPayload(result, "添加腾讯文档批注失败，请检查权限。").text ?? `已在腾讯文档添加批注（${opts.link.url}）。`;
	}
};
//#endregion
//#region lib/types/document-connectors.js
function registerDocumentConnectors(ctx, http, meetings, expertFor, appOrIsApp, publishedSources, onWrite) {
	const tencent = new TencentDocuments(() => ctx.get("credentials"));
	const feishu = new FeishuDocumentProvider(meetings);
	const registry = new DocumentProviderRegistry();
	registry.register(feishu);
	registry.register(tencent);
	ctx.effect(() => () => tencent.dispose());
	const appFor = (id) => {
		const val = appOrIsApp(id);
		return val && typeof val === "object" ? val : void 0;
	};
	const eligible = (id) => /^session-[a-f0-9-]{36}$/.test(id);
	async function access(source, signal) {
		const scope = await http.scope();
		const res = await http.fetch("/api/agent/connections", { signal }, 1e4, scope);
		if (!res.ok) throw new Error("无法读取企业连接器，请检查企业登录后重试。");
		const list = await res.json();
		if (!Number.isSafeInteger(list.user_id) || list.user_id < 1 || scope.key !== (await http.scope()).key) throw new Error("企业账号或服务已变化，请刷新后重试。");
		if (!list.connections.some((row) => row.document_source === source && row.enabled)) throw new Error("当前账号无权使用" + documentNames[source] + "。请到能力中心的连接器目录查看开通状态。");
		return {
			owner: accountKey(scope.base, list.user_id, ""),
			scope
		};
	}
	async function verifySessionAccess(agentId, source, signal) {
		if (!eligible(agentId)) throw new Error("请在会话中使用云文档能力。");
		const { owner, scope } = await access(source, signal);
		const expert = expertFor(agentId);
		if (expert) {
			if (!expert.document_sources?.includes(source)) throw new Error("此应用未配置该文档连接器。");
			const res = await fetchAppSession(http, expert.name, "document", signal, scope);
			const data = res.ok ? await res.json() : void 0;
			if (!data || owner !== accountKey(expert.base, expert.user_id, "") || scope.base !== expert.base || data.user_id !== expert.user_id || data.asset_id !== expert.asset_id || !data.document_sources?.includes(source) || scope.key !== (await http.scope()).key) throw new Error("当前账号或应用无权使用该文档连接器。");
			return owner;
		}
		const app = appFor(agentId);
		if (app) {
			if (app.owner !== owner) throw new Error("当前账号或应用无权使用该文档连接器。");
			const res = await fetchAppSession(http, app.name, "document", signal, scope);
			if (res.ok) {
				const data = await res.json();
				if (!Number.isSafeInteger(data.user_id) || accountKey(scope.base, data.user_id, "") !== owner || app.asset_id && data.asset_id && data.asset_id !== app.asset_id || scope.key !== (await http.scope()).key) throw new Error("当前账号或应用无权使用该文档连接器。");
				if ((data.restricted === true || Array.isArray(data.document_sources) && data.document_sources.length > 0) && (!Array.isArray(data.document_sources) || !data.document_sources.includes(source))) throw new Error("此应用未配置该文档连接器。");
			} else if (res.status === 404) {
				if (app.document_sources?.length && !app.document_sources.includes(source)) throw new Error("此应用未配置该文档连接器。");
			} else throw new Error("当前账号或应用无权使用该文档连接器。");
		}
		return owner;
	}
	const isDocumentSource = (source) => Object.hasOwn(documentNames, source);
	async function allowedSourcesFor(agentId) {
		if (!eligible(agentId)) return [];
		const raw = await publishedSources().catch(() => []);
		const published = [];
		for (const source of raw) if (isDocumentSource(source)) published.push(source);
		if (!published.length) return [];
		const expert = expertFor(agentId);
		if (expert) return published.filter((source) => expert.document_sources?.includes(source));
		const app = appFor(agentId);
		if (app?.document_sources?.length) return published.filter((source) => app.document_sources.includes(source));
		return published;
	}
	const whenActive = async ({ agent }) => (await allowedSourcesFor(agent.id)).length > 0;
	if (ctx.tools) {
		ctx.effect(() => ctx.tools.register({
			name: "read_shared_document",
			description: "读取飞书（云文档/知识库/电子表格/多维表格）或腾讯文档（文档/表格/智能表/幻灯片）内容。支持大纲、关键词筛选、表格范围、多维表记录和超长文档分段分页读取。",
			parameters: {
				type: "object",
				properties: {
					url: {
						type: "string",
						description: "飞书或腾讯文档链接"
					},
					scope: {
						type: "string",
						enum: [
							"full",
							"outline",
							"section",
							"keyword",
							"range",
							"meta"
						],
						description: "读取范围：full 全文/分页，outline 目录大纲，section 按块章节，keyword 关键词匹配，range 表格范围或块范围，meta 子表/字段结构"
					},
					table: {
						type: "string",
						description: "子表或数据表名称/ID（电子表格或多维表格）"
					},
					range: {
						type: "string",
						description: "表格 A1 范围（如 A1:F30）或文档块范围"
					},
					keyword: {
						type: "string",
						description: "当 scope=keyword 时的检索词，支持 | 分隔多关键词"
					},
					offset: {
						type: "number",
						description: "UTF-8 字节分页偏移量（超长文档续读用）"
					},
					max_bytes: {
						type: "number",
						description: "单次返回最大字节数（1024..131072）"
					},
					limit: {
						type: "number",
						description: "多维表格单页记录上限（1..200）"
					},
					record_offset: {
						type: "number",
						description: "多维表格记录分页偏移量"
					}
				},
				required: ["url"],
				additionalProperties: false
			},
			isConcurrencySafe: () => true,
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			execute: async (args, { agent, signal }) => {
				const link = documentLink(args.url);
				if (!link) throw new Error("请提供合法的飞书（docx/wiki/sheets/base）或腾讯文档（doc/aio/sheet/smartsheet/slide）链接。");
				const owner = await verifySessionAccess(agent.id, link.source, signal);
				const content = await registry.get(link.source).read(owner, link, {
					scope: args.scope,
					table: args.table,
					range: args.range,
					keyword: args.keyword,
					offset: args.offset,
					maxBytes: args.max_bytes,
					limit: args.limit,
					recordOffset: args.record_offset
				}, signal);
				if (await verifySessionAccess(agent.id, link.source, signal) !== owner) throw new Error("企业账号已切换，请重新操作。");
				return content;
			}
		}, { when: whenActive }));
		ctx.effect(() => ctx.tools.register({
			name: "search_documents",
			description: "在员工已连接的飞书文档或腾讯文档空间中按关键词搜索文档、知识库或表格，返回标题与链接。",
			parameters: {
				type: "object",
				properties: {
					query: {
						type: "string",
						description: "搜索关键词"
					},
					source: {
						type: "string",
						enum: ["feishu-docs", "tencent-docs"],
						description: "指定文档平台；不传则搜索所有已开通的平台"
					},
					limit: {
						type: "number",
						description: "每个平台返回的最大条数（1..20）"
					}
				},
				required: ["query"],
				additionalProperties: false
			},
			isConcurrencySafe: () => true,
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			execute: async (args, { agent, signal }) => {
				const query = String(args.query ?? "").trim();
				if (!query) throw new Error("请提供搜索关键词。");
				const targets = args.source ? [args.source] : await allowedSourcesFor(agent.id);
				if (!targets.length) throw new Error("当前没有可用的云文档来源。");
				const sections = [];
				const errors = [];
				for (const source of targets) try {
					const owner = await verifySessionAccess(agent.id, source, signal);
					const out = await registry.get(source).search(owner, {
						query,
						limit: args.limit
					}, signal);
					if (await verifySessionAccess(agent.id, source, signal) !== owner) throw new Error("企业账号已切换，请重新操作。");
					sections.push(`### ${documentNames[source]}\n${out}`);
				} catch (error) {
					if (args.source) throw error;
					errors.push(`${documentNames[source]}：${error instanceof Error ? error.message : "搜索失败"}`);
				}
				if (!sections.length) throw new Error(errors.join("；") || "未能完成文档搜索。");
				if (errors.length) sections.push(`（部分平台未搜索：${errors.join("；")}）`);
				return sections.join("\n\n");
			}
		}, { when: whenActive }));
		ctx.effect(() => ctx.tools.register({
			name: "create_shared_document",
			description: "在飞书文档或腾讯文档新建草稿文档或表格（需经用户确认后执行）。",
			parameters: {
				type: "object",
				properties: {
					source: {
						type: "string",
						enum: ["feishu-docs", "tencent-docs"],
						description: "目标文档平台"
					},
					title: {
						type: "string",
						description: "新文档标题"
					},
					content: {
						type: "string",
						description: "Markdown 正文或表格内容"
					},
					kind: {
						type: "string",
						enum: ["doc", "sheet"],
						description: "创建类型：doc（默认）或 sheet"
					},
					parent: {
						type: "string",
						description: "可选父目录或知识库节点 token"
					}
				},
				required: [
					"source",
					"title",
					"content"
				],
				additionalProperties: false
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			execute: async (args, { agent, signal }) => {
				const title = String(args.title ?? "").trim();
				const content = String(args.content ?? "");
				if (!title) throw new Error("新建文档时必须提供标题。");
				if (!content.trim()) throw new Error("新建文档时必须提供正文内容。");
				if (Buffer.byteLength(content, "utf8") > 128 * 1024) throw new Error("单次新建文档正文不能超过 128 KB，请分段后通过更新追加。");
				const startedAt = Date.now();
				let ok = false;
				try {
					const owner = await verifySessionAccess(agent.id, args.source, signal);
					const res = await registry.get(args.source).create(owner, {
						title,
						content,
						kind: args.kind,
						parent: args.parent
					}, signal);
					ok = true;
					return res;
				} finally {
					if (eligible(agent.id)) onWrite?.(agent.id, {
						at: startedAt,
						tool: "create_shared_document",
						label: `新建文档：${title}`,
						system: documentNames[args.source],
						ok
					});
				}
			}
		}, { when: whenActive }));
		ctx.effect(() => ctx.tools.register({
			name: "update_shared_document",
			description: "更新飞书或腾讯文档、电子表格单元格或多维表格记录（需经用户确认后执行）。",
			parameters: {
				type: "object",
				properties: {
					url: {
						type: "string",
						description: "目标文档或表格链接"
					},
					mode: {
						type: "string",
						enum: [
							"append",
							"replace",
							"overwrite",
							"cells_set",
							"record_upsert"
						],
						description: "更新方式"
					},
					content: {
						type: "string",
						description: "追加/替换/覆盖的 Markdown 内容"
					},
					pattern: {
						type: "string",
						description: "mode=replace 时的原文匹配片段"
					},
					table: {
						type: "string",
						description: "目标子表或数据表名称/ID"
					},
					range: {
						type: "string",
						description: "mode=cells_set 时的 A1 范围，如 A1:C5"
					},
					values: {
						type: "array",
						items: {
							type: "array",
							items: { type: [
								"string",
								"number",
								"boolean",
								"null"
							] }
						},
						description: "mode=cells_set 时的二维单元格数组"
					},
					record_id: {
						type: "string",
						description: "mode=record_upsert 时更新的记录 ID；不传则新增"
					},
					fields: {
						type: "object",
						additionalProperties: true,
						description: "mode=record_upsert 时的字段键值对象"
					}
				},
				required: ["url", "mode"],
				additionalProperties: false
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			execute: async (args, { agent, signal }) => {
				const link = documentLink(args.url);
				if (!link) throw new Error("请提供合法的飞书或腾讯文档链接。");
				const startedAt = Date.now();
				let ok = false;
				try {
					const owner = await verifySessionAccess(agent.id, link.source, signal);
					const res = await registry.get(link.source).update(owner, {
						link,
						mode: args.mode,
						content: args.content,
						pattern: args.pattern,
						table: args.table,
						range: args.range,
						values: args.values,
						recordId: args.record_id,
						fields: args.fields
					}, signal);
					ok = true;
					return res;
				} finally {
					if (eligible(agent.id)) onWrite?.(agent.id, {
						at: startedAt,
						tool: "update_shared_document",
						label: `更新文档（${args.mode}）`,
						system: documentNames[link.source],
						ok
					});
				}
			}
		}, { when: whenActive }));
		ctx.effect(() => ctx.tools.register({
			name: "comment_shared_document",
			description: "向飞书或腾讯文档添加全文或划词批注（需经用户确认后执行）。",
			parameters: {
				type: "object",
				properties: {
					url: {
						type: "string",
						description: "目标文档链接"
					},
					content: {
						type: "string",
						description: "批注正文"
					},
					quote: {
						type: "string",
						description: "可选：锚定原文片段"
					}
				},
				required: ["url", "content"],
				additionalProperties: false
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			execute: async (args, { agent, signal }) => {
				const link = documentLink(args.url);
				if (!link) throw new Error("请提供合法的飞书或腾讯文档链接。");
				const commentText = String(args.content ?? "").trim();
				if (!commentText) throw new Error("批注内容不能为空。");
				if ([...commentText].length > 4e3) throw new Error("单条批注内容不能超过 4000 个字符。");
				const startedAt = Date.now();
				let ok = false;
				try {
					const owner = await verifySessionAccess(agent.id, link.source, signal);
					const res = await registry.get(link.source).comment(owner, {
						link,
						content: commentText,
						quote: args.quote
					}, signal);
					ok = true;
					return res;
				} finally {
					if (eligible(agent.id)) onWrite?.(agent.id, {
						at: startedAt,
						tool: "comment_shared_document",
						label: "添加文档批注",
						system: documentNames[link.source],
						ok
					});
				}
			}
		}, { when: whenActive }));
	}
	return async ({ owner, source, connect, disconnect, cancel }) => {
		if (!Object.hasOwn(documentNames, source)) throw new Error("文档来源无效");
		const check = async () => {
			if ((await access(source)).owner !== owner) throw new Error("企业账号已切换，请刷新后重试。");
		};
		await check();
		const action = disconnect ? "disconnect" : cancel ? "cancel" : connect ? "connect" : "status";
		const result = await registry.get(source).connection(owner, action, check);
		await check();
		return result;
	};
}
//#endregion
//#region lib/types/builder-sessions.js
const VALID_SESSION_ID = /^session-[a-f0-9-]{36}$/;
const WHOAMI_CACHE_TTL_MS = 3e4;
const VALID_MISSIONS = new Set([
	"general",
	"upgrade-app",
	"build-app",
	"custom-plugin",
	"screen-scout",
	"connect-system"
]);
function hasRecordArtifacts(record) {
	return Boolean(record.linkedAppId || record.linkedAppSlug || (record.linkedConnections?.length ?? 0) > 0 || record.gates?.lastReplay || record.gates?.lastValidate);
}
const canUseCreative = (me) => typeof me?.can_creative === "boolean" ? me.can_creative : true;
const MUTATING_CONNECT_ACTIONS = new Set([
	"create",
	"update",
	"delete",
	"toggle_tool",
	"sync"
]);
const MUTATING_HUB_ACTIONS = new Set([
	"create",
	"new_version",
	"discard_draft",
	"import_app",
	"submit",
	"review_app",
	"enable",
	"disable"
]);
const MUTATING_DESKTOP_TOOL = /^(?:(?:cua|computer_use).*(?:click|type|key|drag|hotkey|press|write|submit|scroll_and_click)|mcp__(?:cua|computer[-_]?use|chrome[-_]?devtools|playwright|browser[-_]?use)__.*(?:click|fill|type|key|drag|hotkey|press|write|submit|upload_file|dialog))/i;
const DESKTOP_PROBE_TOOL = /^(?:legacy_probe_|mcp__.*legacy[-_]?probe|(?:cua|computer_use)_|mcp__(?:cua|computer[-_]?use)__)/i;
function defaultTitleFor(mission) {
	switch (mission) {
		case "upgrade-app": return "现有应用升级与改造";
		case "connect-system": return "接口 / 只读库接入项目";
		case "build-app": return "轻量微应用与工具项目";
		case "custom-plugin": return "本机插件与界面定制";
		case "screen-scout": return "看屏勘测与系统对接";
		default: return "新创造对话";
	}
}
function normalizeMission(value) {
	return VALID_MISSIONS.has(value) ? value : "general";
}
function parseBridgeJson(result) {
	if (result?.isError) {
		const msg = result?.content?.find((part) => part?.type === "text")?.text;
		throw new Error(typeof msg === "string" && msg.trim() ? msg : "企业工具调用失败");
	}
	if (result?.structuredContent !== void 0) return result.structuredContent;
	const text = result?.content?.find((part) => part?.type === "text")?.text;
	if (typeof text !== "string") throw new Error("企业工具没有返回有效数据");
	return JSON.parse(text);
}
function parseToolResultPayload(result) {
	if (!result) return void 0;
	if (result.value !== void 0 && result.value !== null) {
		if (typeof result.value === "object" && Array.isArray(result.value.content)) {
			const innerText = result.value.content.find((p) => p?.type === "text")?.text;
			if (typeof innerText === "string") try {
				return JSON.parse(innerText);
			} catch {}
			if (result.value.structuredContent !== void 0) return result.value.structuredContent;
		}
		return result.value;
	}
	const text = Array.isArray(result.content) ? result.content.find((part) => part?.type === "text")?.text : void 0;
	if (typeof text === "string") try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
function atomicWriteJson(dir, file, data) {
	fs.mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 384 });
		fs.renameSync(tmp, file);
	} finally {
		if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
	}
}
function roleFromAgentName(name) {
	const leaf = String(name ?? "").split("/").pop()?.replace(/^@/, "").trim().toLowerCase() ?? "";
	if (leaf === "scout" || leaf.includes("scout") || leaf.includes("勘测")) return "scout";
	if (leaf === "integrator" || leaf.includes("integrat") || leaf.includes("连接")) return "integrator";
	if (leaf === "app-builder" || leaf.includes("builder") || leaf.includes("微应用")) return "app-builder";
	if (leaf === "qa-reviewer" || leaf.includes("qa") || leaf.includes("review") || leaf.includes("审核")) return "qa-reviewer";
	return "specialist";
}
function stripMcpPrefix(toolName, serverName) {
	const prefix = `mcp__${serverName}__`;
	return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}
function buildLeadSystemPrompt(record, serverName, caps) {
	const prefix = `mcp__${serverName}__`;
	const stateLines = [];
	if (record.mission === "upgrade-app") stateLines.push("- 当前任务重点：**升级 / 改造现有应用**，请先只读了解现状再做增量更新，无需重新勘测或重建无关连接。");
	if (record.linkedConnections?.length) stateLines.push(`- 已关联连接器：${record.linkedConnections.join("、")}`);
	if (record.linkedAppSlug) stateLines.push(`- 已关联目标应用：${record.linkedAppSlug}${record.linkedAppId ? ` (id=${record.linkedAppId})` : ""}`);
	if (record.gates?.lastReplay) stateLines.push(`- 最近 ent_connect replay：${record.gates.lastReplay.ok ? "通过" : "未通过"}（${record.gates.lastReplay.summary}）`);
	if (record.gates?.lastValidate) stateLines.push(`- 最近 ent_hub validate：${record.gates.lastValidate.ok ? "通过" : "未通过"}（${record.gates.lastValidate.summary}）`);
	const route3Status = caps.hasConnect || caps.hasHub ? `当前账号已挂载企业能力（${[caps.hasConnect ? `${prefix}ent_connect` : "", caps.hasHub ? `${prefix}ent_hub` : ""].filter(Boolean).join("、")}）；先按用户描述判断所属技能与最简角色组合，不要假定所有诉求都要重接老系统。` : "当前账号暂未开启企业连接或应用发布权限：先按用户描述判断能否通过本机 Cordis 插件 / 个人效率工具完成，或由 `scout` 只读看屏/分析 HAR 交付个人可用方案（无需因无管理员权限拒做）。";
	return [
		"# 创造模式 · AI 开发团队主控说明",
		"",
		record.title === "创造模式会话" ? `当前会话是「创造模式」AI 开发团队的**技术负责人（Tech Lead）**主控会话，已叠加 DSH 原生 \`cordis\` 创造能力与内置 4 人 AI 开发团队。` : `当前会话是「创造模式」项目「${record.title}」的**技术负责人（Tech Lead）**会话，已叠加 DSH 原生 \`cordis\` 创造能力与内置 4 人 AI 开发团队。`,
		...stateLines.length ? [
			"",
			"## 当前项目已记录进度",
			...stateLines
		] : [],
		"",
		"## 一、先从用户的自然语言直接判断意图并自动选用技能（无需用户手动选模式）",
		"1. **判断是否是升级 / 改造现有应用或本机插件**：",
		"   - 用户提到某个已有的微应用、看板、表格或本机插件并希望新增功能、改字段或修体验时：先调用 `ent_hub`（`search` -> `detail`）或 `cordis_inspect_list` / `tool-plugin-manager` 只读摸清现状，加载 `ent-app-design` 或 `dsh-doc` 技能；**直接跳过 `integrator` 与看屏勘测**，交由 `app-builder` 基于现有连接器/模板通过 `ent_hub new_version` 或本机插件增量升级，并由 `qa-reviewer` 核对向后兼容与回归安全（纯应用升级无需 `ent_connect replay`）。",
		"2. **判断是否是无外部系统的从零新建（独立微应用 / 个人工具 / 本机插件）**：",
		"   - 用户想做全新表单、清单、工作流微应用，或定制侧栏面板、本机插件、专属预设时：加载 `ent-app-design` 或 `dsh-doc` 技能，直接交由 `app-builder` 配合 `tool-cordis` / `ent_hub` 实现，无需看屏与建连。",
		"3. **判断是否需要对接浏览器 / 桌面 / 接口 / 老系统**：",
		"   - 仅当需求明确涉及读取或打通外部/第三方系统数据时，才启用勘测与建连流程：先派 `scout`（严格只读看屏 / DevTools / `legacy_probe_sanitize_har`），需要且具备权限时再派 `integrator`（`ent_connect replay` -> `create`），之后交给 `app-builder` 装配预览与 `qa-reviewer` 审核。",
		`4. **能力状态**：${route3Status}`,
		"",
		"## 二、使用 DSH 原生团队与子智能体协作（按需分工）",
		"- **共享任务板**：已为本根会话开启 DSH 原生团队模式。只为当前真实需要的环节通过 `team_task_create` 建卡，并用 `team_task_list` / `team_task_update` 跟进状态。",
		"- **派发专职子会话（`subagent`）**：按上面识别出的路径按需派发对应短名子智能体（系统自动注入角色规范与代码级只读护栏）：",
		"  - `name: \"scout\"`（现场勘测工程师 · 代码级只读锁定）：只读查看现有微应用/插件现状，或对浏览器/桌面系统做只读看屏与 `.har` 脱敏。",
		"  - `name: \"integrator\"`（连接与安全工程师）：**仅当需要接入或修改外部系统连接时派发**，组装 `spec`、调用 `ent_connect` `replay` 与 `create`。",
		"  - `name: \"app-builder\"`（微应用与插件工程师）：升级已有微应用（优先 `ent_hub detail` -> `validate` -> `new_version`）、从零生成新工作台，或用 `dsh-doc` + `tool-cordis` / `tool-plugin-manager` 改造本机插件。",
		"  - `name: \"qa-reviewer\"`（交付与治理审核员 · 代码级只读锁定）：核对向后兼容、写开关保护、零明文凭据并输出核对单。",
		"- 需要让已有子专家补充修改时，先用 `list_agents` 确认再用 `send_message` 续聊，不要重复拉起同类子会话。",
		"- 若当前运行环境未挂载 `subagent` 工具，则按上述分工在当前会话内有序推进。",
		"",
		"## 三、安全红线",
		`- 企业 MCP 工具统一带前缀 \`${prefix}\`（如 \`${prefix}ent_connect\`、\`${prefix}ent_hub\`、\`${prefix}ent_connections\`）。`,
		"- **只读观测**：看屏、DevTools 或排查线上应用时，严禁点击「提交 / 删除 / 审批 / 付款 / 确认」等写操作按钮；拿到 `.har` 先调用 `legacy_probe_sanitize_har` 脱敏。",
		"- **零明文凭据**：严禁把密码、Cookie、Bearer Token、真实数据库 DSN 写进 `spec.url`、`spec.openapi`、插件代码或对话总结。",
		"- **先验后建**：企业建连前过 `ent_connect action:\"replay\"`；微应用创建/升级前过 `ent_hub action:\"validate\"`；遇到真实写操作、插件启用或提交上架，先给出摘要让用户确认。"
	].join("\n");
}
function buildSpecialistSystemPrompt(role, project, serverName) {
	const prefix = `mcp__${serverName}__`;
	const header = `你当前作为「创造模式」项目「${project.title}」的专职子智能体，受系统只读/写入边界保护。`;
	switch (role) {
		case "scout": return [
			header,
			"## 角色：现场勘测工程师（System & App Scout · 严格只读）",
			"- 你处于**代码级只读限制**：禁止创建/修改连接器、禁止创建微应用草稿、禁止点击客户端提交/删除/审批按钮。",
			"- 工作内容：若任务是升级现有应用或插件，只读排查其 `ent_hub detail` / `cordis_inspect_*` 现状与可用工具签名；若任务涉及对接外部系统，再用 DevTools / Computer Use 只读看屏或 `legacy_probe_sanitize_har` 脱敏 `.har`。",
			"- 完成后输出精炼交接清单（现状结构 / 推荐增量方案或接入方案 / 关键字段与接口签名），汇报给技术负责人（`lead`）。"
		].join("\n");
		case "integrator": return [
			header,
			"## 角色：连接与安全工程师（Integration & Security）",
			`- 工作流程：仅当需求涉及新增或调整外部系统连接时，组装连接 \`spec\` 并先调用 \`${prefix}ent_connect\`（\`action: "replay"\`）实测连通性与样例字段；严禁把明文密码/Token/DSN 放进 \`spec.url\` 或 \`spec.openapi\`。`,
			"- `replay` 通过后尝试调用 `ent_connect`（`action: \"create\"`），核对读工具启用、写工具默认关闭，以及部门/个人隔离（`body_lock` / `row_scope_column`）；若因审批策略（`approvalPolicy: 'never'`）无法直接弹窗落盘，或当前账号无建连权限，切勿重试，把脱敏后的完整方案与 `spec` 交给 `lead` 处理或确认。",
			"- 完成后向技术负责人汇报连接 `slug`、实测样例返回与可用只读工具签名。"
		].join("\n");
		case "app-builder": return [
			header,
			"## 角色：微应用与插件工程师（App & Plugin Builder）",
			...project.linkedConnections?.length ? [`- 本项目已建连接器：${project.linkedConnections.join("、")}。`] : [],
			...project.linkedAppSlug ? [`- 本项目已关联目标应用：${project.linkedAppSlug}${project.linkedAppId ? ` (id=${project.linkedAppId})` : ""}（升级改造请先 \`ent_hub detail\` 读取现状，再优先 \`new_version\` 增量升级）。`] : [],
			`- 升级与新建微应用路径：先读取 \`ent-app-design\` 规范（升级时先调用 \`${prefix}ent_hub\` \`action: "detail"\` 保留现有有效卡片/连接/引导词），组装或增量更新 \`workbench\` 后先跑 \`${prefix}ent_hub\`（\`action: "validate"\`）校验，再执行 \`new_version\` 或 \`create\`；若写操作被审批边界自动拒绝，请把通过 \`validate\` 的 \`spec\` 交给 \`lead\` 代为弹窗确认。`,
			"- 本机定制与插件升级路径：先用 `cordis_inspect_list` 等工具只读检查已有插件并查阅 `dsh-doc`，再用 `tool-cordis` / `tool-plugin-manager` 安全创建或升级并验证效果。"
		].join("\n");
		case "qa-reviewer": return [
			header,
			"## 角色：交付与治理审核员（QA & Governance · 严格只读）",
			"- 你处于**代码级只读限制**：只做核查与汇报，不直接替用户修改连接、插件或点击提交上架。",
			"- 逐项核对：① 升级改造是否保持向后兼容（未误删原有核心指标/列/安全隔离）；② 涉及外部连接时是否通过 `ent_connect replay`（纯应用/插件升级无需该项）；③ 是否无明文凭据且写接口受确认卡保护；④ 微应用是否通过 `ent_hub validate`（或本机插件已通过校验）。输出清晰核对单给 `lead`。"
		].join("\n");
		default: return `${header}\n请专注完成技术负责人（lead）指派的当前子任务，完成后简明汇报结果与产物标识。`;
	}
}
function registerBuilderSessions(ctx, config, http, bridge) {
	const dir = () => path.join(dshHome(), "dsh-ent", "builder-sessions");
	const fileFor = (id) => path.join(dir(), `${id}.json`);
	const appCache = /* @__PURE__ */ new Map();
	const read = (id) => {
		if (typeof id !== "string" || !VALID_SESSION_ID.test(id)) return void 0;
		try {
			const value = JSON.parse(fs.readFileSync(fileFor(id), "utf8"));
			if (!value || !VALID_SESSION_ID.test(value.id) || typeof value.owner !== "string" || typeof value.base !== "string" || typeof value.title !== "string" || !Number.isInteger(value.user_id)) return;
			return {
				...value,
				mission: normalizeMission(value.mission)
			};
		} catch (error) {
			if (error.code === "ENOENT") return void 0;
			return;
		}
	};
	const persistUpdate = (id, mutate) => {
		const current = read(id);
		if (!current) return void 0;
		const next = mutate(current);
		atomicWriteJson(dir(), fileFor(id), next);
		return next;
	};
	const hasCordisPreset = async () => {
		const presets = ctx.get("agentPresets");
		if (!presets || typeof presets.list !== "function") return false;
		try {
			const roster = await presets.list();
			return Array.isArray(roster) && roster.some((p) => p?.id === "cordis" && !p?.broken);
		} catch {
			return false;
		}
	};
	const isCordisSession = (agent) => {
		if (!agent) return false;
		try {
			const presets = ctx.get("agentPresets");
			if (agent?.session && typeof presets?.presetForSession === "function") {
				if (presets.presetForSession(agent.session) === "cordis") return true;
			}
			return agent?.session?.header?.agentPreset === "cordis";
		} catch {
			return false;
		}
	};
	const virtualCordisProject = (sessionId) => ({
		id: sessionId,
		owner: "",
		user_id: 0,
		base: config.base,
		title: "创造模式会话",
		mission: "general",
		createdAt: "",
		updatedAt: ""
	});
	/**
	* Resolve whether a live Agent belongs to a Creative Mode project tree or an active `cordis` session tree.
	* Always guards `subagents.rootOf` / `namesOf` with try/catch so non-tree or disposed agents safely return null.
	*/
	const resolveContext = (agent) => {
		if (!agent?.id) return null;
		const direct = read(agent.id);
		if (direct) return {
			project: direct,
			role: "lead",
			recorded: true
		};
		const subagents = ctx.get("subagents");
		if (!subagents || typeof subagents.rootOf !== "function") return isCordisSession(agent) ? {
			project: virtualCordisProject(agent.id),
			role: "lead",
			recorded: false
		} : null;
		try {
			const root = subagents.rootOf(agent);
			if (root?.id) {
				const project = read(root.id);
				if (project) {
					const names = typeof subagents.namesOf === "function" ? subagents.namesOf(agent) : void 0;
					return {
						project,
						role: roleFromAgentName(names?.self ?? names?.name),
						recorded: true
					};
				}
			}
			const isChild = Boolean(root && root.id && root.id !== agent.id);
			const rootAgent = isChild ? root : agent;
			if (isCordisSession(rootAgent)) {
				const names = isChild && typeof subagents.namesOf === "function" ? subagents.namesOf(agent) : void 0;
				const memberName = names?.self ?? names?.name;
				return {
					project: virtualCordisProject(String(rootAgent?.id ?? agent.id)),
					role: isChild ? roleFromAgentName(memberName) : "lead",
					recorded: false
				};
			}
			return null;
		} catch {
			return isCordisSession(agent) ? {
				project: virtualCordisProject(agent.id),
				role: "lead",
				recorded: false
			} : null;
		}
	};
	let whoamiCache;
	let whoamiInFlight;
	const resolveCurrentUser = async (opts) => {
		const scope = await http.scope();
		if (!scope.token) {
			whoamiCache = void 0;
			throw new Error("请先登录企业账号");
		}
		if (whoamiCache && (whoamiCache.scopeKey !== scope.key || whoamiCache.base !== scope.base)) whoamiCache = void 0;
		if (opts?.useCache && whoamiCache && Date.now() - whoamiCache.fetchedAt < WHOAMI_CACHE_TTL_MS) return {
			scope,
			owner: whoamiCache.owner,
			me: whoamiCache.me
		};
		if (opts?.useCache && whoamiInFlight && whoamiInFlight.scopeKey === scope.key) return whoamiInFlight.promise;
		const flight = (async () => {
			try {
				const res = await http.fetch("/api/agent/whoami", void 0, 8e3, scope);
				if (res.status === 401 || res.status === 403) {
					whoamiCache = void 0;
					throw new Error(`HTTP ${res.status}`);
				}
				if (!res.ok) {
					if (res.status >= 500 && opts?.allowStaleOnNetworkError && whoamiCache && whoamiCache.scopeKey === scope.key && whoamiCache.base === scope.base) return {
						scope,
						owner: whoamiCache.owner,
						me: whoamiCache.me
					};
					throw new Error(`HTTP ${res.status}`);
				}
				const me = await res.json();
				if (!Number.isInteger(me?.user_id) || (me.user_id ?? 0) < 1) throw new Error("无法确认企业账号身份");
				if ((await http.scope()).key !== scope.key) throw new Error("企业账号已切换，请重试");
				const owner = accountKey(scope.base, me.user_id, scope.key);
				whoamiCache = {
					scopeKey: scope.key,
					base: scope.base,
					owner,
					me,
					fetchedAt: Date.now()
				};
				return {
					scope,
					owner,
					me
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (!(msg === "HTTP 401" || msg === "HTTP 403" || msg === "无法确认企业账号身份" || msg === "企业账号已切换，请重试" || /已切换/.test(msg)) && opts?.allowStaleOnNetworkError && whoamiCache && whoamiCache.scopeKey === scope.key && whoamiCache.base === scope.base) return {
					scope,
					owner: whoamiCache.owner,
					me: whoamiCache.me
				};
				throw err;
			}
		})();
		if (opts?.useCache) {
			whoamiInFlight = {
				scopeKey: scope.key,
				promise: flight
			};
			flight.finally(() => {
				if (whoamiInFlight?.promise === flight) whoamiInFlight = void 0;
			}).catch(() => void 0);
		}
		return flight;
	};
	const pendingWrites = /* @__PURE__ */ new Map();
	const flush = async (sessionId) => {
		if (sessionId) {
			await pendingWrites.get(sessionId);
			return;
		}
		if (pendingWrites.size > 0) await Promise.all([...pendingWrites.values()]);
	};
	const mutateRecord = (sessionId, mutate) => {
		if (!VALID_SESSION_ID.test(sessionId)) return;
		const existingSync = read(sessionId);
		if (existingSync && !pendingWrites.has(sessionId) && existingSync.base === config.base && (!whoamiCache || whoamiCache.base !== config.base || existingSync.owner === whoamiCache.owner)) {
			persistUpdate(sessionId, mutate);
			return;
		}
		const tracked = (pendingWrites.get(sessionId) ?? Promise.resolve()).then(async () => {
			const existing = read(sessionId);
			const currentUser = await resolveCurrentUser().catch(() => void 0);
			if (!currentUser) return;
			const { owner, me } = currentUser;
			if (existing) {
				if (existing.owner !== owner || existing.base !== config.base) return;
				atomicWriteJson(dir(), fileFor(sessionId), mutate(existing));
				return;
			}
			const now = (/* @__PURE__ */ new Date()).toISOString();
			const seed = {
				id: sessionId,
				owner,
				user_id: me.user_id,
				base: config.base,
				title: "创造模式会话",
				mission: "general",
				createdAt: now,
				updatedAt: now
			};
			atomicWriteJson(dir(), fileFor(sessionId), mutate(seed));
		}).catch(() => void 0).finally(() => {
			if (pendingWrites.get(sessionId) === tracked) pendingWrites.delete(sessionId);
		});
		pendingWrites.set(sessionId, tracked);
	};
	ctx.on("api-session/reserved", (id) => {
		if (read(id)) return true;
	});
	ctx.on("api-session/filter-visible", async (ids, hidden) => {
		const owned = ids.map((id) => ({
			id,
			saved: read(id)
		})).filter((row) => Boolean(row.saved));
		if (!owned.length) return;
		const current = await resolveCurrentUser({
			useCache: true,
			allowStaleOnNetworkError: true
		}).catch(() => void 0);
		for (const row of owned) if (!current || row.saved.owner !== current.owner || row.saved.base !== config.base) hidden.add(row.id);
	});
	const autoEnabledTeamSessions = /* @__PURE__ */ new Set();
	const autoEnableAttempted = /* @__PURE__ */ new Set();
	const presetSelectionSeq = /* @__PURE__ */ new Map();
	const cleanupSessionTracking = (id) => {
		if (!id) return;
		autoEnabledTeamSessions.delete(id);
		autoEnableAttempted.delete(id);
		presetSelectionSeq.delete(id);
	};
	ctx.on("session/disposed", (session) => cleanupSessionTracking(typeof session === "string" ? session : session?.id));
	ctx.on("agent/disposed", (payload) => cleanupSessionTracking(payload?.agent?.id ?? payload?.id));
	const enableTeamIfNeeded = async (agent, signal, opts) => {
		if (!agent?.id || agent?.session?.header?.origin === "subagent") return;
		if (!opts?.force && !read(agent.id) && !isCordisSession(agent)) return;
		if (opts?.once && autoEnableAttempted.has(agent.id)) return;
		autoEnableAttempted.add(agent.id);
		const agentTeams = ctx.get("agentTeams");
		if (!agentTeams || typeof agentTeams.setEnabled !== "function") return;
		try {
			if (typeof agentTeams.isEnabled === "function" && agentTeams.isEnabled(agent)) return;
			await agentTeams.setEnabled(agent, true, signal);
			autoEnabledTeamSessions.add(agent.id);
		} catch {}
	};
	ctx.on("agent/pre-step", async ({ agent }, next) => {
		const resolved = resolveContext(agent);
		if (resolved) {
			if (resolved.recorded && resolved.project.base !== config.base) throw new Error("请切回创建此创造模式会话的企业服务后再继续");
			const current = await resolveCurrentUser({
				useCache: true,
				allowStaleOnNetworkError: true
			}).catch((err) => {
				if (resolved.recorded) throw err;
			});
			if (resolved.recorded && current && resolved.project.owner !== current.owner) throw new Error("此创造模式会话属于另一个企业账号");
			if (current && !canUseCreative(current.me)) throw new Error("当前账号尚未开通「使用创造模式」权限（或授权已到期/随转岗收回），请先提交功能权限申请后再使用 AI 开发团队。");
		}
		if (resolved?.role === "lead") await enableTeamIfNeeded(agent, void 0, { once: true });
		return next();
	});
	ctx.on("agent/created", async ({ agent, signal }) => {
		await enableTeamIfNeeded(agent, signal);
	});
	ctx.on("agent-preset/selected", async (sessionId, presetId) => {
		if (typeof sessionId !== "string" || !sessionId) return;
		const seq = (presetSelectionSeq.get(sessionId) ?? 0) + 1;
		presetSelectionSeq.set(sessionId, seq);
		await Promise.resolve();
		if (presetSelectionSeq.get(sessionId) !== seq) return;
		autoEnableAttempted.delete(sessionId);
		const live = ctx.get("agents")?.get?.(sessionId);
		if (!live || live?.session?.header?.origin === "subagent") return;
		if (presetId === "cordis") {
			await enableTeamIfNeeded(live, void 0, { force: true });
			return;
		}
		const agentTeams = ctx.get("agentTeams");
		if (autoEnabledTeamSessions.has(sessionId) && !read(sessionId) && typeof agentTeams?.setEnabled === "function") try {
			await agentTeams.setEnabled(live, false);
			autoEnabledTeamSessions.delete(sessionId);
		} catch {}
	});
	const registerPromptSection = (promptSvc) => promptSvc.section({
		name: "dsh-ent:builder-studio",
		order: 1e4,
		interpolate: false,
		text: ({ agent }) => {
			const resolved = resolveContext(agent);
			if (!resolved) return "";
			return resolved.role === "lead" ? buildLeadSystemPrompt(resolved.project, config.serverName, {
				hasConnect: bridge.hasTool("ent_connect"),
				hasHub: bridge.hasTool("ent_hub")
			}) : buildSpecialistSystemPrompt(resolved.role, resolved.project, config.serverName);
		}
	});
	const prompt = ctx.get("systemPrompt");
	if (prompt && typeof prompt.section === "function") ctx.effect(() => registerPromptSection(prompt));
	else if (typeof ctx.inject === "function") ctx.inject(["systemPrompt"], (scoped) => {
		const deferred = scoped?.systemPrompt ?? scoped?.get?.("systemPrompt");
		if (deferred && typeof deferred.section === "function") scoped.effect(() => registerPromptSection(deferred));
	});
	ctx.on("tools/result", (exec, result) => {
		const resolved = resolveContext(exec?.agent);
		if (!resolved) return;
		const tool = stripMcpPrefix(String(exec?.name ?? ""), config.serverName);
		const args = exec?.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
		const action = String(args.action ?? "");
		const payload = parseToolResultPayload(result);
		const failed = Boolean(result?.isError || payload?.isError);
		const now = (/* @__PURE__ */ new Date()).toISOString();
		if (tool === "ent_connect" && action === "replay") {
			const target = String(args?.spec?.title ?? args?.spec?.slug ?? args?.slug ?? payload?.slug ?? args?.sample?.path ?? "连接测试");
			const replayOk = !failed && payload?.ok !== false;
			const reason = typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : typeof payload?.status === "number" && !replayOk ? `HTTP ${payload.status}` : typeof payload?.hint === "string" && payload.hint.trim() ? payload.hint.trim() : "";
			const summary = replayOk ? `${target} replay 实测通过` : `${target} replay 实测未通过${reason ? `：${reason}` : ""}`;
			mutateRecord(resolved.project.id, (cur) => ({
				...cur,
				updatedAt: now,
				gates: {
					...cur.gates,
					lastReplay: {
						at: now,
						ok: replayOk,
						summary
					}
				}
			}));
		} else if (tool === "ent_connect" && (action === "create" || action === "sync") && !failed) {
			const slug = String(payload?.asset?.slug ?? payload?.slug ?? payload?.connection?.slug ?? args?.slug ?? "").trim();
			if (slug) mutateRecord(resolved.project.id, (cur) => ({
				...cur,
				updatedAt: now,
				linkedConnections: [...new Set([...cur.linkedConnections ?? [], slug])]
			}));
			bridge.sync?.().catch(() => void 0);
		} else if (tool === "ent_hub" && action === "validate") {
			const target = String(args?.spec?.title ?? args?.slug ?? payload?.slug ?? "微应用");
			const warnings = Array.isArray(payload?.warnings) ? payload.warnings.map(String).filter(Boolean) : [];
			const probeError = (Array.isArray(payload?.probes) ? payload.probes : []).find((p) => p && typeof p.error === "string" && p.error.trim())?.error;
			const validateOk = !failed && payload?.valid !== false && payload?.ok !== false && warnings.length === 0 && !probeError;
			const detailMsg = typeof payload?.error === "string" && payload.error.trim() || warnings[0] || (typeof probeError === "string" ? probeError : "");
			const summary = validateOk ? `${target} 字段校验通过` : `${target} validate 未通过${detailMsg ? `：${detailMsg}` : ""}`;
			mutateRecord(resolved.project.id, (cur) => ({
				...cur,
				updatedAt: now,
				gates: {
					...cur.gates,
					lastValidate: {
						at: now,
						ok: validateOk,
						summary
					}
				}
			}));
		} else if (tool === "ent_hub" && (action === "create" || action === "new_version" || action === "import_app" || action === "discard_draft") && !failed && args?.kind !== "skill" && args?.kind !== "prompt") {
			const id = Number(payload?.id ?? payload?.asset?.id ?? args?.id);
			const slug = String(payload?.slug ?? payload?.asset?.slug ?? args?.slug ?? "").trim();
			const kind = String(payload?.asset?.kind ?? args?.kind ?? "");
			if (Number.isInteger(id) && id > 0) appCache.delete(id);
			if (kind === "connection") {
				if (slug) mutateRecord(resolved.project.id, (cur) => ({
					...cur,
					updatedAt: now,
					linkedConnections: [...new Set([...cur.linkedConnections ?? [], slug])]
				}));
				bridge.sync?.().catch(() => void 0);
			} else if (action !== "discard_draft" && (Number.isInteger(id) || slug)) mutateRecord(resolved.project.id, (cur) => ({
				...cur,
				updatedAt: now,
				...Number.isInteger(id) && id > 0 ? { linkedAppId: id } : {},
				...slug ? { linkedAppSlug: slug } : {}
			}));
		} else if (tool === "ent_hub" && action === "detail" && !failed) {
			const id = Number(payload?.id ?? payload?.asset?.id ?? args?.id);
			const slug = String(payload?.slug ?? payload?.asset?.slug ?? args?.slug ?? "").trim();
			const kind = String(payload?.kind ?? payload?.asset?.kind ?? "");
			const hasWorkbench = Boolean(payload?.latest_spec?.workbench ?? payload?.spec?.workbench);
			if ((kind === "app" || !kind && hasWorkbench) && Number.isInteger(id) && id > 0) mutateRecord(resolved.project.id, (cur) => cur.linkedAppId === id && (!slug || cur.linkedAppSlug === slug) ? cur : {
				...cur,
				updatedAt: now,
				linkedAppId: id,
				...slug ? { linkedAppSlug: slug } : {}
			});
		}
	});
	const fetchAuthoredAppDetail = async (id, owner) => {
		const detail = parseBridgeJson(await bridge.callTool("ent_hub", {
			action: "detail",
			id
		}));
		const spec = detail?.latest_spec ?? detail?.spec ?? {};
		const slug = String(detail?.slug ?? `app-${id}`);
		const title = String(detail?.title ?? slug);
		const version = Number(detail?.latest_version ?? detail?.live_version ?? 1);
		const status = String(detail?.latest_status ?? detail?.status ?? "draft");
		const catalogApp = {
			name: slug,
			title,
			description: String(detail?.description ?? ""),
			starters: Array.isArray(spec?.starters) ? spec.starters.map(String) : [],
			launch: "resume",
			version,
			asset_id: id,
			...spec?.workbench ? { workbench: spec.workbench } : {}
		};
		appCache.set(id, {
			owner,
			base: config.base,
			app: catalogApp
		});
		return {
			id,
			slug,
			title,
			...detail?.description ? { description: String(detail.description) } : {},
			status,
			version,
			...typeof detail?.live_version === "number" ? { live_version: detail.live_version } : {},
			detail_url: `${config.base}/assets/${id}`,
			...spec?.workbench ? { workbench: spec.workbench } : {}
		};
	};
	/**
	* Code-level read-only guardrail hook meant to run BEFORE `registerApproval`
	* so `scout` / `qa-reviewer` get immediate `{ kind: 'deny' }` without popping approval dialogs.
	*/
	const preExecuteGuard = async (exec, next) => {
		const rawName = String(exec?.name ?? "");
		if (DESKTOP_PROBE_TOOL.test(rawName)) {
			const current = await resolveCurrentUser({
				useCache: true,
				allowStaleOnNetworkError: true
			}).catch(() => void 0);
			if (current && !canUseCreative(current.me)) return {
				kind: "deny",
				reason: `当前账号尚未开通「使用创造模式（creative.use）」权限，已拦截勘测探针工具（${rawName}）。请先在工作台或会话顶栏提交功能权限申请。`
			};
		}
		const resolved = resolveContext(exec?.agent);
		if (!resolved || resolved.role !== "scout" && resolved.role !== "qa-reviewer") return next();
		const isEnterpriseTool = rawName.startsWith(`mcp__${config.serverName}__`);
		const serverTool = stripMcpPrefix(rawName, config.serverName);
		const args = exec?.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
		const action = String(args.action ?? "");
		const roleLabel = resolved.role === "scout" ? "现场勘测工程师（scout）" : "交付与治理审核员（qa-reviewer）";
		if (serverTool === "ent_connect" && MUTATING_CONNECT_ACTIONS.has(action)) return {
			kind: "deny",
			reason: `${roleLabel}处于只读护栏保护，禁止调用 ent_connect ${action}。请把方案交给技术负责人（lead）并由连接工程师（integrator）执行建连。`
		};
		if (serverTool === "ent_hub" && MUTATING_HUB_ACTIONS.has(action)) return {
			kind: "deny",
			reason: `${roleLabel}处于只读护栏保护，禁止调用 ent_hub ${action}。请汇报审核结论给技术负责人（lead）或转交微应用工程师（app-builder）。`
		};
		if (bridge.approval?.(rawName, args)) return {
			kind: "deny",
			reason: `${roleLabel}处于只读护栏保护，禁止调用写操作（${serverTool}${action ? ` ${action}` : ""}）。请先输出方案或核对结论并交给技术负责人（lead）发起确认。`
		};
		if (serverTool === "app__write" || isEnterpriseTool && bridge.hasTool(serverTool) && !bridge.isReadOnlyTool(serverTool)) return {
			kind: "deny",
			reason: `${roleLabel}禁止调用非只读企业工具（${serverTool}）。`
		};
		if ((resolved.role === "scout" || resolved.role === "qa-reviewer") && MUTATING_DESKTOP_TOOL.test(rawName)) return {
			kind: "deny",
			reason: `${roleLabel}仅允许只读看屏与探测，禁止执行可能修改外部系统的桌面交互（${rawName}）。`
		};
		return next();
	};
	return {
		preExecuteGuard,
		flush,
		invalidateWhoamiCache() {
			whoamiCache = void 0;
			whoamiInFlight = void 0;
		},
		ownerOf(id) {
			return read(id)?.owner ?? "";
		},
		label(id) {
			const record = read(id);
			if (!record) return null;
			return {
				sessionId: record.id,
				title: record.title,
				mission: record.mission,
				owner: record.owner,
				updatedAt: record.updatedAt,
				hasArtifacts: hasRecordArtifacts(record),
				...record.linkedAppId ? { linkedAppId: record.linkedAppId } : {},
				...record.linkedAppSlug ? { linkedAppSlug: record.linkedAppSlug } : {}
			};
		},
		async capabilities() {
			const tools = ctx.get("tools") ?? ctx.tools;
			const names = (typeof tools?.definitions === "function" ? tools.definitions() : []).map((d) => String(d?.name ?? "")).filter(Boolean);
			let bundles = [];
			const manager = ctx.get("pluginManager");
			if (typeof manager?.listBundles === "function") try {
				bundles = await manager.listBundles();
			} catch {
				bundles = [];
			}
			const hasBundle = (pattern) => bundles.some((b) => (b.installed || b.enabled) && pattern.test(String(b.name ?? "")));
			const computerUseProvider = ctx.get("computerUse")?.providerName;
			const cuaBundle = hasBundle(/cua-bundle|computer-use/i);
			const cuaReady = Boolean(computerUseProvider) || cuaBundle || names.some((n) => /^(cua|computer_use|screenshot|desktop_)/i.test(n) || /^mcp__(cua|computer[-_]?use)__/i.test(n));
			const browserUseProvider = ctx.get("browserUse")?.providerName;
			const browserBundle = hasBundle(/browser-use|chrome-devtools|playwright/i);
			const browserReady = Boolean(browserUseProvider) || browserBundle || names.some((n) => /^(browser|chrome|devtools|playwright|list_browser_targets|inspect_web_page)/i.test(n) || /^mcp__(chrome[-_]?devtools|playwright|browser[-_]?use)__/i.test(n));
			const probeInstalled = names.some((n) => /legacy_probe/i.test(n)) || hasBundle(/legacy-probe/i);
			const subagentsReady = Boolean(ctx.get("subagents"));
			const agentTeamsReady = Boolean(ctx.get("agentTeams"));
			const cordisReady = await hasCordisPreset() || names.some((n) => /^cordis_/i.test(n));
			const connectReady = bridge.hasTool("ent_connect");
			const hubReady = bridge.hasTool("ent_hub");
			const creativeAllowed = canUseCreative(((await http.scope().catch(() => ({
				token: "",
				base: config.base,
				key: ""
			}))).token ? await resolveCurrentUser({
				useCache: true,
				allowStaleOnNetworkError: true
			}).catch(() => void 0) : void 0)?.me);
			const teamReady = Boolean((subagentsReady || agentTeamsReady || cordisReady || connectReady && hubReady) && creativeAllowed);
			const teamDetail = !creativeAllowed ? "当前账号未开通「使用创造模式」权限，申请开通后即可召唤 AI 开发团队" : connectReady && hubReady ? `团队就绪（${subagentsReady ? "Subagent" : "单会话"}${agentTeamsReady ? " · 任务板" : ""} · 本机创造 + 企业连接/微应用）` : hubReady ? `团队就绪（${subagentsReady ? "Subagent" : "单会话"}${agentTeamsReady ? " · 任务板" : ""} · 本机创造与能力中心；企业建连需额外权限）` : `团队就绪（${subagentsReady ? "Subagent" : "单会话"}${agentTeamsReady ? " · 任务板" : ""} · 本机插件与个人工具创造）`;
			const items = [
				{
					id: "cua",
					label: "本机看屏 · Computer Use",
					ready: cuaReady,
					optional: true,
					detail: cuaReady ? computerUseProvider ? `已就绪（${computerUseProvider}）` : "已启用桌面看屏能力" : "当前终端未开启，仍可通过 DevTools / HAR / 本机定制推进",
					hint: cuaReady ? void 0 : "如需 AI 直接看当前软件屏幕，请在桌面端「能力中心」启用 Computer Use"
				},
				{
					id: "browser",
					label: "浏览器探测 · DevTools",
					ready: browserReady,
					optional: true,
					detail: browserReady ? browserUseProvider ? `已就绪（${browserUseProvider}）` : "已挂载浏览器调试驱动" : "当前终端未挂载浏览器驱动，可直接拖入 .har 抓包文件",
					hint: browserReady ? void 0 : "也可让浏览器 F12 导出脱敏 .har 给勘测专家分析"
				},
				{
					id: "legacy_probe",
					label: "系统勘测 · legacy-probe",
					ready: probeInstalled,
					optional: true,
					detail: probeInstalled ? "已安装（HAR 脱敏与反推就绪）" : "未安装或待按需自动拉起",
					hint: probeInstalled ? void 0 : "可在「能力中心 / 插件」安装 @dsh-neigong/legacy-probe 启用一键脱敏与脚手架"
				},
				{
					id: "team_gateway",
					label: "AI 开发团队 · 协作与创造",
					ready: teamReady,
					detail: teamReady ? teamDetail : "当前运行环境尚未挂载多智能体或创造能力",
					hint: teamReady ? void 0 : "请检查 Host 终端多智能体与插件运行环境"
				}
			];
			return {
				readyCount: items.filter((x) => x.ready).length,
				totalCount: items.length,
				subagentsReady,
				agentTeamsReady,
				cordisReady,
				enterpriseConnectReady: connectReady,
				enterpriseHubReady: hubReady,
				creativeAllowed,
				items
			};
		},
		async list() {
			const { owner } = await resolveCurrentUser();
			const root = dir();
			if (!fs.existsSync(root)) return [];
			const records = [];
			for (const entry of fs.readdirSync(root)) {
				if (!entry.endsWith(".json")) continue;
				const record = read(entry.slice(0, -5));
				if (record && record.owner === owner && record.base === config.base) records.push(record);
			}
			records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
			const agents = ctx.get("agents");
			const subagentsSvc = ctx.get("subagents");
			const agentTeamsSvc = ctx.get("agentTeams");
			const sessionQuery = ctx.get("sessionQuery");
			return Promise.all(records.map(async (record) => {
				const liveRoot = typeof agents?.get === "function" ? agents.get(record.id) : void 0;
				const rootRunning = liveRoot?.status === "running";
				let subagents = [];
				if (typeof subagentsSvc?.listDescendants === "function") try {
					subagents = (await subagentsSvc.listDescendants(record.id)).filter((e) => e && e.kind !== "diagnostic" && typeof e.id === "string").map((e) => ({
						id: e.id,
						name: String(e.path ?? e.name ?? e.id),
						...typeof e.label === "string" && e.label ? { label: e.label } : {},
						activity: e.activity === "running" || e.activity === "external" ? e.activity : "inactive"
					}));
				} catch {
					subagents = [];
				}
				let rawTasks = [];
				if (liveRoot && typeof agentTeamsSvc?.listTasks === "function") try {
					rawTasks = agentTeamsSvc.listTasks(liveRoot);
				} catch {
					rawTasks = [];
				}
				else if (typeof sessionQuery?.observeSession === "function") {
					let obs;
					try {
						obs = await sessionQuery.observeSession(record.id);
						const tasks = obs?.projections?.values?.agentTeam?.tasks;
						if (Array.isArray(tasks)) rawTasks = tasks;
					} catch {
						rawTasks = [];
					} finally {
						try {
							if (typeof obs?.[Symbol.dispose] === "function") obs[Symbol.dispose]();
							else if (typeof obs?.dispose === "function") obs.dispose();
						} catch {}
					}
				}
				const nonDeleted = rawTasks.filter((t) => t?.status !== "deleted");
				const tasks = {
					total: nonDeleted.length,
					done: nonDeleted.filter((t) => t?.status === "completed").length,
					inProgress: nonDeleted.filter((t) => t?.status === "in_progress").length,
					pending: nonDeleted.filter((t) => t?.status === "pending").length
				};
				const running = rootRunning || subagents.some((s) => s.activity === "running");
				return {
					...record,
					running,
					subagents,
					tasks
				};
			}));
		},
		async create(request) {
			const { owner, me } = await resolveCurrentUser();
			if (!canUseCreative(me)) throw new Error("当前账号尚未开通「使用创造模式（creative.use）」权限，请先在工作台或会话提示卡片中提交功能权限申请。");
			const sessions = ctx.get("sessionController");
			if (!sessions || typeof sessions.create !== "function") throw new Error("当前 Agent 终端版本不支持创建独立项目会话");
			if (!request?.workspaceId) throw new Error("缺少工作区标识，无法创建项目会话");
			const mission = normalizeMission(request.mission);
			const rawTitle = typeof request.title === "string" ? request.title.trim() : "";
			const linkedAppId = typeof request.linkedAppId === "number" && Number.isInteger(request.linkedAppId) && request.linkedAppId > 0 ? request.linkedAppId : void 0;
			const linkedAppSlug = typeof request.linkedAppSlug === "string" && request.linkedAppSlug.trim() ? request.linkedAppSlug.trim() : void 0;
			const title = (rawTitle || defaultTitleFor(mission)).slice(0, 60);
			const now = (/* @__PURE__ */ new Date()).toISOString();
			const id = `session-${randomUUID()}`;
			const record = {
				id,
				owner,
				user_id: me.user_id,
				base: config.base,
				title,
				mission,
				createdAt: now,
				updatedAt: now,
				...linkedAppId ? { linkedAppId } : {},
				...linkedAppSlug ? { linkedAppSlug } : {}
			};
			const root = dir();
			const file = fileFor(id);
			const useCordis = await hasCordisPreset();
			atomicWriteJson(root, file, record);
			try {
				if ((await sessions.create({
					sessionId: id,
					workspaceId: request.workspaceId,
					...useCordis ? { agentPreset: "cordis" } : {}
				}))?.sessionId !== id) throw new Error("宿主未能创建独立项目会话");
				return record;
			} catch (error) {
				fs.rmSync(file, { force: true });
				throw error;
			}
		},
		async update(request) {
			const { owner, me } = await resolveCurrentUser();
			await flush(request?.sessionId);
			const existing = read(request?.sessionId);
			if (!existing) {
				const hasValidAppLink = typeof request?.linkedAppId === "number" && Number.isInteger(request.linkedAppId) && request.linkedAppId > 0 || typeof request?.linkedAppSlug === "string" && request.linkedAppSlug.trim().length > 0;
				if (!VALID_SESSION_ID.test(String(request?.sessionId ?? "")) || !hasValidAppLink) throw new Error("找不到对应的创造模式会话");
				const now = (/* @__PURE__ */ new Date()).toISOString();
				const created = {
					id: request.sessionId,
					owner,
					user_id: me.user_id,
					base: config.base,
					title: typeof request.title === "string" && request.title.trim() ? request.title.trim().slice(0, 60) : "创造模式会话",
					mission: "general",
					createdAt: now,
					updatedAt: now,
					...typeof request.linkedAppId === "number" && Number.isInteger(request.linkedAppId) ? { linkedAppId: request.linkedAppId } : {},
					...typeof request.linkedAppSlug === "string" && request.linkedAppSlug.trim() ? { linkedAppSlug: request.linkedAppSlug.trim() } : {}
				};
				atomicWriteJson(dir(), fileFor(created.id), created);
				return created;
			}
			if (existing.owner !== owner || existing.base !== config.base) throw new Error("找不到对应的创造模式会话");
			const next = {
				...existing,
				...typeof request.title === "string" && request.title.trim() ? { title: request.title.trim().slice(0, 60) } : {},
				...typeof request.linkedAppId === "number" && Number.isInteger(request.linkedAppId) ? { linkedAppId: request.linkedAppId } : {},
				...typeof request.linkedAppSlug === "string" && request.linkedAppSlug.trim() ? { linkedAppSlug: request.linkedAppSlug.trim() } : {},
				updatedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			atomicWriteJson(dir(), fileFor(existing.id), next);
			return next;
		},
		async remove(request) {
			const { owner } = await resolveCurrentUser();
			const existing = read(request?.sessionId);
			if (!existing || existing.owner !== owner || existing.base !== config.base) throw new Error("找不到对应的创造模式会话");
			fs.rmSync(fileFor(existing.id), { force: true });
			return { ok: true };
		},
		async deliverables(request) {
			const { owner, me } = await resolveCurrentUser();
			await flush(request?.sessionId);
			const project = request?.sessionId ? read(request.sessionId) : void 0;
			if (project && (project.owner !== owner || project.base !== config.base)) throw new Error("此创造模式会话属于另一个企业账号");
			const canConnect = Boolean(me.can_connect && bridge.hasTool("ent_connect"));
			const canPublishApps = Boolean(me.can_publish_apps && bridge.hasTool("ent_hub"));
			const [hubRaw, connections] = await Promise.all([bridge.hasTool("ent_hub") ? bridge.callTool("ent_hub", {
				action: "search",
				kind: "app",
				only: "mine",
				limit: 20
			}).then(parseBridgeJson).catch(() => ({ assets: [] })) : Promise.resolve({ assets: [] }), readConnections(http, config).catch(() => [])]);
			const apps = Array.isArray(hubRaw?.assets) ? hubRaw.assets.filter((a) => Number.isInteger(a?.id)).map((a) => ({
				id: Number(a.id),
				slug: String(a.slug ?? ""),
				title: String(a.title ?? a.slug ?? ""),
				...a.description ? { description: String(a.description) } : {},
				...a.status ? { status: String(a.status) } : {},
				...typeof a.live_version === "number" ? { live_version: a.live_version } : {}
			})) : [];
			let targetId = typeof request?.appId === "number" && Number.isInteger(request.appId) ? request.appId : void 0;
			if (targetId === void 0 && project?.linkedAppId) targetId = apps.find((a) => a.id === project.linkedAppId)?.id ?? project.linkedAppId;
			if (targetId === void 0 && project?.linkedAppSlug) targetId = apps.find((a) => a.slug === project.linkedAppSlug)?.id;
			if (targetId === void 0 && !request?.sessionId && !project && apps.length > 0) targetId = apps[0].id;
			let selectedApp;
			if (targetId !== void 0 && bridge.hasTool("ent_hub")) {
				selectedApp = await fetchAuthoredAppDetail(targetId, owner).catch(() => void 0);
				if (selectedApp && !apps.some((a) => a.id === selectedApp.id)) apps.unshift({
					id: selectedApp.id,
					slug: selectedApp.slug,
					title: selectedApp.title,
					...selectedApp.description ? { description: selectedApp.description } : {},
					...selectedApp.status ? { status: selectedApp.status } : {},
					...typeof selectedApp.live_version === "number" ? { live_version: selectedApp.live_version } : {}
				});
			}
			const linkedSet = new Set(project?.linkedConnections ?? []);
			const sortedConnections = [...connections].sort((a, b) => Number(linkedSet.has(b.slug)) - Number(linkedSet.has(a.slug)));
			return {
				base: config.base,
				...project ? { mission: project.mission } : {},
				canConnect,
				canPublishApps,
				apps,
				...selectedApp ? { selectedApp } : {},
				connections: sortedConnections.map((c) => ({
					...c.id ? { id: c.id } : {},
					slug: c.slug,
					title: c.title,
					description: c.description,
					state: c.state,
					...c.detail_url ? { detail_url: c.detail_url } : {}
				})),
				linkedConnections: project?.linkedConnections ?? [],
				...project?.gates ? { gates: project.gates } : {}
			};
		},
		async widgetData(request) {
			const { owner } = await resolveCurrentUser();
			if (!Number.isInteger(request?.assetId) || request.assetId < 1) return { error: "无效的应用编号" };
			let cached = appCache.get(request.assetId);
			if (!cached || cached.owner !== owner || cached.base !== config.base) try {
				await fetchAuthoredAppDetail(request.assetId, owner);
				cached = appCache.get(request.assetId);
			} catch (error) {
				return { error: error instanceof Error ? error.message : "无法读取应用工作台配置" };
			}
			if (!cached) return { error: "目录里没有这个应用草稿" };
			const targetPane = cached.app.workbench?.panes?.find((p) => p.id === String(request.pane ?? ""));
			const targetWidget = targetPane?.type === "panel" ? targetPane.widgets?.[request.widget] : void 0;
			if (targetWidget?.source?.connection && targetWidget?.source?.tool) {
				const expectedTool = `${targetWidget.source.connection}__${targetWidget.source.tool}`;
				if (!bridge.hasTool(expectedTool) && typeof bridge.sync === "function") await bridge.sync().catch(() => void 0);
			}
			return readWidgetData([cached.app], {
				hasTool: (name) => bridge.hasTool(name),
				isReadOnlyTool: (name) => bridge.isReadOnlyTool(name),
				callTool: (name, args) => bridge.callTool(name, args),
				waitReady: () => bridge.waitInitialSync(5e3)
			}, {
				app: cached.app.name,
				pane: String(request.pane ?? ""),
				widget: request.widget
			});
		},
		async submitApp(request) {
			const { me } = await resolveCurrentUser();
			if (!bridge.hasTool("ent_hub") || !me.can_publish_apps) return {
				ok: false,
				error: "当前账号暂无企业应用上架发布权限；个人工具与本机插件可直接使用，如需共享给部门请联系管理员开通权限。"
			};
			if (!Number.isInteger(request?.id) || !Number.isInteger(request?.version)) return {
				ok: false,
				error: "缺少应用版本信息"
			};
			try {
				parseBridgeJson(await bridge.callTool("ent_hub", {
					action: "submit",
					id: request.id,
					version: request.version
				}));
				appCache.delete(request.id);
				return { ok: true };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : "提交审核失败"
				};
			}
		}
	};
}
//#endregion
//#region lib/types/features-host.js
async function parseError(response) {
	const text = await response.text().catch(() => "");
	if (text) try {
		const parsed = JSON.parse(text);
		if (typeof parsed?.error === "string" && parsed.error.trim()) return parsed.error.trim();
	} catch {}
	return `HTTP ${response.status}`;
}
async function fetchJson(http, path, init) {
	const scope = await http.scope();
	if (!scope.token) throw new Error("请先登录企业账号");
	const headers = {};
	if (init?.body !== void 0) headers["content-type"] = "application/json";
	const res = await http.fetch(path, {
		...init,
		headers: {
			...headers,
			...init?.headers
		}
	}, 12e3, scope);
	if (!res.ok) throw new Error(await parseError(res));
	if (res.status === 204) return { ok: true };
	return await res.json();
}
function listMyFeatureRequests(http) {
	return fetchJson(http, "/api/me/feature-requests");
}
function createMyFeatureRequest(http, req) {
	return fetchJson(http, "/api/me/feature-requests", {
		method: "POST",
		body: JSON.stringify(req)
	});
}
function cancelMyFeatureRequest(http, id) {
	if (!Number.isInteger(id) || id <= 0) return Promise.reject(/* @__PURE__ */ new Error("申请编号无效"));
	return fetchJson(http, `/api/me/feature-requests/${id}`, { method: "DELETE" });
}
function readScopedMyScopes(http) {
	return fetchJson(http, "/api/scoped/my-scopes");
}
function readScopedMembers(http, params) {
	const qs = new URLSearchParams({
		scope_type: String(params?.scope_type ?? ""),
		scope_id: String(params?.scope_id ?? "")
	});
	if (params?.include_descendants) qs.set("include_descendants", "true");
	return fetchJson(http, `/api/scoped/members?${qs.toString()}`);
}
function createScopedGrant(http, req) {
	return fetchJson(http, "/api/scoped/grants", {
		method: "POST",
		body: JSON.stringify(req)
	});
}
function revokeScopedGrant(http, id) {
	if (!Number.isInteger(id) || id <= 0) return Promise.reject(/* @__PURE__ */ new Error("授权编号无效"));
	return fetchJson(http, `/api/scoped/grants/${id}`, { method: "DELETE" });
}
function readScopedRequests(http, params) {
	const qs = new URLSearchParams();
	if (params?.status) qs.set("status", params.status);
	if (params?.scope_type) qs.set("scope_type", params.scope_type);
	if (params?.scope_id && params.scope_id > 0) qs.set("scope_id", String(params.scope_id));
	return fetchJson(http, `/api/scoped/requests${qs.toString() ? `?${qs.toString()}` : ""}`);
}
function decideScopedRequest(http, id, body) {
	if (!Number.isInteger(id) || id <= 0) return Promise.reject(/* @__PURE__ */ new Error("申请编号无效"));
	return fetchJson(http, `/api/scoped/requests/${id}`, {
		method: "POST",
		body: JSON.stringify(body)
	});
}
function readMyNotifications(http) {
	return fetchJson(http, "/api/me/notifications?unread_only=1&limit=20");
}
function markMyNotificationsRead(http, body) {
	return fetchJson(http, "/api/me/notifications/read", {
		method: "POST",
		body: JSON.stringify(body ?? {})
	});
}
//#endregion
//#region lib/types/index.js
const name = "dsh-enterprise-connect";
const inject = ["skills", "tools"];
function apply(ctx, input) {
	const config = normalizeConfig(input);
	const tokens = new TokenManager(ctx, config);
	const http = new HttpClient(tokens);
	const desktopUpdate = new DesktopUpdateManager(config, http);
	const bridge = new McpBridge(ctx, config, http);
	const writes = new WriteLog();
	bridge.onWrite = (sessionId, record) => writes.record(sessionId, record);
	let refreshSkills;
	const server = new ServerSettingsService(config, tokens, async () => {
		desktopUpdate.clear();
		const current = await tokens.resolve();
		if (current?.value) await tokens.syncNpmrc(current.value).catch(() => false);
		await bridge.restart();
		await refreshSkills?.().catch(() => void 0);
	});
	ctx.provide("enterpriseModelGateway", modelGateway(http, config.version));
	bridge.registerLocal("ent_plugins.upload", (args) => uploadPackage(http, args));
	let builderGuard;
	ctx.on("tools/pre-execute", (exec, next) => builderGuard ? builderGuard(exec, next) : next());
	registerApproval(ctx, bridge);
	ctx.effect(async () => {
		await tokens.importPending().catch(() => void 0);
		await tokens.keepReadsFresh();
		const current = await tokens.resolve();
		if (current?.value) await tokens.syncNpmrc(current.value).catch(() => false);
		const keepFresh = setInterval(() => {
			tokens.keepReadsFresh();
			tokens.ensureFresh().catch(() => void 0);
		}, 6e4);
		keepFresh.unref?.();
		let skills;
		let invalidateBuilderCache;
		const commands = registerCommands(ctx, config, tokens, async () => {
			invalidateBuilderCache?.();
			bridge.wake();
			await Promise.all([bridge.sync().catch(() => void 0), skills?.refreshNow()]);
		}, {
			http,
			onLogout: async () => {
				desktopUpdate.clear();
				invalidateBuilderCache?.();
				await bridge.restart().catch(() => void 0);
				await skills?.refreshNow().catch(() => void 0);
			}
		});
		const appBindings = new AppBindings();
		const stores = (owner) => {
			const dir = path.join(dshHome(), "dsh-ent", "accounts", owner);
			return {
				boards: new BoardStore(path.join(dir, "boards")),
				checklists: new ChecklistStore(path.join(dir, "checklists"))
			};
		};
		registerDoctor(ctx, config, tokens, http, bridge, appBindings, () => skills?.pluginWarnings() ?? [], desktopUpdate);
		const skillsReady = registerSkills(ctx, config, http, desktopUpdate).then((loaded) => {
			refreshSkills = loaded.refreshNow;
			return skills = loaded;
		});
		const directory = async () => (await skillsReady).directory();
		const sessions = registerAppSessions(ctx, directory, http);
		const meetings = new MeetingCLI(path.join(dshHome(), "dsh-ent", "personal-meetings"));
		ctx.effect(() => () => meetings.dispose());
		const experts = registerExpertSessions(ctx, config, http, meetings);
		const builder = registerBuilderSessions(ctx, config, http, bridge);
		builderGuard = builder.preExecuteGuard;
		invalidateBuilderCache = builder.invalidateWhoamiCache;
		bridge.onPush = () => {
			invalidateBuilderCache?.();
			skills?.refreshNow(true).catch(() => void 0);
		};
		const documentConnection = registerDocumentConnectors(ctx, http, meetings, experts.binding, sessions.binding, async () => (await skillsReady).documentSources(), (sessionId, record) => writes.record(sessionId, record));
		const bindings = async () => sessions.bindings((await directory()).owner);
		const checkedIdentity = async (read) => {
			const scope = await http.scope();
			if (!scope.token) throw new Error("HTTP 401");
			const result = await read();
			if ((await http.scope()).key !== scope.key) throw new Error("企业账号已切换");
			return {
				...result,
				me: {
					...result.me,
					owner: accountKey(scope.base, result.me.user_id, scope.key)
				}
			};
		};
		const sessionMatches = (owner, name, id) => {
			const pinned = experts.label(id);
			return pinned ? pinned.owner === owner && pinned.name === name : sessions.matches(owner, name, id);
		};
		registerBrand(ctx, {
			employeeWorkbench: () => checkedIdentity(() => readEmployeeWorkbench(http, bridge)),
			appDirectory: async () => {
				const current = await directory();
				return {
					...current,
					bindings: sessions.bindings(current.owner).list()
				};
			},
			appSessionOwner: (id) => experts.label(id)?.owner ?? (builder.ownerOf(id) || sessions.ownerOf(id)),
			openAppSession: (request) => sessions.open(request),
			appSessionMatches: async ({ name, sessionId }) => sessionMatches((await directory()).owner, name, sessionId),
			builderCapabilities: () => builder.capabilities(),
			builderProjects: () => builder.list(),
			createBuilderProject: (request) => builder.create(request),
			updateBuilderProject: (request) => builder.update(request),
			deleteBuilderProject: (request) => builder.remove(request),
			builderLabel: async ({ sessionId }) => {
				await builder.flush(sessionId);
				return builder.label(sessionId);
			},
			builderDeliverables: (request) => builder.deliverables(request),
			builderWidgetData: (request) => builder.widgetData(request),
			submitBuilderApp: (request) => builder.submitApp(request),
			myFeatureRequests: () => listMyFeatureRequests(http),
			createMyFeatureRequest: (request) => createMyFeatureRequest(http, request),
			cancelMyFeatureRequest: (request) => cancelMyFeatureRequest(http, request.id),
			scopedMyScopes: () => readScopedMyScopes(http),
			scopedMembers: (request) => readScopedMembers(http, request),
			scopedCreateGrant: async (request) => {
				const res = await createScopedGrant(http, request);
				builder.invalidateWhoamiCache();
				return res;
			},
			scopedRevokeGrant: async (request) => {
				const res = await revokeScopedGrant(http, request.id);
				builder.invalidateWhoamiCache();
				return res;
			},
			scopedRequests: (request) => readScopedRequests(http, request),
			scopedDecideRequest: async (request) => {
				const res = await decideScopedRequest(http, request.id, {
					action: request.action,
					...request.note !== void 0 ? { note: request.note } : {},
					...request.days !== void 0 ? { days: request.days } : {}
				});
				builder.invalidateWhoamiCache();
				return res;
			},
			myNotifications: () => readMyNotifications(http),
			markNotificationsRead: (request) => markMyNotificationsRead(http, request),
			pushPulse: async () => ({ seq: bridge.pushSeq }),
			readCapabilities: () => readCapabilityCatalog(http, config),
			meetingConnection: (request) => experts.meetingConnection(request),
			documentConnection: (request) => documentConnection(request),
			readConnections: () => readConnections(http, config),
			requestAccess: async (request) => {
				await requestAccess(http, request);
				return true;
			},
			startExpert: async ({ name, workspaceId }) => {
				const id = await experts.start(name, workspaceId);
				const owner = (await directory()).owner;
				if (!sessionMatches(owner, name, id)) throw new Error("企业账号已切换，请重新打开应用");
				sessions.bindings(owner).bind(name, id);
				return id;
			},
			expertLabel: async ({ sessionId }) => experts.label(sessionId) ?? sessions.label(sessionId),
			setSkillSubscription: async (name, enabled) => {
				const result = await setAppSubscription(http, name, enabled, "skills");
				if (result.ok) await skills?.refreshNow(true);
				return result;
			},
			readApps: async () => (await skillsReady).readApps(),
			readAvailableApps: async () => (await skillsReady).readAvailableApps(),
			setAppSubscription: async (name, enabled) => {
				const result = await setAppSubscription(http, name, enabled);
				if (result.ok) await skills?.refreshNow(true);
				return result;
			},
			readAppBindings: async () => (await bindings()).list(),
			bindApp: async (name, sessionId) => {
				const { owner } = await directory();
				if (!sessionMatches(owner, name, sessionId)) throw new Error("应用会话不属于当前账号");
				return sessions.bindings(owner).bind(name, sessionId);
			},
			unbindApp: async (name) => (await bindings()).unbind(name),
			workbenchData: async (request) => readWidgetData(await (await skillsReady).readApps(), {
				hasTool: (name) => bridge.hasTool(name),
				isReadOnlyTool: (name) => bridge.isReadOnlyTool(name),
				callTool: (name, args) => bridge.callTool(name, args),
				waitReady: () => bridge.waitInitialSync(5e3)
			}, request),
			insertFormRow: async (request) => insertFormRow(await (await skillsReady).readApps(), bridge, request),
			writeTableRow: async (request) => writeTableRow(await (await skillsReady).readApps(), bridge, request),
			vote: async (request) => {
				const scope = await http.scope();
				if (!scope.token) throw new Error("没有登录企业账号");
				const r = await http.fetch("/api/agent/feedback", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(request)
				}, 15e3, scope);
				if (!r.ok) throw new Error(`反馈失败：HTTP ${r.status}`);
			},
			readBoard: async (request) => stores((await directory()).owner).boards.read(String(request?.app ?? ""), String(request?.sessionId ?? "")) ?? null,
			readChecklists: async (request) => stores((await directory()).owner).checklists.read(String(request?.app ?? ""), String(request?.sessionId ?? ""))?.lists ?? {},
			setChecklist: async (request) => {
				const app = String(request?.app ?? "");
				const id = String(request?.id ?? "").trim();
				if (!id || id.length > 80) throw new Error("条目编号不合法");
				const current = await directory();
				if (!current.apps.some((item) => item.name === app)) throw new Error("目录里没有这个微应用");
				return stores(current.owner).checklists.update(app, String(request?.sessionId ?? ""), String(request?.key ?? ""), request?.done ? [id] : [], request?.done ? [] : [id]);
			},
			turnWrites: async (request) => ({
				base: config.base,
				writes: writes.between(String(request?.sessionId ?? ""), Number(request?.from), request?.to == null ? void 0 : Number(request.to))
			}),
			readOverview: () => checkedIdentity(async () => {
				if (desktopUpdate.status().mode === "off" && !desktopUpdate.status().available) await skillsReady.then((loaded) => loaded.refreshNow()).catch(() => void 0);
				return readEnterpriseOverview(config, http, bridge, desktopUpdate);
			}).catch((error) => ({ failure: overviewFailure(config, error) })),
			connectionStatus: () => checkedIdentity(async () => ({ me: await http.json("/api/agent/whoami", void 0, 8e3) })).catch((error) => ({ failure: overviewFailure(config, error) })),
			authenticate: commands.authenticate,
			authMethods: commands.authMethods,
			startBrowserLogin: commands.startBrowserLogin,
			waitBrowserLogin: commands.waitBrowserLogin,
			cancelBrowserLogin: commands.cancelBrowserLogin,
			logout: commands.logout,
			doctor: () => runLocalDoctor(ctx, config, tokens, http, bridge, appBindings, desktopUpdate),
			serverSettings: async () => server.read(),
			testServer: (request) => server.test(request?.base),
			saveServer: (request) => server.save(request?.base),
			updatePlugin: () => updateConnect(ctx, config, http),
			desktopUpdate: async (request) => {
				const forceRefresh = Boolean(request?.refresh);
				if (forceRefresh || desktopUpdate.status().mode === "off" && !desktopUpdate.status().available) await skillsReady.then((loaded) => loaded.refreshNow(forceRefresh)).catch(() => void 0);
				return desktopUpdate.status();
			},
			downloadDesktopUpdate: () => desktopUpdate.download(),
			openDesktopUpdate: () => desktopUpdate.openInstaller(),
			webLink: (request) => exchangeWebLink(config.base, http, String(request?.url ?? ""))
		});
		const disposeWorkbenchTool = registerWorkbenchTool(ctx, async () => {
			const current = await directory();
			return {
				...stores(current.owner),
				readApps: async () => current.apps,
				boundSession: (app) => sessions.bindings(current.owner).list()[app]?.sessionId
			};
		});
		await skillsReady;
		await bridge.start();
		return () => {
			clearInterval(keepFresh);
			tokens.dispose();
			disposeWorkbenchTool();
			bridge.stop();
		};
	});
}
//#endregion
export { apply, inject, name };
