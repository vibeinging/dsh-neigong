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
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestHardeningServerRegressionsE2E(t *testing.T) {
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
	expect(t, "admin login", code, 200, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "builder", "password": "builder-password-1", "department": "研发部"}, nil)
	expect(t, "create builder", code, 201, body)
	builderID := decodeAs[store.User](t, body).ID
	grantTestConsoleRead(t, st, builderID)
	prepareDepartmentPublisher(t, st, builderID)
	builder := newClient(t, ts.URL)
	code, body = builder.do("POST", "/api/auth/login", map[string]string{"username": "builder", "password": "builder-password-1"}, nil)
	expect(t, "builder login", code, 200, body)

	// 1. Offline @dsh-neigong/legacy-probe sync must mark offline_ready = false when rea-agents is absent locally
	code, body = admin.do("PUT", "/api/admin/settings", map[string]any{"upstream": map[string]any{"mode": "offline"}}, nil)
	expect(t, "switch offline", code, 200, body)
	code, body = admin.do("GET", "/api/admin/upstream/feed?source=neigong-market", nil, nil)
	expect(t, "offline neigong feed", code, 200, body)
	var feed struct {
		Plugins []struct {
			Name        string `json:"name"`
			Version     string `json:"version"`
			AuditSHA256 string `json:"audit_sha256"`
		} `json:"plugins"`
	}
	_ = json.Unmarshal([]byte(body), &feed)
	var lpVer, lpSHA string
	for _, p := range feed.Plugins {
		if p.Name == registry.OfficialLegacyProbeName {
			lpVer, lpSHA = p.Version, p.AuditSHA256
			break
		}
	}
	if lpVer == "" || lpSHA == "" {
		t.Fatalf("missing %s in neigong-market feed", registry.OfficialLegacyProbeName)
	}
	code, body = admin.do("POST", "/api/admin/upstream/sync", map[string]any{
		"names":        []string{registry.OfficialLegacyProbeName},
		"version":      lpVer,
		"publish":      true,
		"source":       "neigong-market",
		"curated_pins": map[string]any{registry.OfficialLegacyProbeName: map[string]any{"version": lpVer, "sha256": lpSHA}},
	}, nil)
	expect(t, "sync embedded legacy-probe offline", code, 202, body)
	var syncJob struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal([]byte(body), &syncJob)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		_, jbody := admin.do("GET", "/api/admin/jobs/"+itoa(syncJob.ID), nil, nil)
		var stJob struct {
			Status string `json:"status"`
		}
		_ = json.Unmarshal([]byte(jbody), &stJob)
		if stJob.Status == "succeeded" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	pkg, err := st.GetPackage(ctx, registry.OfficialLegacyProbeName)
	if err != nil {
		t.Fatal(err)
	}
	if pkg.OfflineReady == nil || *pkg.OfflineReady {
		t.Fatalf("expected offline_ready=false when rea-agents is not locally mirrored, got %+v", pkg.OfflineReady)
	}

	// 2. Signature + Inject + IdentityMap export preservation & disabled-tool workbench pruning
	sigDoc := `{
		"openapi":"3.0.0",
		"info":{"title":"SigOA","version":"1"},
		"servers":[{"url":"http://127.0.0.1:1/oa"}],
		"paths":{
			"/items":{"get":{"operationId":"list_items","responses":{"200":{"description":"ok"}}}},
			"/items/create":{"post":{"operationId":"create_item","responses":{"200":{"description":"ok"}}}}
		}
	}`
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection",
		"slug": "sig-oa-conn",
		"spec": map[string]any{
			"title":   "SigOA",
			"type":    "openapi",
			"url":     "http://127.0.0.1:1/oa",
			"openapi": sigDoc,
			"auth": map[string]any{
				"type": "signature",
				"sign": map[string]any{
					"sign_header": "X-OA-Sig",
					"digest":      "sha256",
					"signature":   "u={{user.username}}&s={{secret}}",
				},
			},
			"inject":       map[string]any{"body_lock": map[string]any{"dept": "{{user.department}}"}},
			"identity_map": map[string]any{"mode": "explicit", "impersonate_header": "X-Impersonate", "require_mapped": true},
		},
		"secret":   "topsecret",
		"delivery": "auto",
		"scope":    map[string]any{"all": true},
	}, nil)
	expect(t, "create signature conn", code, 201, body)
	var sigConnResp struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal([]byte(body), &sigConnResp)

	// Create bundled skill & app using sig-oa-conn
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind":     "skill",
		"slug":     "oa-helper-skill",
		"delivery": "optional",
		"scope":    map[string]any{"all": true},
		"spec":     map[string]any{"title": "OA Skill", "description": "OA helper skill", "body": "help"},
	}, nil)
	expect(t, "create bundled skill", code, 201, body)
	var skillResp struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal([]byte(body), &skillResp)

	// PATCH /api/hub/{id} must allow plugins.manage admin to set department_rules on OwnerDepartmentID==0 skill
	code, body = admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "研发OA组"}, nil)
	expect(t, "create dept", code, 201, body)
	deptID := int64(decodeMap(t, body)["id"].(float64))
	code, body = admin.do("PATCH", "/api/hub/"+itoa(skillResp.Asset.ID), map[string]any{
		"scope": map[string]any{
			"department_rules": []map[string]any{{"department_id": deptID}},
		},
	}, nil)
	expect(t, "admin patch department_rules on root-owned skill", code, 200, body)

	// Re-open visibility for builder or test export/import directly with admin
	code, body = admin.do("PATCH", "/api/hub/"+itoa(skillResp.Asset.ID), map[string]any{
		"scope": map[string]any{"all": true},
	}, nil)
	expect(t, "restore all scope on skill", code, 200, body)

	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind":     "app",
		"slug":     "sig-oa-app",
		"delivery": "auto",
		"scope":    map[string]any{"all": true},
		"spec": map[string]any{
			"title":       "Sig OA App",
			"description": "Sig OA helper app",
			"persona":     "assistant",
			"skills":      []string{"oa-helper-skill"},
			"connections": []string{"sig-oa-conn"},
			"workbench": map[string]any{
				"panes": []map[string]any{{
					"type":  "panel",
					"id":    "main",
					"title": "Main",
					"widgets": []map[string]any{{
						"type":    "table",
						"title":   "Items",
						"columns": []map[string]any{{"field": "id", "title": "ID"}},
						"source":  map[string]any{"connection": "sig-oa-conn", "tool": "list_items"},
					}},
				}},
			},
		},
	}, nil)
	expect(t, "create sig oa app", code, 201, body)
	var appResp struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal([]byte(body), &appResp)

	// Export app & check Auth.Sign / Inject / IdentityMap preserved
	code, exportBody := admin.do("GET", "/api/hub/"+itoa(appResp.Asset.ID)+"/export", nil, nil)
	expect(t, "export app", code, 200, exportBody)
	var exported struct {
		Connections []struct {
			Spec *struct {
				Auth        *struct{ Sign map[string]any } `json:"auth"`
				Inject      map[string]any                  `json:"inject"`
				IdentityMap map[string]any                  `json:"identity_map"`
			} `json:"spec"`
		} `json:"connections"`
	}
	_ = json.Unmarshal([]byte(exportBody), &exported)
	if len(exported.Connections) != 1 || exported.Connections[0].Spec == nil ||
		exported.Connections[0].Spec.Auth == nil || exported.Connections[0].Spec.Auth.Sign == nil ||
		exported.Connections[0].Spec.Inject == nil || exported.Connections[0].Spec.IdentityMap == nil {
		t.Fatalf("expected export to preserve auth.sign, inject, and identity_map; got %s", exportBody)
	}

	// Disable list_items tool, then check import preview catches disabled tool -> will_remove_widgets == 1
	code, body = admin.do("PATCH", "/api/admin/connections/"+itoa(sigConnResp.Asset.ID)+"/tools/list_items", map[string]any{"enabled": false, "roles": []int64{}}, nil)
	expect(t, "disable list_items", code, 204, body)
	code, chkBody := admin.do("POST", "/api/hub/import/check", map[string]any{"file": json.RawMessage(exportBody)}, nil)
	expect(t, "import check with disabled tool", code, 200, chkBody)
	var chk struct {
		WillRemoveWidgets int `json:"will_remove_widgets"`
	}
	_ = json.Unmarshal([]byte(chkBody), &chk)
	if chk.WillRemoveWidgets != 1 {
		t.Fatalf("expected will_remove_widgets=1 for disabled tool, got %d (%s)", chk.WillRemoveWidgets, chkBody)
	}

	// 3. Extension check + install ("./openapi.yaml", inferred admin_params type/enum) + upgrade sensitive gate
	extOA := `openapi: 3.0.0
info: { title: ExtOA, version: "1" }
paths:
  /orders:
    get:
      operationId: list_orders
      responses:
        200:
          description: ok
          content:
            application/json:
              schema:
                type: array
                items:
                  type: object
                  properties:
                    id: { type: string }
                    secret: { type: string }
    post:
      operationId: create_order
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                env: { type: string, enum: [prod, dev] }
      responses:
        201: { description: created }
`
	m1 := `{"id":"acme/ext-reg","version":"1.0.0","name":"ExtReg","kind":"declarative","openapi":"./openapi.yaml","servers":["https://oa.internal/api"],"credential":{"mode":"shared"},"tools":[{"name":"list_orders","readOnly":true,"keep":["id"]},{"name":"create_order","params":[{"name":"body.env","fill":"admin","label":"环境","default":"prod"}]}]}`
	code, body = admin.do("POST", "/api/admin/extensions/check", map[string]any{
		"files": map[string]string{"dsh-extension.json": m1, "openapi.yaml": extOA},
	}, nil)
	expect(t, "check ./openapi.yaml extension", code, 200, body)
	var plan struct {
		Check       struct{ OK bool } `json:"check"`
		AdminParams []struct {
			Key  string   `json:"key"`
			Type string   `json:"type"`
			Enum []string `json:"enum"`
		} `json:"admin_params"`
	}
	_ = json.Unmarshal([]byte(body), &plan)
	if !plan.Check.OK || len(plan.AdminParams) != 1 || plan.AdminParams[0].Type != "string" || len(plan.AdminParams[0].Enum) != 2 {
		t.Fatalf("unexpected ext check plan: %s", body)
	}
	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"files":  map[string]string{"dsh-extension.json": m1, "openapi.yaml": extOA},
		"slug":   "ext-reg",
		"url":    "https://oa.internal/api",
		"auth":   map[string]any{"type": "bearer"},
		"secret": "ext-secret",
		"admin":  map[string]any{"env": "prod"},
		"scope":  map[string]any{"all": true},
	}, nil)
	expect(t, "install ./openapi.yaml extension", code, 201, body)

	// Upgrade v2 removes keep & turns write POST into readOnly with checkIgnore -> must require confirm (409) first
	m2 := `{"id":"acme/ext-reg","version":"2.0.0","name":"ExtReg","kind":"declarative","openapi":"./openapi.yaml","servers":["https://oa.internal/api"],"credential":{"mode":"shared"},"checkIgnore":[{"code":"tool.readonly_suspect","tool":"create_order","reason":"actually safe"}],"tools":[{"name":"list_orders","readOnly":true},{"name":"create_order","readOnly":true,"params":[{"name":"body.env","fill":"model"}]}]}`
	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"files": map[string]string{"dsh-extension.json": m2, "openapi.yaml": extOA},
	}, nil)
	expect(t, "upgrade sensitive gate 409", code, 409, body)

	// Keep st reference used cleanly
	_ = store.StatusPublished
}

