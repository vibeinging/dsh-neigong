package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestDepartmentChangeHandover(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dept := func(name string, parent *int64) Department {
		d := Department{Name: name, ParentID: parent}
		check(s.SaveDepartment(ctx, &d))
		return d
	}
	a := dept("原部门", nil)
	b := dept("承接部门", nil)
	child := dept("原下级", &a.ID)
	create := func(name string, appointments ...rbac.Appointment) *User {
		u := &User{Username: name}
		check(s.CreateUser(ctx, u))
		check(s.SetAppointments(ctx, u.ID, appointments))
		return u
	}
	original := create("source", rbac.Appointment{DepartmentID: a.ID, IsPrimary: true, CanReview: true, IsLead: true}, rbac.Appointment{DepartmentID: b.ID, Title: "协作"})
	reviewer := create("receiver", rbac.Appointment{DepartmentID: b.ID, IsPrimary: true, CanReview: true})
	member := create("employee", rbac.Appointment{DepartmentID: a.ID, IsPrimary: true, Title: "专员"})
	_, err := s.db.Exec("UPDATE department_appointments SET directory_source='feishu' WHERE user_id=$1", member.ID)
	check(err)
	_, err = s.db.Exec("INSERT INTO directory_sources VALUES ('feishu',now())")
	check(err)
	_, err = s.db.Exec("INSERT INTO directory_units(source,external_id,parent_external_id,name,department_id) VALUES ('feishu','external-unit','','财务',$1)", a.ID)
	check(err)
	var project int64
	check(s.db.QueryRow("INSERT INTO org_projects(name) VALUES ('项目跨部门') RETURNING id").Scan(&project))
	app := &Asset{Kind: KindApp, Slug: "dept-change", Title: "待交接应用", OwnerDepartmentID: a.ID, OwnerID: &original.ID, Delivery: DeliveryOptional}
	check(s.CreateAsset(ctx, app, json.RawMessage(`{"title":"已发布"}`), StatusDraft, original.ID))
	check(s.SubmitDepartmentApp(ctx, app.ID, 1, original.ID))
	check(s.ReviewDepartmentApp(ctx, app.ID, 1, original.ID, true, "原部门认可", []DepartmentRule{{DepartmentID: a.ID, IncludeDescendants: true}, {ProjectID: project}}, &AuditLog{Action: "review", Target: "test-review"}))
	version, err := s.AddAssetVersion(ctx, app.ID, json.RawMessage(`{"title":"下版"}`), StatusDraft, original.ID)
	check(err)
	raw, err := scopeText(Scope{DepartmentRules: []DepartmentRule{{DepartmentID: a.ID}, {ProjectID: project}}})
	check(err)
	_, err = s.db.Exec("INSERT INTO plugin_policies(name,scope,delivery,updated_at) VALUES ('plugin-direct',$1,'auto',now())", raw)
	check(err)
	key := fmt.Sprintf("app:%d", app.ID)
	req := DepartmentChangeRequest{Action: "merge", TargetID: b.ID, ReviewerID: reviewer.ID, TransferShares: []string{key}}
	_, err = s.db.Exec("INSERT INTO org_review_delegations(department_id,source_user_id,delegate_user_id,ends_at) VALUES ($1,$2,$3,now()+interval '1 day')", b.ID, reviewer.ID, original.ID)
	check(err)
	delegated := req
	delegated.ReviewerID = original.ID
	if _, err = s.PreviewDepartmentChange(ctx, a.ID, original.ID, delegated); !errors.Is(err, ErrOrganization) {
		t.Fatalf("代理审核人承接了部门: %v", err)
	}
	_, err = s.db.Exec("DELETE FROM org_review_delegations WHERE department_id=$1", b.ID)
	check(err)
	pre, err := s.PreviewDepartmentChange(ctx, a.ID, original.ID, req)
	check(err)
	for _, auth := range []ChangeAuthority{{Access: &rbac.Access{Perms: map[string]bool{rbac.UsersManage: true}}}, {Access: &rbac.Access{Super: true}, NoSelfGrant: true}} {
		if _, e := s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, auth, nil); !errors.Is(e, ErrDepartmentChangeForbidden) {
			t.Fatalf("任职写入权限检查: %v", e)
		}
	}
	role := Role{Name: "受保护超级管理员", Code: "protected-super"}
	check(s.CreateRole(ctx, &role))
	_, err = s.db.Exec("UPDATE roles SET is_super=true WHERE id=$1", role.ID)
	check(err)
	_, err = s.db.Exec("INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)", member.ID, role.ID)
	check(err)
	if _, e := s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Perms: map[string]bool{rbac.UsersManage: true, rbac.RolesManage: true}}}, nil); !errors.Is(e, ErrDepartmentChangeForbidden) {
		t.Fatalf("越级修改高权限成员: %v", e)
	}
	_, err = s.db.Exec("DELETE FROM user_roles WHERE user_id=$1 AND role_id=$2", member.ID, role.ID)
	check(err)
	if len(pre.Members) != 2 || len(pre.Apps) != 2 || len(pre.Children) != 1 {
		t.Fatalf("preview %+v", pre)
	}
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, member.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); !errors.Is(err, ErrStaleDepartmentChange) {
		t.Fatalf("wrong actor: %v", err)
	}
	activeWrite, e := s.db.BeginTx(ctx, nil)
	check(e)
	_, e = activeWrite.Exec("SELECT id FROM assets WHERE id=$1 FOR UPDATE", app.ID)
	check(e)
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); !errors.Is(err, ErrStaleDepartmentChange) {
		t.Fatalf("confirmation raced an in-flight writer: %v", err)
	}
	check(activeWrite.Rollback())
	check(s.SubmitDepartmentApp(ctx, app.ID, version, original.ID))
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); !errors.Is(err, ErrStaleDepartmentChange) {
		t.Fatalf("new pending version: %v", err)
	}
	pre, err = s.PreviewDepartmentChange(ctx, a.ID, original.ID, req)
	check(err)
	_, err = s.db.Exec("UPDATE department_change_previews SET expires_at=now()-interval '1 second' WHERE token=$1", pre.Token)
	check(err)
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); !errors.Is(err, ErrStaleDepartmentChange) {
		t.Fatalf("expired: %v", err)
	}
	pre, err = s.PreviewDepartmentChange(ctx, a.ID, original.ID, req)
	check(err)
	_, err = s.db.Exec("UPDATE department_appointments SET can_review=false WHERE department_id=$1 AND user_id=$2", b.ID, reviewer.ID)
	check(err)
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); !errors.Is(err, ErrStaleDepartmentChange) {
		t.Fatalf("reviewer removed: %v", err)
	}
	_, err = s.db.Exec("UPDATE department_appointments SET can_review=true WHERE department_id=$1 AND user_id=$2", b.ID, reviewer.ID)
	check(err)
	// Confirmation and the audit row must both roll back if the audit cannot be written.
	pre, err = s.PreviewDepartmentChange(ctx, a.ID, original.ID, req)
	check(err)
	if _, err = s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, &AuditLog{Via: "this-via-is-much-too-long-to-fit-in-the-audit-column"}); err == nil {
		t.Fatal("failed audit accepted")
	}
	done := make(chan error, 2)
	start := make(chan struct{})
	for range 2 {
		go func() {
			<-start
			_, err := s.ApplyDepartmentChange(ctx, a.ID, original.ID, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil)
			done <- err
		}()
	}
	close(start)
	successes := 0
	for range 2 {
		e := <-done
		if e == nil {
			successes++
		} else if !errors.Is(e, ErrStaleDepartmentChange) {
			t.Fatal(e)
		}
	}
	if successes != 1 {
		t.Fatalf("concurrent handover count %d", successes)
	}
	queue, err := s.DepartmentReviewQueue(ctx, reviewer.ID)
	check(err)
	if len(queue) != 1 || queue[0].Version.Version != version {
		t.Fatalf("new queue: %+v", queue)
	}
	queue, err = s.DepartmentReviewQueue(ctx, original.ID)
	check(err)
	if len(queue) != 0 {
		t.Fatalf("retired reviewer: %+v", queue)
	}
	live, err := s.GetAsset(ctx, app.ID)
	check(err)
	if live.OwnerDepartmentID != b.ID || !slices.Contains(live.Maintainers, reviewer.ID) || len(live.Scope.DepartmentRules) != 2 || live.Scope.DepartmentRules[0].DepartmentID != b.ID || !live.Scope.DepartmentRules[0].IncludeDescendants || live.Scope.DepartmentRules[1].ProjectID != project {
		t.Fatalf("transferred app: %+v", live)
	}
	old, err := s.GetAssetVersion(ctx, app.ID, 1)
	check(err)
	if old.ReviewedBy == nil || *old.ReviewedBy != original.ID || old.ReviewNote != "原部门认可" {
		t.Fatalf("changed old review: %+v", old)
	}
	check(s.db.QueryRow("SELECT scope FROM plugin_policies WHERE name='plugin-direct'").Scan(&raw))
	policy := parseScope(raw)
	if len(policy.DepartmentRules) != 1 || policy.DepartmentRules[0].ProjectID != project {
		t.Fatalf("project rule lost or broadened: %+v", policy)
	}
	for _, u := range []*User{member, original} {
		jobs, e := s.UserAppointments(ctx, u.ID, false)
		check(e)
		if len(jobs) != 1 || jobs[0].DepartmentID != b.ID || !jobs[0].IsPrimary || jobs[0].CanReview || jobs[0].IsLead {
			t.Fatalf("transferred jobs: %+v", jobs)
		}
	}
	var source string
	check(s.db.QueryRow("SELECT directory_source FROM department_appointments WHERE user_id=$1 AND department_id=$2", member.ID, b.ID).Scan(&source))
	matches, err := s.DirectoryMatches(ctx)
	check(err)
	if source != "feishu" || len(matches) != 1 || matches[0].ExternalID != "external-unit" {
		t.Fatalf("lost directory ownership or mapping: %q %+v", source, matches)
	}
	depts, err := s.OrganizationDepartments(ctx)
	check(err)
	if slices.ContainsFunc(depts, func(d Department) bool { return d.ID == a.ID }) {
		t.Fatal("archived department in directory")
	}
	details, err := s.DepartmentOverview(ctx, child.ID, false)
	check(err)
	if *details.Department.ParentID != b.ID {
		t.Fatal("child not moved")
	}
	history, err := s.DepartmentChangeHistory(ctx, a.ID, 0)
	check(err)
	if len(history) != 1 || history[0].Snapshot.Source.Path != a.Name || history[0].Snapshot.ReviewerName != reviewer.Username || len(history[0].Snapshot.Apps[0].Pending) != 1 {
		t.Fatalf("historic ownership / queue: %+v", history)
	}
	if err = s.SetAppointments(ctx, member.ID, []rbac.Appointment{{DepartmentID: a.ID, IsPrimary: true}}); err == nil {
		t.Fatal("archived appointment accepted")
	}
}

