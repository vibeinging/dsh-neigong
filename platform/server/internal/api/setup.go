package api

import (
	"net/http"
	"net/url"
	"strings"
)

// 员工电脑的一键接入脚本：让 Agent 从 dsh-neigong 安装应用，并通过设备码或手动令牌登录。
// npm 源配置只写进 Agent profile 目录的 .npmrc（Agent 跑 pnpm 时的工作目录），不动 ~/.npmrc，
// 员工自己的 npm / pnpm 不受影响；DSH_NEIGONG_GLOBAL_NPMRC=1 时才额外写全局配置。
// 设备登录只写 npm 配置与 Agent 待导入文件；手动令牌继续写 .env 以兼容 CI 和旧流程。
//
//	curl -fsSL <dsh-neigong>/setup.sh | sh
//	curl -fsSL <dsh-neigong>/setup.sh | sh -s -- --token ent_npm_…
//	irm <dsh-neigong>/setup.ps1 | iex

// connectSetup 是脚本里安装接入应用要用的信息；应用还没发布或被关掉时 pkg 为空。
func (s *Server) connectSetup(r *http.Request) (pkg string, market bool) {
	set, err := s.appSettings(r.Context())
	if err != nil || !set.Connect.Enabled {
		return "", false
	}
	var st connectState
	if _, err := s.store.GetSettingJSON(r.Context(), connectStateKey, &st); err != nil || st.Package != connectPackage(set) || st.Version == "" {
		return "", set.Connect.Market
	}
	return st.Package, set.Connect.Market
}

func (s *Server) setupVars(r *http.Request) (base, registry, authKey string, scopes []string, err error) {
	base = s.publicBase(r)
	registry = base + "/npm/"
	u, err := url.Parse(registry)
	if err != nil {
		return
	}
	authKey = "//" + u.Host + u.Path + ":_authToken"
	set, err := s.appSettings(r.Context())
	if err != nil {
		return
	}
	scopes = set.CompanyScopes()
	return
}

// profileNpmrcShell 定义 write_profile_npmrc <profile 目录>：替换 dsh-neigong 管的几行（registry、作用域、令牌），
// 其它行原样保留；以及 check_token：用 /api/agent/whoami 校验令牌，令牌经 stdin 传给 curl，不出现在进程参数里。
const profileNpmrcShell = `
write_profile_npmrc() {
  dir="$1"
  file="$dir/.npmrc"
  mkdir -p "$dir"
  touch "$file"
  chmod 600 "$file"
  keys="registry $AUTH_KEY"
  for scope in $SCOPES; do keys="$keys $scope:registry"; done
  awk -v keys="$keys" 'BEGIN { n = split(keys, k, " "); for (i = 1; i <= n; i++) drop[k[i]] = 1 } { key = $0; sub(/=.*/, "", key) } !(key in drop)' "$file" > "$file.tmp"
  {
    printf '%s=%s\n' 'registry' "$REGISTRY"
    for scope in $SCOPES; do printf '%s:registry=%s\n' "$scope" "$REGISTRY"; done
    printf '%s=%s\n' "$AUTH_KEY" "$TOKEN"
  } >> "$file.tmp"
  mv "$file.tmp" "$file"
  chmod 600 "$file"
  echo "✔ 已写入 ${file}（只对 Agent 生效，不改 ~/.npmrc）"
}
check_token() {
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -fsS -K - "$BASE/api/agent/whoami" >/dev/null
}
hint_global_npmrc() {
  if [ "${DSH_NEIGONG_GLOBAL_NPMRC:-}" != "1" ] && [ -f "$HOME/.npmrc" ] && grep -qF "$REGISTRY" "$HOME/.npmrc"; then
    echo "提示：~/.npmrc 里还有旧版接入脚本写的 dsh-neigong 配置，Agent 已不再需要；如果它影响你本地开发，可以删掉含 $REGISTRY 的行和 _authToken 那行。"
  fi
}
`