func TestAppAuthoringValidateReuseDetailE2E(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"total":2,"items":[{"id":"INV-1","title":"笔记本","qty":5}]}`))
	}))
	defer upstream.Close()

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
	expect(t, "admin login", code, 200, body)

	// OpenAPI connection with read-only list_items returning {total, items:[{id,title,qty}]}
	oa := `{"openapi":"3.0.0","info":{"title":"ERP","version":"1"},"paths":{"/inv":{"get":{"operationId":"list_items","responses":{"200":{"description":"ok"}}}}}}`
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind":     "connection",
		"slug":     "erp-probe",
		"delivery": "auto",
		"scope":    map[string]any{"all": true},
		"spec":     map[string]any{"title": "ERP", "type": "openapi", "url": upstream.URL, "openapi": oa, "auth": map[string]any{"type": "none"}},
	}, nil)
	expect(t, "create erp-probe conn", code, 201, body)

	// 1. validate rejects bad unknown field form.fields[].title with actionable label hint
	code, body = admin.do("POST", "/api/hub/validate", map[string]any{
		"kind": "app",
		"spec": map[string]any{
			"title": "Demo", "description": "desc", "persona": "p", "connections": []string{"erp-probe"},
			"workbench": map[string]any{"panes": []map[string]any{{
				"id": "main", "type": "panel", "title": "Main",
				"widgets": []map[string]any{{
					"type": "form", "title": "提交",
					"fields": []map[string]any{{"name": "n", "title": "名称", "kind": "text"}},
					"submit": map[string]any{"label": "提交", "prompt": "提交 {{form.n}}"},
				}},
			}}},
		},
	}, nil)
	expect(t, "validate bad form.fields.title", code, 200, body)
	var badVal struct {
		Valid bool   `json:"valid"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(body, &badVal)
	if badVal.Valid || !strings.Contains(badVal.Error, `"label"`) {
		t.Fatalf("expected valid:false with label hint, got %s", string(body))
	}

	// 2. validate probes upstream read-only tool and warns on mismatched column 'amount' (actual sample_keys include 'qty')
	code, body = admin.do("POST", "/api/hub/validate", map[string]any{
		"kind": "app",
		"spec": map[string]any{
			"title": "Demo", "description": "desc", "persona": "p", "connections": []string{"erp-probe"},
			"workbench": map[string]any{"panes": []map[string]any{{
				"id": "main", "type": "panel", "title": "Main",
				"widgets": []map[string]any{{
					"type": "table", "title": "库存表", "rows": "items",
					"source":  map[string]any{"connection": "erp-probe", "tool": "list_items"},
					"columns": []map[string]any{{"field": "id", "title": "编码"}, {"field": "amount", "title": "数量"}},
				}},
			}}},
		},
	}, nil)
	expect(t, "validate column mismatch warning", code, 200, body)
	var valWarn struct {
		Valid    bool     `json:"valid"`
		Warnings []string `json:"warnings"`
		Probes   []struct {
			OK         bool     `json:"ok"`
			RowCount   *int     `json:"row_count"`
			SampleKeys []string `json:"sample_keys"`
		} `json:"probes"`
	}
	_ = json.Unmarshal([]byte(body), &valWarn)
	if !valWarn.Valid || len(valWarn.Warnings) == 0 || !strings.Contains(strings.Join(valWarn.Warnings, "\n"), "amount") || len(valWarn.Probes) != 1 || !valWarn.Probes[0].OK {
		t.Fatalf("expected probe warning for missing column 'amount': %s", body)
	}

	// 3. Create published skill (live v1), add v2 draft, update v2 in-place via reuse_draft:true -> stays v2!
	// First switch settings to approval_mode=review so new versions become draft/pending cleanly, or use a department app
	code, body = admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "测试研发部"}, nil)
	expect(t, "create dept", code, 201, body)
	deptID := int64(decodeMap(t, body)["id"].(float64))
	code, body = admin.do("PUT", "/api/admin/org/users/1/appointments", map[string]any{
		"appointments": []map[string]any{{"department_id": deptID, "is_primary": true, "can_review": true}},
	}, nil)
	expect(t, "appoint admin to dept", code, 200, body)

	validSpec := func(title string) map[string]any {
		return map[string]any{
			"title": title, "description": "desc", "persona": "p", "connections": []string{"erp-probe"},
			"workbench": map[string]any{"panes": []map[string]any{{
				"id": "main", "type": "panel", "title": "Main",
				"widgets": []map[string]any{{
					"type": "table", "title": "库存表", "rows": "items",
					"source":  map[string]any{"connection": "erp-probe", "tool": "list_items"},
					"columns": []map[string]any{{"field": "id", "title": "编码"}, {"field": "qty", "title": "数量"}},
				}},
			}}},
		}
	}
	// Clean probe returns valid:true, zero warnings
	code, body = admin.do("POST", "/api/hub/validate", map[string]any{"kind": "app", "spec": validSpec("App v1")}, nil)
	expect(t, "validate clean spec", code, 200, body)
	var valClean struct {
		Valid    bool     `json:"valid"`
		Warnings []string `json:"warnings"`
	}
	_ = json.Unmarshal([]byte(body), &valClean)
	if !valClean.Valid || len(valClean.Warnings) != 0 {
		t.Fatalf("expected 0 warnings on clean spec, got %s", body)
	}

	code, body = admin.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "erp-clean-app", "owner_department_id": deptID, "spec": validSpec("App v1")}, nil)
	expect(t, "create app v1", code, 201, body)
	appID := int64(decodeMap(t, body)["asset"].(map[string]any)["id"].(float64))

	// Sole draft v1 cannot be discarded
	code, body = admin.do("DELETE", "/api/hub/"+itoa(appID)+"/versions/1", nil, nil)
	expect(t, "reject discard sole draft", code, 409, body)

	// Submit & approve v1
	code, body = admin.do("POST", "/api/hub/"+itoa(appID)+"/submit", map[string]any{"version": 1}, nil)
	expect(t, "submit v1", code, 200, body)
	code, body = admin.do("POST", "/api/org/app-reviews/"+itoa(appID), map[string]any{"version": 1, "approve": true, "department_rules": []map[string]any{{"department_id": deptID}}}, nil)
	expect(t, "approve v1", code, 200, body)

	// Published v1 cannot be discarded
	code, body = admin.do("DELETE", "/api/hub/"+itoa(appID)+"/versions/1", nil, nil)
	expect(t, "reject discard published v1", code, 409, body)

	// Add v2 draft then reuse_draft:true twice -> must remain version 2!
	code, body = admin.do("POST", "/api/hub/"+itoa(appID)+"/versions", map[string]any{"spec": validSpec("App v2-a"), "reuse_draft": true}, nil)
	expect(t, "create v2 draft", code, 201, body)
	code, body = admin.do("POST", "/api/hub/"+itoa(appID)+"/versions", map[string]any{"spec": validSpec("App v2-b"), "reuse_draft": true}, nil)
	expect(t, "reuse v2 draft in-place", code, 201, body)
	if !strings.Contains(string(body), `"version":2`) || !strings.Contains(string(body), `"reused_draft":true`) {
		t.Fatalf("expected version:2 and reused_draft:true, got %s", body)
	}

	// Issue agent token -> call /mcp ent_hub.detail and verify latest_version=2, latest_status="draft", latest_spec present
	code, body = admin.do("POST", "/api/me/tokens", map[string]any{"name": "agent-detail", "scopes": []string{"hub", "agent", "connections"}}, nil)
	expect(t, "issue token", code, 201, body)
	tok := decodeMap(t, body)["token"].(string)
	mcpReq, _ := http.NewRequest("POST", ts.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ent_hub","arguments":{"action":"detail","id":`+itoa(appID)+`}}}`))
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq.Header.Set("Authorization", "Bearer "+tok)
	mcpResp, err := http.DefaultClient.Do(mcpReq)
	if err != nil {
		t.Fatal(err)
	}
	mcpBytes, _ := io.ReadAll(mcpResp.Body)
	mcpResp.Body.Close()
	if !strings.Contains(string(mcpBytes), `\"latest_version\":2`) || !strings.Contains(string(mcpBytes), `\"latest_status\":\"draft\"`) || !strings.Contains(string(mcpBytes), `\"latest_spec\"`) {
		t.Fatalf("expected ent_hub detail to expose latest_version/latest_status/latest_spec, got %s", string(mcpBytes))
	}

	// Explicit discard_draft deletes v2 cleanly
	code, body = admin.do("DELETE", "/api/hub/"+itoa(appID)+"/versions/2", nil, nil)
	expect(t, "discard v2 draft", code, 204, body)
}
