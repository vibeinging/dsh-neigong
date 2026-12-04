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
	"sync"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/access"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/eejwt"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/oidc"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func issueTestToken(t *testing.T, admin *client, userID int64, name string, scopes []string) string {
	t.Helper()
	code, body := admin.do("POST", "/api/admin/tokens", map[string]any{
		"user_id": userID, "name": name, "scopes": scopes, "client_kind": "dsh",
	}, nil)
	expect(t, "issue token "+name, code, 201, body)
	var resp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(body, &resp)
	if resp.Token == "" {
		t.Fatalf("empty token response: %s", body)
	}
	return resp.Token
}

func TestIdentityFederationOutboundMappingAndEEJWT(t *testing.T) {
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

	// 上游模拟系统：同时记录收到的切人头、锁定 JSON Body、签名头与 ee_jwt
	var mu sync.Mutex
	var lastImpersonate, lastSign, lastAuthHeader string
	var lastBody map[string]any
	upstreamHits := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		upstreamHits++
		lastImpersonate = r.Header.Get("X-Legacy-User")
		lastSign = r.Header.Get("X-Sign")
		lastAuthHeader = r.Header.Get("Authorization")
		lastBody = nil
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &lastBody)
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", code, 200, body)

	// 配置 baseUrl（ee_jwt iss）
	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "get settings", code, 200, body)
	var settings map[string]any
	_ = json.Unmarshal(body, &settings)
	settings["baseUrl"] = ts.URL
	code, body = admin.do("PUT", "/api/admin/settings", settings, nil)
	expect(t, "put settings", code, 200, body)

	// 创建研发部与财务部，并给 Alice 设主岗=研发部、兼岗=财务部（验证 primary_dept 与 departments[] 精准下发）
	rdDept := &store.Department{Name: "研发部"}
	finDept := &store.Department{Name: "财务部"}
	if err := st.SaveDepartment(ctx, rdDept); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveDepartment(ctx, finDept); err != nil {
		t.Fatal(err)
	}
	createUser := func(uname, email, dept string) (int64, string) {
		code, body := admin.do("POST", "/api/admin/users", map[string]any{
			"username": uname, "password": uname + "-pass-123", "display_name": uname, "department": dept, "email": email,
		}, nil)
		expect(t, "create "+uname, code, 201, body)
		var u struct {
			ID int64 `json:"id"`
		}
		_ = json.Unmarshal(body, &u)
		tok := issueTestToken(t, admin, u.ID, "dev-"+uname, []string{"hub", "agent", "connections"})
		return u.ID, tok
	}
	aliceID, aliceTok := createUser("alice", "alice@corp.local", "研发部 / 财务部")
	bobID, bobTok := createUser("bob", "bob@corp.local", "研发部")

	// 设置 Alice 主岗=研发部、兼岗=财务部
	code, body = admin.do("PUT", "/api/admin/org/users/"+itoa(aliceID)+"/appointments", map[string]any{
		"appointments": []map[string]any{
			{"department_id": rdDept.ID, "is_primary": true, "is_lead": true},
			{"department_id": finDept.ID, "is_primary": false},
		},
	}, nil)
	expect(t, "set alice dual-hat", code, 200, body)

	// 创建用户扩展字段 employee_no & cost_center 并给 Alice 赋值
	empField := &access.Field{Object: access.ObjectUser, Key: "employee_no", Label: "工号", Type: access.TypeText}
	ccField := &access.Field{Object: access.ObjectUser, Key: "cost_center", Label: "成本中心", Type: access.TypeText}
	if err := st.CreateField(ctx, empField, 1); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateField(ctx, ccField, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetFieldValue(ctx, access.ObjectUser, aliceID, empField.ID, "EMP00821", true, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetFieldValue(ctx, access.ObjectUser, aliceID, ccField.ID, "CC-RD-99", true, 1); err != nil {
		t.Fatal(err)
	}

	// 1. 创建 OpenAPI 连接：动态签名 + body_lock（引用 ext_id / field.employee_no / primary_dept / email）+ ImpersonateHeader（自动 Fail-Closed）
	erpSpec := `{"openapi":"3.0.3","info":{"title":"ERP","version":"1.0"},"paths":{"/api/query":{"post":{"operationId":"query_erp","summary":"只读查询","x-read-only":true,"requestBody":{"required":true,"content":{"application/json":{"schema":{"type":"object","properties":{"opCode":{"type":"string"},"dept":{"type":"string"}}}}}}}}}}`
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "legacy-erp-map", "delivery": "auto", "secret": "ERP_SEC_2026",
		"spec": map[string]any{
			"title":   "老 ERP（外部账号映射 + 切人头）",
			"type":    "openapi",
			"url":     upstream.URL,
			"openapi": erpSpec,
			"auth": map[string]any{
				"type": "signature",
				"sign": map[string]any{
					"digest":      "hmac-sha256",
					"sign_header": "X-Sign",
					"headers":     map[string]string{"X-Op": "{{user.ext_id}}"},
					"signature":   "op={{user.ext_id}}&emp={{user.field.employee_no}}",
				},
			},
			"inject": map[string]any{
				"body_lock": map[string]any{
					"opCode": "{{user.ext_id}}",
					"empNo":  "{{user.field.employee_no}}",
					"dept":   "{{user.primary_dept}}",
					"email":  "{{user.email}}",
				},
			},
			"identity_map": map[string]any{
				"mode":               "explicit",
				"require_mapped":     true,
				"impersonate_header": "X-Legacy-User",
			},
		},
	}, nil)
	expect(t, "create mapped ERP conn", code, 201, body)
	var erpCreated struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &erpCreated)
	erpID := erpCreated.Asset.ID

	// 校验保权等级为 l3_user_identity
	code, body = admin.do("GET", "/api/hub/"+itoa(erpID), nil, nil)
	expect(t, "get erp detail", code, 200, body)
	var detailResp struct {
		Asset struct {
			PermissionLevel string `json:"permission_level"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &detailResp)
	if detailResp.Asset.PermissionLevel != "l3_user_identity" {
		t.Fatalf("expected l3_user_identity, got %q", detailResp.Asset.PermissionLevel)
	}

	// CSV 批量导入 Alice 映射 + 检验 Bob 抢占同一外部账号被拒绝
	code, body = admin.do("POST", "/api/admin/connections/"+itoa(erpID)+"/identities/bulk", map[string]any{
		"csv": "username,external_user_id,external_username,external_dept_id\nalice,F_ALICE_01,alice_erp,DEPT_RD\nbob,F_ALICE_01,bob_dup,DEPT_RD\n",
	}, nil)
	expect(t, "bulk import csv", code, 200, body)
	var bulkRes struct {
		Upserted int      `json:"upserted"`
		Errors   []string `json:"errors"`
	}
	_ = json.Unmarshal(body, &bulkRes)
	if bulkRes.Upserted != 1 || len(bulkRes.Errors) != 1 {
		t.Fatalf("expected 1 upserted & 1 duplicate error, got %+v", bulkRes)
	}

	mcpCall := func(tok, tool string, args map[string]any) (int, []byte) {
		return admin.do("POST", "/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": tool, "arguments": args},
		}, map[string]string{"Authorization": "Bearer " + tok})
	}

	// 未映射的 Bob 调用 -> Fail-Closed 阻断，上游 0 命中！
	code, body = mcpCall(bobTok, "legacy-erp-map__query_erp", map[string]any{"body": map[string]any{"opCode": "F_ALICE_01"}})
	expect(t, "bob mcp fail-closed", code, 200, body)
	if !strings.Contains(string(body), "Fail-Closed") {
		t.Fatalf("expected Fail-Closed message for unmapped bob, got: %s", body)
	}
	mu.Lock()
	hitsAfterBob := upstreamHits
	mu.Unlock()
	if hitsAfterBob != 0 {
		t.Fatalf("unmapped bob must not reach upstream, got %d hits", hitsAfterBob)
	}

	// 已映射的 Alice 调用（故意在 body 中伪造 opCode 与 dept）-> 全部被网关强锁回真实映射值！
	code, body = mcpCall(aliceTok, "legacy-erp-map__query_erp", map[string]any{"body": map[string]any{"opCode": "HACK", "dept": "财务部"}})
	expect(t, "alice mcp mapped call", code, 200, body)
	mu.Lock()
	gotImp, gotSign, gotBody := lastImpersonate, lastSign, lastBody
	mu.Unlock()
	if gotImp != "F_ALICE_01" {
		t.Fatalf("expected X-Legacy-User=F_ALICE_01, got %q", gotImp)
	}
	if gotSign == "" {
		t.Fatalf("expected dynamic X-Sign header")
	}
	if gotBody["opCode"] != "F_ALICE_01" || gotBody["empNo"] != "EMP00821" || gotBody["dept"] != "研发部" || gotBody["email"] != "alice@corp.local" {
		t.Fatalf("body_lock mismatch: %+v", gotBody)
	}

	// 2. 验证增强 ee_jwt 下发 ext_id / departments / allowlisted fields
	hrSpec := `{"openapi":"3.0.3","info":{"title":"HR","version":"1.0"},"paths":{"/hr/me":{"get":{"operationId":"hr_me","summary":"查本人"}}}}`
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "ee-hr-rich", "delivery": "auto",
		"spec": map[string]any{
			"title":   "HR（增强 ee_jwt）",
			"type":    "openapi",
			"url":     upstream.URL,
			"openapi": hrSpec,
			"auth":    map[string]any{"type": "none"},
			"user_auth": map[string]any{
				"mode":       "ee_jwt",
				"audience":   "ee-hr-rich",
				"claims":     []string{"dept", "departments", "roles", "ext_id", "fields"},
				"field_keys": []string{"employee_no"},
			},
			"identity_map": map[string]any{"mode": "explicit", "require_mapped": true},
		},
	}, nil)
	expect(t, "create ee-hr-rich", code, 201, body)
	var hrCreated struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &hrCreated)
	code, body = admin.do("PUT", "/api/admin/connections/"+itoa(hrCreated.Asset.ID)+"/identities/"+itoa(aliceID), map[string]any{
		"external_user_id": "HR_A_88", "external_dept_id": "ORG_RD_01",
	}, nil)
	expect(t, "map alice on ee-hr-rich", code, 200, body)

	code, body = mcpCall(aliceTok, "ee-hr-rich__hr_me", map[string]any{})
	expect(t, "alice call ee-hr-rich", code, 200, body)
	mu.Lock()
	authHdr := lastAuthHeader
	mu.Unlock()
	jwtToken := strings.TrimPrefix(authHdr, "Bearer ")
	code, jwksBody := admin.do("GET", "/.well-known/jwks.json", nil, nil)
	expect(t, "get jwks", code, 200, jwksBody)
	var jwks eejwt.JWKS
	_ = json.Unmarshal(jwksBody, &jwks)
	claims, err := eejwt.Verify(jwtToken, jwks, eejwt.Expect{Issuer: ts.URL, Audience: "ee-hr-rich"})
	if err != nil {
		t.Fatalf("ee_jwt verify failed: %v", err)
	}
	if claims["ext_id"] != "HR_A_88" || claims["ext_dept_id"] != "ORG_RD_01" || claims["dept"] != "研发部" {
		t.Fatalf("unexpected ext_id/dept claims: %+v", claims)
	}
	deptsClaim, _ := claims["departments"].([]any)
	if len(deptsClaim) != 2 {
		t.Fatalf("expected 2 appointments in departments claim, got %+v", deptsClaim)
	}
	fieldsClaim, _ := claims["fields"].(map[string]any)
	if fieldsClaim["employee_no"] != "EMP00821" || fieldsClaim["cost_center"] != nil {
		t.Fatalf("field_keys allowlist failed: %+v", fieldsClaim)
	}

	// 3. 验证工具级部门 + 部门任职角色 ACL
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "fin-approver", "name": "财务审批岗", "permissions": []string{"portal.view"}}, nil)
	expect(t, "create fin-approver role", code, 201, body)
	var finRole struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(body, &finRole)
	// 给 Bob 配财务部任职 + 部门内角色 fin-approver（非全局角色！）
	code, body = admin.do("PUT", "/api/admin/org/users/"+itoa(bobID)+"/appointments", map[string]any{
		"appointments": []map[string]any{{"department_id": finDept.ID, "is_primary": true, "role_ids": []int64{finRole.ID}}},
	}, nil)
	expect(t, "bob fin dept role", code, 200, body)
	// 把 hr_me 工具限定为「财务部 + fin-approver 角色」
	code, body = admin.do("PATCH", "/api/admin/connections/"+itoa(hrCreated.Asset.ID)+"/tools/hr_me", map[string]any{
		"enabled": true, "roles": []int64{finRole.ID}, "department_ids": []int64{finDept.ID},
	}, nil)
	expect(t, "restrict tool by dept + role", code, 204, body)
	// Alice 虽然兼岗财务部，但没有 fin-approver 角色 -> 被 mcp.tool_denied 拦截！
	code, body = mcpCall(aliceTok, "ee-hr-rich__hr_me", map[string]any{})
	expect(t, "alice denied by tool dept+role", code, 200, body)
	if !strings.Contains(string(body), "-32602") {
		t.Fatalf("expected -32602 tool denied for alice, got: %s", body)
	}
	// 给 Bob 映射外部账号后，Bob 凭财务部兼/主岗上的部门角色放行！
	code, body = admin.do("PUT", "/api/admin/connections/"+itoa(hrCreated.Asset.ID)+"/identities/"+itoa(bobID), map[string]any{"external_user_id": "HR_B_02"}, nil)
	expect(t, "map bob on ee-hr-rich", code, 200, body)
	code, body = mcpCall(bobTok, "ee-hr-rich__hr_me", map[string]any{})
	expect(t, "bob allowed by dept appointment role", code, 200, body)
	if strings.Contains(string(body), "-32602") || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("expected bob allowed via department role, got: %s", body)
	}

	// 4. Fix #4：impersonate_header 禁止搭配易重名的 mode="username"
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "unsafe-impersonate", "delivery": "auto",
		"spec": map[string]any{
			"title":   "不安全切人头",
			"type":    "openapi",
			"url":     upstream.URL,
			"openapi": hrSpec,
			"auth":    map[string]any{"type": "none"},
			"identity_map": map[string]any{
				"mode":               "username",
				"impersonate_header": "X-Legacy-User",
			},
		},
	}, nil)
	expect(t, "reject username impersonation", code, 400, body)

	// 5. Fix #2：body_lock 引用 {{user.field.employee_no}} 且未配 require_mapped 时，缺该扩展字段的 Bob 必须自动 Fail-Closed（绝不发送空串查询全表！）
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "strict-bodylock-erp", "delivery": "auto",
		"spec": map[string]any{
			"title":   "严格空值拦截 ERP",
			"type":    "openapi",
			"url":     upstream.URL,
			"openapi": erpSpec,
			"auth":    map[string]any{"type": "none"},
			"inject": map[string]any{
				"body_lock": map[string]any{
					"empNo": "{{user.field.employee_no}}",
				},
			},
		},
	}, nil)
	expect(t, "create strict body_lock conn", code, 201, body)
	mu.Lock()
	hitsBeforeStrict := upstreamHits
	mu.Unlock()
	// Bob 没有 employee_no -> 必须被 Fail-Closed 拦截，上游 0 新增命中！
	code, body = mcpCall(bobTok, "strict-bodylock-erp__query_erp", map[string]any{"body": map[string]any{"dept": "财务部"}})
	expect(t, "bob blocked on empty body_lock var", code, 200, body)
	if !strings.Contains(string(body), `"isError":true`) || !strings.Contains(string(body), "employee_no") {
		t.Fatalf("expected strict empty-var Fail-Closed error for bob, got: %s", body)
	}
	mu.Lock()
	hitsAfterStrictBob := upstreamHits
	mu.Unlock()
	if hitsAfterStrictBob != hitsBeforeStrict {
		t.Fatalf("empty body_lock user var must not reach upstream: before=%d after=%d", hitsBeforeStrict, hitsAfterStrictBob)
	}
	// Alice 有 employee_no="EMP00821" -> 放行并注入真实工号
	code, body = mcpCall(aliceTok, "strict-bodylock-erp__query_erp", map[string]any{"body": map[string]any{"empNo": "FAKE"}})
	expect(t, "alice allowed on strict body_lock", code, 200, body)
	mu.Lock()
	strictBody := lastBody
	mu.Unlock()
	if strictBody["empNo"] != "EMP00821" {
		t.Fatalf("expected empNo=EMP00821, got %+v", strictBody)
	}

	// 6. Fix #1：MCP 连接（无 user_auth，仅配 identity_map + impersonate_header）必须同样按人隔离会话、Fail-Closed 拦截并注入切人头！
	var mcpMu sync.Mutex
	var mcpHeaders []string
	var mcpSessions []string
	var mcpCallHits int
	mockMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			imp := r.Header.Get("X-MCP-User")
			w.Header().Set("Mcp-Session-Id", "sess-"+imp)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"legacy-mcp","version":"1.0"}}}`))
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_orders","description":"只读查订单","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object"}}]}}`))
		case "tools/call":
			mcpMu.Lock()
			mcpCallHits++
			mcpHeaders = append(mcpHeaders, r.Header.Get("X-MCP-User"))
			mcpSessions = append(mcpSessions, r.Header.Get("Mcp-Session-Id"))
			mcpMu.Unlock()
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"orders-ok"}]}}`))
		default:
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{}}`))
		}
	}))
	defer mockMCP.Close()

	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "legacy-mcp-imp", "delivery": "auto",
		"spec": map[string]any{
			"title": "老 MCP（无 user_auth + 切人头）",
			"type":  "mcp",
			"url":   mockMCP.URL,
			"auth":  map[string]any{"type": "none"},
			"identity_map": map[string]any{
				"mode":               "explicit",
				"require_mapped":     true,
				"impersonate_header": "X-MCP-User",
			},
		},
	}, nil)
	expect(t, "create legacy mcp conn", code, 201, body)
	var mcpCreated struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &mcpCreated)
	mcpAssetID := mcpCreated.Asset.ID
	adminUser, _ := st.GetUserByUsername(ctx, "admin")
	// 先给 admin 和 Alice 映射外部账号，再同步 MCP 工具清单（Bob 故意不映射）
	code, body = admin.do("PUT", "/api/admin/connections/"+itoa(mcpAssetID)+"/identities/"+itoa(adminUser.ID), map[string]any{"external_user_id": "M_ADMIN"}, nil)
	expect(t, "map admin on mcp", code, 200, body)
	code, body = admin.do("PUT", "/api/admin/connections/"+itoa(mcpAssetID)+"/identities/"+itoa(aliceID), map[string]any{"external_user_id": "M_ALICE"}, nil)
	expect(t, "map alice on mcp", code, 200, body)
	code, body = admin.do("POST", "/api/admin/connections/"+itoa(mcpAssetID)+"/sync", nil, nil)
	expect(t, "sync mcp tools", code, 200, body)
	if !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("expected mcp sync ok, got: %s", body)
	}
	// 未映射的 Bob 调用 MCP -> Fail-Closed 阻断，上游 0 次 tools/call！
	code, body = mcpCall(bobTok, "legacy-mcp-imp__list_orders", map[string]any{})
	expect(t, "bob blocked on mcp identity_map", code, 200, body)
	if !strings.Contains(string(body), "Fail-Closed") {
		t.Fatalf("expected Fail-Closed for unmapped bob on MCP, got: %s", body)
	}
	mcpMu.Lock()
	if mcpCallHits != 0 {
		mcpMu.Unlock()
		t.Fatalf("unmapped bob must not reach MCP upstream, got %d hits", mcpCallHits)
	}
	mcpMu.Unlock()

	// Alice 调用 MCP -> 收到 X-MCP-User=M_ALICE 与专属会话 sess-M_ALICE！
	code, body = mcpCall(aliceTok, "legacy-mcp-imp__list_orders", map[string]any{})
	expect(t, "alice mcp impersonate call", code, 200, body)
	if !strings.Contains(string(body), "orders-ok") {
		t.Fatalf("expected orders-ok for alice, got: %s", body)
	}
	// 再给 Bob 映射 M_BOB 并调用 -> 必须拿到独立会话 sess-M_BOB，绝不串用 Alice 会话！
	code, body = admin.do("PUT", "/api/admin/connections/"+itoa(mcpAssetID)+"/identities/"+itoa(bobID), map[string]any{"external_user_id": "M_BOB"}, nil)
	expect(t, "map bob on mcp", code, 200, body)
	code, body = mcpCall(bobTok, "legacy-mcp-imp__list_orders", map[string]any{})
	expect(t, "bob mcp impersonate call", code, 200, body)
	mcpMu.Lock()
	gotH := append([]string(nil), mcpHeaders...)
	gotS := append([]string(nil), mcpSessions...)
	mcpMu.Unlock()
	if len(gotH) != 2 || gotH[0] != "M_ALICE" || gotH[1] != "M_BOB" || gotS[0] != "sess-M_ALICE" || gotS[1] != "sess-M_BOB" {
		t.Fatalf("MCP per-user isolation / impersonation failed: headers=%v sessions=%v", gotH, gotS)
	}
}

