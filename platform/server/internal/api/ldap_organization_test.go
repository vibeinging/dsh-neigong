package api_test

import (
	"context"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/ldapauth/ldaptest"
	"testing"
)

func TestLDAPStructuredOrganization(t *testing.T) {
	f := newPrincipalFixture(t)
	d := ldaptest.Start(t)
	ctx := context.Background()
	d.Add(ldapSvc, "svc-fixture-password", map[string][]string{"cn": {"svc"}})
	rd := "ou=research," + ldapBase
	app := "ou=apps," + rd
	legal := "ou=legal," + ldapBase
	for _, unit := range []struct{ dn, id, name string }{{rd, "rd-id", "研发"}, {app, "app-id", "应用组"}, {legal, "legal-id", "法务"}} {
		d.Add(unit.dn, "", map[string][]string{"objectClass": {"organizationalUnit"}, "entryUUID": {unit.id}, "ou": {unit.name}})
	}
	attrs := person("staff", "目录成员", "旧标签")
	attrs["entryUUID"] = []string{"stable-user"}
	attrs["orgUnits"] = []string{legal}
	userDN := "uid=staff," + app
	d.Add(userDN, "staff-fixture-password", attrs)
	body := map[string]any{"enabled": true, "url": d.URL, "baseDn": ldapBase, "bindDn": ldapSvc, "bindPassword": "svc-fixture-password", "userFilter": "(&(objectClass=person)(uid={username}))", "usernameAttr": "uid", "displayNameAttr": "cn", "departmentAttr": "ou", "groupMode": "none", "autoCreate": true, "orgSync": true, "orgMembershipAttr": "orgUnits"}
	code, raw := f.admin.do("PUT", "/api/admin/auth/ldap", body, nil)
	expect(t, "LDAP config", code, 200, raw)
	sync := func() {
		t.Helper()
		code, raw := f.admin.do("POST", "/api/admin/auth/ldap/sync", nil, nil)
		expect(t, "sync", code, 200, raw)
		out := decode[map[string]any](t, raw)
		if out["ok"] != true {
			t.Fatalf("LDAP sync: %s", raw)
		}
	}
	sync()
	sync()
	u, err := f.st.GetUserByUsername(ctx, "staff")
	if err != nil {
		t.Fatal(err)
	}
	positions, err := f.st.UserAppointments(ctx, u.ID, true)
	if err != nil || len(positions) != 2 || !positions[0].IsPrimary || len(positions[0].AncestorIDs) != 1 || u.Department != "应用组" {
		t.Fatalf("LDAP assignments: %+v %+v %v", u, positions, err)
	}
	d.Set(userDN, "uid", "renamed")
	d.Set(userDN, "orgUnits", "未提供部门 ID")
	sync()
	unresolved, err := f.st.DirectoryMatches(ctx)
	if err != nil || len(unresolved) != 1 || !unresolved[0].CanMatch {
		t.Fatalf("label-only membership: %+v %v", unresolved, err)
	}
	code, raw = f.admin.do("POST", "/api/admin/auth/directory/matches", map[string]any{"source": unresolved[0].Source, "external_id": unresolved[0].ExternalID, "department_id": positions[1].DepartmentID}, nil)
	expect(t, "确认姓名不唯一的部门引用", code, 200, raw)
	sync()
	restored, err := f.st.UserAppointments(ctx, u.ID, true)
	if err != nil || len(restored) != 2 {
		t.Fatalf("confirmed label lost on repeat: %+v %v", restored, err)
	}
	d.Set(userDN, "orgUnits")
	sync()
	u, err = f.st.GetUser(ctx, u.ID)
	positions, err = f.st.UserAppointments(ctx, u.ID, true)
	if err != nil || len(positions) != 1 {
		t.Fatalf("renamed LDAP user duplicated or not reconciled: %+v %v", positions, err)
	}
}
