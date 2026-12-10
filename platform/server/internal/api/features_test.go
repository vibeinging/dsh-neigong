package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func createDept(t *testing.T, admin *client, name string, parentID *int64) int64 {
	t.Helper()
	payload := map[string]any{"name": name}
	if parentID != nil {
		payload["parent_id"] = *parentID
	}
	code, body := admin.do("POST", "/api/admin/org/departments", payload, nil)
	expect(t, "创建部门 "+name, code, 201, body)
	return decodeAs[struct{ ID int64 }](t, body).ID
}

func setUserDept(t *testing.T, admin *client, userID, deptID int64, roleIDs []int64) {
	t.Helper()
	ap := map[string]any{
		"department_id": deptID,
		"is_primary":    true,
	}
	if len(roleIDs) > 0 {
		ap["role_ids"] = roleIDs
	}
	code, body := admin.do("PUT", fmt.Sprintf("/api/admin/org/users/%d/appointments", userID), map[string]any{
		"appointments": []any{ap},
	}, nil)
	expect(t, "设置部门任职", code, 200, body)
}

func getWhoami(t *testing.T, cli entClient) map[string]any {
	t.Helper()
	code, body, _ := cli.do("GET", "/api/agent/whoami", nil, nil)
	expect(t, "whoami", code, 200, body)
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("decode whoami: %v", err)
	}
	return m
}

