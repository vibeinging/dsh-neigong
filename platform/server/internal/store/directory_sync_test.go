package store

import (
	"context"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestDirectorySourceIsolationAndStaleSnapshot(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	now := time.Now()
	for _, v := range []DirectorySnapshot{
		{Source: "ldap:one", Started: now, Units: []DirectoryUnit{{ExternalID: "42", Name: "研发"}}},
		{Source: "feishu:another", Started: now, Units: []DirectoryUnit{{ExternalID: "42", Name: "运营"}}},
		{Source: "ldap:one", Started: now.Add(-time.Hour), Units: []DirectoryUnit{{ExternalID: "42", Name: "旧名称"}}},
	} {
		if err := s.ApplyDirectorySnapshot(ctx, v); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.OrganizationDepartments(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, dept := range rows {
		got[dept.Name] = dept.ID
	}
	if len(rows) != 2 || got["研发"] == 0 || got["运营"] == 0 || got["研发"] == got["运营"] {
		t.Fatalf("unexpected departments after stale or cross-source updates: %+v", rows)
	}
}

func TestDirectorySyncAndManualMatch(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	sales := Department{Name: "交付"}
	home := Department{Name: "手工部门"}
	for _, d := range []*Department{&sales, &home} {
		if err := s.SaveDepartment(ctx, d); err != nil {
			t.Fatal(err)
		}
	}
	u := User{Username: "directory-employee"}
	if err := s.CreateUser(ctx, &u); err != nil {
		t.Fatal(err)
	}
	role := Role{Code: "legal", Name: "法务"}
	if err := s.CreateRole(ctx, &role); err != nil {
		t.Fatal(err)
	}
	if err := s.SetAppointments(ctx, u.ID, []rbac.Appointment{{DepartmentID: home.ID, IsPrimary: true, CanReview: true, RoleIDs: []int64{role.ID}}}); err != nil {
		t.Fatal(err)
	}
	v := DirectorySnapshot{Source: "feishu:fixture", Started: time.Now(), Units: []DirectoryUnit{{ExternalID: "p", Name: sales.Name}, {ExternalID: "c", ParentID: "p", Name: "二组"}}, People: []DirectoryPerson{{ExternalID: "ou-1", UserID: u.ID, Departments: []string{"p", "c"}}}}
	run := func() {
		t.Helper()
		v.Started = v.Started.Add(time.Second)
		if err := s.ApplyDirectorySnapshot(ctx, v); err != nil {
			t.Fatal(err)
		}
	}
	run()
	matches, err := s.DirectoryMatches(ctx)
	if err != nil || len(matches) != 2 {
		t.Fatalf("conflict queue: %+v %v", matches, err)
	}
	if err := s.MatchDirectoryUnit(ctx, v.Source, "p", sales.ID); err != nil {
		t.Fatal(err)
	}
	run()
	units, err := s.OrganizationDepartments(ctx)
	if err != nil || len(units) != 3 {
		t.Fatalf("duplicate departments: %+v %v", units, err)
	}
	var childID int64
	for _, d := range units {
		if d.ParentID != nil && *d.ParentID == sales.ID {
			childID = d.ID
		}
	}
	if childID == 0 {
		t.Fatal("child unmatched")
	}
	rows, err := s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(rows) != 3 || rows[0].DepartmentID != home.ID || !rows[0].CanReview {
		t.Fatalf("manual appointment lost: %+v %v", rows, err)
	}
	for i := range rows {
		if rows[i].DepartmentID == childID {
			rows[i].CanReview = true
			rows[i].RoleIDs = []int64{role.ID}
		}
	}
	if err := s.SetAppointments(ctx, u.ID, rows); err != nil {
		t.Fatal(err)
	}
	v.Units[1].Name = "客户交付组"
	v.People[0].Departments = []string{"p"}
	run()
	rows, err = s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(rows) != 2 {
		t.Fatalf("departed member still active %+v %v", rows, err)
	}
	v.People[0].Departments = []string{"p", "c"}
	run()
	rows, err = s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(rows) != 3 {
		t.Fatalf("restored: %+v %v", rows, err)
	}
	for _, a := range rows {
		if a.DepartmentID == childID && (!a.CanReview || len(a.RoleIDs) != 1) {
			t.Fatalf("manual grant overwritten: %+v", a)
		}
	}
	if err := s.SetUserRoles(ctx, u.ID, []int64{role.ID}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetDirectoryRoles(ctx, u.ID, v.Source, []int64{role.ID}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetDirectoryRoles(ctx, u.ID, v.Source, nil); err != nil {
		t.Fatal(err)
	}
	a, err := s.UserAccess(ctx, u.ID)
	if err != nil || len(a.RoleIDs) != 1 {
		t.Fatalf("manual account role overwritten: %+v %v", a, err)
	}
	v.Units[1].ParentID = ""
	run()
	matches, err = s.DirectoryMatches(ctx)
	if err != nil || len(matches) != 1 || matches[0].Problem != directoryMovePending {
		t.Fatalf("move bypassed review: %+v %v", matches, err)
	}
	if err := s.MatchDirectoryUnit(ctx, v.Source, "c", home.ID); err == nil {
		t.Fatal("move accepted without preview")
	}
}
