package api

import (
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestFirstReleaseConsoleNavigation(t *testing.T) {
	var roots, pages []string
	for _, m := range consoleMenus(&rbac.Access{Super: true}) {
		if m.ParentID == nil {
			roots = append(roots, m.Title)
		}
		if m.Kind == "page" {
			pages = append(pages, m.PageKey)
		}
	}
	if !slices.Equal(roots, []string{"总览", "组织与员工", "模型", "应用管理", "审计日志", "设置"}) {
		t.Fatalf("一级菜单 %v", roots)
	}
	if len(pages) != 14 || pages[0] != "admin-dashboard" {
		t.Fatalf("管理页面 %v", pages)
	}
	cases := []struct {
		name   string
		access *rbac.Access
		pages  []string
	}{
		{"额度管理员", &rbac.Access{Perms: map[string]bool{rbac.QuotasManage: true}}, []string{"admin-users", "admin-distribution"}},
		{"部门审核人", &rbac.Access{Appointments: []rbac.Appointment{{DepartmentID: 2, CanReview: true}}}, []string{"admin-plugins", "admin-review"}},
		{"审计员", &rbac.Access{Perms: map[string]bool{rbac.AuditView: true}}, []string{"admin-audit", "admin-distribution"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var keys []string
			for _, m := range consoleMenus(c.access) {
				if m.Kind == "page" {
					keys = append(keys, m.PageKey)
				}
			}
			if !slices.Equal(keys, c.pages) {
				t.Fatalf("页面 %v，期望 %v", keys, c.pages)
			}
		})
	}
}