func TestFeaturePolicyAndPrecedence(t *testing.T) {
	f := newPrincipalFixture(t)

	// 创建父部门 A、子部门 A1、部门 B 及项目组 P
	deptA := createDept(t, f.admin, "研发中心", nil)
	deptA1 := createDept(t, f.admin, "平台架构组", &deptA)
	deptB := createDept(t, f.admin, "财务部", nil)

	code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code":        "proj-builder",
		"name":        "项目构建师",
		"permissions": []string{rbac.PortalView, rbac.LLMUse},
	}, nil)
	expect(t, "建项目限定角色", code, 201, body)
	projRole := decodeAs[struct{ ID int64 }](t, body).ID

	uParent := f.user(t, "feat-parent", nil)
	uChild := f.user(t, "feat-child", nil)
	uOther := f.user(t, "feat-other", nil)
	uProjLead := f.user(t, "feat-proj-lead", nil)
	uProjGuest := f.user(t, "feat-proj-guest", nil)

	setUserDept(t, f.admin, uParent.ID, deptA, nil)
	setUserDept(t, f.admin, uChild.ID, deptA1, nil)
	setUserDept(t, f.admin, uOther.ID, deptB, nil)
	setUserDept(t, f.admin, uProjLead.ID, deptB, nil)
	setUserDept(t, f.admin, uProjGuest.ID, deptB, nil)

	proj := store.OrgProject{
		Name: "智能改造专项组",
		Members: []store.ProjectMember{
			{UserID: uProjLead.ID, RoleIDs: []int64{projRole}},
			{UserID: uProjGuest.ID},
		},
	}
	code, body = f.admin.do("POST", "/api/admin/org/projects", proj, nil)
	expect(t, "创建项目组", code, 201, body)
	projID := decode[store.OrgProject](t, body).ID

	f.token(t, uParent.ID, "ent_at_fp_p", agentScopes, nil, nil)
	f.token(t, uChild.ID, "ent_at_fp_c", agentScopes, nil, nil)
	f.token(t, uOther.ID, "ent_at_fp_o", agentScopes, nil, nil)
	f.token(t, uProjLead.ID, "ent_at_fp_pl", agentScopes, nil, nil)
	f.token(t, uProjGuest.ID, "ent_at_fp_pg", agentScopes, nil, nil)

	cliParent := entClient{t: t, base: f.ts.URL, token: "ent_at_fp_p"}
	cliChild := entClient{t: t, base: f.ts.URL, token: "ent_at_fp_c"}
	cliOther := entClient{t: t, base: f.ts.URL, token: "ent_at_fp_o"}
	cliProjLead := entClient{t: t, base: f.ts.URL, token: "ent_at_fp_pl"}
	cliProjGuest := entClient{t: t, base: f.ts.URL, token: "ent_at_fp_pg"}

	// 1. 默认态校验：creative.use=whitelist(false), registry.publish 通过 RoleMember 启用(true)，显式 deny 可关闭
	w0 := getWhoami(t, cliOther)
	if w0["can_creative"] != false || w0["can_publish_apps"] != true {
		t.Fatalf("默认功能状态不对: %+v", w0)
	}
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":     rbac.RegistryPublish,
		"target_type": "user",
		"target_id":   uOther.ID,
		"effect":      "deny",
		"reason":      "冻结发布",
	}, nil)
	expect(t, "显式禁用 registry.publish", code, 201, body)
	if getWhoami(t, cliOther)["can_publish_apps"] != false {
		t.Fatal("user deny 应能覆盖 RoleMember 的 registry.publish")
	}

	// 2. 部门授权（include_descendants=false 不覆盖子部门）
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":             rbac.CreativeUse,
		"target_type":         "department",
		"target_id":           deptA,
		"effect":              "allow",
		"include_descendants": false,
		"reason":              "研发中心试用",
	}, nil)
	expect(t, "仅授予父部门", code, 201, body)
	gDept := decode[store.FeatureGrant](t, body)

	if getWhoami(t, cliParent)["can_creative"] != true || getWhoami(t, cliChild)["can_creative"] != false {
		t.Fatal("include_descendants=false 应只覆盖直属父部门，不覆盖子部门")
	}

	// 开启 include_descendants=true 后覆盖子部门
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":             rbac.CreativeUse,
		"target_type":         "department",
		"target_id":           deptA,
		"effect":              "allow",
		"include_descendants": true,
		"reason":              "研发中心含子部门试用",
	}, nil)
	expect(t, "授予含子部门", code, 201, body)
	if getWhoami(t, cliChild)["can_creative"] != true {
		t.Fatal("include_descendants=true 应覆盖子部门")
	}

	// 3. 项目组 + scoped_role_id 精确授权
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":        rbac.CreativeUse,
		"target_type":    "project",
		"target_id":      projID,
		"scoped_role_id": projRole,
		"effect":         "allow",
	}, nil)
	expect(t, "项目组角色授权", code, 201, body)
	if getWhoami(t, cliProjLead)["can_creative"] != true || getWhoami(t, cliProjGuest)["can_creative"] != false {
		t.Fatal("project + scoped_role_id 应仅授权项目内指定角色")
	}

	// 4. 优先级：user deny 覆盖 department allow
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":     rbac.CreativeUse,
		"target_type": "user",
		"target_id":   uChild.ID,
		"effect":      "deny",
		"reason":      "暂停试用",
	}, nil)
	expect(t, "个人显式禁用", code, 201, body)
	if getWhoami(t, cliChild)["can_creative"] != false {
		t.Fatal("user deny 应高于 department allow")
	}

	// 5. all_except 策略下，默认放行但显式禁用生效
	code, body = f.admin.do("PUT", "/api/admin/features/creative.use/policy", map[string]any{
		"default_mode": rbac.DefaultPolicyAllExcept,
	}, nil)
	expect(t, "切换为 all_except", code, 200, body)
	if getWhoami(t, cliOther)["can_creative"] != true {
		t.Fatal("all_except 下未受限员工应默认拥有 creative.use")
	}
	if getWhoami(t, cliChild)["can_creative"] != false {
		t.Fatal("all_except 下被 user deny 的员工仍应被禁用")
	}

	// 6. 将 registry.publish 切换为默认关闭（whitelist）时，普通 member 员工应真实关闭；切回 all_except 恢复开放
	code, body = f.admin.do("PUT", "/api/admin/features/registry.publish/policy", map[string]any{
		"default_mode": rbac.DefaultPolicyWhitelist,
	}, nil)
	expect(t, "将发布能力切为默认关闭", code, 200, body)
	if getWhoami(t, cliParent)["can_publish_apps"] != false {
		t.Fatal("发布能力切为 whitelist 后，仅持默认 member 角色的员工应关闭发布权限")
	}
	code, body = f.admin.do("PUT", "/api/admin/features/registry.publish/policy", map[string]any{
		"default_mode": rbac.DefaultPolicyAllExcept,
	}, nil)
	expect(t, "将发布能力恢复默认开放", code, 200, body)
	if getWhoami(t, cliParent)["can_publish_apps"] != true {
		t.Fatal("发布能力恢复 all_except 后，普通 member 员工应恢复发布权限")
	}

	// 撤销父部门 grant 仍正常返回 204
	code, body = f.admin.do("DELETE", fmt.Sprintf("/api/admin/features/grants/%d", gDept.ID), nil, nil)
	expect(t, "撤销部门授权", code, 204, body)
}

func TestFeatureGrantsDoNotBlockHRAdmin(t *testing.T) {
	f := newPrincipalFixture(t)

	// 创建仅拥有人事管理权限的 HR 管理员（无 creative.use / registry.publish）
	code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code":        "hr-only",
		"name":        "人事管理员",
		"permissions": []string{rbac.PortalView, rbac.UsersView, rbac.UsersManage},
	}, nil)
	expect(t, "建 HR 角色", code, 201, body)
	hrRole := decodeAs[struct{ ID int64 }](t, body).ID

	hr := f.user(t, "hr-mgr", nil)
	code, body = f.admin.do("PUT", fmt.Sprintf("/api/admin/users/%d/roles", hr.ID), map[string]any{"role_ids": []int64{hrRole}}, nil)
	expect(t, "赋 HR 角色", code, 200, body)

	emp := f.user(t, "super-feature-emp", nil)
	for _, feat := range []string{rbac.CreativeUse, rbac.RegistryPublish} {
		code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
			"feature":     feat,
			"target_type": "user",
			"target_id":   emp.ID,
			"effect":      "allow",
		}, nil)
		expect(t, "授予功能 "+feat, code, 201, body)
	}

	// 员工拿到全部可控功能权限后：
	// 1. 仍不能登录网页管理后台
	empWeb := newClient(t, f.ts.URL)
	code, body = empWeb.do("POST", "/api/admin/login", map[string]string{"username": emp.Username, "password": "employee-password-1"}, nil)
	expect(t, "仅功能权限员工禁止进管理台", code, 403, body)

	// 2. HR 管理员不受 feature perms 影响，依然 outranks 该员工并可正常停用/启用
	hrWeb := newClient(t, f.ts.URL)
	code, body = hrWeb.do("POST", "/api/auth/login", map[string]string{"username": hr.Username, "password": "employee-password-1"}, nil)
	expect(t, "HR 登录", code, 200, body)
	code, body = hrWeb.do("PATCH", fmt.Sprintf("/api/admin/users/%d", emp.ID), map[string]any{"disabled": true}, nil)
	expect(t, "HR 停用功能权限员工", code, 200, body)
}

