package store

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestOrganizationAssignments(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	u := tokenTestUser(t, s, false)
	original, err := s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(original) != 1 || !original[0].IsPrimary {
		t.Fatalf("legacy primary: %+v, %v", original, err)
	}
	parent := Department{Name: "产品事业部"}
	if err := s.SaveDepartment(ctx, &parent); err != nil {
		t.Fatal(err)
	}
	second := Department{Name: "设计部", ParentID: &parent.ID}
	if err := s.SaveDepartment(ctx, &second); err != nil {
		t.Fatal(err)
	}
	permission := Permission{Code: "contracts.read", Name: "合同查阅"}
	if err := s.CreatePermission(ctx, &permission); err != nil {
		t.Fatal(err)
	}
	role := Role{Code: "counsel", Name: "法律顾问", Permissions: []string{permission.Code}}
	if err := s.CreateRole(ctx, &role); err != nil {
		t.Fatal(err)
	}
	request := []rbac.Appointment{original[0], {DepartmentID: second.ID, CanReview: true, Title: "顾问", RoleIDs: []int64{role.ID}}}
	if err := s.SetAppointments(ctx, u.ID, request); err != nil {
		t.Fatal(err)
	}
	access, err := s.UserAccess(ctx, u.ID)
	if err != nil || len(access.Appointments) != 2 || access.Has(permission.Code) {
		t.Fatalf("role escaped scope: %+v %v", access, err)
	}
	a := access.Appointments[1]
	if !a.CanReview || !slices.Equal(a.AncestorIDs, []int64{parent.ID}) || !slices.Equal(a.Permissions, []string{permission.Code}) {
		t.Fatalf("wrong department grant: %+v", a)
	}
	oldName := "过时的外部名称"
	if err := s.UpdateUser(ctx, u.ID, UserPatch{Department: &oldName}); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetUser(ctx, u.ID)
	if err != nil || got.Department != u.Department {
		t.Fatalf("directory overrode manual primary: %+v %v", got, err)
	}
	request[1].RoleIDs = []int64{role.ID + 50000}
	if err := s.SetAppointments(ctx, u.ID, request); !errors.Is(err, ErrOrganization) {
		t.Fatalf("invalid role: %v", err)
	}
	gotItems, err := s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(gotItems) != 2 || !slices.Equal(gotItems[1].RoleIDs, []int64{role.ID}) {
		t.Fatalf("partial replacement: %+v %v", gotItems, err)
	}
	past := time.Now().Add(-time.Hour)
	request[1].EndsAt = &past
	request[1].RoleIDs = nil
	if err := s.SetAppointments(ctx, u.ID, request); err != nil {
		t.Fatal(err)
	}
	active, err := s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(active) != 1 || !active[0].IsPrimary {
		t.Fatalf("expired appointment still active: %+v %v", active, err)
	}
	all, err := s.UserAppointments(ctx, u.ID, false)
	if err != nil || len(all) != 2 {
		t.Fatalf("expired appointment missing in editor: %+v %v", all, err)
	}
	request[1].IsPrimary = true
	if err := s.SetAppointments(ctx, u.ID, request); !errors.Is(err, ErrOrganization) {
		t.Fatalf("multiple primaries accepted: %v", err)
	}
}

