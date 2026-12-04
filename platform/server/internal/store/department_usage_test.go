package store

import (
	"context"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestModelUsageByPrimaryDepartment(t *testing.T) {
	ctx := context.Background()
	s := openTokenTestStore(t)
	var ids []int64
	for _, name := range []string{"华南", "华北"} {
		parent := Department{Name: name}
		if err := s.SaveDepartment(ctx, &parent); err != nil {
			t.Fatal(err)
		}
		unit := Department{Name: "业务", ParentID: &parent.ID}
		if err := s.SaveDepartment(ctx, &unit); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, unit.ID)
	}
	for index, name := range []string{"south", "north"} {
		u := User{Username: name}
		if err := s.CreateUser(ctx, &u); err != nil {
			t.Fatal(err)
		}
		if err := s.SetAppointments(ctx, u.ID, []rbac.Appointment{
			{DepartmentID: ids[index], IsPrimary: true}, {DepartmentID: ids[1-index]},
		}); err != nil {
			t.Fatal(err)
		}
		status := []int{200, 429}[index]
		if err := s.RecordUsage(ctx, Usage{UserID: u.ID, Model: "m", StatusCode: status, TotalTokens: 20 - index*20}); err != nil {
			t.Fatal(err)
		}
	}
	since := time.Now().Add(-time.Hour)
	rows, err := s.Departments(ctx, since)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("department rows: %+v", rows)
	}
	for _, row := range rows {
		if row.Calls != 1 || row.Users != 1 || row.ActiveUsers != 1 {
			t.Fatalf("duplicate member: %+v", row)
		}
		switch row.DepartmentID {
		case ids[0]:
			if row.Department != "华南 / 业务" || row.CallErrors != 0 || row.Tokens != 20 {
				t.Fatalf("south: %+v", row)
			}
		case ids[1]:
			if row.Department != "华北 / 业务" || row.CallErrors != 1 || row.Tokens != 0 {
				t.Fatalf("north: %+v", row)
			}
		default:
			t.Fatalf("unexpected department: %+v", row)
		}
	}
	models, err := s.ModelUsage(ctx, since)
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].Calls != 2 || models[0].CallErrors != 1 || models[0].Tokens != 20 {
		t.Fatalf("models: %+v", models)
	}
}