func shellQuote(v string) string { return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'" }

func psQuote(v string) string { return "'" + strings.ReplaceAll(v, "'", "''") + "'" }

const setupDeviceJS = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const base = process.env.DSH_NEIGONG_SETUP_BASE.replace(/\/+$/, "");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const post = async (url, body) => {
  const response = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
};
(async () => {
  const version = spawnSync("dsh", ["--version"], { encoding: "utf8" });
  const started = await post("/api/device/code", {
    client_name: os.hostname(),
    client_os: process.platform + " " + process.release,
    client_version: version.status === 0 ? version.stdout.trim() : ""
  });
  if (!started.data.device_code) throw new Error(started.data.error || "设备登录发起失败：HTTP " + started.status);
  const flow = started.data;
  console.log("请在浏览器中确认登录（已尝试自动打开）：\n  " + flow.verification_uri_complete);
  console.log("确认码：" + flow.user_code);
  console.log("等待确认…（Ctrl-C 取消）");
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", flow.verification_uri_complete] : [flow.verification_uri_complete];
  try { spawn(opener, args, { detached: true, stdio: "ignore" }).unref(); } catch {}
  let interval = Math.max(1, Number(flow.interval) || 5) * 1000;
  const deadline = Date.now() + Math.max(1, Number(flow.expires_in) || 600) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const polled = await post("/api/device/token", { device_code: flow.device_code });
    if (polled.data.access_token) {
      const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
      // 目录名是机器层标识，和接入插件读取的路径（pendingPath）必须一致：插件从 <DSH_HOME>/dsh-ent/token.pending 导入
      const dir = path.join(home, "dsh-ent");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      const pending = path.join(dir, "token.pending");
      fs.writeFileSync(pending, polled.data.access_token + "\n", { mode: 0o600 });
      fs.chmodSync(pending, 0o600);
      const user = polled.data.user || {};
      console.log("✔ 已登录 " + (user.username || "") + (user.department ? "（" + user.department + "）" : ""));
      return;
    }
    // slow_down / rate_limited 都是「慢一点再来」，不算失败
    if (polled.data.error === "slow_down" || polled.data.error === "rate_limited") interval += 5000;
    else if (polled.data.error !== "authorization_pending") throw new Error(polled.data.error || "设备登录失败：HTTP " + polled.status);
  }
  throw new Error("设备登录超时，请重新运行 setup");
})().catch((error) => { console.error("✘ " + error.message); process.exitCode = 1; });
`

func (s *Server) handleSetupSh(w http.ResponseWriter, r *http.Request) {
	base, registry, authKey, scopes, err := s.setupVars(r)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	script := `#!/bin/sh
# dsh-neigong 接入脚本：默认通过浏览器设备登录；--token 保留 CI 与旧流程。
set -eu
umask 077
BASE=` + shellQuote(base) + `
REGISTRY=` + shellQuote(registry) + `
AUTH_KEY=` + shellQuote(authKey) + `
INDEX=` + shellQuote(base+"/index/dsh-index.json") + `
SCOPES=` + shellQuote(strings.Join(scopes, " ")) + `
TOKEN=""
if [ "${1:-}" = "--token" ]; then
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    echo "用法：sh -s -- --token <令牌>" >&2
    exit 1
  fi
  TOKEN="$2"
elif [ "$#" -gt 0 ]; then
  case "$1" in
    ent_*|sk-ent-*) TOKEN="$1" ;;
    *) echo "未知参数：$1；设备登录请不要传参数，手动接入请用 --token <令牌>" >&2; exit 1 ;;
  esac
fi
if [ -z "$TOKEN" ] && [ -n "${DSH_NEIGONG_TOKEN:-}" ]; then TOKEN="$DSH_NEIGONG_TOKEN"; fi
DEVICE_LOGIN=0
if [ -z "$TOKEN" ]; then
  if [ "${CI:-}" = "1" ] || { [ "${DSH_NEIGONG_SETUP_INTERACTIVE:-}" != "1" ] && [ ! -t 0 ] && [ ! -r /dev/tty ]; }; then
    echo "当前环境不能进行浏览器设备登录，请使用 --token <令牌> 或设置 DSH_NEIGONG_TOKEN。" >&2
    exit 1
  fi
  DEVICE_LOGIN=1