func TestScopedDelegationAndLifecycle(t *testing.T) {
	f := newPrincipalFixture(t)

	deptA := createDept(t, f.admin, "商业化研发部", nil)
	deptA1 := createDept(t, f.admin, "商业化后端组", &deptA)
	deptB := createDept(t, f.admin, "交付服务部", nil)

	mgr := f.user(t, "scoped-mgr", nil)
	empIn := f.user(t, "scoped-emp-in", nil)
	empOut := f.user(t, "scoped-emp-out", nil)

	// 为 empIn 配置无发布能力的基础角色，以验证总部直授未绑定 registry.publish 的转岗审计与一键清理
	code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code":        "basic-no-publish",
		"name":        "基础员工（无发布）",
		"permissions": []string{rbac.PortalView, rbac.LLMUse, rbac.RegistryUse},
	}, nil)
	expect(t, "建基础无发布角色", code, 201, body)
	basicNoPubRole := decodeAs[struct{ ID int64 }](t, body).ID
	code, body = f.admin.do("PUT", fmt.Sprintf("/api/admin/users/%d/roles", empIn.ID), map[string]any{"role_ids": []int64{basicNoPubRole}}, nil)
	expect(t, "赋基础无发布角色", code, 200, body)

	setUserDept(t, f.admin, mgr.ID, deptA, nil)
	setUserDept(t, f.admin, empIn.ID, deptA1, nil)
	setUserDept(t, f.admin, empOut.ID, deptB, nil)

	f.token(t, mgr.ID, "ent_at_sc_mgr", agentScopes, nil, nil)
	f.token(t, empIn.ID, "ent_at_sc_emp", agentScopes, nil, nil)
	mgrCli := entClient{t: t, base: f.ts.URL, token: "ent_at_sc_mgr"}
	empCli := entClient{t: t, base: f.ts.URL, token: "ent_at_sc_emp"}

	// 1. 总部将 deptA（含子部门）下 creative.use 管理权下放给 mgr
	code, body = f.admin.do("POST", "/api/admin/scoped-admins", map[string]any{
		"user_id":              mgr.ID,
		"scope_type":           "department",
		"scope_id":             deptA,
		"include_descendants":  true,
		"delegated_features":   []string{rbac.CreativeUse},
		"can_approve_requests": true,
		"reason":               "研发线试点管理员",
	}, nil)
	expect(t, "下放部门功能管理权", code, 201, body)

	// 2. 非法令牌校验：API Client 令牌 & Legacy npm 令牌不得访问 /api/scoped/*
	clientTok := &store.AccessToken{
		UserID: mgr.ID, Name: "api-cli-tok", Prefix: "ent_at_cli", Source: "client",
		Scopes: agentScopes, ClientKind: store.ClientKindThirdParty, ClientName: "api-cli", CreatedBy: mgr.ID,
	}
	clientID := int64(9999)
	// 先建一个真实的 API Client 满足外键
	code, cBody := f.admin.do("POST", "/api/admin/clients", map[string]any{
		"name": "third-party-test", "owner_user_id": mgr.ID, "scopes": agentScopes,
	}, nil)
	expect(t, "建 API 客户端", code, 201, cBody)
	clientID = decodeAs[struct{ ID int64 }](t, cBody).ID
	clientTok.APIClientID = &clientID
	if err := f.st.CreateAccessToken(context.Background(), clientTok, secret.Hash("ent_at_sc_thirdparty")); err != nil {
		t.Fatal(err)
	}
	thirdCli := entClient{t: t, base: f.ts.URL, token: "ent_at_sc_thirdparty"}
	if c, _, _ := thirdCli.do("GET", "/api/scoped/my-scopes", nil, nil); c != 403 {
		t.Fatalf("第三方 API Client 令牌访问 /api/scoped 应返回 403，实际 %d", c)
	}
	npmPlain := legacyNpmToken(t, f.st, mgr.ID, "publish")
	npmCli := entClient{t: t, base: f.ts.URL, token: npmPlain}
	if c, _, _ := npmCli.do("GET", "/api/scoped/my-scopes", nil, nil); c != 403 {
		t.Fatalf("Legacy npm 令牌访问 /api/scoped 应返回 403，实际 %d", c)
	}

	// 3. DSH 交互令牌可正常打开应用内管理台，且目录修订号随功能变化递增
	revBefore := (agent{empCli}).catalog().Revision
	c, raw, _ := mgrCli.do("GET", "/api/scoped/my-scopes", nil, nil)
	expect(t, "查看我的下放范围", c, 200, raw)
	c, raw, _ = mgrCli.do("GET", fmt.Sprintf("/api/scoped/members?scope_type=department&scope_id=%d", deptA), nil, nil)
	expect(t, "查看管辖成员", c, 200, raw)

	// 越权防护：禁止修改未下放的功能、禁止跨部门授权、禁止改 global_role、禁止给自己授权、禁止二次下放
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   map[string]any
	}{
		{"未下放功能", "POST", "/api/scoped/grants", map[string]any{"feature": rbac.RegistryPublish, "target_type": "user", "target_id": empIn.ID, "effect": "allow"}},
		{"部门外员工", "POST", "/api/scoped/grants", map[string]any{"feature": rbac.CreativeUse, "target_type": "user", "target_id": empOut.ID, "effect": "allow"}},
		{"全局角色", "POST", "/api/scoped/grants", map[string]any{"feature": rbac.CreativeUse, "target_type": "global_role", "target_id": 1, "effect": "allow"}},
		{"给自己授权", "POST", "/api/scoped/grants", map[string]any{"feature": rbac.CreativeUse, "target_type": "user", "target_id": mgr.ID, "effect": "allow"}},
	} {
		sc, sb, _ := mgrCli.do(tc.method, tc.path, tc.body, nil)
		if sc != 403 {
			t.Fatalf("%s 应返回 403，实际 %d %s", tc.name, sc, sb)
		}
	}
	if sc, _, _ := mgrCli.do("POST", "/api/admin/scoped-admins", map[string]any{"user_id": empIn.ID, "scope_type": "department", "scope_id": deptA, "delegated_features": []string{rbac.CreativeUse}}, nil); sc != 401 && sc != 403 {
		t.Fatalf("一级受托人桌面令牌不得调用后台二次下放: %d", sc)
	}
	mgrWeb := newClient(t, f.ts.URL)
	if sc, _ := mgrWeb.do("POST", "/api/admin/login", map[string]string{"username": mgr.Username, "password": "employee-password-1"}, nil); sc != 403 {
		t.Fatalf("一级受托人不得凭下放资格直接登录管理后台: %d", sc)
	}

	// 4. mgr 给子部门员工 empIn 授予 creative.use -> 自动绑定到 deptA，并触发 Revision 变化
	c, raw, _ = mgrCli.do("POST", "/api/scoped/grants", map[string]any{
		"feature":     rbac.CreativeUse,
		"target_type": "user",
		"target_id":   empIn.ID,
		"effect":      "allow",
		"reason":      "小组项目开发",
	}, nil)
	expect(t, "部门管理员授予子部门成员", c, 201, raw)
	boundGrant := decode[store.FeatureGrant](t, raw)
	if boundGrant.BoundScopeType != "department" || boundGrant.BoundScopeID != deptA {
		t.Fatalf("应自动绑定到部门 A (%d): %+v", deptA, boundGrant)
	}
	if getWhoami(t, empCli)["can_creative"] != true {
		t.Fatal("empIn 应立刻生效 creative.use")
	}
	if (agent{empCli}).catalog().Revision == revBefore {
		t.Fatal("功能权限变化后 catalog.Revision 应改变")
	}

	// 总部给 empIn 再发一条无组织绑定的 registry.publish，scoped admin 无权撤销，且会进转岗残留审计
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":     rbac.RegistryPublish,
		"target_type": "user",
		"target_id":   empIn.ID,
		"effect":      "allow",
		"reason":      "总部直授个人发布权限",
	}, nil)
	expect(t, "总部直授无绑定功能", code, 201, body)
	unboundGrant := decode[store.FeatureGrant](t, body)
	if sc, _, _ := mgrCli.do("DELETE", fmt.Sprintf("/api/scoped/grants/%d", unboundGrant.ID), nil, nil); sc != 403 {
		t.Fatalf("受托人不应有权撤回总部直授功能：%d", sc)
	}

	// 5. Department change preview 统计关联的 feature grants 与 scoped admins
	code, body = f.admin.do("POST", fmt.Sprintf("/api/admin/org/departments/%d/change-preview", deptA), map[string]any{
		"action":    "merge",
		"target_id": deptB,
	}, nil)
	expect(t, "部门变更预览", code, 200, body)
	pre := decode[store.ChangePreview](t, body)
	if pre.FeatureGrantCount < 1 || pre.ScopedAdminCount < 1 {
		t.Fatalf("变更预览应提示功能授权数和一级下放数: %+v", pre)
	}

	// 6. empIn 转岗到 deptB：绑定在 deptA 的 creative.use 自动失效，无绑定的 registry.publish 进入转岗审计并可一键回收
	setUserDept(t, f.admin, empIn.ID, deptB, nil)
	whoAfterTransfer := getWhoami(t, empCli)
	if whoAfterTransfer["can_creative"] != false {
		t.Fatalf("转岗离开部门后绑定功能应自动失效: %+v", whoAfterTransfer)
	}
	if whoAfterTransfer["can_publish_apps"] != true {
		t.Fatal("未绑定部门的个人功能仍暂时留存以便审计清理")
	}

	code, body = f.admin.do("GET", fmt.Sprintf("/api/admin/users/%d/transfer-audit", empIn.ID), nil, nil)
	expect(t, "转岗权限审计", code, 200, body)
	auditRes := decode[store.TransferLeftovers](t, body)
	if len(auditRes.Features) != 1 || auditRes.Features[0].GrantID != unboundGrant.ID {
		t.Fatalf("转岗审计应列出未绑定的个人功能授权: %+v", auditRes.Features)
	}

	code, body = f.admin.do("POST", fmt.Sprintf("/api/admin/users/%d/transfer-cleanup", empIn.ID), map[string]any{"all": true}, nil)
	expect(t, "转岗一键清理", code, 200, body)
	if getWhoami(t, empCli)["can_publish_apps"] != false {
		t.Fatal("一键清理后个人未绑定功能应被撤回")
	}

	// 7. 受托人 mgr 转岗出 deptA 后，其一级管理下放资格自动失效
	setUserDept(t, f.admin, mgr.ID, deptB, nil)
	if sc, _, _ := mgrCli.do("GET", "/api/scoped/my-scopes", nil, nil); sc != 403 {
		t.Fatalf("受托人转岗离开受托部门后下放资格应自动失效，实际 %d", sc)
	}
}

