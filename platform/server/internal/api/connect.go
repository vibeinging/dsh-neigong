package api

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// Agent 接入应用：dsh-neigong 按企业设置生成一个 Agent 组合包 <主作用域>/dsh-enterprise-connect，发布到自己的 npm 源。
// 员工 `dsh plugin --profile web add <主作用域>/dsh-enterprise-connect` 一次，之后技能、提示词、微应用、
// 企业连接与必装应用都由 dsh-neigong 按人下发。内容（地址、模型、开关）变了就自动发一个新版本。

//go:embed connectpkg/index.js
var connectIndexJS []byte

//go:embed connectpkg/client.js
var connectClientJS []byte

//go:embed connectpkg/client-manifest.json
var connectClientManifest json.RawMessage

//go:embed connectpkg
var connectAssets embed.FS

const (
	connectStateKey  = "connect_bundle"
	connectTokenEnv  = "ENT_TOKEN"
	connectProfile   = "web"
	connectSkillRank = 350
)

type connectState struct {
	Package     string    `json:"package"`
	Version     string    `json:"version"`
	Hash        string    `json:"hash"`
	BaseURL     string    `json:"base_url"`
	PublishedAt time.Time `json:"published_at"`
	Error       string    `json:"error,omitempty"`
}

// connectPackage 是接入应用的包名。
func connectPackage(set *store.AppSettings) string { return set.Scope + "/" + registry.ConnectName }

// connectBase 是写进应用的 dsh-neigong 地址：系统设置里的访问地址，其次启动参数 DSH_NEIGONG_PUBLIC_URL，
// 再次按当前请求推断（后台任务没有请求，就不生成）。
func (s *Server) connectBase(ctx context.Context, r *http.Request) (string, error) {
	set, err := s.appSettings(ctx)
	if err != nil {
		return "", err
	}
	switch {
	case set.BaseURL != "":
		return set.BaseURL, nil
	case s.opts.PublicURL != "":
		return s.opts.PublicURL, nil
	case r != nil:
		return s.publicBase(r), nil
	}
	return "", errors.New("还不知道员工访问 dsh-neigong 的地址：请在系统设置里填写「访问地址」")
}

func yamlQuote(v string) string { return "'" + strings.ReplaceAll(v, "'", "''") + "'" }