fi
` + profileNpmrcShell + s.desktopShell(r) + `
if ! command -v npm >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  echo "没有找到 Node.js / npm：请先安装 Node.js（Agent 自带的 Node 也可以，把它加到 PATH）。" >&2
  exit 1
fi
DSH_DIR="${DSH_HOME:-$HOME/.dsh}"
PENDING_DIR="$DSH_DIR/dsh-ent"
PENDING_FILE="$PENDING_DIR/token.pending"
if [ "$DEVICE_LOGIN" -eq 1 ]; then
  DSH_NEIGONG_SETUP_BASE="$BASE"
  export DSH_NEIGONG_SETUP_BASE
  node -e ` + shellQuote(setupDeviceJS) + `
  TOKEN=$(cat "$PENDING_FILE")
fi
case "$TOKEN" in
  *[!A-Za-z0-9._~-]*) echo "令牌格式不对" >&2; exit 1 ;;
esac
if ! check_token; then
  echo "✘ 令牌无效或连不上 dsh-neigong，请检查后重试" >&2
  exit 1
fi
echo "✔ 令牌有效"
PROFILES="${DSH_PROFILES:-` + connectProfile + `}"
if [ -z "$(printf '%s' "$PROFILES" | tr -d '[:space:]')" ]; then
  echo "DSH_PROFILES 不能为空" >&2
  exit 1
fi
for profile in $PROFILES; do
  write_profile_npmrc "$DSH_DIR/profiles/$profile"
done
if [ "${DSH_NEIGONG_GLOBAL_NPMRC:-}" = "1" ]; then
  npm config set registry "$REGISTRY"
  npm config set "$AUTH_KEY" "$TOKEN"
  for scope in $SCOPES; do
    npm config set "$scope:registry" "$REGISTRY"
  done
  echo "✔ 已按 DSH_NEIGONG_GLOBAL_NPMRC=1 同时写入 ~/.npmrc"
else
  hint_global_npmrc
fi
` + s.connectShell(r)

	w.Header().Set("Content-Type", "text/x-shellscript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write([]byte(script))
}

func (s *Server) handleSetupPs1(w http.ResponseWriter, r *http.Request) {
	base, registry, authKey, scopes, err := s.setupVars(r)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var sc []string
	for _, x := range scopes {
		sc = append(sc, psQuote(x))
	}
	script := `# dsh-neigong 接入脚本：默认通过浏览器设备登录；-Token 保留 CI 与旧流程。
