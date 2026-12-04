package api_test

import (
	"context"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
	"testing"
)

func TestModelAndDeliveryAdminScopes(t *testing.T) {
	f := newPrincipalFixture(t)
	operator := func(name, perm string) *client {
		t.Helper()
		code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{"name": name, "code": name, "permissions": []string{perm}}, nil)
		expect(t, "create role", code, 201, body)
		role := decode[struct{ ID int64 }](t, body)
		pass := "model-admin-test-password"
		code, body = f.admin.do("POST", "/api/admin/users", map[string]any{"username": name, "password": pass, "role_ids": []int64{role.ID}}, nil)
		expect(t, "create operator", code, 201, body)
		c := newClient(t, f.ts.URL)
		code, body = c.do("POST", "/api/auth/login", map[string]string{"username": name, "password": pass}, nil)
		expect(t, "operator login", code, 200, body)
		return c
	}
	model := operator("model-operator", "providers.manage")
	code, body := model.do("PUT", "/api/admin/models/default", map[string]string{"model": "chat"}, nil)
	expect(t, "select enabled model", code, 200, body)
	code, body = model.do("PUT", "/api/admin/models/default", map[string]string{"model": "missing"}, nil)
	expect(t, "reject unavailable model", code, 400, body)
	code, body = model.do("PUT", "/api/admin/settings", map[string]string{"orgName": "test"}, nil)
	expect(t, "isolate system settings", code, 403, body)
	code, body = model.do("GET", "/api/settings", nil, nil)
	expect(t, "read saved settings", code, 200, body)
	if got := decode[store.AppSettings](t, body).Connect.DefaultModel; got != "chat" {
		t.Fatalf("default after refused changes = %q", got)
	}
	quotas := operator("quota-operator", "quotas.manage")
	for _, path := range []string{"/api/admin/models", "/api/admin/providers", "/api/admin/agent-releases"} {
		code, body = quotas.do("GET", path, nil, nil)
		expect(t, "restricted admin list", code, 403, body)
	}
	code, body = quotas.do("PUT", "/api/admin/models/default", map[string]string{"model": ""}, nil)
	expect(t, "quota operator cannot change default", code, 403, body)
	delivery := operator("delivery-operator", "distribution.manage")
	code, body = delivery.do("GET", "/api/agent/releases", nil, nil)
	expect(t, "read employee downloads without portal permission", code, 200, body)
	code, body = newClient(t, f.ts.URL).do("GET", "/api/agent/releases", nil, nil)
	expect(t, "anonymous reader is denied", code, 401, body)
	code, body = delivery.do("GET", "/api/admin/agent-releases", nil, nil)
	expect(t, "deployment operator lists releases", code, 200, body)
	code, body = delivery.do("PUT", "/api/admin/settings", map[string]any{"distribution": map[string]any{"enabled": false}}, nil)
	expect(t, "configure client distribution", code, 200, body)
	code, body = delivery.do("PUT", "/api/admin/settings", map[string]string{"orgName": "test"}, nil)
	expect(t, "deployment operator cannot change enterprise settings", code, 403, body)
}
func TestAdminPreloadExactVersion(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := api.Bootstrap(ctx, st, "admin", "test-password-123"); err != nil {
		t.Fatal(err)
	}
	up := newFakeRegistry(t)
	const name = "connect-plugin-pinned"
	up.add(t, pluginPkg(name, "1.0.0", nil), nil)
	up.add(t, pluginPkg(name, "2.0.0", nil), nil)
	srv := newRegistryServer(t, st, up)
	c := newClient(t, srv.URL)
	code, body := c.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "test-password-123"}, nil)
	expect(t, "login", code, 200, body)
	code, body = c.do("PUT", "/api/admin/settings", map[string]any{"upstream": map[string]any{"registry": "custom", "customRegistry": up.URL}}, nil)
	expect(t, "configure isolated registry", code, 200, body)
	code, body = c.do("POST", "/api/admin/upstream/sync", map[string]any{"names": []string{name}, "version": "latest"}, nil)
	expect(t, "require an exact version", code, 400, body)
	code, body = c.do("POST", "/api/admin/upstream/sync", map[string]any{"names": []string{name}, "version": "1.0.0"}, nil)
	expect(t, "start preload", code, 202, body)
	job := waitJob(t, c, decode[store.SyncJob](t, body).ID)
	if job.Status != "succeeded" {
		t.Fatalf("preload failed: %+v", job)
	}
	if _, err := st.GetVersion(ctx, name, "1.0.0"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.GetVersion(ctx, name, "2.0.0"); err == nil {
		t.Fatal("unexpected latest version")
	}
}
