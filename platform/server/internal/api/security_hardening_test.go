package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/oidc"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestSecurityFeishuVerificationTokenEncryptedAndMigrated(t *testing.T) {
	f := newPrincipalFixture(t)

	// 1. 保存带 FeishuVerificationToken 的 OIDC 配置，响应不得回显明文，落库 JSON 不得含明文
	code, body := f.admin.do("PUT", "/api/admin/auth/oidc", map[string]any{
		"enabled":                 true,
		"preset":                  "feishu",
		"name":                    "飞书登录",
		"issuer":                  "https://open.feishu.cn",
		"clientId":                "cli_test_123",
		"clientSecret":            "sec_test_123",
		"feishuNotify":            true,
		"feishuNotifyActions":     true,
		"feishuVerificationToken": "verify_secret_tok_999",
		"roleMappings":            []any{},
	}, nil)
	expect(t, "保存 OIDC 配置", code, 200, body)
	if strings.Contains(string(body), "verify_secret_tok_999") {
		t.Fatalf("PUT 响应不得回显明文 verification token: %s", body)
	}
	var view map[string]any
	if err := json.Unmarshal(body, &view); err != nil {
		t.Fatal(err)
	}
	if view["feishuVerificationTokenSet"] != true {
		t.Fatalf("feishuVerificationTokenSet 应为 true: %+v", view)
	}

	// 数据库设置原值里不得有明文
	var rawStored json.RawMessage
	if ok, err := f.st.GetSettingJSON(context.Background(), "oidc", &rawStored); err != nil || !ok {
		t.Fatalf("读取 oidc 设置失败: ok=%v err=%v", ok, err)
	}
	if strings.Contains(string(rawStored), "verify_secret_tok_999") {
		t.Fatalf("数据库 settings.oidc 不得包含明文 verification token: %s", rawStored)
	}
	if !strings.Contains(string(rawStored), "feishuVerificationTokenEnc") {
		t.Fatalf("数据库 settings.oidc 应包含密文槽 feishuVerificationTokenEnc: %s", rawStored)
	}

	// 2. 不传 feishuVerificationToken 保存其他字段时，保留既有密文
	code, body = f.admin.do("PUT", "/api/admin/auth/oidc", map[string]any{
		"enabled":             true,
		"preset":              "feishu",
		"name":                "飞书登录改名",
		"issuer":              "https://open.feishu.cn",
		"clientId":            "cli_test_123",
		"feishuNotify":        true,
		"feishuNotifyActions": true,
		"roleMappings":        []any{},
	}, nil)
	expect(t, "未传 token 保留既有密文", code, 200, body)
	var view2 map[string]any
	_ = json.Unmarshal(body, &view2)
	if view2["feishuVerificationTokenSet"] != true {
		t.Fatalf("保留既有 token 后 feishuVerificationTokenSet 应仍为 true: %+v", view2)
	}

	// 3. 模拟旧版明文存库，GET 能识别已设置，再 PUT 自动迁为密文
	legacy := map[string]any{
		"enabled":                 true,
		"preset":                  "feishu",
		"name":                    "旧明文飞书",
		"issuer":                  "https://open.feishu.cn",
		"clientId":                "cli_legacy",
		"feishuNotify":            true,
		"feishuNotifyActions":     true,
		"feishuVerificationToken": "legacy_plain_token_xyz",
		"roleMappings":            []any{},
	}
	if err := f.st.PutSettingJSON(context.Background(), "oidc", legacy, 0); err != nil {
		t.Fatalf("写入旧明文配置: %v", err)
	}
	code, body = f.admin.do("GET", "/api/admin/auth/oidc", nil, nil)
	expect(t, "读取旧明文配置", code, 200, body)
	if strings.Contains(string(body), "legacy_plain_token_xyz") {
		t.Fatalf("GET 不得回显旧明文 token: %s", body)
	}
	var legacyView map[string]any
	_ = json.Unmarshal(body, &legacyView)
	if legacyView["feishuVerificationTokenSet"] != true {
		t.Fatalf("旧明文应显示 feishuVerificationTokenSet=true: %+v", legacyView)
	}
	code, body = f.admin.do("PUT", "/api/admin/auth/oidc", map[string]any{
		"enabled":             true,
		"preset":              "feishu",
		"name":                "旧明文迁移后",
		"issuer":              "https://open.feishu.cn",
		"clientId":            "cli_legacy",
		"feishuNotify":        true,
		"feishuNotifyActions": true,
		"roleMappings":        []any{},
	}, nil)
	expect(t, "迁移旧明文为密文", code, 200, body)
	var migratedRaw json.RawMessage
	_, _ = f.st.GetSettingJSON(context.Background(), "oidc", &migratedRaw)
	if strings.Contains(string(migratedRaw), "legacy_plain_token_xyz") {
		t.Fatalf("保存后旧明文应被清除: %s", migratedRaw)
	}
}

