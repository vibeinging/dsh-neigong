package rbac

import "testing"

func TestScopeFilter(t *testing.T) {
	member := &Access{RoleCodes: []string{RoleMember}, Perms: map[string]bool{
		PortalView: true, LLMUse: true, RegistryUse: true, RegistryPublish: true, UsersManage: true,
	}}
	got := ScopeFilter(member, []string{ScopeModels, ScopeRegistryRead, ScopeHub, ScopeConnections})
	if !got.Has(LLMUse, RegistryUse, PortalView) {
		t.Fatalf("员工 scope 应保留对应权限：%+v", got)
	}
	if got.Has(RegistryPublish, UsersManage) {
		t.Fatalf("未声明的 scope 不应放大权限：%+v", got)
	}
	got = ScopeFilter(member, []string{ScopeAdmin})
	if !got.Has(UsersManage) || got.Has(LLMUse) {
		t.Fatalf("管理 scope 只应保留管理权限：%+v", got)
	}

	super := &Access{Super: true}
	got = ScopeFilter(super, []string{ScopeModels})
	if got.Super || !got.Has(LLMUse) || got.Has(UsersManage) {
		t.Fatalf("超管令牌也受 scope 限制：%+v", got)
	}
	got = ScopeFilter(super, []string{ScopeAdmin})
	if !got.Super || !got.Has(UsersManage, LLMUse) {
		t.Fatalf("超管管理 scope 应保留全部权限：%+v", got)
	}
}

func TestHasAdminPerms(t *testing.T) {
	if HasAdminPerms(nil) {
		t.Fatal("nil 没有管理权限")
	}
	if !HasAdminPerms(&Access{Super: true}) {
		t.Fatal("超级管理员有管理权限")
	}
	if HasAdminPerms(&Access{Perms: map[string]bool{PortalView: true, LLMUse: true, KeysSelf: true, RegistryUse: true, RegistryPublish: true}}) {
		t.Fatal("只有员工权限点不算管理权限")
	}
	if !HasAdminPerms(&Access{Perms: map[string]bool{PortalView: true, TokensDeptManage: true}}) {
		t.Fatal("有任一管理类权限点就算")
	}
	if HasAdminPerms(&Access{Perms: map[string]bool{UsersManage: false}}) {
		t.Fatal("值为 false 的不算")
	}
	for _, code := range []string{CreativeUse, RegistryPublish} {
		if IsAdminPerm(code) {
			t.Fatalf("可控功能权限 %s 不应被视为管理类权限", code)
		}
		if HasAdminPerms(&Access{Perms: map[string]bool{PortalView: true, code: true}}) {
			t.Fatalf("仅持有可控功能权限 %s 不应算管理员", code)
		}
	}
	if !IsAdminPerm(UsersManage) || IsAdminPerm("unknown.perm") {
		t.Fatal("IsAdminPerm 应严格以内置 Catalog Kind == admin 为准")
	}
}

func TestScopeFilterPreservesAudienceWithoutGrantingAPIAccess(t *testing.T) {
	account := &Access{
		Perms:        map[string]bool{"contracts.read": true, UsersManage: true},
		Appointments: []Appointment{{DepartmentID: 17, Permissions: []string{"legal.read"}}},
	}
	token := ScopeFilter(account, []string{ScopeHub})
	if !token.AccountPermissions["contracts.read"] || len(token.Appointments) != 1 || token.Appointments[0].DepartmentID != 17 {
		t.Fatal("token lost account or department audience information")
	}
	if token.Has(UsersManage, "contracts.read", "legal.read") {
		t.Fatal("audience data granted an API permission")
	}
}