function Setup-DshEnt {
  param([string]$Token)
  $ErrorActionPreference = 'Stop'
  $Base = ` + psQuote(base) + `
  $Registry = ` + psQuote(registry) + `
  $AuthKey = ` + psQuote(authKey) + `
  $Index = ` + psQuote(base+"/index/dsh-index.json") + `
  if (-not $Token -and $env:DSH_NEIGONG_TOKEN) { $Token = $env:DSH_NEIGONG_TOKEN }
  $DeviceLogin = -not $Token
  if ($DeviceLogin -and ($env:CI -eq '1' -or ($env:DSH_NEIGONG_SETUP_INTERACTIVE -ne '1' -and -not [Environment]::UserInteractive))) {
    Write-Error '当前环境不能进行浏览器设备登录，请使用 -Token <令牌> 或设置 DSH_NEIGONG_TOKEN。'
    return
  }
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Error '没有找到 npm：请先安装 Node.js。'
    return
  }
  $DshDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
  $PendingDir = Join-Path $DshDir 'dsh-ent'
  $Pending = Join-Path $PendingDir 'token.pending'
  if ($DeviceLogin) {
    $dshVersion = ''
    if (Get-Command dsh -ErrorAction SilentlyContinue) { $dshVersion = (dsh --version | Select-Object -First 1) }
    $body = @{ client_name = $env:COMPUTERNAME; client_os = [System.Environment]::OSVersion.VersionString; client_version = $dshVersion } | ConvertTo-Json -Compress
    try { $flow = Invoke-RestMethod -Method Post -Uri "$Base/api/device/code" -ContentType 'application/json' -Body $body }
    catch { Write-Error "设备登录发起失败：$_"; return }
    Write-Host '请在浏览器中确认登录（已尝试自动打开）：'
    Write-Host "  $($flow.verification_uri_complete)"
    Write-Host "确认码：$($flow.user_code)"
    Write-Host '等待确认…（Ctrl-C 取消）'
    try { Start-Process $flow.verification_uri_complete } catch {}
    $interval = [Math]::Max(1, [int]$flow.interval)
    $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(1, [int]$flow.expires_in))
    $login = $null
    while ([DateTime]::UtcNow -lt $deadline) {
      Start-Sleep -Seconds $interval
      try {
        $login = Invoke-RestMethod -Method Post -Uri "$Base/api/device/token" -ContentType 'application/json' -Body (@{ device_code = $flow.device_code } | ConvertTo-Json -Compress)
      } catch {
        $pollError = $null
        if ($_.ErrorDetails.Message) { try { $pollError = $_.ErrorDetails.Message | ConvertFrom-Json } catch {} }
        if ($pollError.error -eq 'slow_down' -or $pollError.error -eq 'rate_limited') { $interval += 5; continue }
        if ($pollError.error -eq 'authorization_pending') { continue }
        Write-Error "设备登录失败：$($pollError.error)"
        return
      }
      if ($login.access_token) { break }
    }
    if (-not $login.access_token) { Write-Error '设备登录超时，请重新运行 setup'; return }
    New-Item -ItemType Directory -Force -Path $PendingDir | Out-Null
    [System.IO.File]::WriteAllText($Pending, $login.access_token + [Environment]::NewLine)
    icacls $PendingDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)(F)" | Out-Null
    icacls $Pending /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null
    $Token = $login.access_token
    Write-Host "✔ 已登录 $($login.user.username)（$($login.user.department)）"
  }
  if ($Token -notmatch '^[A-Za-z0-9._~-]+$') { Write-Error '令牌格式不对'; return }
  try { $me = Invoke-RestMethod -Uri "$Base/api/agent/whoami" -Headers @{ Authorization = "Bearer $Token" } }
  catch { Write-Error '令牌无效或连不上 dsh-neigong'; return }
  Write-Host "令牌有效，当前账号：$($me.username)"
  $Scopes = @(` + strings.Join(sc, ", ") + `)
  $rawProfiles = if ($env:DSH_PROFILES) { $env:DSH_PROFILES } else { '` + connectProfile + `' }
  $Profiles = @($rawProfiles -split '\s+' | Where-Object { $_ })
  if ($Profiles.Count -eq 0) { Write-Error 'DSH_PROFILES 不能为空'; return }
  foreach ($ProfileName in $Profiles) {
    # 只写 Agent profile 目录的 .npmrc（Agent 跑 pnpm 时的工作目录），不动 ~/.npmrc
    $ProfileDir = Join-Path (Join-Path $DshDir 'profiles') $ProfileName
    $NpmrcFile = Join-Path $ProfileDir '.npmrc'
    New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
    $drop = @('registry', $AuthKey) + ($Scopes | ForEach-Object { "${_}:registry" })
    $lines = @()
    if (Test-Path $NpmrcFile) { $lines = @(Get-Content $NpmrcFile -Encoding UTF8 | Where-Object { $drop -notcontains ($_ -split '=', 2)[0] }) }
    $lines += "registry=$Registry"
    foreach ($scope in $Scopes) { $lines += "${scope}:registry=$Registry" }
    $lines += "$AuthKey=$Token"
    # .NET 默认写无 BOM 的 UTF-8；Set-Content -Encoding utf8 在 PowerShell 5 会加 BOM
    [System.IO.File]::WriteAllLines($NpmrcFile, [string[]]$lines)
    icacls $NpmrcFile /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null
    Write-Host "已写入 $NpmrcFile（只对 Agent 生效，不改 ~/.npmrc）"
  }
  if ($env:DSH_NEIGONG_GLOBAL_NPMRC -eq '1') {
    npm config set registry $Registry
    npm config set $AuthKey $Token
    foreach ($scope in $Scopes) { npm config set "${scope}:registry" $Registry }
    Write-Host '已按 DSH_NEIGONG_GLOBAL_NPMRC=1 同时写入 ~/.npmrc'
  }