// buildConnect 生成接入应用的文件内容与内容摘要（摘要不含版本号）。
func (s *Server) buildConnect(ctx context.Context, base, version string) (string, map[string][]byte, string, error) {
	set, err := s.appSettings(ctx)
	if err != nil {
		return "", nil, "", err
	}
	pkg := connectPackage(set)
	server := s.mcpServerNameCtx(ctx)
	org := strings.TrimSpace(set.OrgName)
	if org == "" {
		org = "企业"
	}

	var p strings.Builder
	fmt.Fprintf(&p, "# %s 的 Agent 接入组合包，由 dsh-neigong（%s）生成，请勿手改。\n", org, base)
	p.WriteString("- id: dsh-enterprise-connect\n  name: '@deepseek-ai/dsh-enterprise-connect'\n  disabled: true\n")
	if set.Connect.Market {
		p.WriteString("- id: plugin-market\n  name: '@deepseek-ai/dsh-plugin-market'\n  disabled: true\n- id: ui-plugin-market\n  name: '@deepseek-ai/dsh-client-ui-plugin-market'\n  disabled: true\n")
	}
	p.WriteString("- insert:\n")
	fmt.Fprintf(&p, "    - id: ent-enterprise-connect\n      name: %s\n      config:\n", yamlQuote(pkg))
	fmt.Fprintf(&p, "        base: %s\n        org: %s\n        serverName: %s\n        tokenRef: %s\n        autoInstall: %t\n        pollSeconds: %d\n        version: %s\n",
		yamlQuote(base), yamlQuote(org), yamlQuote(server), connectTokenEnv, set.Connect.InstallRequired, set.Connect.PollSeconds, yamlQuote(version))
	// 应用把这些作用域与令牌写进所在 profile 的 .npmrc，必装应用与升级才能从 dsh-neigong 安装
	p.WriteString("        scopes:\n")
	for _, scope := range set.CompanyScopes() {
		fmt.Fprintf(&p, "          - %s\n", yamlQuote(scope))
	}
	if set.Connect.Market {
		p.WriteString("    - id: ent-enterprise-market\n      name: '@deepseek-ai/dsh-plugin-market'\n      disabled: !!js \"!ctx.get('profileContext')\"\n")
		fmt.Fprintf(&p, "      config:\n        indexes:\n          - %s\n", yamlQuote(base+"/index/dsh-index.json"))
		p.WriteString("    - id: ent-enterprise-market-ui\n      name: '@deepseek-ai/dsh-client-ui-plugin-market'\n")
	}
	// 企业品牌不再接管 Agent 终端的外观（dsh-neigong 只保留网页自己的 logo），因此不需要关掉官方品牌应用，
	// 应用包内容也不随品牌开关变化，管理员开关品牌不用员工更新应用。
	// 有微应用的工作台要嵌网页时，打开官方浏览器标签页；没有就不动员工的 Agent 设置
	web, err := s.anyLiveWebPane(ctx)
	if err != nil {
		return "", nil, "", err
	}
	if web {
		p.WriteString("- id: ui-sidebar-browser\n  disabled: false\n")
	}
	var models []store.PublicModel
	if set.Connect.Model {
		models, err = s.store.PublicModels(ctx)
		if err != nil {
			return "", nil, "", err
		}
	}
	if len(models) > 0 {
		def := set.Connect.DefaultModel
		if !slices.ContainsFunc(models, func(m store.PublicModel) bool { return m.Name == def }) {
			def = models[0].Name
		}
		fmt.Fprintf(&p, "- id: llm-pi-ai\n  config:\n    providers:\n      dsh-neigong:\n        apiKeyEnv: %s\n        api: openai-completions\n        baseURL: %s\n        headers:\n          X-Ent-Client: %s\n          X-Ent-Host: !!js \"process.versions.electron ? ((process.env.DSH_NEIGONG_DESKTOP === '1' || process.env.DSH_DESKTOP_VERSION) ? 'neigong-desktop/' : 'dsh-desktop/') + (process.env.DSH_DESKTOP_VERSION || process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || 'unknown') + (process.platform === 'darwin' ? (process.arch === 'arm64' ? '/mac-arm64' : process.arch === 'x64' ? '/mac-x64' : '') : process.platform === 'win32' ? '/win-x64' : '') : 'cli'\"\n        models:\n",
			connectTokenEnv, yamlQuote(base+"/v1"), yamlQuote("dsh-enterprise-connect/"+version))
		for _, m := range models {
			writeConnectModel(&p, m)
		}
		fmt.Fprintf(&p, "- id: agent-default-model\n  config:\n    provider: dsh-neigong\n    model: %s\n", yamlQuote(def))
	}
	patch := []byte(p.String())

	readme := fmt.Sprintf(`# %s · Agent 接入应用

由 dsh-neigong 生成。装上之后，Agent 会：

- 加载 %s 在能力中心下发给你的技能、提示词与微应用（在 Agent 里用 /名字 调用）；
- 接入企业系统：工具名以 mcp__%s__ 开头，dsh-neigong 按你的权限转发并记录；
%s%s- 自动安装企业设为「自动安装」的应用。

在 PC 客户端工作台登录后，令牌保存在凭据库（%s）；CI 也可在 .env 中手动设置同名变量。

dsh-neigong：%s
`, org, org, server,
		map[bool]string{true: "- 在插件页的「发现」里列出企业应用索引；\n"}[set.Connect.Market],
		map[bool]string{true: "- 通过 dsh-neigong 的模型网关调用模型（额度按账号计算）；\n"}[len(models) > 0],
		connectTokenEnv, base)

	clientJS := bytes.ReplaceAll(connectClientJS, []byte("__ENT_CONNECT_PACKAGE__"), []byte(pkg))
	files := map[string][]byte{"index.js": connectIndexJS, "client.js": clientJS, "cordis.patch.yml": patch, "README.md": []byte(readme)}
	images, err := connectAssets.ReadDir("connectpkg/assets")
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", nil, "", err
	}
	for _, image := range images {
		if image.IsDir() || strings.HasPrefix(image.Name(), ".") {
			continue
		}
		data, err := connectAssets.ReadFile("connectpkg/assets/" + image.Name())
		if err != nil {
			return "", nil, "", err
		}
		files["lib/assets/"+image.Name()] = data
	}
	h := sha256.New()
	h.Write(connectClientManifest)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		content := files[name]
		if name == "cordis.patch.yml" {
			content = bytes.ReplaceAll(content, []byte(version), []byte(""))
		}
		fmt.Fprintf(h, "%s\x00%d\x00", name, len(content))
		h.Write(content)
	}
	return pkg, files, hex.EncodeToString(h.Sum(nil))[:16], nil
}