func TestTransferLeftoversCleanupAndSCIMAndMultiSource(t *testing.T) {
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

	// 1. 转岗权限残留检测与一键收权
	finDept := &store.Department{Name: "财务部"}
	rdDept := &store.Department{Name: "研发部"}
	if err := st.SaveDepartment(ctx, finDept); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveDepartment(ctx, rdDept); err != nil {
		t.Fatal(err)
	}
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "carol", "password": "carol-password-1", "department": "财务部"}, nil)
	expect(t, "create carol", code, 201, body)
	var carol struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(body, &carol)
	code, body = admin.do("PUT", "/api/admin/org/users/"+itoa(carol.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{{"department_id": finDept.ID, "is_primary": true}},
	}, nil)
	expect(t, "carol in fin", code, 200, body)

	// 创建受财务部规则保护的微应用并给 Carol 授予跨部门单独放行 scope.Users；创建财务部 user_secret 连接并让 Carol 存个人凭据
	finApp := &store.Asset{
		Kind: store.KindApp, Slug: "fin-ledger", Title: "财务台账", Status: store.AssetActive,
		Delivery: store.DeliveryOptional,
		Scope: store.Scope{
			DepartmentRules: []store.DepartmentRule{{DepartmentID: finDept.ID, IncludeDescendants: true}},
			Users:           []int64{carol.ID},
		},
	}
	if err := st.CreateAsset(ctx, finApp, json.RawMessage(`{"title":"财务台账","description":"d","persona":"p"}`), store.StatusPublished, 1); err != nil {
		t.Fatal(err)
	}
	finConn := &store.Asset{
		Kind: store.KindConnection, Slug: "fin-vault", Title: "财务老库", Status: store.AssetActive,
		Delivery: store.DeliveryAuto,
		Scope:    store.Scope{DepartmentRules: []store.DepartmentRule{{DepartmentID: finDept.ID}}},
	}
	if err := st.CreateAsset(ctx, finConn, json.RawMessage(`{"title":"财务老库","type":"openapi","url":"http://127.0.0.1:9","openapi":"{\"openapi\":\"3.0.3\",\"info\":{\"title\":\"x\",\"version\":\"1\"},\"paths\":{}}","user_auth":{"mode":"user_secret"}}`), store.StatusPublished, 1); err != nil {
		t.Fatal(err)
	}
	sealed, _ := box.Seal([]byte("fin-secret-carol"))
	if err := st.SetUserCredential(ctx, carol.ID, finConn.ID, sealed, "…arol"); err != nil {
		t.Fatal(err)
	}
	// 同时给 Carol 绑定财务老库的外部账号映射，验证转岗时连同外部账号映射一起检出与一键回收（Fix #5）
	if err := st.UpsertConnectionIdentity(ctx, store.ConnectionIdentity{
		AssetID: finConn.ID, UserID: carol.ID, ExternalUserID: "FIN_CAROL_01", Source: "manual",
	}); err != nil {
		t.Fatal(err)
	}

	// Carol 转岗至研发部 -> 返回体直接提示 1 项跨部门单独放行 + 1 项失效连接个人凭据 + 1 条失效连接外部账号映射！
	code, body = admin.do("PUT", "/api/admin/org/users/"+itoa(carol.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{{"department_id": rdDept.ID, "is_primary": true}},
	}, nil)
	expect(t, "transfer carol to rd", code, 200, body)
	var apResp struct {
		TransferLeftovers store.TransferLeftovers `json:"transfer_leftovers"`
	}
	_ = json.Unmarshal(body, &apResp)
	if len(apResp.TransferLeftovers.Assets) != 1 || len(apResp.TransferLeftovers.Credentials) != 1 || len(apResp.TransferLeftovers.Identities) != 1 {
		t.Fatalf("expected 1 leftover asset, 1 cred & 1 identity after transfer, got %+v", apResp.TransferLeftovers)
	}

	// 验证 /api/admin/attention 主动巡检上报 transfer_leftovers（Fix #5）
	code, body = admin.do("GET", "/api/admin/attention", nil, nil)
	expect(t, "attention before cleanup", code, 200, body)
	if !strings.Contains(string(body), `"id":"transfer_leftovers"`) || !strings.Contains(string(body), `"username":"carol"`) {
		t.Fatalf("expected transfer_leftovers alert for carol in /api/admin/attention, got: %s", body)
	}

	// 一键收权 -> 资产保留 DepartmentRules 同时移除 carol；个人凭据与外部账号映射全部清除
	code, body = admin.do("POST", "/api/admin/users/"+itoa(carol.ID)+"/transfer-cleanup", map[string]any{"all": true}, nil)
	expect(t, "transfer cleanup", code, 200, body)
	var cleanResp struct {
		RevokedAssets      int `json:"revoked_assets"`
		RevokedCredentials int `json:"revoked_credentials"`
		RevokedIdentities  int `json:"revoked_identities"`
	}
	_ = json.Unmarshal(body, &cleanResp)
	if cleanResp.RevokedAssets != 1 || cleanResp.RevokedCredentials != 1 || cleanResp.RevokedIdentities != 1 {
		t.Fatalf("expected 1/1/1 revoked, got %+v", cleanResp)
	}
	updatedApp, err := st.GetAsset(ctx, finApp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(updatedApp.Scope.DepartmentRules) != 1 || len(updatedApp.Scope.Users) != 0 {
		t.Fatalf("expected DepartmentRules preserved & Users cleaned, got %+v", updatedApp.Scope)
	}
	code, body = admin.do("GET", "/api/admin/users/"+itoa(carol.ID)+"/transfer-audit", nil, nil)
	expect(t, "re-audit after cleanup", code, 200, body)
	var afterClean store.TransferLeftovers
	_ = json.Unmarshal(body, &afterClean)
	if len(afterClean.Assets) != 0 || len(afterClean.Credentials) != 0 || len(afterClean.Identities) != 0 {
		t.Fatalf("expected 0 leftovers after cleanup, got %+v", afterClean)
	}
	// 清理完毕后 /api/admin/attention 中不再出现 transfer_leftovers
	code, body = admin.do("GET", "/api/admin/attention", nil, nil)
	expect(t, "attention after cleanup", code, 200, body)
	if strings.Contains(string(body), `"id":"transfer_leftovers"`) {
		t.Fatalf("expected transfer_leftovers cleared after cleanup, got: %s", body)
	}

	// 2. 多外部身份源绑定（本地账号平滑绑定 OIDC，零冲突）
	code, body = admin.do("POST", "/api/admin/users/"+itoa(carol.ID)+"/identities", map[string]any{
		"provider": "oidc", "issuer": "https://idp.corp.local", "external_id": "sub-carol-001", "username": "carol",
	}, nil)
	expect(t, "bind oidc identity to local carol", code, 201, body)
	found, err := st.FindUserByExternalIdentity(ctx, "oidc", "https://idp.corp.local", "sub-carol-001")
	if err != nil || found.ID != carol.ID {
		t.Fatalf("expected FindUserByExternalIdentity to match carol, got %+v err=%v", found, err)
	}
	_ = oidc.Defaults()

	// 3. 标准 SCIM 2.0 推流生命周期（入职建号 + 写工号字段 + 查询 + PATCH 离职即刻断权 + Groups）
	empField := &access.Field{Object: access.ObjectUser, Key: "employee_no", Label: "工号", Type: access.TypeText}
	if err := st.CreateField(ctx, empField, 1); err != nil {
		t.Fatal(err)
	}
	adminUser, _ := st.GetUserByUsername(ctx, "admin")
	scimTok := issueTestToken(t, admin, adminUser.ID, "scim-sync", []string{"hub", "config"})
	scimHdr := map[string]string{"Authorization": "Bearer " + scimTok}

	// 未鉴权必须 401
	code, body = admin.do("GET", "/scim/v2/Users", nil, map[string]string{"Authorization": "Bearer invalid-tok"})
	expect(t, "scim unauth", code, 401, body)

	// SCIM 入职建号
	code, body = admin.do("POST", "/scim/v2/Users", map[string]any{
		"schemas":     []string{"urn:ietf:params:scim:schemas:core:2.0:User", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"},
		"externalId":  "HR-9901",
		"userName":    "dave.hr@corp.local",
		"displayName": "戴夫",
		"active":      true,
		"emails":      []map[string]any{{"value": "dave.hr@corp.local", "primary": true}},
		"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": map[string]any{
			"employeeNumber": "E9901",
			"department":     "研发部",
		},
	}, scimHdr)
	expect(t, "scim create user", code, 201, body)
	var scimUser struct {
		ID         string `json:"id"`
		UserName   string `json:"userName"`
		ExternalID string `json:"externalId"`
	}
	_ = json.Unmarshal(body, &scimUser)
	if scimUser.UserName != "dave.hr" || scimUser.ExternalID != "HR-9901" {
		t.Fatalf("unexpected scim created user: %s", body)
	}
	// 验证 SCIM filter 按 externalId 精准查回并含 employeeNumber
	code, body = admin.do("GET", `/scim/v2/Users?filter=externalId+eq+%22HR-9901%22`, nil, scimHdr)
	expect(t, "scim filter by externalId", code, 200, body)
	if !strings.Contains(string(body), `"employeeNumber":"E9901"`) {
		t.Fatalf("expected employeeNumber E9901 synced to user custom field, got: %s", body)
	}

	// 验证 SCIM 重复 externalId 返回 409 uniqueness（Fix #3）
	code, body = admin.do("POST", "/scim/v2/Users", map[string]any{
		"schemas":    []string{"urn:ietf:params:scim:schemas:core:2.0:User"},
		"externalId": "HR-9901",
		"userName":   "dave.clone@corp.local",
	}, scimHdr)
	expect(t, "scim duplicate externalId rejected", code, 409, body)

	// 验证 SCIM ?auth_source=ldap 建号不硬编码 oidc（Fix #3）
	code, body = admin.do("POST", "/scim/v2/Users?auth_source=ldap", map[string]any{
		"schemas":    []string{"urn:ietf:params:scim:schemas:core:2.0:User"},
		"externalId": "HR-LDAP-02",
		"userName":   "erin.ldap",
	}, scimHdr)
	expect(t, "scim create ldap user", code, 201, body)
	erinUser, err := st.GetUserByUsername(ctx, "erin.ldap")
	if err != nil || erinUser.AuthSource != store.AuthLDAP {
		t.Fatalf("expected erin.ldap auth_source=ldap, got %+v err=%v", erinUser, err)
	}

	// 验证 SCIM PATCH 调岗对 appointments_managed=TRUE 的员工也真正切换主部门任职（Fix #3）
	daveUser, err := st.GetUserByUsername(ctx, "dave.hr")
	if err != nil {
		t.Fatal(err)
	}
	code, body = admin.do("PATCH", "/scim/v2/Users/"+scimUser.ID, map[string]any{
		"schemas": []string{"urn:ietf:params:scim:api:messages:2.0:PatchOp"},
		"Operations": []map[string]any{
			{"op": "replace", "path": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", "value": "财务部"},
		},
	}, scimHdr)
	expect(t, "scim patch department transfer", code, 200, body)
	daveAcc, err := st.UserAccess(ctx, daveUser.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(daveAcc.Appointments) != 1 || daveAcc.Appointments[0].DepartmentID != finDept.ID || !daveAcc.Appointments[0].IsPrimary {
		t.Fatalf("expected SCIM PATCH to transfer appointments_managed user to 财务部 (%d), got %+v", finDept.ID, daveAcc.Appointments)
	}
	daveAfter, _ := st.GetUser(ctx, daveUser.ID)
	if daveAfter.Department != "财务部" {
		t.Fatalf("expected users.department=财务部 after SCIM transfer, got %q", daveAfter.Department)
	}

	// 给新入职的 dave.hr 颁一个设备令牌，随后 SCIM 推离职 active=false -> 令牌瞬间 401 token_revoked！
	daveTok := issueTestToken(t, admin, daveUser.ID, "laptop", []string{"hub", "agent", "connections"})
	code, body = admin.do("PATCH", "/scim/v2/Users/"+scimUser.ID, map[string]any{
		"schemas":    []string{"urn:ietf:params:scim:api:messages:2.0:PatchOp"},
		"Operations": []map[string]any{{"op": "replace", "path": "active", "value": false}},
	}, scimHdr)
	expect(t, "scim patch offboard", code, 200, body)

	code, body = admin.do("POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, map[string]string{"Authorization": "Bearer " + daveTok})
	expect(t, "scim offboarded token revoked", code, 401, body)

	// SCIM Groups 返回部门列表
	code, body = admin.do("GET", "/scim/v2/Groups", nil, scimHdr)
	expect(t, "scim groups", code, 200, body)
	if !strings.Contains(string(body), "研发部") || !strings.Contains(string(body), "财务部") {
		t.Fatalf("expected departments in SCIM Groups: %s", body)
	}
}
