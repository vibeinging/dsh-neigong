package api_test

import (
	"slices"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestCollaborationProjectSharingAndDelegatedReview(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := t.Context()
	member := f.user(t, "project-member", nil)
	outsider := f.user(t, "other-project-worker", nil)
	reviewer := f.user(t, "delegated-reviewer", nil)
	dept := prepareDepartmentPublisher(t, f.st, reviewer.ID)
	source, err := f.st.GetUserByUsername(ctx, "admin")
	if err != nil {
		t.Fatal(err)
	}
	call := func(c *client, method, path string, data any, status int) []byte {
		t.Helper()
		code, body := c.do(method, path, data, nil)
		expect(t, method+" "+path, code, status, body)
		return body
	}
	role := decode[struct{ ID int64 }](t, call(f.admin, "POST", "/api/admin/roles", map[string]any{"code": "project-editor", "name": "项目编辑", "permissions": []string{"registry.manage"}}, 201))
	past := time.Now().UTC().Add(-time.Hour)
	future := time.Now().UTC().Add(time.Hour)
	payload := store.OrgProject{Name: "长三角交付", StartsAt: &past, EndsAt: &future, LeadUserID: &outsider.ID, Members: []store.ProjectMember{{UserID: member.ID, RoleIDs: []int64{role.ID}}, {UserID: outsider.ID}}}
	project := decode[store.OrgProject](t, call(f.admin, "POST", "/api/admin/org/projects", payload, 201))
	// The second member holds the same role exclusively in a department.
	if err := f.st.SetAppointments(ctx, outsider.ID, []rbac.Appointment{{DepartmentID: dept, IsPrimary: true, RoleIDs: []int64{role.ID}}}); err != nil {
		t.Fatal(err)
	}
	projectScope := store.Scope{DepartmentRules: []store.DepartmentRule{{ProjectID: project.ID, Permissions: []string{"registry.manage"}}}}
	inside, err := f.st.UserAccess(ctx, member.ID)
	if err != nil {
		t.Fatal(err)
	}
	outside, err := f.st.UserAccess(ctx, outsider.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !projectScope.AllowsAccess(member.ID, "", inside) || projectScope.AllowsAccess(outsider.ID, "", outside) || inside.Has("registry.manage") {
		t.Fatal("project permission must apply only to a matching project share")
	}
	projectScope.DepartmentRules = append(projectScope.DepartmentRules, store.DepartmentRule{DepartmentID: dept})
	if !projectScope.AllowsAccess(outsider.ID, "", outside) {
		t.Fatal("department and project sharing must form a union")
	}
	protected := project
	if err := f.st.SaveProject(ctx, &protected, member.ID); err != nil {
		t.Fatalf("unchanged self membership: %v", err)
	}
	protected.EndsAt = nil
	if err := f.st.SaveProject(ctx, &protected, member.ID); err != store.ErrProjectSelfGrant {
		t.Fatalf("extended own access through project period: %v", err)
	}
	protected.ID = 0
	if err := f.st.SaveProject(ctx, &protected, member.ID); err != store.ErrProjectSelfGrant {
		t.Fatalf("created project granting own access: %v", err)
	}
	delegation := store.Delegation{DepartmentID: dept, SourceUserID: source.ID, DelegateUserID: reviewer.ID, EndsAt: &future}
	call(f.admin, "POST", "/api/admin/org/review-delegations", delegation, 201)
	delegated := newClient(t, f.ts.URL)
	call(delegated, "POST", "/api/admin/login", map[string]string{"username": reviewer.Username, "password": "employee-password-1"}, 200)
	call(delegated, "POST", "/api/admin/org/projects", payload, 403)
	call(f.admin, "POST", "/api/admin/org/review-delegations", store.Delegation{DepartmentID: dept, SourceUserID: reviewer.ID, DelegateUserID: member.ID, EndsAt: &future}, 400)
	spec := map[string]any{"title": "区域合同", "description": "交付合同检查", "persona": "协助核对交付合同"}
	asset := decode[struct{ Asset store.Asset }](t, call(f.admin, "POST", "/api/hub", map[string]any{"kind": "app", "slug": "project-contracts", "spec": spec}, 201)).Asset
	call(f.admin, "POST", "/api/hub/"+itoa(asset.ID)+"/submit", map[string]int{"version": 1}, 200)
	queue := decode[struct{ Items []store.DepartmentReviewItem }](t, call(delegated, "GET", "/api/org/app-reviews", nil, 200))
	if len(queue.Items) != 1 || queue.Items[0].Asset.ID != asset.ID {
		t.Fatalf("unexpected review queue %v", queue.Items)
	}
	rules := []store.DepartmentRule{{ProjectID: project.ID, RoleIDs: []int64{role.ID}}}
	call(delegated, "POST", "/api/org/app-reviews/"+itoa(asset.ID), map[string]any{"version": 1, "approve": true, "department_rules": rules}, 200)
	call(delegated, "POST", "/api/org/app-reviews/"+itoa(asset.ID)+"/availability", map[string]any{"version": 1, "action": "unpublish", "note": "更新范围"}, 204)
	call(delegated, "POST", "/api/org/app-reviews/"+itoa(asset.ID)+"/availability", map[string]any{"version": 1, "action": "restore", "department_rules": rules}, 204)
	readAgent := func(u store.User, token string) entClient {
		f.token(t, u.ID, token, []string{"hub"}, nil, nil)
		if err := f.st.Subscribe(ctx, u.ID, asset.ID); err != nil {
			t.Fatal(err)
		}
		return entClient{t: t, base: f.ts.URL, token: token}
	}
	memberAgent := readAgent(member, "ent_at_projectmember")
	otherAgent := readAgent(outsider, "ent_at_projectother")
	seesApp := func(c entClient) bool {
		return slices.ContainsFunc(c.catalog().Apps, func(a catalogApp) bool { return a.Name == "project-contracts" })
	}
	if !seesApp(memberAgent) || seesApp(otherAgent) {
		t.Fatal("project role must match the same membership")
	}
	// Keep the subscription and token unchanged while the membership expires.
	deadline := time.Now().Add(850 * time.Millisecond).UTC()
	payload.Members[0].EndsAt = &deadline
	path := "/api/admin/org/projects/" + itoa(project.ID)
	call(f.admin, "PUT", path, payload, 200)
	time.Sleep(time.Until(deadline) + 30*time.Millisecond)
	if seesApp(memberAgent) {
		t.Fatal("expired member retained subscribed app")
	}
	payload.Members[0].EndsAt = nil
	call(f.admin, "PUT", path, payload, 200)
	if !seesApp(memberAgent) {
		t.Fatal("current project membership should restore access")
	}
	payload.EndsAt = &past
	payload.StartsAt = nil
	call(f.admin, "PUT", path, payload, 200)
	if seesApp(memberAgent) {
		t.Fatal("expired project retained subscribed app")
	}
	payload.EndsAt = &future
	payload.StartsAt = &past
	payload.Archived = true
	call(f.admin, "PUT", path, payload, 200)
	if seesApp(memberAgent) {
		t.Fatal("archived project retained subscribed app")
	}
	// Hold an uncommitted withdrawal of the source grant. An overlapping decision
	// must wait for it and recheck the grant when the withdrawal commits.
	tx, err := f.st.DB().BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "UPDATE department_appointments SET can_review=false WHERE user_id=$1 AND department_id=$2", source.ID, dept); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() { finished <- f.st.ChangeDepartmentAvailability(ctx, asset.ID, 1, reviewer.ID, false, nil, nil) }()
	select {
	case early := <-finished:
		t.Fatalf("decision ran before source grant withdrawal finished: %v", early)
	case <-time.After(80 * time.Millisecond):
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if result := <-finished; result != store.ErrDepartmentReviewer {
		t.Fatalf("decision after concurrent revocation = %v", result)
	}
	if err := f.st.SetAppointments(ctx, source.ID, []rbac.Appointment{{DepartmentID: dept, IsPrimary: true}}); err != nil {
		t.Fatal(err)
	}
	call(delegated, "GET", "/api/org/app-reviews", nil, 403)
	if err := f.st.ReviewDepartmentApp(ctx, asset.ID, 1, reviewer.ID, true, "", rules, nil); err != store.ErrDepartmentReviewer {
		t.Fatalf("revoked source still authorized review: %v", err)
	}
	if err := f.st.SetAppointments(ctx, source.ID, []rbac.Appointment{{DepartmentID: dept, IsPrimary: true, CanReview: true}}); err != nil {
		t.Fatal(err)
	}
	stateBefore := decode[store.Collaboration](t, call(f.admin, "GET", "/api/admin/org/collaboration", nil, 200))
	call(f.admin, "DELETE", "/api/admin/org/review-delegations/"+itoa(stateBefore.ReviewDelegations[0].ID), nil, 204)
	call(delegated, "GET", "/api/org/app-reviews", nil, 403)
	until := time.Now().UTC().Add(700 * time.Millisecond)
	delegation.EndsAt = &until
	call(f.admin, "POST", "/api/admin/org/review-delegations", delegation, 201)
	call(delegated, "GET", "/api/org/app-reviews", nil, 200)
	time.Sleep(time.Until(until) + 30*time.Millisecond)
	call(delegated, "GET", "/api/org/app-reviews", nil, 403)
	// Reporting lines describe work relationships and do not confer project membership.
	call(f.admin, "PUT", "/api/admin/org/users/"+itoa(member.ID)+"/reporting", map[string]any{"manager_id": outsider.ID, "dotted_manager_ids": []int64{reviewer.ID}}, 200)
	call(f.admin, "PUT", "/api/admin/org/users/"+itoa(outsider.ID)+"/reporting", map[string]any{"manager_id": member.ID, "dotted_manager_ids": []int64{}}, 400)
	state := decode[store.Collaboration](t, call(f.admin, "GET", "/api/admin/org/collaboration", nil, 200))
	if len(state.Projects) != 1 || len(state.ReportingLines) != 2 || len(state.ReviewDelegations) != 1 {
		t.Fatalf("unexpected collaboration data %+v", state)
	}
}
