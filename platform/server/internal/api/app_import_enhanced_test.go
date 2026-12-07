package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestAppImportPreflightAdminCrossDeptAndUpgrade(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "超管登录", code, 200, body)

	// 创建目标部门，但不给超管自己挂任何部门任职
	code, body = admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "产品部"}, nil)
	expect(t, "新建产品部", code, 201, body)
	deptID := int64(decodeMap(t, body)["id"].(float64))

	appFile := map[string]any{
		"format":  "dsh-ent-app",
		"version": 1,
		"app": map[string]any{
			"slug": "product-brief",
			"spec": map[string]any{
				"title":       "产品周报助手",
				"description": "汇总每周迭代进展",
				"persona":     "你是产品周报助手。",
				"skills":      []string{"weekly-format"},
			},
		},
		"skills": []map[string]any{
			{
				"slug":  "weekly-format",
				"title": "周报模板",
				"spec": map[string]any{
					"title":       "周报模板",
					"description": "标准产品周报格式",
					"body":        "按进展、风险、下周计划三段输出。",
				},
			},
		},
	}

	// 1. 预检不落库
	code, body = admin.do("POST", "/api/hub/import/check", map[string]any{"file": appFile}, nil)
	expect(t, "导入预检", code, 200, body)
	logs, err := st.ListAudit(ctx, store.AuditFilter{Action: "app.import_check"})
	if err != nil || len(logs) != 1 || logs[0].ActorName != "admin" || logs[0].Detail["path"] != "/api/hub/import/check" {
		t.Fatalf("预检审计记录：%+v, %v", logs, err)
	}

	var chk struct {
		ExistingApp       any    `json:"existing_app"`
		SuggestedSlug     string `json:"suggested_slug"`
		CanUpgrade        bool   `json:"can_upgrade"`
		CanAdminAssignAny bool   `json:"can_admin_assign_any"`
		Report            []struct {
			Kind, Slug, Result, Note string
		} `json:"report"`
	}
	_ = json.Unmarshal(body, &chk)
	if !chk.CanAdminAssignAny || chk.CanUpgrade || chk.ExistingApp != nil || chk.SuggestedSlug != "product-brief" {
		t.Fatalf("预检结果不对：%s", body)
	}
	if len(chk.Report) != 1 || chk.Report[0].Result != "created" || !strings.Contains(chk.Report[0].Note, "归属部门") {
		t.Fatalf("依赖预检应提示授权给归属部门：%s", body)
	}

	// 2. 超管无任职直接跨部门导入并 submit=true
	code, body = admin.do("POST", "/api/hub/import", map[string]any{
		"file":                appFile,
		"owner_department_id": deptID,
		"submit":              true,
	}, nil)
	expect(t, "跨部门导入并直提审核", code, 201, body)
	var imp struct {
		Asset struct {
			ID                int64  `json:"id"`
			Slug              string `json:"slug"`
			OwnerDepartmentID int64  `json:"owner_department_id"`
		} `json:"asset"`
		Version int    `json:"version"`
		Mode    string `json:"mode"`
		Status  string `json:"status"`
	}
	_ = json.Unmarshal(body, &imp)
	if imp.Asset.Slug != "product-brief" || imp.Asset.OwnerDepartmentID != deptID || imp.Status != "pending" || imp.Version != 1 || imp.Mode != "create" {
		t.Fatalf("导入结果不对：%s", body)
	}

	// 核验伴随新建的依赖技能已授权给目标归属部门（而不是仅自己可见）
	sk, err := st.GetAssetBySlug(ctx, "weekly-format")
	if err != nil {
		t.Fatalf("依赖技能未创建：%v", err)
	}
	if len(sk.Scope.DepartmentRules) != 1 || sk.Scope.DepartmentRules[0].DepartmentID != deptID {
		t.Fatalf("管理员导入的依赖技能应授权给归属部门 #%d，实际 scope=%+v", deptID, sk.Scope)
	}

	// 3. 再次预检应识别出同名应用可升级
	code, body = admin.do("POST", "/api/hub/import/check", map[string]any{"file": appFile}, nil)
	expect(t, "二次预检", code, 200, body)
	var chk2 struct {
		ExistingApp *struct {
			ID      int64 `json:"id"`
			Pending int   `json:"pending"`
		} `json:"existing_app"`
		SuggestedSlug string `json:"suggested_slug"`
		CanUpgrade    bool   `json:"can_upgrade"`
	}
	_ = json.Unmarshal(body, &chk2)
	if chk2.ExistingApp == nil || chk2.ExistingApp.ID != imp.Asset.ID || !chk2.CanUpgrade || chk2.SuggestedSlug != "product-brief-2" {
		t.Fatalf("二次预检应识别已有应用并支持升级：%s", body)
	}

	// 4. 以 mode=upgrade 导入为同一应用的第 2 版草稿
	appFile["app"].(map[string]any)["spec"].(map[string]any)["description"] = "第二版说明"
	code, body = admin.do("POST", "/api/hub/import", map[string]any{
		"file": appFile,
		"mode": "upgrade",
	}, nil)
	expect(t, "升级为新版本", code, 201, body)
	var upg struct {
		Asset struct {
			ID   int64  `json:"id"`
			Slug string `json:"slug"`
		} `json:"asset"`
		Version int    `json:"version"`
		Mode    string `json:"mode"`
		Status  string `json:"status"`
	}
	_ = json.Unmarshal(body, &upg)
	if upg.Asset.ID != imp.Asset.ID || upg.Asset.Slug != "product-brief" || upg.Version != 2 || upg.Mode != "upgrade" || upg.Status != "draft" {
		t.Fatalf("升级导入结果不对：%s", body)
	}
}