` + s.connectPowerShell(r) + `}
` + setupTokenArgPowerShell() + `Setup-DshEnt -Token $tokenArg
`
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	// 不加 BOM：iwr | iex 会把 BOM 当成脚本的第一个字符；iwr 按 Content-Type 的 charset 解码
	_, _ = w.Write([]byte(script))
}

// setupTokenArgPowerShell 把命令行上的 -Token 传进 Setup-DshEnt。
// irm | iex 不能传参；但 CI / 旧流程会用 `powershell -File setup.ps1 -Token x`，
// 这种写法参数只在脚本级 $args 里，不会自动进函数参数。
func setupTokenArgPowerShell() string {
	return `$tokenArg = ''
for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  if ($arg -eq '-Token' -and ($i + 1) -lt $args.Count) { $tokenArg = [string]$args[$i + 1]; break }
  if ($arg -like '-Token=*') { $tokenArg = $arg.Substring(7); break }
}
`
}

// connectShell 是 setup.sh 的后半段：保存手动令牌或提示待导入文件，再装接入应用。
func (s *Server) connectShell(r *http.Request) string {
	pkg, market := s.connectSetup(r)
	tail := `
# ---- Agent ----
ENV_FILE="$DSH_DIR/.env"
if [ "$DEVICE_LOGIN" -eq 0 ]; then
  mkdir -p "$DSH_DIR"
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  grep -v '^` + connectTokenEnv + `=' "$ENV_FILE" > "$ENV_FILE.tmp" || true
  echo "` + connectTokenEnv + `=$TOKEN" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "✔ 已把接入令牌写进 ${ENV_FILE}（` + connectTokenEnv + `）"
else
  chmod 700 "$PENDING_DIR"
  chmod 600 "$PENDING_FILE"
  echo "✔ 令牌已保存到 ${PENDING_FILE}，Agent 启动后会导入凭据库并删除此文件"
  if [ -f "$ENV_FILE" ] && grep -q '^` + connectTokenEnv + `=' "$ENV_FILE"; then
    REMOVE_OLD=0
    if [ "${DSH_NEIGONG_SETUP_INTERACTIVE:-}" != "1" ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
      printf "检测到 $ENV_FILE 中仍有旧令牌，是否删除？[y/N] "
      read -r answer < /dev/tty || answer=""
      case "$answer" in y|Y|yes|YES) REMOVE_OLD=1 ;; esac
    fi
    if [ "$REMOVE_OLD" -eq 1 ]; then
      grep -v '^` + connectTokenEnv + `=' "$ENV_FILE" > "$ENV_FILE.tmp" || true
      mv "$ENV_FILE.tmp" "$ENV_FILE"
      chmod 600 "$ENV_FILE"
      echo "✔ 已删除 .env 中的旧令牌"
    else
      echo "提示：已保留 .env 中的旧令牌；凭据库优先，如不再使用请手动删除该行。"
    fi
  fi
fi
`
	if pkg == "" {
		tail += `echo
echo "管理员还没有发布 Agent 接入应用；发布后重新运行本脚本即可接入企业技能与系统。"
`
		if !market {
			return tail
		}
		return tail + `echo "现在可以先在 Agent 插件页 → 发现 → 添加索引源，填入"
	echo "  $INDEX"
`
	}
	return tail + `CONNECT_PKG=` + shellQuote(pkg) + `
if command -v dsh >/dev/null 2>&1; then
  DSH_CMD="dsh"
elif command -v npx >/dev/null 2>&1; then
  DSH_CMD="npx --yes @deepseek-ai/dsh"
else
  DSH_CMD=""
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "✘ 安装 Agent 应用需要 pnpm：先运行 npm install -g pnpm（或 corepack enable），再重新运行本脚本" >&2
  exit 1