func TestOrganizationTreeAndNameOnlyImports(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	east, west := Department{Name: "华东"}, Department{Name: "华西"}
	for _, d := range []*Department{&east, &west} {
		if err := s.SaveDepartment(ctx, d); err != nil {
			t.Fatal(err)
		}
	}
	team := Department{ParentID: &east.ID, Name: "交付"}
	if err := s.SaveDepartment(ctx, &team); err != nil {
		t.Fatal(err)
	}
	duplicate := Department{ParentID: &east.ID, Name: team.Name}
	if err := s.SaveDepartment(ctx, &duplicate); !errors.Is(err, ErrDuplicate) {
		t.Fatalf("duplicate siblings: %v", err)
	}
	u := User{Username: "east-delivery", Department: "交付"}
	if err := s.CreateUser(ctx, &u); err != nil {
		t.Fatal(err)
	}
	a, err := s.UserAppointments(ctx, u.ID, true)
	if err != nil || len(a) != 1 || a[0].DepartmentID != team.ID {
		t.Fatalf("unique non-root name: %+v %v", a, err)
	}
	duplicate.ParentID = &west.ID
	if err := s.SaveDepartment(ctx, &duplicate); err != nil {
		t.Fatal(err)
	}
	ambiguous := User{Username: "unknown-delivery", Department: "交付"}
	if err := s.CreateUser(ctx, &ambiguous); err != nil {
		t.Fatal(err)
	}
	a, err = s.UserAppointments(ctx, ambiguous.ID, true)
	if err != nil || len(a) != 0 {
		t.Fatalf("ambiguous name granted membership: %+v %v", a, err)
	}
	east.ParentID = &team.ID
	if err := s.SaveDepartment(ctx, &east); !errors.Is(err, ErrOrganization) {
		t.Fatalf("cycle: %v", err)
	}
	eastID, westID := east.ID, west.ID
	east.ParentID = &westID
	west.ParentID = &eastID
	start := make(chan struct{})
	result := make(chan error, 2)
	for _, d := range []*Department{&east, &west} {
		preview, err := s.PreviewDepartmentChange(ctx, d.ID, u.ID, DepartmentChangeRequest{Action: "move", TargetID: *d.ParentID})
		if err != nil {
			t.Fatal(err)
		}
		go func(id int64, token string) {
			<-start
			_, err := s.ApplyDepartmentChange(ctx, id, u.ID, token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil)
			result <- err
		}(d.ID, preview.Token)
	}
	close(start)
	success, cycle := 0, 0
	for i := 0; i < 2; i++ {
		err := <-result
		switch {
		case err == nil:
			success++
		case errors.Is(err, ErrStaleDepartmentChange):
			cycle++
		default:
			t.Fatal(err)
		}
	}
	if success != 1 || cycle != 1 {
		t.Fatalf("concurrent moves allowed cycle: successes=%d cycles=%d", success, cycle)
	}
}

func TestOrganizationLegacyMigrationAndInvitations(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	user := User{Username: "before-departments"}
	if err := s.CreateUser(ctx, &user); err != nil {
		t.Fatal(err)
	}
	// Recreate a pre-migration employee in this test's isolated database.
	if _, err := s.DB().ExecContext(ctx, "UPDATE users SET department='财务中心' WHERE id=$1", user.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB().ExecContext(ctx, "DELETE FROM schema_migrations WHERE version='0043_organization'"); err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	migrated, err := s.UserAppointments(ctx, user.ID, true)
	if err != nil || len(migrated) != 1 || !migrated[0].IsPrimary {
		t.Fatalf("missed existing account: %+v %v", migrated, err)
	}
	if _, err := s.CreateInvite(ctx, "department-invite", "", 1, nil, "财务中心", nil, user.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB().ExecContext(ctx, "UPDATE invites SET preset_department_id=NULL WHERE code_hash='department-invite'"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB().ExecContext(ctx, "DELETE FROM schema_migrations WHERE version='0046_invite_department'"); err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	renamed := Department{ID: migrated[0].DepartmentID, Name: "财务共享中心"}
	if err := s.SaveDepartment(ctx, &renamed); err != nil {
		t.Fatal(err)
	}
	invited := User{Username: "new-finance-employee"}
	var policy map[string]any
	if _, err := s.RedeemInvite(ctx, "department-invite", &invited, nil, &policy, func([]*Role) error { return nil }); err != nil {
		t.Fatal(err)
	}
	items, err := s.UserAppointments(ctx, invited.ID, true)
	if err != nil || len(items) != 1 || items[0].DepartmentID != migrated[0].DepartmentID || items[0].CanReview {
		t.Fatalf("invited membership: %+v %v", items, err)
	}
	if invited.Department != renamed.Name {
		t.Fatalf("invite kept obsolete department label %q", invited.Department)
	}
}