func TestFeatureRequestWorkflow(t *testing.T) {
	f := newPrincipalFixture(t)

	dept := createDept(t, f.admin, "创新产品部", nil)
	mgr := f.user(t, "req-mgr", nil)
	emp := f.user(t, "req-emp", nil)
	setUserDept(t, f.admin, mgr.ID, dept, nil)
	setUserDept(t, f.admin, emp.ID, dept, nil)

	f.token(t, mgr.ID, "ent_at_rq_mgr", agentScopes, nil, nil)
	f.token(t, emp.ID, "ent_at_rq_emp", agentScopes, nil, nil)
	mgrCli := entClient{t: t, base: f.ts.URL, token: "ent_at_rq_mgr"}
	empCli := entClient{t: t, base: f.ts.URL, token: "ent_at_rq_emp"}

	// 1. 委派时不传 can_approve_requests 默认开启审批资格；且 my-scopes 计数与 requests 列表严格一致
	dept2 := createDept(t, f.admin, "数据平台部", nil)
	mgrNoApprove := f.user(t, "req-mgr-no-approve", nil)
	setUserDept(t, f.admin, mgrNoApprove.ID, dept, nil)
	f.token(t, mgrNoApprove.ID, "ent_at_rq_mgr_noap", agentScopes, nil, nil)
	mgrNoApproveCli := entClient{t: t, base: f.ts.URL, token: "ent_at_rq_mgr_noap"}

	code, body := f.admin.do("POST", "/api/admin/scoped-admins", map[string]any{
		"user_id":              mgrNoApprove.ID,
		"scope_type":           "department",
		"scope_id":             dept,
		"delegated_features":   []string{rbac.CreativeUse},
		"can_approve_requests": false,
	}, nil)
	expect(t, "委派仅授权不可审批的部门管理员", code, 201, body)

	code, body = f.admin.do("POST", "/api/admin/scoped-admins", map[string]any{
		"user_id":            mgr.ID,
		"scope_type":         "department",
		"scope_id":           dept,
		"delegated_features": []string{rbac.CreativeUse},
	}, nil)
	expect(t, "省略 can_approve_requests 默认开启审批", code, 201, body)
	if sg := decode[store.ScopedAdminGrant](t, body); !sg.CanApproveRequests {
		t.Fatalf("省略 can_approve_requests 时应默认 true，实际 %+v", sg)
	}

	// 员工申请使用创造模式
	c, raw, _ := empCli.do("POST", "/api/me/feature-requests", map[string]any{
		"feature":        rbac.CreativeUse,
		"reason":         "需要为客服团队升级工单工作台",
		"requested_days": 30,
	}, nil)
	expect(t, "提交功能申请", c, 201, raw)
	fr := decode[store.FeatureRequest](t, raw)

	// 验证 mgr 的 my-scopes 与 scoped/requests 按 scope 筛选结果完全一致
	c, scRaw, _ := mgrCli.do("GET", "/api/scoped/my-scopes", nil, nil)
	expect(t, "查 mgr 范围摘要", c, 200, scRaw)
	scSummary := decode[struct {
		PendingTotal int `json:"pending_total"`
		Scopes       []struct {
			ScopeID            int64 `json:"scope_id"`
			CanApproveRequests bool  `json:"can_approve_requests"`
			PendingRequests    int   `json:"pending_requests"`
		} `json:"scopes"`
	}](t, scRaw)
	if scSummary.PendingTotal != 1 || len(scSummary.Scopes) != 1 || scSummary.Scopes[0].PendingRequests != 1 {
		t.Fatalf("mgr 范围待审计数应为 1，实际 %+v", scSummary)
	}
	c, rqRaw, _ := mgrCli.do("GET", fmt.Sprintf("/api/scoped/requests?status=pending&scope_type=department&scope_id=%d", dept), nil, nil)
	expect(t, "按部门过滤待审申请", c, 200, rqRaw)
	rqList := decode[struct{ Requests []store.FeatureRequest `json:"requests"` }](t, rqRaw)
	if len(rqList.Requests) != 1 || rqList.Requests[0].ID != fr.ID {
		t.Fatalf("按部门过滤应返回 emp 的申请，实际 %+v", rqList.Requests)
	}
	// 非管辖部门筛选应返回空列表，而非泄漏其他部门申请
	c, otherRqRaw, _ := mgrCli.do("GET", fmt.Sprintf("/api/scoped/requests?status=pending&scope_type=department&scope_id=%d", dept2), nil, nil)
	expect(t, "按未管辖部门过滤申请", c, 200, otherRqRaw)
	otherRqList := decode[struct{ Requests []store.FeatureRequest `json:"requests"` }](t, otherRqRaw)
	if len(otherRqList.Requests) != 0 {
		t.Fatalf("未管辖部门筛选应返回空数组，实际 %+v", otherRqList.Requests)
	}

	// 验证 can_approve_requests=false 时角标计数为 0，与空申请列表一致
	c, noApScRaw, _ := mgrNoApproveCli.do("GET", "/api/scoped/my-scopes", nil, nil)
	expect(t, "查无审批权管理员范围摘要", c, 200, noApScRaw)
	noApSummary := decode[struct {
		PendingTotal int `json:"pending_total"`
		Scopes       []struct {
			CanApproveRequests bool `json:"can_approve_requests"`
			PendingRequests    int  `json:"pending_requests"`
		} `json:"scopes"`
	}](t, noApScRaw)
	if noApSummary.PendingTotal != 0 || len(noApSummary.Scopes) != 1 || noApSummary.Scopes[0].PendingRequests != 0 || noApSummary.Scopes[0].CanApproveRequests {
		t.Fatalf("无审批权委派的待审角标必须为 0，实际 %+v", noApSummary)
	}
	c, noApRqRaw, _ := mgrNoApproveCli.do("GET", fmt.Sprintf("/api/scoped/requests?status=pending&scope_type=department&scope_id=%d", dept), nil, nil)
	expect(t, "查无审批权管理员申请列表", c, 200, noApRqRaw)
	if got := decode[struct{ Requests []store.FeatureRequest `json:"requests"` }](t, noApRqRaw); len(got.Requests) != 0 {
		t.Fatalf("无审批权委派不应看到待审申请，实际 %+v", got.Requests)
	}

	c, myRaw, _ := empCli.do("GET", "/api/me/feature-requests", nil, nil)
	expect(t, "查我的申请", c, 200, myRaw)

	// 2. 禁止自批（即使申请者也是管理员/委派人）
	c, selfRaw, _ := mgrCli.do("POST", "/api/me/feature-requests", map[string]any{
		"feature": rbac.CreativeUse,
		"reason":  "测试自批拦截",
	}, nil)
	expect(t, "mgr 自己提交申请", c, 201, selfRaw)
	mgrReq := decode[store.FeatureRequest](t, selfRaw)
	if sc, _, _ := mgrCli.do("POST", fmt.Sprintf("/api/scoped/requests/%d", mgrReq.ID), map[string]any{"action": "approve"}, nil); sc != 403 {
		t.Fatalf("严禁审批本人提交的申请: %d", sc)
	}

	// 3. 委派人审批通过 emp 的申请，并检查幂等防重（二次审批返回 409）
	c, decRaw, _ := mgrCli.do("POST", fmt.Sprintf("/api/scoped/requests/%d", fr.ID), map[string]any{
		"action": "approve",
		"note":   "同意试用 30 天",
	}, nil)
	expect(t, "审批通过申请", c, 200, decRaw)
	if getWhoami(t, empCli)["can_creative"] != true {
		t.Fatal("审批通过后员工应立即获得 creative.use")
	}
	if sc, _, _ := mgrCli.do("POST", fmt.Sprintf("/api/scoped/requests/%d", fr.ID), map[string]any{"action": "approve"}, nil); sc != 409 {
		t.Fatalf("重复审批同一申请应返回 409，实际 %d", sc)
	}
}

