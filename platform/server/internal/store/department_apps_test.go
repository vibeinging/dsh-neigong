package store

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestDepartmentRuleMatchesSameAssignment(t *testing.T) {
	access := &rbac.Access{Appointments: []rbac.Appointment{
		{DepartmentID: 11, AncestorIDs: []int64{1}, RoleIDs: []int64{3}},
		{DepartmentID: 22, Permissions: []string{"contract.approve"}},
	}, RoleIDs: []int64{5}, AccountPermissions: map[string]bool{"contract.read": true}}
	for _, test := range []struct {
		name  string
		rules []DepartmentRule
		want  bool
	}{
		{"本级角色", []DepartmentRule{{DepartmentID: 11, RoleIDs: []int64{3}}}, true},
		{"上级默认不含下级", []DepartmentRule{{DepartmentID: 1}}, false},
		{"显式包含下级", []DepartmentRule{{DepartmentID: 1, IncludeDescendants: true, RoleIDs: []int64{3}}}, true},
		{"兼任部门的权限不能带到主岗", []DepartmentRule{{DepartmentID: 11, Permissions: []string{"contract.approve"}}}, false},
		{"企业权限仍需部门匹配", []DepartmentRule{{DepartmentID: 66, Permissions: []string{"contract.read"}}}, false},
		{"企业权限匹配当前部门", []DepartmentRule{{DepartmentID: 11, Permissions: []string{"contract.read"}}}, true},
		{"企业角色匹配兼任部门", []DepartmentRule{{DepartmentID: 22, RoleIDs: []int64{5}}}, true},
		{"多个部门条件取并集", []DepartmentRule{{DepartmentID: 66}, {DepartmentID: 22, Permissions: []string{"contract.approve"}}}, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			sc := Scope{All: true, DepartmentRules: test.rules}
			if got := sc.Normalize().AllowsAccess(1, "", access); got != test.want {
				t.Errorf("got %v want %v", got, test.want)
			}
		})
	}
	if !(Scope{Departments: []string{"研发"}, Roles: []int64{2}}).AllowsAccess(1, "研发", access) {
		t.Fatal("旧范围的任一条件仍应匹配")
	}
}

func TestDepartmentReviewAtomicAndConcurrent(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()
	u := &User{Username: "dept-owner"}
	if err := st.CreateUser(ctx, u); err != nil {
		t.Fatal(err)
	}
	var dept, shared int64
	for i, name := range []string{"应用研发", "法务"} {
		var id int64
		if err := st.db.QueryRowContext(ctx, "INSERT INTO departments(name) VALUES ($1) RETURNING id", name).Scan(&id); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			dept = id
		} else {
			shared = id
		}
	}
	if _, err := st.db.ExecContext(ctx, "INSERT INTO department_appointments(user_id,department_id,is_primary,can_review) VALUES ($1,$2,true,true)", u.ID, dept); err != nil {
		t.Fatal(err)
	}
	a := &Asset{Kind: KindApp, Slug: "contract-test", Title: "初版", OwnerDepartmentID: dept, OwnerID: &u.ID, Scope: Scope{DepartmentRules: []DepartmentRule{{DepartmentID: dept}}}, Delivery: DeliveryOptional}
	spec := json.RawMessage(`{"title":"初版"}`)
	if err := st.CreateAsset(ctx, a, spec, StatusDraft, u.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.SubmitDepartmentApp(ctx, a.ID, 1, u.ID); err != nil {
		t.Fatal(err)
	}
	queue, err := st.DepartmentReviewQueue(ctx, u.ID)
	if err != nil || len(queue) != 1 || queue[0].Version.Version != 1 || string(queue[0].Version.Spec) != string(spec) || queue[0].Asset.OwnerDept != "应用研发" {
		t.Fatalf("归属部门的待审版本：%+v，%v", queue, err)
	}
	if _, err = st.db.ExecContext(ctx, "UPDATE departments SET name='产品研发' WHERE id=$1", dept); err != nil {
		t.Fatal(err)
	}
	renamed, err := st.GetAsset(ctx, a.ID)
	if err != nil || renamed.OwnerDept != "产品研发" || renamed.OwnerDepartmentID != dept {
		t.Fatalf("改名后归属：%+v，%v", renamed, err)
	}
	if err := st.ReviewDepartmentApp(ctx, a.ID, 1, u.ID, true, "", []DepartmentRule{{DepartmentID: 999999}}, &AuditLog{Action: "review", Target: "fixture"}); !errors.Is(err, ErrDepartmentRule) {
		t.Fatalf("未知部门: %v", err)
	}
	version, err := st.GetAssetVersion(ctx, a.ID, 1)
	if err != nil || version.Status != StatusPending {
		t.Fatalf("无效范围须回滚: %+v %v", version, err)
	}
	if changed, err := st.SetAssetVersionStatus(ctx, a.ID, 1, []string{StatusPending}, StatusPublished, u.ID, ""); err != nil || changed {
		t.Fatalf("旧入口不应上架部门应用: %v %v", changed, err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results <- st.ReviewDepartmentApp(ctx, a.ID, 1, u.ID, true, "", []DepartmentRule{{DepartmentID: shared}}, &AuditLog{Action: "review", Target: "fixture"})
		}()
	}
	wg.Wait()
	close(results)
	count := 0
	for err := range results {
		if err == nil {
			count++
		} else if !errors.Is(err, ErrDepartmentState) {
			t.Fatal(err)
		}
	}
	live, err := st.GetAsset(ctx, a.ID)
	if err != nil || count != 1 || live.LiveVersion != 1 || len(live.Scope.DepartmentRules) != 1 || live.Scope.DepartmentRules[0].DepartmentID != shared {
		t.Fatalf("应只有一次上架成功: count=%d asset=%+v err=%v", count, live, err)
	}
	next, err := st.AddAssetVersion(ctx, a.ID, json.RawMessage(`{"title":"二版"}`), StatusDraft, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = st.SubmitDepartmentApp(ctx, a.ID, next, u.ID); err != nil {
		t.Fatal(err)
	}
	if err = st.ReviewDepartmentApp(ctx, a.ID, next, u.ID, false, "修改说明后重提", nil, &AuditLog{Action: "review", Target: "fixture"}); err != nil {
		t.Fatal(err)
	}
	live, err = st.GetAsset(ctx, a.ID)
	if err != nil || live.Title != "初版" || live.LiveVersion != 1 || live.Scope.DepartmentRules[0].DepartmentID != shared {
		t.Fatalf("驳回后须保留原发布: %+v %v", live, err)
	}
	if _, err = st.db.ExecContext(ctx, "DELETE FROM department_appointments WHERE user_id=$1", u.ID); err != nil {
		t.Fatal(err)
	}
	if err = st.SubmitDepartmentApp(ctx, a.ID, next, u.ID); !errors.Is(err, ErrDepartmentMember) {
		t.Fatalf("调离后不能再提交: %v", err)
	}
}