func writeConnectModel(out *strings.Builder, model store.PublicModel) {
	fmt.Fprintf(out, "          - id: %s\n", yamlQuote(model.Name))
	if model.DisplayName != "" {
		value, _ := json.Marshal(model.DisplayName)
		fmt.Fprintf(out, "            name: %s\n", value)
	}
	c := model.Capabilities
	if len(c.InputModalities) > 0 {
		value, _ := json.Marshal(c.InputModalities)
		fmt.Fprintf(out, "            input: %s\n", value)
	}
	if len(c.Reasoning) > 0 {
		value := new(bytes.Buffer)
		if json.Compact(value, c.Reasoning) == nil {
			fmt.Fprintf(out, "            reasoningEfforts: %s\n", value.Bytes())
		}
	}
	if c.ContextWindow != nil {
		fmt.Fprintf(out, "            contextWindow: %d\n", *c.ContextWindow)
	}
	if c.MaxOutputTokens != nil {
		fmt.Fprintf(out, "            maxTokens: %d\n", *c.MaxOutputTokens)
	}
}

func connectManifest(pkg, version, org string) []byte {
	hasAssets := false
	if images, err := connectAssets.ReadDir("connectpkg/assets"); err == nil {
		for _, image := range images {
			if !image.IsDir() && !strings.HasPrefix(image.Name(), ".") {
				hasAssets = true
				break
			}
		}
	}
	pkgFiles := []string{"index.js", "client.js", "cordis.patch.yml", "README.md"}
	exports := map[string]any{
		".":              map[string]any{"default": "./index.js"},
		"./client":       map[string]any{"default": "./client.js"},
		"./package.json": "./package.json",
	}
	if hasAssets {
		pkgFiles = append(pkgFiles, "lib/assets")
		exports["./assets/*"] = "./lib/assets/*"
	}
	m := map[string]any{
		"name":        pkg,
		"version":     version,
		"description": org + " 的 Agent 接入应用：企业技能、提示词、微应用、企业连接与模型",
		"type":        "module",
		"main":        "index.js",
		"license":     "UNLICENSED",
		"files":       pkgFiles,
		"keywords":    []string{"connect-plugin", "dsh-neigong"},
		"exports":     exports,
		"dsh": map[string]any{
			"bundle": map[string]any{"patch": "./cordis.patch.yml"},
			"client": connectClientManifest,
		},
		"dsh-neigong": map[string]any{"title": "Agent 接入应用", "category": "tools", "kind": "connector"},
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	return append(b, '\n')
}

func tarGz(files map[string][]byte) ([]byte, error) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	// package.json 放第一个，其余按名字
	slices.SortFunc(names, func(a, b string) int {
		if a == "package.json" {
			return -1
		}
		if b == "package.json" {
			return 1
		}
		return strings.Compare(a, b)
	})
	mtime := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, n := range names {
		if err := tw.WriteHeader(&tar.Header{Name: "package/" + n, Mode: 0o644, Size: int64(len(files[n])), ModTime: mtime, Typeflag: tar.TypeReg}); err != nil {
			return nil, err
		}
		if _, err := tw.Write(files[n]); err != nil {
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// nextConnectVersion 取 1.0.N 里还没用过的下一个 N（被驳回或下架的版本号也不能复用）。
func (s *Server) nextConnectVersion(ctx context.Context, pkg string) (string, error) {
	vs, err := s.store.ListVersions(ctx, pkg)
	if err != nil {
		return "", err
	}
	n := 0
	for _, v := range vs {
		if rest, ok := strings.CutPrefix(v.Version, "1.0."); ok {
			if x, err := strconv.Atoi(rest); err == nil && x > n {
				n = x
			}
		}
	}
	return "1.0." + strconv.Itoa(n+1), nil
}

// ensureConnect 内容变了（或 force）就发布新版本。返回最新状态。
func (s *Server) ensureConnect(ctx context.Context, r *http.Request, force bool, by int64) (*connectState, error) {
	// 网页上点发布与后台检查可能同时进来：两边会算出同一个新版本号，输的一方发布失败后
	// 把读到的旧状态连同错误写回，接入应用就短暂显示成「未发布」。串行执行，后到的直接看到已发布的状态。
	s.connectMu.Lock()
	defer s.connectMu.Unlock()
	if s.registry == nil {
		return nil, errors.New("npm 源不可用")
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		return nil, err
	}
	var st connectState
	if _, err := s.store.GetSettingJSON(ctx, connectStateKey, &st); err != nil {
		return nil, err
	}
	if !set.Connect.Enabled {
		return &st, nil
	}
	base, err := s.connectBase(ctx, r)
	if err != nil {
		st.Error = err.Error()
		return &st, nil
	}
	pkg := connectPackage(set)
	version, err := s.nextConnectVersion(ctx, pkg)
	if err != nil {
		return nil, err
	}
	pkg, files, hash, err := s.buildConnect(ctx, base, version)
	if err != nil {
		return nil, err
	}
	if !force && st.Package == pkg && st.Hash == hash && st.Error == "" {
		if v, err := s.store.GetVersion(ctx, pkg, st.Version); err == nil && v.Status == store.StatusPublished {
			return &st, nil
		}
	}
	org := strings.TrimSpace(set.OrgName)
	if org == "" {
		org = "企业"
	}
	manifest := connectManifest(pkg, version, org)
	files["package.json"] = manifest
	tgz, err := tarGz(files)
	if err != nil {
		return nil, err
	}
	doc := &registry.PublishDoc{
		Name:     pkg,
		DistTags: map[string]string{"latest": version},
		Versions: map[string]json.RawMessage{version: manifest},
		Readme:   string(files["README.md"]),
	}
	doc.Attachments = map[string]struct {
		ContentType string `json:"content_type"`
		Data        string `json:"data"`
		Length      int64  `json:"length"`
	}{registry.TarballFile(pkg, version): {ContentType: "application/octet-stream", Data: base64.StdEncoding.EncodeToString(tgz), Length: int64(len(tgz))}}
	if _, err := s.registry.Publish(ctx, registry.Publisher{UserID: by, Username: "dsh-neigong", Manager: true, AutoPublish: true}, doc); err != nil {
		st.Error = err.Error()
		_ = s.store.PutSettingJSON(ctx, connectStateKey, st, by)
		return &st, nil
	}
	featured := true
	_ = s.store.UpdatePackageCatalog(ctx, pkg, store.CatalogPatch{Featured: &featured})
	st = connectState{Package: pkg, Version: version, Hash: hash, BaseURL: base, PublishedAt: time.Now().UTC()}
	if err := s.store.PutSettingJSON(ctx, connectStateKey, st, by); err != nil {
		return nil, err
	}
	s.log.Info("已发布 Agent 接入应用", "package", pkg, "version", version)
	if r != nil {
		s.audit(r, auditConnectPublish, pkg+"@"+version, map[string]any{"base_url": base})
	} else {
		s.auditSystem(ctx, auditConnectPublish, pkg+"@"+version, map[string]any{"base_url": base})
	}
	return &st, nil
}

// kickConnect 让后台在设置或模型变化后检查一次接入应用（合并短时间内的多次触发）。
func (s *Server) kickConnect() {
	select {
	case s.connectKick <- struct{}{}:
	default:
	}
}

// runConnect 启动时与每次被触发时检查接入应用是否需要发新版本。
func (s *Server) runConnect(ctx context.Context) {
	check := func() {
		if _, err := s.ensureConnect(ctx, nil, false, 0); err != nil {
			s.log.Warn("检查 Agent 接入应用失败", "err", err)
		}
	}
	check()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.connectKick:
			// 等一会儿，把连续的修改合成一次发布
			select {
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
			}
			check()
		}
	}
}

type connectInfo struct {
	Package    string `json:"package"`
	Version    string `json:"version"`
	Ready      bool   `json:"ready"`
	Enabled    bool   `json:"enabled"`
	TokenEnv   string `json:"token_env"`
	Profile    string `json:"profile"`
	ServerName string `json:"server_name"`
	// TarballURL 是免登录的安装地址：在 Agent 插件页直接粘贴，不需要先配置 npm 源
	TarballURL string `json:"tarball_url,omitempty"`
	Error      string `json:"error,omitempty"`
}

// requireConnectReader 允许网页会话，或已登录员工通过桌面端/CLI 携带接入 Bearer 令牌查询接入插件版本。
func (s *Server) requireConnectReader(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			p, ok := s.entPrincipal(w, r)
			if !ok {
				return
			}
			s.recordTokenUse(r, p)
			next.ServeHTTP(w, r.WithContext(withUser(r.Context(), p.User, p.Access)))
			return
		}
		s.requireUser(next).ServeHTTP(w, r)
	})
}