func TestDSHOfficialPackageImportAndIndex(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "超管登录", code, 200, body)

	// 1. upstream/feed 始终包含 DSH 官方可选包清单
	code, body = admin.do("GET", "/api/admin/upstream/feed", nil, nil)
	expect(t, "查官方与上游目录", code, 200, body)
	var feed struct {
		Official []struct {
			Name     string `json:"name"`
			Official bool   `json:"official"`
		} `json:"official"`
	}
	_ = json.Unmarshal(body, &feed)
	foundTerminal := false
	for _, it := range feed.Official {
		if it.Name == "@deepseek-ai/dsh-experimental-terminal-bundle" && it.Official {
			foundTerminal = true
		}
	}
	if !foundTerminal {
		t.Fatalf("upstream/feed 应返回 DSH 官方可选组合包：%s", body)
	}

	// 2. 预检 DSH 官方可选包 .tgz（allow_external=1）应放行并报告缺失依赖
	officialPkg := pluginPkg("@deepseek-ai/dsh-experimental-terminal-bundle", "0.2.2", map[string]any{
		"description": "Terminal bundle",
		"dependencies": map[string]any{
			"@deepseek-ai/dsh-tool-terminal": "^0.2.2",
		},
	})
	officialTgz := makeTgz(t, officialPkg, bundleFile)
	code, body = admin.doRaw("POST", "/api/me/packages/check?allow_external=1&publish=1", officialTgz, "application/octet-stream")
	expect(t, "预检 DSH 官方包", code, 200, body)
	var chk struct {
		CanSubmit     bool     `json:"can_submit"`
		WillPublish   bool     `json:"will_publish"`
		IsOfficialDSH bool     `json:"is_official_dsh"`
		MissingDeps   []string `json:"missing_deps"`
	}
	_ = json.Unmarshal(body, &chk)
	if !chk.CanSubmit || !chk.WillPublish || !chk.IsOfficialDSH || !slices.Contains(chk.MissingDeps, "@deepseek-ai/dsh-tool-terminal") {
		t.Fatalf("DSH 官方包预检结果不对：%s", body)
	}

	// 3. 底座核心包 @deepseek-ai/dsh-base 即使 allow_external=1 也应拒绝
	coreTgz := makeTgz(t, pluginPkg("@deepseek-ai/dsh-base", "0.2.2", nil), bundleFile)
	code, body = admin.doRaw("POST", "/api/me/packages/check?allow_external=1", coreTgz, "application/octet-stream")
	expect(t, "预检核心底座包", code, 200, body)
	if !strings.Contains(string(body), `"key":"builtin"`) {
		t.Fatalf("核心底座包应返回 builtin 冲突：%s", body)
	}

	// 4. 上传 DSH 官方包并直接上架，再核验 dsh-index.json 正常导出且带 official 标签
	code, body = admin.doRaw("POST", "/api/me/packages?allow_external=1&publish=1", officialTgz, "application/octet-stream")
	expect(t, "上传 DSH 官方包", code, 201, body)
	if !strings.Contains(string(body), `"status":"published"`) {
		t.Fatalf("应直接上架：%s", body)
	}

	code, body = admin.do("GET", "/index/dsh-index.json", nil, nil)
	expect(t, "拉取客户端插件索引", code, 200, body)
	var idx struct {
		Plugins []struct {
			Name     string `json:"name"`
			Metadata struct {
				Labels []string `json:"labels"`
			} `json:"metadata"`
		} `json:"plugins"`
	}
	_ = json.Unmarshal(body, &idx)
	indexed := false
	for _, p := range idx.Plugins {
		if p.Name == "@deepseek-ai/dsh-experimental-terminal-bundle" {
			if !slices.Contains(p.Metadata.Labels, "official") {
				t.Fatalf("DSH 官方包应带 official 标签：%+v", p.Metadata.Labels)
			}
			indexed = true
		}
	}
	if !indexed {
		t.Fatalf("dsh-index.json 未包含已上架的 DSH 官方包：%s", body)
	}
}