func TestFeatureRequestInAppNotifications(t *testing.T) {
	f := newPrincipalFixture(t)

	dept := createDept(t, f.admin, "提醒测试部", nil)
	mgr := f.user(t, "notif-mgr", nil)
	emp := f.user(t, "notif-emp", nil)
	setUserDept(t, f.admin, mgr.ID, dept, nil)
	setUserDept(t, f.admin, emp.ID, dept, nil)

	f.token(t, mgr.ID, "ent_at_nf_mgr", agentScopes, nil, nil)
	f.token(t, emp.ID, "ent_at_nf_emp", agentScopes, nil, nil)
	mgrCli := entClient{t: t, base: f.ts.URL, token: "ent_at_nf_mgr"}
	empCli := entClient{t: t, base: f.ts.URL, token: "ent_at_nf_emp"}

	code, body := f.admin.do("POST", "/api/admin/scoped-admins", map[string]any{
		"user_id":              mgr.ID,
		"scope_type":           "department",
		"scope_id":             dept,
		"delegated_features":   []string{rbac.CreativeUse},
		"can_approve_requests": true,
	}, nil)
	expect(t, "委派审批人", code, 201, body)

	// 1. 员工提交申请 -> 审批人 whoami 与 /api/me/notifications 立即出现未读待审提醒
	c, raw, _ := empCli.do("POST", "/api/me/feature-requests", map[string]any{
		"feature":        rbac.CreativeUse,
		"reason":         "开发团队效率看板",
		"requested_days": 30,
	}, nil)
	expect(t, "员工提交功能申请", c, 201, raw)
	fr := decode[store.FeatureRequest](t, raw)

	mgrWho := getWhoami(t, mgrCli)
	if int(mgrWho["pending_scoped_approvals"].(float64)) != 1 || int(mgrWho["unread_notifications"].(float64)) < 1 {
		t.Fatalf("审批人 whoami 应包含待审数与未读提醒: %+v", mgrWho)
	}
	c, nRaw, _ := mgrCli.do("GET", "/api/me/notifications?unread_only=1", nil, nil)
	expect(t, "查审批人未读提醒", c, 200, nRaw)
	mgrNotifs := decode[struct {
		UnreadCount      int                      `json:"unread_count"`
		PendingApprovals int                      `json:"pending_approvals"`
		Notifications    []store.UserNotification `json:"notifications"`
	}](t, nRaw)
	if mgrNotifs.PendingApprovals != 1 || mgrNotifs.UnreadCount < 1 || len(mgrNotifs.Notifications) == 0 ||
		mgrNotifs.Notifications[0].Kind != store.NotifyKindFeatureRequestPending {
		t.Fatalf("审批人应收到 feature_request.pending 未读提醒: %+v", mgrNotifs)
	}

	// 2. 审批通过 -> 审批人关联待审提醒自动标已读，员工收到 approved 未读提醒
	c, decRaw, _ := mgrCli.do("POST", fmt.Sprintf("/api/scoped/requests/%d", fr.ID), map[string]any{
		"action": "approve",
		"note":   "已同意",
	}, nil)
	expect(t, "审批通过", c, 200, decRaw)

	mgrWhoAfter := getWhoami(t, mgrCli)
	if int(mgrWhoAfter["pending_scoped_approvals"].(float64)) != 0 || int(mgrWhoAfter["unread_notifications"].(float64)) != 0 {
		t.Fatalf("审批通过后审批人待审提醒应自动清零: %+v", mgrWhoAfter)
	}

	c, empNRaw, _ := empCli.do("GET", "/api/me/notifications?unread_only=1", nil, nil)
	expect(t, "查员工未读审批结果提醒", c, 200, empNRaw)
	empNotifs := decode[struct {
		UnreadCount   int                      `json:"unread_count"`
		Notifications []store.UserNotification `json:"notifications"`
	}](t, empNRaw)
	if empNotifs.UnreadCount != 1 || len(empNotifs.Notifications) != 1 ||
		empNotifs.Notifications[0].Kind != store.NotifyKindFeatureRequestApproved {
		t.Fatalf("员工应收到 feature_request.approved 提醒: %+v", empNotifs)
	}

	// 3. 员工点击「知道了」标记已读 -> 未读数归零
	c, readRaw, _ := empCli.do("POST", "/api/me/notifications/read", map[string]any{
		"ids": []int64{empNotifs.Notifications[0].ID},
	}, nil)
	expect(t, "标记提醒已读", c, 200, readRaw)
	if int(getWhoami(t, empCli)["unread_notifications"].(float64)) != 0 {
		t.Fatal("标记已读后 unread_notifications 应为 0")
	}
}

