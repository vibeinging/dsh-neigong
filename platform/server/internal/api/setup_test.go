package api_test

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func setupScriptServer(t *testing.T, publicURL ...string) (*httptest.Server, *client) {
	t.Helper()
	st := openTestStore(t)
	if _, err := api.Bootstrap(t.Context(), st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	box, err := secret.NewBox(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	opts := api.Options{DataDir: t.TempDir()}
	if len(publicURL) > 0 {
		opts.PublicURL = publicURL[0]
	}
	srv := api.New(st, box, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, http.StatusOK, body)
	return ts, admin
}

func getScript(t *testing.T, base, path string) string {
	t.Helper()
	resp, err := http.Get(base + path)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s：%d %s", path, resp.StatusCode, body)
	}
	return string(body)
}

// 设备登录的交接文件：脚本把令牌写到 <DSH_HOME>/dsh-ent/token.pending，接入插件从同一个文件导入。
// 目录名是机器层标识——人面品牌改名时它不换。两边对不上时脚本照旧打印「已登录」，插件却永远读不到那枚令牌，
// 而脚本和插件各有各的测试、谁也不看对方，所以这里把两边钉在一起。
func TestSetupPendingTokenHandoffPath(t *testing.T) {
	ts, _ := setupScriptServer(t)
	const pendingDir = "dsh-ent"
	const humanBrand = "dsh-neigong"
	sh, ps := getScript(t, ts.URL, "/setup.sh"), getScript(t, ts.URL, "/setup.ps1")
	// 三种写法的路径表达式各查一遍（setup.sh 里还嵌着 Desktop 版的那一段，一并覆盖）
	for _, c := range []struct {
		script, name string
		want, wrong  string
	}{
		{sh, "setup.sh（命令行）", `PENDING_DIR="$DSH_DIR/` + pendingDir + `"`, `PENDING_DIR="$DSH_DIR/` + humanBrand + `"`},
		{sh, "setup.sh（设备登录的 node 脚本）", `path.join(home, "` + pendingDir + `")`, `path.join(home, "` + humanBrand + `")`},
		{ps, "setup.ps1", `Join-Path $DshDir '` + pendingDir + `'`, `Join-Path $DshDir '` + humanBrand + `'`},
	} {
		if !strings.Contains(c.script, c.want) {
			t.Errorf("%s 没有把待导入的令牌写到 %s/ 目录下，应含 %s", c.name, pendingDir, c.want)
		}
		if strings.Contains(c.script, c.wrong) {
			t.Errorf("%s 把 %s 当成了目录名（%s）：它是人面品牌，员工本机的目录应叫 %s", c.name, humanBrand, c.wrong, pendingDir)
		}
	}
	// 另一头：接入插件读取的路径
	plugin, err := os.ReadFile(filepath.Join("..", "..", "..", "connect-plugin", "src", "token.ts"))
	if err != nil {
		return // 不带插件源码的构建环境里只检查脚本这一头
	}
	if want := `path.join(dshHome(), "` + pendingDir + `", "token.pending")`; !strings.Contains(string(plugin), want) {
		t.Errorf("接入插件的 pendingPath 应读 %s/token.pending（现在是别的路径），和安装脚本对不上", pendingDir)
	}
}

func TestSetupScripts(t *testing.T) {
	ts, admin := setupScriptServer(t)
	// 先发布接入插件：只有 pkg 非空时 setup.ps1 才会走“装好插件”的收尾分支，
	// $Base/hub 的提示和 CONNECT_PKG 相关断言都在这条分支上。
	code, body := admin.do("POST", "/api/admin/connect/publish", map[string]bool{"force": true}, nil)
	expect(t, "发布接入插件", code, 200, body)
	sh := getScript(t, ts.URL, "/setup.sh")
	for _, want := range []string{"node -e", "/api/device/code", "/api/device/token", "--token", "DSH_NEIGONG_SETUP_INTERACTIVE", "token.pending", `if [ "$DEVICE_LOGIN" -eq 0 ]`, "${PENDING_FILE}，", "${ENV_FILE}（", "令牌格式不对", `PROFILES="${DSH_PROFILES:-`} {
		if !strings.Contains(sh, want) {
			t.Errorf("setup.sh 缺少 %q", want)
		}
	}
	if bad := regexp.MustCompile(`\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]`).FindString(sh); bad != "" {
		t.Errorf("变量后紧跟非 ASCII 字符，必须用花括号：%q", bad)
	}
	file := filepath.Join(t.TempDir(), "setup.sh")
	if err := os.WriteFile(file, []byte(sh), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sh", "-n", file).CombinedOutput(); err != nil {
		t.Fatalf("sh -n：%v\n%s", err, out)
	}

	ps := getScript(t, ts.URL, "/setup.ps1")
	for _, want := range []string{"param([string]$Token)", "Invoke-RestMethod", "Start-Process", "icacls $Pending", "token.pending", "Setup-DshEnt -Token $tokenArg\n", "$arg -like '-Token=*'", "$Token -notmatch", "$Profiles = @(", "Get-Content $EnvFile -Encoding UTF8", "Get-Content $NpmrcFile -Encoding UTF8"} {
		if !strings.Contains(ps, want) {
			t.Errorf("setup.ps1 缺少 %q", want)
		}
	}
	// Windows PowerShell 5 的 Set-Content -Encoding utf8 会写 BOM；Node 的 process.loadEnvFile
	// 会把 BOM 算进变量名，导致 .env 里的 ENT_TOKEN 读不到。
	if strings.Contains(ps, "Set-Content -Path $EnvFile") {
		t.Error("setup.ps1 写 .env 不能用 Set-Content -Encoding utf8（PowerShell 5 会加 BOM）")
	}
	if !strings.Contains(ps, "[System.IO.File]::WriteAllLines($EnvFile") {
		t.Error("setup.ps1 写 .env 应该用 [System.IO.File]::WriteAllLines，避免 BOM")
	}
	if !strings.Contains(ps, "icacls $EnvFile") {
		t.Error("setup.ps1 写 .env 后应该收紧 ACL，和 .npmrc / token.pending 一致")
	}
	if !strings.Contains(ps, `Write-Host "以后在 $Base/hub`) {
		t.Error("setup.ps1 的收尾提示应该用双引号，否则 $Base 不会展开")
	}
}

func TestSetupScriptQuotes(t *testing.T) {
	ts, _ := setupScriptServer(t, "https://example.com/o'clock")
	sh := getScript(t, ts.URL, "/setup.sh")
	if !strings.Contains(sh, `'https://example.com/o'\''clock/npm/'`) {
		t.Fatal("setup.sh 没有正确转义单引号")
	}
	file := filepath.Join(t.TempDir(), "quoted.sh")
	if err := os.WriteFile(file, []byte(sh), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sh", "-n", file).CombinedOutput(); err != nil {
		t.Fatalf("含引号脚本 sh -n：%v\n%s", err, out)
	}
	ps := getScript(t, ts.URL, "/setup.ps1")
	if !strings.Contains(ps, `'https://example.com/o''clock/npm/'`) {
		t.Fatal("setup.ps1 没有正确转义单引号")
	}
}

// 命令行路线：配置只写进 profile 的 .npmrc，不调用 npm config，也不改 ~/.npmrc。
func TestSetupCLIWritesProfileNpmrc(t *testing.T) {
	ts, admin := setupScriptServer(t)
	code, body := admin.do("POST", "/api/admin/connect/publish", map[string]bool{"force": true}, nil)
	expect(t, "发布接入插件", code, 200, body)
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	log := filepath.Join(root, "calls.log")
	record := `printf '%s %s\n' "$(basename "$0")" "$*" >> "$FAKE_LOG"` + "\n"
	for _, name := range []string{"npm", "node", "dsh", "pnpm"} {
		writeFakeExecutable(t, filepath.Join(bin, name), record)
	}
	writeFakeExecutable(t, filepath.Join(bin, "uname"), "printf 'Linux\\n'\n")
	writeFakeExecutable(t, filepath.Join(bin, "curl"), record+"cat >> \"$FAKE_LOG\"\n")
	home := filepath.Join(root, "home")
	dshHome := filepath.Join(root, "dsh-home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(root, "setup.sh")
	if err := os.WriteFile(scriptPath, []byte(getScript(t, ts.URL, "/setup.sh")), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", scriptPath, "--token", "ent_at_cli")
	cmd.Env = []string{"HOME=" + home, "DSH_HOME=" + dshHome, "DSH_PROFILES=web default", "PATH=" + bin + ":/usr/bin:/bin", "FAKE_LOG=" + log}
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("命令行脚本执行失败：%v\n%s", err, output)
	}
	calls, _ := os.ReadFile(log)
	if strings.Contains(string(calls), "npm config") {
		t.Fatalf("默认不应写全局 npm 配置：%s", calls)
	}
	// 令牌经 stdin 交给 curl，不出现在 curl 的参数里
	for _, line := range strings.Split(string(calls), "\n") {
		if strings.HasPrefix(line, "curl ") && strings.Contains(line, "ent_at_cli") {
			t.Fatalf("令牌出现在 curl 参数里：%s", line)
		}
	}
	if !strings.Contains(string(calls), `header = "Authorization: Bearer ent_at_cli"`) {
		t.Fatalf("curl 应从 stdin 读到令牌：%s", calls)
	}
	for _, profile := range []string{"web", "default"} {
		data, err := os.ReadFile(filepath.Join(dshHome, "profiles", profile, ".npmrc"))
		if err != nil {
			t.Fatalf("%s profile 没有 .npmrc：%v", profile, err)
		}
		if !strings.Contains(string(data), "@company:registry="+ts.URL+"/npm/") || !strings.Contains(string(data), ":_authToken=ent_at_cli") {
			t.Fatalf("%s profile 的 .npmrc 不对：%s", profile, data)
		}
		if !strings.Contains(string(calls), "dsh plugin --profile "+profile+" add @company/dsh-enterprise-connect@latest") {
			t.Fatalf("应在 %s profile 安装接入插件：%s", profile, calls)
		}
	}
	if _, err := os.Stat(filepath.Join(home, ".npmrc")); !os.IsNotExist(err) {
		t.Fatalf("不应创建 ~/.npmrc：%v", err)
	}
}

// 免登录的接入插件 tarball：只给当前包已发布的版本，/api/connect 返回带版本号的地址。
func TestConnectTarball(t *testing.T) {
	ts, admin := setupScriptServer(t)
	code, body := admin.do("POST", "/api/admin/connect/publish", map[string]bool{"force": true}, nil)
	expect(t, "发布接入插件", code, 200, body)
	code, body = admin.do("GET", "/api/connect", nil, nil)
	expect(t, "接入信息", code, 200, body)
	info := decodeAs[struct {
		Version    string `json:"version"`
		TarballURL string `json:"tarball_url"`
	}](t, body)
	if info.TarballURL != ts.URL+"/dl/connect/dsh-enterprise-connect-"+info.Version+".tgz" {
		t.Fatalf("tarball_url 不对：%+v", info)
	}
	resp, err := http.Get(info.TarballURL)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("匿名下载接入插件：%d %s", resp.StatusCode, raw)
	}
	files := untar(t, raw)
	if !strings.Contains(files["package/cordis.patch.yml"], "scopes:\n          - '@company'") {
		t.Fatalf("接入插件应带上企业作用域：%s", files["package/cordis.patch.yml"])
	}
	for _, path := range []string{"/dl/connect/dsh-enterprise-connect-9.9.9.tgz", "/dl/connect/other.tgz", "/dl/connect/dsh-enterprise-connect-.tgz"} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s 应返回 404，实际 %d", path, resp.StatusCode)
		}
	}
}