func TestSecurityOIDCCrossOriginRedirectBlocked(t *testing.T) {
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"issuer":"http://evil"}`))
	}))
	defer evil.Close()

	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evil.URL+"/.well-known/openid-configuration", http.StatusFound)
	}))
	defer idp.Close()

	cli := oidc.NewClient(nil)
	_, err := cli.Discover(context.Background(), idp.URL)
	if err == nil || !strings.Contains(err.Error(), "另一个地址") {
		t.Fatalf("OIDC 跨源重定向应被拦，实际 err=%v", err)
	}
}

func TestSecurityRBACDualApprovalAndExclusiveBypassBlocked(t *testing.T) {
	f := newPrincipalFixture(t)

	// 创建两个互斥管理角色 + 开启双人批准（roles.assign）和防自授（no_self_grant）
	code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "sec-role-a", "name": "安全角色A", "permissions": []string{rbac.PortalView, rbac.UsersManage},
	}, nil)
	expect(t, "建角色A", code, 201, body)
	roleA := decodeAs[struct{ ID int64 }](t, body)

	code, body = f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "sec-role-b", "name": "安全角色B", "permissions": []string{rbac.PortalView, rbac.AuditView},
	}, nil)
	expect(t, "建角色B", code, 201, body)
	roleB := decodeAs[struct{ ID int64 }](t, body)

	code, body = f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "plain-holder", "name": "普通持有人角色", "permissions": []string{rbac.PortalView},
	}, nil)
	expect(t, "建普通角色", code, 201, body)
	plainRole := decodeAs[struct{ ID int64 }](t, body)

	holder := f.user(t, "role-holder-1", nil)
	code, body = f.admin.do("PUT", fmt.Sprintf("/api/admin/users/%d/roles", holder.ID), map[string]any{"role_ids": []int64{plainRole.ID}}, nil)
	expect(t, "先赋普通角色", code, 200, body)

	code, body = f.admin.do("PUT", "/api/admin/policy", map[string]any{
		"no_self_grant": true,
		"exclusive":     [][]string{{"sec-role-a", "sec-role-b"}},
		"dual_approval": []string{"roles.assign"},
	}, nil)
	expect(t, "设置管理约束", code, 200, body)

	// 1. 建账号时带互斥角色被拒
	code, body = f.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "clash-new-user", "password": "Password1234!", "role_ids": []int64{roleA.ID, roleB.ID},
	}, nil)
	if code != 403 {
		t.Fatalf("建账号带互斥角色应返回 403，实际 %d %s", code, body)
	}

	// 2. 建账号时带管理角色（双人批准开启）必须进入待审批队列（202），绝不能直接生效管理权限
	code, body = f.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "dual-new-user", "password": "Password1234!", "role_ids": []int64{roleA.ID},
	}, nil)
	if code != http.StatusAccepted {
		t.Fatalf("双人批准下建账号直接给管理角色应返回 202 进入双人审批，实际 %d %s", code, body)
	}
	dualRes := decode[struct {
		User   store.User          `json:"user"`
		Change store.ChangeRequest `json:"change_request"`
	}](t, body)
	if dualRes.Change.Status != "pending" || dualRes.User.ID <= 0 {
		t.Fatalf("双人批准下应生成 pending 审批单，实际 %+v", dualRes)
	}
	dualAcc, err := f.st.UserAccess(context.Background(), dualRes.User.ID)
	if err != nil {
		t.Fatal(err)
	}
	if dualAcc.Has(rbac.AuditView) {
		t.Fatalf("双人批准通过前新账号绝不能持有管理权限: %+v", dualAcc)
	}

	// 3. 给已有人持有的普通角色直接新增管理权限点被拒（409）
	code, body = f.admin.do("PATCH", fmt.Sprintf("/api/admin/roles/%d", plainRole.ID), map[string]any{
		"permissions": []string{rbac.PortalView, rbac.AuditView},
	}, nil)
	if code != 409 {
		t.Fatalf("双人批准下给已有人持有的角色加管理权限点应返回 409，实际 %d %s", code, body)
	}

	// 4. OIDC 组映射新加管理角色映射被拒（409），同组映射互斥角色被拒（400）
	code, body = f.admin.do("PUT", "/api/admin/auth/oidc", map[string]any{
		"enabled":      false,
		"issuer":       "https://idp.example.com",
		"clientId":     "cid",
		"roleMappings": []map[string]any{{"group": "ops", "roleId": roleA.ID}, {"group": "ops", "roleId": roleB.ID}},
	}, nil)
	if code != 400 {
		t.Fatalf("同组映射互斥角色应返回 400，实际 %d %s", code, body)
	}
	code, body = f.admin.do("PUT", "/api/admin/auth/oidc", map[string]any{
		"enabled":      false,
		"issuer":       "https://idp.example.com",
		"clientId":     "cid",
		"roleMappings": []map[string]any{{"group": "ops", "roleId": roleA.ID}},
	}, nil)
	if code != 409 {
		t.Fatalf("双人批准下新加管理角色组映射应返回 409，实际 %d %s", code, body)
	}
}

func TestSecurityHubAddAssetVersionWithLockAndScopeBackfill(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()

	u := f.user(t, "scope-author", nil)
	a := &store.Asset{
		Kind:        store.KindPrompt,
		Slug:        "lock-test-prompt",
		Title:       "行锁测试提示词",
		Description: "desc",
		OwnerID:     &u.ID,
		Scope:       store.Scope{Users: []int64{u.ID}},
		Delivery:    store.DeliveryOptional,
		Status:      store.AssetActive,
	}
	spec := json.RawMessage(`{"title":"v1","description":"d1","body":"b1"}`)
	if err := f.st.CreateAsset(ctx, a, spec, store.StatusPublished, u.ID); err != nil {
		t.Fatalf("CreateAsset: %v", err)
	}
	// 提交扩大范围申请
	if err := f.st.RequestAssetScope(ctx, a.ID, store.Scope{All: true}); err != nil {
		t.Fatalf("RequestAssetScope: %v", err)
	}
	// AddAssetVersionWith 必须在行锁内读到 pending != nil
	var sawPending bool
	ver, status, err := f.st.AddAssetVersionWith(ctx, a.ID, spec, u.ID, func(scope store.Scope, pending *store.Scope) (string, error) {
		sawPending = pending != nil && pending.All
		if sawPending {
			return store.StatusPending, nil
		}
		return store.StatusPublished, nil
	})
	if err != nil {
		t.Fatalf("AddAssetVersionWith: %v", err)
	}
	if !sawPending || ver != 2 || status != store.StatusPending {
		t.Fatalf("行锁回调应看到 pending.All=true 并返回 pending，实际 sawPending=%v ver=%d status=%s", sawPending, ver, status)
	}
}