func TestConnectionsAuthorIsolation(t *testing.T) {
	f := newPrincipalFixture(t)

	// 上游模拟业务接口供 /api/me/connections/replay 验证
	biz := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"items":[{"id":1}]}`))
	}))
	defer biz.Close()

	// 管理员先创建一个企业托管连接
	code, body := f.admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection",
		"slug": "hq-erp",
		"spec": map[string]any{
			"type": "openapi", "title": "HQ ERP", "url": biz.URL,
			"openapi": fmt.Sprintf("openapi: 3.0.0\ninfo: {title: HQ, version: 1.0}\nservers: [{url: %s}]\npaths:\n  /ping:\n    get: {operationId: ping, responses: {'200': {description: ok}}}\n", biz.URL),
		},
	}, nil)
	expect(t, "创建企业连接", code, 201, body)
	hqConnID := decodeAs[struct {
		Asset struct{ ID int64 } `json:"asset"`
	}](t, body).Asset.ID

	dept := createDept(t, f.admin, "效率工具部", nil)
	author := f.user(t, "conn-author", nil)
	setUserDept(t, f.admin, author.ID, dept, nil)
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":     rbac.CreativeUse,
		"target_type": "user",
		"target_id":   author.ID,
		"effect":      "allow",
	}, nil)
	expect(t, "授予使用创造模式权限", code, 201, body)
	// 显式关闭发布能力，验证「能自己造草稿，但不能往外提审/共享」的正交边界
	code, body = f.admin.do("POST", "/api/admin/features/grants", map[string]any{
		"feature":     rbac.RegistryPublish,
		"target_type": "user",
		"target_id":   author.ID,
		"effect":      "deny",
	}, nil)
	expect(t, "关闭发布能力", code, 201, body)

	f.token(t, author.ID, "ent_at_conn_author", agentScopes, nil, nil)
	cli := entClient{t: t, base: f.ts.URL, token: "ent_at_conn_author"}

	if who := getWhoami(t, cli); who["can_creative"] != true || who["can_connect"] != true || who["can_publish_apps"] != false {
		t.Fatalf("whoami 应由 creative.use 自动解锁子能力且保持 registry.publish=false: %+v", who)
	}
	skillNames := (agent{cli}).catalog().skillNames()
	for _, want := range []string{"ent-field-engineer", "ent-extension-dev", "ent-legacy-probe"} {
		if !slices.Contains(skillNames, want) {
			t.Fatalf("creative.use 应自动下发子技能 %s，实际 %v", want, skillNames)
		}
	}

	// 1. 允许通过 MCP ent_connect 调用 replay 与 create（以及同步自己的连接）和创建个人微应用草稿
	openSpec := map[string]any{
		"type":  "openapi",
		"title": "My CRM",
		"url":   biz.URL,
		"openapi": fmt.Sprintf("openapi: 3.0.0\ninfo: {title: MyCRM, version: 1.0}\nservers: [{url: %s}]\npaths:\n  /ping:\n    get: {operationId: ping, responses: {'200': {description: ok}}}\n", biz.URL),
	}
	ag := agent{cli}
	repRes := ag.ok("ent_connect", map[string]any{
		"action": "replay",
		"spec":   openSpec,
		"sample": map[string]any{"method": "GET", "path": "/ping"},
	})
	if repRes["ok"] != true {
		t.Fatalf("ent_connect replay 失败: %+v", repRes)
	}
	creRes := ag.ok("ent_connect", map[string]any{
		"action": "create",
		"slug":   "my-crm-conn",
		"spec":   openSpec,
	})
	ownConnID := int64(creRes["asset"].(map[string]any)["id"].(float64))
	syncOwn := ag.ok("ent_connect", map[string]any{
		"action": "sync",
		"id":     ownConnID,
	})
	if syncOwn["ok"] != true {
		t.Fatalf("creative.use 应可同步自己创建的连接: %+v", syncOwn)
	}

	// 仅有 creative.use（无 registry.publish）可创建微应用草稿，但不得提交审核上架
	appDraftRes := ag.ok("ent_hub", map[string]any{
		"action":              "create",
		"kind":                "app",
		"slug":                "my-draft-desk",
		"owner_department_id": dept,
		"spec": map[string]any{
			"title":       "个人测试微应用",
			"description": "个人测试草稿",
			"persona":     "测试草稿",
		},
	})
	draftAppID := int64(appDraftRes["asset"].(map[string]any)["id"].(float64))
	ag.fail("ent_hub", map[string]any{"action": "submit", "id": draftAppID})

	// 2. 不得越权同步他人/总部托管连接，也不得访问管理后台连接接口
	ag.fail("ent_connect", map[string]any{"action": "sync", "id": hqConnID})

	// 赋予仅 UsersView 的管理台角色以登录后台会话，验证 /api/admin/connections/test 与 DELETE /api/hub/{hqConnID} 均返回 403
	code, body = f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "users-viewer", "name": "人员只读", "permissions": []string{rbac.PortalView, rbac.UsersView},
	}, nil)
	expect(t, "建只读角色", code, 201, body)
	uvRoleID := decodeAs[struct{ ID int64 }](t, body).ID
	code, body = f.admin.do("PUT", fmt.Sprintf("/api/admin/users/%d/roles", author.ID), map[string]any{"role_ids": []int64{uvRoleID}}, nil)
	expect(t, "赋只读角色", code, 200, body)
	authorWeb := newClient(t, f.ts.URL)
	code, body = authorWeb.do("POST", "/api/admin/login", map[string]string{"username": author.Username, "password": "employee-password-1"}, nil)
	expect(t, "web 登录", code, 200, body)
	if ac, ab := authorWeb.do("POST", "/api/admin/connections/test", map[string]any{}, nil); ac != 403 {
		t.Fatalf("仅 creative.use 不得访问 /api/admin/connections/test，实际 %d %s", ac, ab)
	}
	if dc, db := authorWeb.do("DELETE", fmt.Sprintf("/api/hub/%d", hqConnID), nil, nil); dc != 403 {
		t.Fatalf("仅 creative.use 不得删除总部连接，实际 %d %s", dc, db)
	}
}