// GET /api/connect：接入指南用，告诉员工装哪个包、令牌写进哪个环境变量。
func (s *Server) handleConnectInfo(w http.ResponseWriter, r *http.Request) {
	set, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	info, err := s.connectInfoFor(r.Context(), r, set)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

// GET /api/admin/connect：接入应用的发布状态。
func (s *Server) handleAdminConnect(w http.ResponseWriter, r *http.Request) {
	var st connectState
	if _, err := s.store.GetSettingJSON(r.Context(), connectStateKey, &st); err != nil {
		s.internalErr(w, r, err)
		return
	}
	resp := map[string]any{"state": st}
	if base, err := s.connectBase(r.Context(), r); err == nil {
		if pkg, files, hash, err := s.buildConnect(r.Context(), base, st.Version); err == nil {
			resp["package"], resp["stale"], resp["patch"] = pkg, hash != st.Hash || pkg != st.Package, string(files["cordis.patch.yml"])
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

// POST /api/admin/connect/publish：立即生成并发布（内容没变时不发，除非 force）。
func (s *Server) handlePublishConnect(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Force bool `json:"force"`
	}
	if r.ContentLength > 0 && !readJSON(w, r, &req) {
		return
	}
	st, err := s.ensureConnect(r.Context(), r, req.Force, currentUser(r).ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func connectTarballFile(version string) string { return "dsh-enterprise-connect-" + version + ".tgz" }

// GET /dl/connect/dsh-enterprise-connect-<版本>.tgz：免登录下载接入应用，员工在 Agent 插件页粘贴这个地址即可安装，
// 不用先配置 npm 源。包里只有 dsh-neigong 地址、组织名、作用域与模型名，没有凭据；应用登录后自己写好
// profile 的 .npmrc，之后的升级与必装应用都走 npm 源。地址带版本号：pnpm 按地址记录完整性校验值，
// 同一地址换内容会让重装失败。只提供当前接入应用已发布的版本。
func (s *Server) handleConnectTarball(w http.ResponseWriter, r *http.Request) {
	if s.registry == nil {
		writeErr(w, http.StatusServiceUnavailable, "npm 源不可用")
		return
	}
	set, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	file := r.PathValue("file")
	version, ok := strings.CutPrefix(file, "dsh-enterprise-connect-")
	version, ok2 := strings.CutSuffix(version, ".tgz")
	if !set.Connect.Enabled || !ok || !ok2 || version == "" {
		writeErr(w, http.StatusNotFound, "没有这个接入应用")
		return
	}
	pkg := connectPackage(set)
	if meta, err := s.store.GetVersion(r.Context(), pkg, version); err != nil || meta.Status != store.StatusPublished {
		writeErr(w, http.StatusNotFound, "没有这个接入应用版本")
		return
	}
	f, v, err := s.registry.Tarball(r.Context(), pkg, version)
	if err != nil {
		s.registryErr(w, r, err)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("ETag", `"`+v.Shasum+`"`)
	http.ServeContent(w, r, file, v.CreatedAt, f)
}
