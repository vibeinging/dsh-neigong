package store

import (
	"context"
	"errors"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"testing"
	"time"
)

func TestDepartmentOverview(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	root := Department{Name: "大区"}
	if err := s.SaveDepartment(ctx, &root); err != nil {
		t.Fatal(err)
	}
	child := Department{Name: "销售", ParentID: &root.ID}
	other := Department{Name: "市场", ParentID: &root.ID}
	for _, d := range []*Department{&child, &other} {
		if err := s.SaveDepartment(ctx, d); err != nil {
			t.Fatal(err)
		}
	}
	alice, bob := User{Username: "alice"}, User{Username: "bob"}
	for _, u := range []*User{&alice, &bob} {
		if err := s.CreateUser(ctx, u); err != nil {
			t.Fatal(err)
		}
	}
	role := Role{Code: "representative", Name: "客户代表"}
	if err := s.CreateRole(ctx, &role); err != nil {
		t.Fatal(err)
	}
	if err := s.SetAppointments(ctx, alice.ID, []rbac.Appointment{
		{DepartmentID: root.ID, IsPrimary: true, IsLead: true},
		{DepartmentID: child.ID, Title: "销售", CanReview: true, RoleIDs: []int64{role.ID}},
		{DepartmentID: other.ID},
	}); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	if err := s.SetAppointments(ctx, bob.ID, []rbac.Appointment{{DepartmentID: child.ID, IsPrimary: true}, {DepartmentID: root.ID, CanReview: true, EndsAt: &past}}); err != nil {
		t.Fatal(err)
	}
	app := Asset{Kind: KindApp, Slug: "dept-app", Title: "客户跟进", OwnerID: &alice.ID, OwnerDepartmentID: child.ID, Delivery: DeliveryOptional}
	if err := s.CreateAsset(ctx, &app, []byte(`{"title":"客户跟进"}`), StatusDraft, alice.ID); err != nil {
		t.Fatal(err)
	}
	direct, err := s.DepartmentOverview(ctx, root.ID, false)
	if err != nil || len(direct.Members) != 1 || direct.PrimaryCount != 1 || direct.SecondaryCount != 0 || len(direct.Apps) != 0 {
		t.Fatalf("direct: %+v %v", direct, err)
	}
	if pos := direct.Members[0].Appointments[0]; !pos.IsLead || pos.CanReview {
		t.Fatalf("lead vs reviewer: %+v", pos)
	}
	all, err := s.DepartmentOverview(ctx, root.ID, true)
	if err != nil || len(all.Members) != 2 || all.PrimaryCount != 2 || all.SecondaryCount != 1 || len(all.Apps) != 1 || all.Apps[0].ID != app.ID {
		t.Fatalf("descendants: %+v %v", all, err)
	}
	if pos := all.Members[0].Appointments[1]; !pos.CanReview || len(pos.RoleNames) != 1 || pos.RoleNames[0] != role.Name {
		t.Fatalf("scoped role in department: %+v", pos)
	}
	if _, err := s.DepartmentOverview(ctx, root.ID+10000, false); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