func TestDshMarketFormat1LocalizedFeed(t *testing.T) {
	// 模拟 dsh-market / dsh.so 的 Format-1 多语言对象索引（含降序版本与 git-only 条目）
	mockMarket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"format": 1,
			"title": {"en": "Awesome DSH Plugin", "zh": "Awesome DSH Plugin 插件精选"},
			"plugins": [
				{
					"name": "dsh-plan-note",
					"title": {"en": "Plan Note", "zh": "计划评审批注"},
					"description": {"en": "Inline annotations", "zh": "给 DSH 计划评审加选区批注"},
					"author": "0-0-user",
					"repository": {"url": "https://github.com/0-0-user/dsh-plan-note"},
					"metadata": {"category": "tools", "labels": ["featured"], "sortKeys": {"stars": 88}},
					"versions": [
						{"version": "0.2.0", "publishTimestamp": 1794238700, "source": {"type": "npm"}},
						{"version": "0.1.0", "publishTimestamp": 1794238600, "source": {"type": "npm"}}
					]
				},
				{
					"name": "dsh-git-only-demo",
					"title": "Git Only Demo",
					"description": {"zh": "仅 Git 源的示例"},
					"versions": [
						{"version": "1.0.0", "publishTimestamp": 1794238600, "source": {"type": "git"}}
					]
				}
			]
		}`))
	}))
	defer mockMarket.Close()

	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir(), NpmUpstream: mockMarket.Client()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "超管登录", code, 200, body)

	code, body = admin.do("GET", "/api/admin/upstream/feed?index_url="+url.QueryEscape(mockMarket.URL+"/index.json"), nil, nil)
	expect(t, "拉取多语言 Format-1 市场目录", code, 200, body)

	var resp struct {
		Source  string `json:"source"`
		Sources []struct {
			ID string `json:"id"`
		} `json:"sources"`
		Plugins []struct {
			Name        string `json:"name"`
			Title       string `json:"title"`
			Description string `json:"description"`
			Version     string `json:"version"`
			SourceType  string `json:"source_type"`
			Featured    bool   `json:"featured"`
		} `json:"plugins"`
	}
	_ = json.Unmarshal(body, &resp)
	if resp.Source != "custom" || len(resp.Plugins) != 2 {
		t.Fatalf("应解析出 2 个插件：%s", body)
	}
	hasDshMarketSource := false
	for _, s := range resp.Sources {
		if s.ID == "dsh-market" {
			hasDshMarketSource = true
		}
	}
	if !hasDshMarketSource {
		t.Fatalf("内置 sources 应包含 dsh-market：%s", body)
	}
	p0 := resp.Plugins[0]
	if p0.Name != "dsh-plan-note" || p0.Title != "计划评审批注" || p0.Description != "给 DSH 计划评审加选区批注" || p0.Version != "0.2.0" || p0.SourceType != "npm" || !p0.Featured {
		t.Fatalf("多语言与降序版本解析不对：%+v", p0)
	}
	p1 := resp.Plugins[1]
	if p1.Name != "dsh-git-only-demo" || p1.SourceType != "git" {
		t.Fatalf("git-only 源识别不对：%+v", p1)
	}
}

func TestNeigongMarketCuratedFeedOnlineAndOffline(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "超管登录", code, 200, body)

	checkFeed := func(label string) {
		code, body := admin.do("GET", "/api/admin/upstream/feed?source=neigong-market", nil, nil)
		expect(t, label, code, 200, body)
		var resp struct {
			Source    string `json:"source"`
			SourceURL string `json:"source_url"`
			Disabled  bool   `json:"disabled"`
			Sources   []struct {
				ID string `json:"id"`
			} `json:"sources"`
			Industries []struct {
				ID string `json:"id"`
			} `json:"industries"`
			Packs []struct {
				ID       string   `json:"id"`
				Industry string   `json:"industry"`
				Plugins  []string `json:"plugins"`
			} `json:"packs"`
			Plugins []struct {
				Name           string   `json:"name"`
				Version        string   `json:"version"`
				Trust          string   `json:"trust"`
				Industries     []string `json:"industries"`
				CuratedOffline *bool    `json:"curated_offline"`
				AuditSHA256    string   `json:"audit_sha256"`
				Rationale      *struct {
					Zh string `json:"zh"`
					En string `json:"en"`
				} `json:"rationale"`
			} `json:"plugins"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			t.Fatalf("%s JSON 解析失败：%v", label, err)
		}
		if resp.Disabled || resp.Source != "neigong-market" || resp.SourceURL != "embedded://neigong-market" {
			t.Fatalf("%s 源状态不对：%s", label, body)
		}
		if len(resp.Sources) == 0 || resp.Sources[0].ID != "neigong-market" {
			t.Fatalf("%s 内功台严选应排在 sources 第一位：%+v", label, resp.Sources)
		}
		if len(resp.Industries) != 4 || len(resp.Packs) != 4 {
			t.Fatalf("%s 应返回 4 个行业与 4 个装机包，实际 industries=%d packs=%d", label, len(resp.Industries), len(resp.Packs))
		}
		if len(resp.Plugins) < 20 {
			t.Fatalf("%s 严选插件数量异常：%d", label, len(resp.Plugins))
		}
		pluginNames := map[string]bool{}
		for _, p := range resp.Plugins {
			pluginNames[p.Name] = true
			if p.Version == "" || (p.Trust != "L1" && p.Trust != "L2" && p.Trust != "L3") || len(p.Industries) == 0 || len(p.AuditSHA256) != 64 || p.Rationale == nil || p.Rationale.Zh == "" {
				t.Fatalf("%s 插件严选元数据不完整：%+v", label, p)
			}
		}
		for _, pk := range resp.Packs {
			if len(pk.Plugins) == 0 {
				t.Fatalf("%s 装机包 %s 不应为空", label, pk.ID)
			}
			for _, name := range pk.Plugins {
				if !pluginNames[name] {
					t.Fatalf("%s 装机包 %s 引用了不在目录中的插件 %s", label, pk.ID, name)
				}
			}
		}
	}

	// 1. 在线模式下返回完整严选目录与行业装机包
	checkFeed("在线模式拉取 neigong-market")

	// 2. 切换为纯离线模式后仍可直接浏览内嵌的 neigong-market 严选目录
	code, body = admin.do("PUT", "/api/admin/settings", map[string]any{
		"upstream": map[string]any{"mode": "offline"},
	}, nil)
	expect(t, "切至离线模式", code, 200, body)
	checkFeed("离线模式拉取 neigong-market")
}
