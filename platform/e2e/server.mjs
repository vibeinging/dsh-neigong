// 隔离模式的服务端管理：每个测试文件启动一个全新的 dsh-neigong + 独立数据库 + 独立数据目录。
//
// CI 用 E2E_MANAGED=1 打开；本地不设时仍可用外部已启动的服务端（兼容旧文档）。
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function isManaged() {
  return process.env.E2E_MANAGED === "1";
}

function baseDsn() {
  const raw = process.env.E2E_DSN;
  if (!raw) throw new Error("隔离模式需要 E2E_DSN（例如 postgres://postgres@127.0.0.1:5432/postgres）");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`E2E_DSN 必须是 postgres://user@host:port/db 形式：${raw}`);
  }
  if (!u.host) throw new Error(`E2E_DSN 缺少主机：${raw}`);
  return raw;
}

/** 把基础 DSN（指向维护库）指向另一个库：改 URL path。 */
export function dsnFor(base, db) {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
}

function baseUrl() {
  return (process.env.E2E_BASE || "http://127.0.0.1:8080").replace(/\/+$/, "");
}

function portOf(base) {
  const u = new URL(base);
  return Number(u.port || (u.protocol === "https:" ? 443 : 80));
}

function binary() {
  const bin = process.env.E2E_BIN || path.resolve(here, "../dist/dsh-neigong");
  if (!fs.existsSync(bin)) throw new Error(`找不到 E2E_BIN：${bin}；先构建 dist/dsh-neigong`);
  return bin;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 隔离模式必须自己占端口；如果已有服务在监听，不能把健康检查误认成新进程。 */
async function assertPortFree(port) {
  await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", (e) => reject(new Error(`端口 ${port} 已被占用：${e.message}`)));
    s.listen(port, "127.0.0.1", () => s.close(resolve));
  });
}

function waitExit(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function dropDatabases(dsnBase, db) {
  if (process.env.E2E_KEEP_DB === "1") return;
  const dataDb = `${db}_data`;
  // 数据中台已移除；这里顺带清理旧版本（datahub 时代）残留的 <主库>_data 库和 <dataDb>_reader 只读账号。
  const reader = `${dataDb}_reader`.slice(-32);
  // DROP DATABASE 不能在事务块里执行：每条语句一个 -c，各自独立执行
  const args = [
    dsnBase,
    "-c", `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`,
    "-c", `DROP DATABASE IF EXISTS "${dataDb}" WITH (FORCE)`,
    "-c", `DROP ROLE IF EXISTS "${reader}"`,
  ];
  const r = spawnSync(process.env.E2E_PSQL || "psql", args, { stdio: "ignore", timeout: 15000 });
  if (r.error && r.error.code !== "ENOENT") {
    console.error(`  清理数据库 ${db}/${dataDb} 失败：${r.error.message}`);
  } else if (typeof r.status === "number" && r.status !== 0) {
    console.error(`  清理数据库 ${db}/${dataDb} 失败：psql 退出码 ${r.status}（库名已保留）`);
  }
}

/**
 * 启动一个隔离的服务端。调用方必须在测试结束后 await stop()。
 * 端口沿用 E2E_BASE（默认 8080）；每个测试串行启动，所以不会冲突。
 */
export async function startManagedServer() {
  const dsnBase = baseDsn();
  const bin = binary();
  const db = `dsh_ent_e2e_${process.pid.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const dsn = dsnFor(dsnBase, db);
  const base = baseUrl();
  const port = portOf(base);
  await assertPortFree(port);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-neigong-e2e-"));
  const cleanup = () => {
    dropDatabases(dsnBase, db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  const env = {
    ...process.env,
    DSH_NEIGONG_ADDR: `127.0.0.1:${port}`,
    DSH_NEIGONG_DSN: dsn,
    DSH_NEIGONG_SECRET_KEY: crypto.randomBytes(32).toString("base64"),
    DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD: process.env.ADMIN_PW || "",
    DSH_NEIGONG_DATA_DIR: dataDir,
  };
  let output = "";
  const child = spawn(bin, [], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.on("error", (e) => { output += `\nspawn: ${e.message}`; });
  child.stdout.on("data", (b) => { output += b; });
  child.stderr.on("data", (b) => { output += b; });

  const deadline = Date.now() + Number(process.env.E2E_START_TIMEOUT_MS || 30_000);
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      cleanup();
      throw new Error(`服务端启动即退出（code=${child.exitCode}）：\n${output.slice(-4000)}`);
    }
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) {
        return {
          dsn: dsnBase,
          db,
          dataDir,
          url: base,
          logs: () => output.slice(-8000),
          stop: async () => {
            if (child.exitCode === null) {
              child.kill("SIGTERM");
              if (!(await waitExit(child, 5000))) {
                child.kill("SIGKILL");
                await waitExit(child, 2000);
              }
            }
            cleanup();
          },
        };
      }
    } catch {
      // 还没起来
    }
    await sleep(150);
  }
  child.kill("SIGKILL");
  await waitExit(child, 2000);
  cleanup();
  throw new Error(`服务端 30s 内没有就绪：${base}\n${output.slice(-4000)}`);
}
