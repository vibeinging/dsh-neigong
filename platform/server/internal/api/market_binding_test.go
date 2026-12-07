package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestOptionalMarketBindingLifecycle(t *testing.T) {
	var outboundHits atomic.Int32
	const expectedToken = "ngm_0123456789abcdef0123456789abcdef"

	mockMarket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		outboundHits.Add(1)
		gotAuth := r.Header.Get("Authorization")
		bound := gotAuth == "Bearer "+expectedToken

		switch r.URL.Path {
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"service":       "neigong-market",
				"version":       "0.1.0",
				"name":          map[string]string{"zh": "内功台测试市场", "en": "Test Market"},
				"counts":        map[string]int{"plugins": 1, "templates": 1, "skills": 1, "packs": 1},
				"binding": map[string]any{
					"bound":   bound,
					"orgName": "星河集团",
					"tier":    map[bool]string{true: "enterprise", false: "free"}[bound],
				},
			})
		case "/index.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"format": 1,
				"metadata": map[string]any{
					"generatedAt": "2026-12-06T00:00:00Z",
				},
				"plugins": []any{
					map[string]any{
						"name":        "dsh-remote-curated-pkg",
						"title":       "远端严选插件",
						"description": "来自独立市场的严选更新",
						"metadata": map[string]any{
							"category": "tools",
							"neigong": map[string]any{
								"industries":   []string{"traditional-enterprise"},
								"trust":        "L2",
								"offlineReady": true,
								"sha256":       "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							},
						},
						"versions": []any{
							map[string]any{"version": "2.0.0", "source": map[string]string{"type": "npm"}},
						},
					},
				},
			})
		case "/packs.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"industries": []any{
					map[string]any{
						"id":      "traditional-enterprise",
						"label":   map[string]string{"zh": "远端行业", "en": "Remote Industry"},
						"tagline": map[string]string{"zh": "远端装机", "en": "Remote Pack"},
					},
				},
				"packs": []any{
					map[string]any{
						"id":        "pack-remote-1",
						"industry":  "traditional-enterprise",
						"title":     map[string]string{"zh": "远端装机包", "en": "Remote Pack"},
						"summary":   map[string]string{"zh": "远端下发的最新行业包", "en": "Remote starter pack"},
						"plugins":   []string{"dsh-remote-curated-pkg"},
						"templates": []string{"remote-contract-desk"},
						"skills":    []string{"remote-audit-skill"},
					},
				},
			})
		case "/templates.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"templates": []any{
					map[string]any{
						"slug":         "remote-contract-desk",
						"title":        map[string]string{"zh": "远端合同审查台", "en": "Remote Contract Desk"},
						"description":  map[string]string{"zh": "来自独立市场的微应用模板", "en": "Template from market"},
						"trust":        "L2",
						"tier":         "enterprise",
						"offlineReady": true,
						"locked":       !bound,
						"version":      "1.0.0",
						"sha256":       "bbbbbbbb",
					},
				},
			})
		case "/skills.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"skills": []any{
					map[string]any{
						"slug":         "remote-audit-skill",
						"title":        map[string]string{"zh": "远端审计技能", "en": "Remote Audit Skill"},
						"description":  map[string]string{"zh": "来自独立市场的企业技能", "en": "Skill from market"},
						"trust":        "L2",
						"tier":         "free",
						"offlineReady": true,
						"locked":       false,
						"version":      "1.0.0",
						"sha256":       "cccccccc",
					},
				},
			})
		case "/revocations.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"items": []any{
					map[string]any{
						"id":            1,
						"kind":          "plugin",
						"slug":          "dsh-bad-local-pkg",
						"versionRange":  "*",
						"severity":      "critical",
						"reason":        "存在未鉴权本地路由风险",
					},
				},
			})
		case "/downloads/templates/remote-contract-desk":
			if !bound {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"format":  "dsh-ent-app",
				"version": 1,
				"app": map[string]any{
					"slug": "remote-contract-desk",
					"spec": map[string]any{
						"title":       "远端合同审查台",
						"description": "自动化合同审查",
						"persona":     "你是合同审查助手。",
					},
				},
			})
		case "/downloads/skills/remote-audit-skill":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"title":       "远端审计技能",
				"description": "自动化审计清单",
				"when_to_use": "审计时",
				"body":        "# 审计清单\n1. 检查权限",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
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
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "登录", code, 200, body)

	// 创建目标部门
	code, body = admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "采购部"}, nil)
	expect(t, "创建部门", code, 201, body)
	deptID := int64(decodeMap(t, body)["id"].(float64))

	// 预先放一个命中黑名单的本地包，验证吊销预警
	if err := st.EnsureUpstreamPackage(ctx, &store.NpmPackage{
		Name:   "dsh-bad-local-pkg",
		Origin: store.OriginUpstream,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. 默认 unbound 模式：零外呼，返回 embedded://neigong-market
	code, body = admin.do("GET", "/api/admin/market-binding", nil, nil)
	expect(t, "获取默认市场绑定", code, 200, body)
	if decodeMap(t, body)["mode"] != "unbound" {
		t.Fatalf("expected default mode=unbound, got %s", body)
	}

	code, body = admin.do("GET", "/api/admin/upstream/feed?source=neigong-market", nil, nil)
	expect(t, "未绑定拉取目录", code, 200, body)
	if decodeMap(t, body)["source_url"] != registry.EmbeddedNeigongMarketURL {
		t.Fatalf("expected embedded source_url in unbound mode, got %s", body)
	}
	code, body = admin.do("GET", "/api/admin/market-binding/catalog", nil, nil)
	expect(t, "未绑定拉取统一目录", code, 200, body)
	if outboundHits.Load() != 0 {
		t.Fatalf("expected 0 outbound HTTP calls in unbound mode, got %d", outboundHits.Load())
	}

	// 2. 绑定自定义独立市场 + 企业令牌
	code, body = admin.do("PUT", "/api/admin/market-binding", map[string]any{
		"mode":                   "custom",
		"url":                    mockMarket.URL,
		"token":                  expectedToken,
		"auto_check_revocations": true,
	}, nil)
	expect(t, "绑定独立市场", code, 200, body)
	bView := decodeMap(t, body)
	if bView["mode"] != "custom" || bView["token_set"] != true || strings.Contains(string(body), expectedToken) {
		t.Fatalf("binding view leaked or invalid: %s", body)
	}

	// 确保 /api/settings 绝不泄露市场绑定令牌
	code, settingsBody := admin.do("GET", "/api/settings", nil, nil)
	expect(t, "读取 settings", code, 200, settingsBody)
	if strings.Contains(string(settingsBody), expectedToken) {
		t.Fatalf("token must never appear in /api/settings")
	}

	// 3. 测试连接
	code, body = admin.do("POST", "/api/admin/market-binding/test", map[string]any{}, nil)
	expect(t, "测试绑定连通性", code, 200, body)
	testRes := decodeMap(t, body)
	if testRes["ok"] != true {
		t.Fatalf("expected test ok=true, got %s", body)
	}

	// 4. 拉取远端严选目录（验证使用远端插件和远端 packs）
	code, body = admin.do("GET", "/api/admin/upstream/feed?source=neigong-market&refresh=1", nil, nil)
	expect(t, "绑定后拉取严选目录", code, 200, body)
	if !strings.Contains(string(body), "dsh-remote-curated-pkg") || !strings.Contains(string(body), "pack-remote-1") {
		t.Fatalf("expected remote plugin & remote pack in feed, got %s", body)
	}

	// 5. 拉取统一目录，核验模板解锁 & 黑名单预警命中本地包
	code, body = admin.do("GET", "/api/admin/market-binding/catalog", nil, nil)
	expect(t, "拉取统一目录", code, 200, body)
	if !strings.Contains(string(body), `"remote-contract-desk"`) || !strings.Contains(string(body), `"dsh-bad-local-pkg"`) {
		t.Fatalf("expected template and affected_installed revocation warning, got %s", body)
	}

	// 6. 从绑定市场导入微应用模板与技能
	code, body = admin.do("POST", "/api/admin/market-binding/import-template", map[string]any{
		"slug":                "remote-contract-desk",
		"owner_department_id": deptID,
		"submit":              true,
	}, nil)
	expect(t, "从绑定市场导入模板", code, 201, body)
	if decodeMap(t, body)["status"] != "pending" {
		t.Fatalf("expected pending imported app, got %s", body)
	}

	code, body = admin.do("POST", "/api/admin/market-binding/import-skill", map[string]any{
		"slug":                "remote-audit-skill",
		"owner_department_id": deptID,
	}, nil)
	expect(t, "从绑定市场导入技能", code, 201, body)
	if decodeMap(t, body)["status"] != "created" {
		t.Fatalf("expected created skill, got %s", body)
	}

	// 7. 解绑恢复为 unbound 后，不再产生任何外呼
	code, body = admin.do("PUT", "/api/admin/market-binding", map[string]any{
		"mode":        "unbound",
		"clear_token": true,
	}, nil)
	expect(t, "解绑外部市场", code, 200, body)
	hitsBeforeUnbound := outboundHits.Load()

	code, body = admin.do("GET", "/api/admin/upstream/feed?source=neigong-market&refresh=1", nil, nil)
	expect(t, "解绑后拉取目录", code, 200, body)
	if decodeMap(t, body)["source_url"] != registry.EmbeddedNeigongMarketURL {
		t.Fatalf("expected embedded source_url after unbind, got %s", body)
	}
	if outboundHits.Load() != hitsBeforeUnbound {
		t.Fatalf("expected zero outbound calls after unbind")
	}
}

func TestNeigongMarketNpmUpstream(t *testing.T) {
	const expectedToken = "ngm_0123456789abcdef0123456789abcdef"
	safeTgz := makeTgz(t, map[string]any{"name": "safe-dep", "version": "1.0.0", "license": "MIT"}, nil)
	safeIntegrity, safeShasum := digests(safeTgz)

	var pingAuth atomic.Value
	var mockMarket *httptest.Server
	mockMarket = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"service":       "neigong-market",
				"version":       "0.1.0",
				"name":          map[string]string{"zh": "内功台严选市场", "en": "Market"},
				"counts":        map[string]int{"plugins": 1},
				"binding":       map[string]any{"bound": r.Header.Get("Authorization") == "Bearer "+expectedToken, "tier": "enterprise"},
			})
		case "/npm/-/ping":
			pingAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/npm/safe-dep":
			if r.Header.Get("Authorization") != "Bearer "+expectedToken {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "missing token"})
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name":      "safe-dep",
				"dist-tags": map[string]string{"latest": "1.0.0"},
				"versions": map[string]any{
					"1.0.0": map[string]any{
						"name":    "safe-dep",
						"version": "1.0.0",
						"dist": map[string]any{
							"tarball":   mockMarket.URL + "/npm/safe-dep/-/safe-dep-1.0.0.tgz",
							"integrity": safeIntegrity,
							"shasum":    safeShasum,
						},
					},
				},
			})
		case "/npm/safe-dep/-/safe-dep-1.0.0.tgz":
			if r.Header.Get("Authorization") != "Bearer "+expectedToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write(safeTgz)
		case "/npm/dsh-bad-pkg":
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "包 dsh-bad-pkg 已被安全吊销（critical）：高危风险"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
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
	expect(t, "登录", code, 200, body)

	// 默认不强制接入 neigong-market
	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "默认设置", code, 200, body)
	set := decodeMap(t, body)
	upMap := set["upstream"].(map[string]any)
	if upMap["registry"] != "npmmirror" {
		t.Fatalf("expected default upstream.registry=npmmirror, got %v", upMap["registry"])
	}

	// 绑定自定义独立市场并可选启用 neigong-market 作为 npm 上游
	code, body = admin.do("PUT", "/api/admin/market-binding", map[string]any{
		"mode":  "custom",
		"url":   mockMarket.URL,
		"token": expectedToken,
	}, nil)
	expect(t, "绑定市场", code, 200, body)

	upMap["registry"] = "neigong-market"
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "切换 npm 上游到 neigong-market", code, 200, body)

	code, body = admin.do("GET", "/api/admin/registry", nil, nil)
	expect(t, "查看 registry 概览", code, 200, body)
	if decodeMap(t, body)["upstream"] != mockMarket.URL+"/npm" {
		t.Fatalf("expected upstream=%s/npm, got %s", mockMarket.URL, body)
	}

	code, body = admin.do("POST", "/api/admin/registry/check", nil, nil)
	expect(t, "检测上游连通性", code, 200, body)
	chk := decodeMap(t, body)
	if chk["ok"] != true || chk["upstream"] != mockMarket.URL+"/npm" {
		t.Fatalf("unexpected check result: %s", body)
	}
	if gotAuth, _ := pingAuth.Load().(string); gotAuth != "Bearer "+expectedToken {
		t.Fatalf("expected ping Bearer token, got %q", gotAuth)
	}

	// 签发只读 npm 令牌，拉取 safe-dep 并验证黑名单 403 透传
	code, body = admin.do("POST", "/api/me/npm-tokens", map[string]string{"name": "ci", "access": "read"}, nil)
	expect(t, "签发 npm 令牌", code, 201, body)
	readTok := decodeMap(t, body)["token"].(string)
	npmClient := newClient(t, ts.URL)

	code, body = npmClient.do("GET", "/npm/safe-dep", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "读取 safe-dep packument", code, 200, body)
	if !strings.Contains(string(body), ts.URL+"/npm/safe-dep/-/safe-dep-1.0.0.tgz") {
		t.Fatalf("expected rewritten tarball URL, got %s", body)
	}
	code, body = npmClient.do("GET", "/npm/safe-dep/-/safe-dep-1.0.0.tgz", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "下载 safe-dep tarball", code, 200, body)
	if integ, _ := digests(body); integ != safeIntegrity {
		t.Fatalf("tarball integrity mismatch")
	}

	code, body = npmClient.do("GET", "/npm/dsh-bad-pkg", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "拦截黑名单包", code, 403, body)
	if !strings.Contains(string(body), "高危风险") {
		t.Fatalf("expected upstream 403 reason propagated, got %s", body)
	}

	// 客户可随时切换回 npmmirror（不接入 neigong-market）
	upMap["registry"] = "npmmirror"
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "切回 npmmirror", code, 200, body)
	code, body = admin.do("GET", "/api/admin/registry", nil, nil)
	expect(t, "验证切回后上游", code, 200, body)
	if decodeMap(t, body)["upstream"] != "https://registry.npmmirror.com" {
		t.Fatalf("expected upstream switched back to npmmirror, got %s", body)
	}
}