fi
if [ -z "$DSH_CMD" ]; then
  echo "没有找到 dsh 命令。安装 Agent 后执行：" >&2
  echo "  dsh plugin --profile ` + connectProfile + ` add $CONNECT_PKG" >&2
  exit 1
fi
PROFILES="${DSH_PROFILES:-` + connectProfile + `}"
if [ -z "$(printf '%s' "$PROFILES" | tr -d '[:space:]')" ]; then
  echo "DSH_PROFILES 不能为空" >&2
  exit 1
fi
for profile in $PROFILES; do
  $DSH_CMD plugin --profile "$profile" add "$CONNECT_PKG@latest"
  echo "✔ 已在 Agent 的 $profile profile 里装好 $CONNECT_PKG"
done
echo
echo "完成。重启 Agent（dsh web）后，企业技能、提示词、微应用与企业系统就会出现。"
echo "以后在 $BASE/hub 启用新的能力，Agent 会自动同步，不用再运行本脚本。"
`
}

// setupEnvPowerShell 是 setup.ps1 里写 .env 的那段；独立出来，Windows 测试可以直接执行它。
func setupEnvPowerShell() string {
	return `
  $EnvFile = Join-Path $DshDir '.env'
  if (-not $DeviceLogin) {
    New-Item -ItemType Directory -Force -Path $DshDir | Out-Null
    $lines = @()
    if (Test-Path $EnvFile) { $lines = @(Get-Content $EnvFile -Encoding UTF8 | Where-Object { $_ -notmatch '^` + connectTokenEnv + `=' }) }
    $lines += "` + connectTokenEnv + `=$Token"
    # .NET 默认写无 BOM 的 UTF-8；Set-Content -Encoding utf8 在 PowerShell 5 会加 BOM，
    # Node 的 process.loadEnvFile 会把 BOM 当成变量名的一部分，ENT_TOKEN 就读不到。
    [System.IO.File]::WriteAllLines($EnvFile, [string[]]$lines)
    # .env 里也是接入令牌，权限和 .npmrc / token.pending 保持一致
    icacls $EnvFile /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null
    Write-Host "已把接入令牌写进 $EnvFile（` + connectTokenEnv + `）"
  } else {
    Write-Host "令牌已保存到 $Pending，Agent 启动后会导入凭据库并删除此文件"
    if ((Test-Path $EnvFile) -and (Select-String -Path $EnvFile -Pattern '^` + connectTokenEnv + `=' -Quiet)) {
      Write-Host '提示：已保留 .env 中的旧令牌；凭据库优先，如不再使用请手动删除该行。'
    }
  }
`
}

// connectPowerShell 是 setup.ps1 的后半段。
func (s *Server) connectPowerShell(r *http.Request) string {
	pkg, market := s.connectSetup(r)
	tail := setupEnvPowerShell()

	if pkg == "" {
		tail += `  Write-Host ''
  Write-Host '管理员还没有发布 Agent 接入应用；发布后重新运行本脚本即可接入企业技能与系统。'
`
		if market {
			tail += `  Write-Host '现在可以先在 Agent 插件页 → 发现 → 添加索引源，填入'
  Write-Host "  $Index"
`
		}
		return tail
	}
	return tail + `  $ConnectPkg = ` + psQuote(pkg) + `
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { Write-Error '安装 Agent 应用需要 pnpm：先运行 npm install -g pnpm，再重新运行本脚本'; return }
  foreach ($ProfileName in $Profiles) {
    if (Get-Command dsh -ErrorAction SilentlyContinue) { dsh plugin --profile $ProfileName add "$ConnectPkg@latest" }
    else { npx --yes '@deepseek-ai/dsh' plugin --profile $ProfileName add "$ConnectPkg@latest" }
    Write-Host "已在 Agent 的 $ProfileName profile 里装好 $ConnectPkg"
  }
  Write-Host '完成。重启 Agent（dsh web）后，企业技能、提示词、微应用与企业系统就会出现。'
  Write-Host "以后在 $Base/hub 启用新的能力，Agent 会自动同步。"
`
}
