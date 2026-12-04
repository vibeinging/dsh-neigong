package api_test

import (
	"context"
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestEmployeeQuotaAdministrator(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()
	actor := f.user(t, "quota-desk", nil)
	zero := int64(0)
	employee := f.user(t, "quota-recipient", &zero)
	role := store.Role{Code: "quota-desk", Name: "额度管理", Permissions: []string{rbac.QuotasManage}}
	if err := f.st.CreateRole(ctx, &role); err != nil {
		t.Fatal(err)
	}
	if err := f.st.SetUserRoles(ctx, actor.ID, []int64{role.ID}); err != nil {
		t.Fatal(err)
	}
	desk := newClient(t, f.ts.URL)
	code, body := desk.do("POST", "/api/auth/login", map[string]any{"username": actor.Username, "password": "employee-password-1"}, nil)
	expect(t, "额度管理员登录", code, 200, body)
	code, body = desk.do("GET", "/api/admin/users", nil, nil)
	expect(t, "获取员工用量与额度", code, 200, body)
	code, body = desk.do("GET", "/api/admin/org/quota-models", nil, nil)
	expect(t, "仅获取可分配模型", code, 200, body)
	var models = decode[map[string][]string](t, body)
	if len(models) != 1 || !slices.Contains(models["models"], "chat") {
		t.Fatalf("models: %s", body)
	}
	for _, op := range []struct {
		method, path string
		data         any
	}{
		{"POST", "/api/admin/invites", map[string]any{}},
		{"PUT", "/api/admin/users/" + itoa(employee.ID) + "/roles", map[string]any{"role_ids": []int64{role.ID}}},
		{"PUT", "/api/admin/org/users/" + itoa(employee.ID) + "/appointments", map[string]any{"appointments": []any{}}},
		{"PATCH", "/api/admin/users/" + itoa(employee.ID), map[string]any{"disabled": true}},
	} {
		code, body = desk.do(op.method, op.path, op.data, nil)
		expect(t, op.path, code, 403, body)
	}
	code, body = desk.do("PATCH", "/api/admin/users/"+itoa(employee.ID)+"/quota", map[string]any{"monthly_token_limit": nil, "allowed_models": []string{"chat"}}, nil)
	expect(t, "单独管理额度", code, 200, body)
	f.token(t, employee.ID, "ent_at_quota_desk", agentScopes, nil, nil)
	a := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_quota_desk"}}
	quota := a.ok("ent_me", map[string]any{"action": "usage"})["quota"].(map[string]any)
	if value, present := quota["monthly_token_limit"]; !present || value != nil {
		t.Fatalf("Agent 额度不一致: %+v", quota)
	}
}