func TestMultiReadOnlySourcesAndBuiltinReadWrite(t *testing.T) {
	const marketToken = "ngm_multi_source_token_0123456789"

	safeTgz := makeTgz(t, map[string]any{"name": "safe-dep", "version": "1.0.0", "license": "MIT"}, nil)
	safeIntegrity, safeShasum := digests(safeTgz)

	fallbackTgz := makeTgz(t, map[string]any{"name": "fallback-dep", "version": "1.0.0", "license": "MIT"}, nil)
	fallbackIntegrity, fallbackShasum := digests(fallbackTgz)

	partnerTgz := makeTgz(t, map[string]any{"name": "@partner/sdk", "version": "1.0.0", "license": "MIT"}, nil)
	partnerIntegrity, partnerShasum := digests(partnerTgz)

	internalPkg := map[string]any{"name": "@company/demo", "version": "1.0.0", "license": "UNLICENSED"}
	internalTgz := makeTgz(t, internalPkg, nil)

	packumentJSON := func(base, name, version, integ, shasum, file string) map[string]any {
		return map[string]any{
			"name":      name,
			"dist-tags": map[string]string{"latest": version},
			"versions": map[string]any{
				version: map[string]any{
					"name":    name,
					"version": version,
					"dist": map[string]any{
						"tarball":   base + "/" + name + "/-/" + file,
						"integrity": integ,
						"shasum":    shasum,
					},
				},
			},
		}
	}

	var marketPingAuth, partnerAuth, fallbackAuth atomic.Value
	var mockMarket, mockPartner, mockFallback *httptest.Server

	mockMarket = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"schemaVersion": 1,
				"service":       "neigong-market",
				"version":       "0.1.0",
				"name":          map[string]string{"zh": "内功台严选市场", "en": "Market"},
				"counts":        map[string]int{"plugins": 1},
				"binding":       map[string]any{"bound": true, "tier": "enterprise"},
			})
		case "/npm/-/ping":
			marketPingAuth.Store(r.Header.Get("Authorization"))
			_, _ = w.Write([]byte("{}"))
		case "/npm/safe-dep":
			if r.Header.Get("Authorization") != "Bearer "+marketToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(packumentJSON(mockMarket.URL+"/npm", "safe-dep", "1.0.0", safeIntegrity, safeShasum, "safe-dep-1.0.0.tgz"))
		case "/npm/safe-dep/-/safe-dep-1.0.0.tgz":
			if r.Header.Get("Authorization") != "Bearer "+marketToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write(safeTgz)
		case "/npm/revoked-pkg":
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "已被安全吊销：高危漏洞"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockMarket.Close()

	mockPartner = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			partnerAuth.Store(auth)
		}
		switch r.URL.Path {
		case "/-/ping":
			_, _ = w.Write([]byte("{}"))
		case "/@partner%2Fsdk", "/@partner/sdk":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(packumentJSON(mockPartner.URL, "@partner/sdk", "1.0.0", partnerIntegrity, partnerShasum, "sdk-1.0.0.tgz"))
		case "/@partner/sdk/-/sdk-1.0.0.tgz":
			_, _ = w.Write(partnerTgz)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockPartner.Close()

	mockFallback = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			fallbackAuth.Store(auth)
		}
		switch r.URL.Path {
		case "/-/ping":
			_, _ = w.Write([]byte("{}"))
		case "/fallback-dep":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(packumentJSON(mockFallback.URL, "fallback-dep", "1.0.0", fallbackIntegrity, fallbackShasum, "fallback-dep-1.0.0.tgz"))
		case "/fallback-dep/-/fallback-dep-1.0.0.tgz":
			_, _ = w.Write(fallbackTgz)
		case "/revoked-pkg":
			// 即使兜底源也有该包，命中严选市场 403 时绝不能穿透绕过
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(packumentJSON(mockFallback.URL, "revoked-pkg", "1.0.0", safeIntegrity, safeShasum, "revoked-pkg-1.0.0.tgz"))
		case "/@partner%2Fmissing", "/@partner/missing":
			// 即使兜底源有该包，命中限定作用域 @partner 的外部只读源返回 404 时也不能穿透
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(packumentJSON(mockFallback.URL, "@partner/missing", "1.0.0", partnerIntegrity, partnerShasum, "missing-1.0.0.tgz"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockFallback.Close()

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
	expect(t, "登录", code, 200, body)

	// 绑定市场并配置多个外部只读源：严选市场（通配优先）+ 合作方私服（仅 @partner）+ 默认兜底 custom 源
	code, body = admin.do("PUT", "/api/admin/market-binding", map[string]any{
		"mode":  "custom",
		"url":   mockMarket.URL,
		"token": marketToken,
	}, nil)
	expect(t, "绑定市场", code, 200, body)

	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "读取设置", code, 200, body)
	set := decodeMap(t, body)
	upMap := set["upstream"].(map[string]any)

	// 校验外部只读源不能占用企业自带读写源的作用域
	upMap["readOnlySources"] = []map[string]any{{
		"id":      "bad-conflict",
		"name":    "Conflict",
		"url":     mockPartner.URL,
		"kind":    "npm",
		"scopes":  []string{"@company"},
		"enabled": true,
	}}
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "作用域冲突拒绝保存", code, 400, body)

	// 保存合法的多外部只读源 + 默认兜底源
	upMap["registry"] = "custom"
	upMap["customRegistry"] = mockFallback.URL
	upMap["readOnlySources"] = []map[string]any{
		{
			"id":      "neigong-market",
			"name":    "内功台严选市场",
			"url":     mockMarket.URL + "/npm",
			"kind":    "neigong-market",
			"scopes":  []string{},
			"enabled": true,
		},
		{
			"id":      "partner-repo",
			"name":    "合作方只读源",
			"url":     mockPartner.URL,
			"kind":    "npm",
			"scopes":  []string{"@partner"},
			"enabled": true,
		},
	}
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "保存多外部只读源", code, 200, body)

	// 1. 概览返回系统自带读写源 + 3 个外部只读源
	code, body = admin.do("GET", "/api/admin/registry", nil, nil)
	expect(t, "查看多源概览", code, 200, body)
	ov := decodeMap(t, body)
	builtin := ov["builtin_source"].(map[string]any)
	if builtin["mode"] != "read-write" {
		t.Fatalf("expected builtin_source.mode=read-write, got %v", builtin)
	}
	upstreams := ov["upstreams"].([]any)
	if len(upstreams) != 3 {
		t.Fatalf("expected 3 enabled external read-only upstreams, got %d: %s", len(upstreams), body)
	}

	// 2. 连通性检查逐个测试全部外部只读源，且市场令牌仅发往绑定市场
	code, body = admin.do("POST", "/api/admin/registry/check", nil, nil)
	expect(t, "检测多源连通性", code, 200, body)
	chk := decodeMap(t, body)
	results := chk["results"].([]any)
	if chk["ok"] != true || len(results) != 3 {
		t.Fatalf("expected all 3 sources ok, got %s", body)
	}
	if got, _ := marketPingAuth.Load().(string); got != "Bearer "+marketToken {
		t.Fatalf("expected market ping auth, got %q", got)
	}
	if got, _ := partnerAuth.Load().(string); got != "" {
		t.Fatalf("market token leaked to partner source: %q", got)
	}
	if got, _ := fallbackAuth.Load().(string); got != "" {
		t.Fatalf("market token leaked to fallback source: %q", got)
	}

	// 3. 签发 publish + read npm 令牌，验证系统自带读写源可发布且可读取
	code, body = admin.do("POST", "/api/me/npm-tokens", map[string]string{"name": "pub", "access": "publish"}, nil)
	expect(t, "签发发布令牌", code, 201, body)
	pubTok := decodeMap(t, body)["token"].(string)
	code, body = admin.do("POST", "/api/me/npm-tokens", map[string]string{"name": "ci", "access": "read"}, nil)
	expect(t, "签发只读令牌", code, 201, body)
	readTok := decodeMap(t, body)["token"].(string)

	npmClient := newClient(t, ts.URL)
	code, body = npmClient.do("PUT", "/npm/@company%2Fdemo", publishBody("@company/demo", "1.0.0", internalTgz, internalPkg, ""), map[string]string{"Authorization": "Bearer " + pubTok})
	expect(t, "系统自带读写源发布内部包", code, 201, body)
	code, body = admin.do("POST", "/api/admin/review", map[string]string{"name": "@company/demo", "version": "1.0.0", "action": "approve"}, nil)
	expect(t, "审核上架内部包", code, 200, body)
	code, body = npmClient.do("GET", "/npm/@company%2Fdemo", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "系统自带读写源读取内部包", code, 200, body)

	// 4. 通配优先源 #1 (严选市场) 命中 safe-dep
	code, body = npmClient.do("GET", "/npm/safe-dep", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "从只读源 #1 读取 safe-dep", code, 200, body)
	code, body = npmClient.do("GET", "/npm/safe-dep/-/safe-dep-1.0.0.tgz", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "下载 safe-dep tarball", code, 200, body)

	// 5. 只读源 #1 返回 404 时按顺序回落到默认兜底源
	code, body = npmClient.do("GET", "/npm/fallback-dep", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "回落默认兜底只读源读取 fallback-dep", code, 200, body)
	code, body = npmClient.do("GET", "/npm/fallback-dep/-/fallback-dep-1.0.0.tgz", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "下载 fallback-dep tarball", code, 200, body)

	// 6. 严选市场返回 403 时立即拦截，绝不绕过回落到兜底源
	code, body = npmClient.do("GET", "/npm/revoked-pkg", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "严选市场 403 不得绕过", code, 403, body)

	// 7. 限定作用域 @partner 只走对应只读源，404 时绝不穿透公网兜底源
	code, body = npmClient.do("GET", "/npm/@partner%2Fsdk", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "读取限定作用域 @partner/sdk", code, 200, body)
	code, body = npmClient.do("GET", "/npm/@partner%2Fsdk/-/sdk-1.0.0.tgz", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "下载 @partner/sdk tarball", code, 200, body)
	code, body = npmClient.do("GET", "/npm/@partner%2Fmissing", nil, map[string]string{"Authorization": "Bearer " + readTok})
	expect(t, "限定作用域 404 禁止穿透公网兜底源", code, 404, body)

	if got, _ := partnerAuth.Load().(string); got != "" {
		t.Fatalf("market token leaked to partner source during fetches: %q", got)
	}
	if got, _ := fallbackAuth.Load().(string); got != "" {
		t.Fatalf("market token leaked to fallback source during fetches: %q", got)
	}
}