// 桌面端已登录员工使用设备 Bearer 令牌查询 GET /api/connect 应能正常拿到最新版本与下载链接。
func TestConnectInfoWithEmployeeBearerToken(t *testing.T) {
	f := newPrincipalFixture(t)
	code, body := f.admin.do("POST", "/api/admin/connect/publish", map[string]bool{"force": true}, nil)
	expect(t, "发布接入插件", code, http.StatusOK, body)

	emp := f.user(t, "desktop-emp", nil)
	f.token(t, emp.ID, "ent_at_desktop_connect", []string{rbac.ScopeModels, rbac.ScopeHub, rbac.ScopeRegistryRead}, nil, nil)
	f.token(t, emp.ID, "ent_at_models_only", []string{rbac.ScopeModels}, nil, nil)

	c := newClient(t, f.ts.URL)
	// 普通员工携带设备 Bearer 令牌可正常获取版本与 tarball_url
	code, body = c.do("GET", "/api/connect", nil, bearer("ent_at_desktop_connect"))
	expect(t, "员工设备令牌查接入插件版本", code, http.StatusOK, body)
	info := decodeAs[struct {
		Ready      bool   `json:"ready"`
		Package    string `json:"package"`
		Version    string `json:"version"`
		TarballURL string `json:"tarball_url"`
	}](t, body)
	if !info.Ready || info.Package == "" || info.Version == "" || info.TarballURL == "" {
		t.Fatalf("接入信息不完整：%+v", info)
	}

	// 无认证返回 401
	code, body = c.do("GET", "/api/connect", nil, nil)
	expect(t, "未登录访问 /api/connect", code, http.StatusUnauthorized, body)

	// 无效 Bearer 令牌返回 401 且带标准 token_invalid 错误码（供客户端识别/续期）
	code, body = c.do("GET", "/api/connect", nil, bearer("ent_at_nonexistent"))
	expect(t, "无效 Bearer 访问 /api/connect", code, http.StatusUnauthorized, body)
	if !strings.Contains(string(body), `"code":"token_invalid"`) {
		t.Fatalf("无效 Bearer 应返回 token_invalid：%s", body)
	}

	// 缺少 hub scope 的令牌返回 403
	code, body = c.do("GET", "/api/connect", nil, bearer("ent_at_models_only"))
	expect(t, "无 hub 权限访问 /api/connect", code, http.StatusForbidden, body)
}