func TestDepartmentChangeMoveScope(t *testing.T) {
	s := openTokenTestStore(t)
	ctx := context.Background()
	old := Department{Name: "原上级"}
	dst := Department{Name: "新上级"}
	for _, d := range []*Department{&old, &dst} {
		if err := s.SaveDepartment(ctx, d); err != nil {
			t.Fatal(err)
		}
	}
	unit := Department{Name: "被移动", ParentID: &old.ID}
	if err := s.SaveDepartment(ctx, &unit); err != nil {
		t.Fatal(err)
	}
	for _, d := range []Department{old, dst} {
		scope, _ := scopeText(Scope{DepartmentRules: []DepartmentRule{{DepartmentID: d.ID, IncludeDescendants: true}}})
		if _, err := s.db.Exec("INSERT INTO plugin_policies(name,scope,delivery,updated_at) VALUES ($1,$2,'auto',now())", d.Name, scope); err != nil {
			t.Fatal(err)
		}
	}
	direct := unit
	direct.ParentID = &dst.ID
	if err := s.SaveDepartment(ctx, &direct); !errors.Is(err, ErrOrganization) {
		t.Fatalf("direct move skipped preview: %v", err)
	}
	pre, err := s.PreviewDepartmentChange(ctx, unit.ID, 1, DepartmentChangeRequest{Action: "move", TargetID: dst.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(pre.Apps) != 2 {
		t.Fatalf("impacts: %+v", pre.Apps)
	}
	for _, app := range pre.Apps {
		affected := app.Added
		if app.Title == old.Name {
			affected = app.Removed
		}
		if len(affected) != 1 || affected[0].ID != unit.ID {
			t.Fatalf("incorrect scope: %+v", app)
		}
	}
	if _, err = s.ApplyDepartmentChange(ctx, unit.ID, 1, pre.Token, ChangeAuthority{Access: &rbac.Access{Super: true}}, nil); err != nil {
		t.Fatal(err)
	}
}
