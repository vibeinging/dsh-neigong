package api_test

import (
	"encoding/json"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
	"strings"
	"testing"
	"time"
)

func TestApplicationMarketPackagePolicy(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := t.Context()
	reader := f.user(t, "market-reader", nil)
	members, err := f.st.UserAppointments(ctx, reader.ID, true)
	if err != nil || len(members) != 1 {
		t.Fatalf("reader membership: %+v %v", members, err)
	}
	financial := store.Department{Name: "财务"}
	if err = f.st.SaveDepartment(ctx, &financial); err != nil {
		t.Fatal(err)
	}
	outside := f.user(t, "market-outsider", nil)
	if err = f.st.SetAppointments(ctx, outside.ID, []rbac.Appointment{{DepartmentID: financial.ID, IsPrimary: true}}); err != nil {
		t.Fatal(err)
	}
	const name = "ent-market-report"
	if err = f.st.EnsureUpstreamPackage(ctx, &store.NpmPackage{Name: name, IsPlugin: true, Title: "报表插件", DistTags: map[string]string{"latest": "1.0.0"}}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err = f.st.InsertMirroredVersion(ctx, &store.NpmVersion{Name: name, Version: "1.0.0", Manifest: json.RawMessage(`{}`), Integrity: "sha512-x", Shasum: strings.Repeat("0", 40), Size: 1, BlobKey: "test", IsPlugin: true, Status: store.StatusPublished, PublishedAt: &now}); err != nil {
		t.Fatal(err)
	}
	if err = f.st.SetPluginPolicy(ctx, store.PluginPolicy{Name: name, Scope: store.Scope{Departments: []string{reader.Department}}, Delivery: store.DeliveryAuto}, reader.ID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		user store.User
		dept int64
		want bool
	}{{reader, members[0].DepartmentID, true}, {outside, financial.ID, false}} {
		s, b := f.admin.do("GET", "/api/admin/app-market?department_id="+itoa(tc.dept), nil, nil)
		expect(t, "管理预览", s, 200, b)
		if strings.Contains(string(b), name) != tc.want {
			t.Fatalf("预览不符：%s", b)
		}
		grantTestConsoleRead(t, f.st, tc.user.ID)
		member := newClient(t, f.ts.URL)
		s, b = member.do("POST", "/api/admin/login", map[string]string{"username": tc.user.Username, "password": "employee-password-1"}, nil)
		expect(t, "读取员工市场前登录", s, 200, b)
		s, b = member.do("GET", "/api/catalog", nil, nil)
		expect(t, "员工市场", s, 200, b)
		if strings.Contains(string(b), name) != tc.want {
			t.Fatalf("员工商城不符：%s", b)
		}
		s, b = member.do("GET", "/api/admin/app-market", nil, nil)
		expect(t, "审计只读权限不能浏览管理商城", s, 403, b)
		token := "ent_at_" + tc.user.Username
		f.token(t, tc.user.ID, token, []string{rbac.ScopeHub}, nil, nil)
		required := (entClient{t: t, base: f.ts.URL, token: token}).catalog().Required
		found := false
		for _, p := range required {
			if p.Name == name {
				found = true
			}
		}
		if found != tc.want {
			t.Fatalf("Agent 自动安装与预览不一致：%+v", required)
		}
	}
}
