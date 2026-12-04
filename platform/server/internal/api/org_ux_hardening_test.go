package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestOrganizationHardeningEmptyArchiveDelegationAndUsersManageBoundary(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if ok, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, raw := admin.do("POST", "/api/admin/login", map[string]any{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", code, 200, raw)

	// 1) Create a single empty department and archive it directly with target_id=0, reviewer_id=0.
	code, raw = admin.do("POST", "/api/admin/org/departments", map[string]any{"name": "临时空部门", "parent_id": nil}, nil)
	expect(t, "create empty dept", code, 201, raw)
	var emptyDept store.Department
	_ = json.Unmarshal(raw, &emptyDept)

	code, raw = admin.do("POST", "/api/admin/org/departments/"+itoa(emptyDept.ID)+"/change-preview", map[string]any{
		"action": "archive", "target_id": 0, "reviewer_id": 0, "transfer_shares": []string{},
	}, nil)
	expect(t, "preview empty archive", code, 200, raw)
	var emptyPre store.ChangePreview
	_ = json.Unmarshal(raw, &emptyPre)

	code, raw = admin.do("POST", "/api/admin/org/departments/"+itoa(emptyDept.ID)+"/change", map[string]any{"token": emptyPre.Token}, nil)
	expect(t, "apply empty archive", code, 200, raw)

	// 2) Create two branches with duplicate leaf name ("销售部") and create user via department_id.
	createDept := func(name string, parent *int64) int64 {
		c, b := admin.do("POST", "/api/admin/org/departments", map[string]any{"name": name, "parent_id": parent}, nil)
		expect(t, "create "+name, c, 201, b)
		var d store.Department
		_ = json.Unmarshal(b, &d)
		return d.ID
	}
	bj := createDept("北京", nil)
	sh := createDept("上海", nil)
	bjSales := createDept("销售部", &bj)
	shSales := createDept("销售部", &sh)

	code, raw = admin.do("POST", "/api/admin/users", map[string]any{
		"username":      "zhang.san",
		"password":      "strong-pass-123",
		"display_name":  "张三",
		"department_id": shSales,
	}, nil)
	expect(t, "create user with department_id", code, 201, raw)
	var createdUser store.User
	_ = json.Unmarshal(raw, &createdUser)
	if createdUser.Department != "销售部" {
		t.Fatalf("expected user.department=销售部, got %q", createdUser.Department)
	}
	code, raw = admin.do("GET", "/api/admin/org/users/"+itoa(createdUser.ID)+"/appointments", nil, nil)
	expect(t, "user appointments", code, 200, raw)
	var apResp struct {
		Appointments []rbac.Appointment `json:"appointments"`
	}
	_ = json.Unmarshal(raw, &apResp)
	if len(apResp.Appointments) != 1 || apResp.Appointments[0].DepartmentID != shSales || !apResp.Appointments[0].IsPrimary {
		t.Fatalf("expected primary appointment on shSales(%d), got %+v", shSales, apResp.Appointments)
	}

	// 3) Check directory member_count and overview include_inactive for future-scheduled member.
	code, raw = admin.do("GET", "/api/org/directory", nil, nil)
	expect(t, "directory", code, 200, raw)
	var dir struct {
		Departments []store.Department `json:"departments"`
	}
	_ = json.Unmarshal(raw, &dir)
	counts := map[int64]int{}
	for _, d := range dir.Departments {
		counts[d.ID] = d.MemberCount
	}
	if counts[shSales] != 1 || counts[bjSales] != 0 {
		t.Fatalf("unexpected member counts: %v", counts)
	}

	future := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	code, raw = admin.do("PUT", "/api/admin/org/users/"+itoa(createdUser.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{
			{"department_id": shSales, "is_primary": true, "can_review": true},
			{"department_id": bjSales, "is_primary": false, "starts_at": future},
		},
	}, nil)
	expect(t, "add future appointment", code, 200, raw)

	code, raw = admin.do("GET", "/api/admin/org/departments/"+itoa(bjSales)+"?include_descendants=false", nil, nil)
	expect(t, "overview active only", code, 200, raw)
	var ovActive store.DepartmentOverview
	_ = json.Unmarshal(raw, &ovActive)
	if len(ovActive.Members) != 0 || ovActive.InactiveCount != 1 {
		t.Fatalf("expected 0 active and 1 inactive in bjSales, got %+v", ovActive)
	}
	code, raw = admin.do("GET", "/api/admin/org/departments/"+itoa(bjSales)+"?include_descendants=false&include_inactive=true", nil, nil)
	expect(t, "overview with inactive", code, 200, raw)
	var ovAll store.DepartmentOverview
	_ = json.Unmarshal(raw, &ovAll)
	if len(ovAll.Members) != 1 || ovAll.Members[0].Appointments[0].Active {
		t.Fatalf("expected 1 inactive member in bjSales, got %+v", ovAll)
	}

	// 4) Add a colleague + review delegation in shSales, then merge shSales (0 owned apps) into bjSales with reviewer_id=0 and verify delegation is cleaned up!
	code, raw = admin.do("POST", "/api/admin/users", map[string]any{
		"username":      "li.si",
		"password":      "strong-pass-123",
		"display_name":  "李四",
		"department_id": shSales,
	}, nil)
	expect(t, "create li.si", code, 201, raw)
	var lisi store.User
	_ = json.Unmarshal(raw, &lisi)

	code, raw = admin.do("POST", "/api/admin/org/review-delegations", map[string]any{
		"department_id":    shSales,
		"source_user_id":   createdUser.ID,
		"delegate_user_id": lisi.ID,
		"ends_at":          time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339),
	}, nil)
	expect(t, "create delegation", code, 201, raw)

	// Non-empty archive with target_id=0 MUST fail.
	code, raw = admin.do("POST", "/api/admin/org/departments/"+itoa(shSales)+"/change-preview", map[string]any{
		"action": "archive", "target_id": 0, "reviewer_id": 0, "transfer_shares": []string{},
	}, nil)
	expect(t, "reject non-empty archive without target", code, 400, raw)

	// Merge shSales into bjSales without reviewer (0 owned apps) succeeds and deletes shSales delegations.
	code, raw = admin.do("POST", "/api/admin/org/departments/"+itoa(shSales)+"/change-preview", map[string]any{
		"action": "merge", "target_id": bjSales, "reviewer_id": 0, "transfer_shares": []string{},
	}, nil)
	expect(t, "preview merge without reviewer when 0 apps", code, 200, raw)
	var mergePre store.ChangePreview
	_ = json.Unmarshal(raw, &mergePre)
	if mergePre.DelegationCount != 1 {
		t.Fatalf("expected delegation_count=1 in preview, got %d", mergePre.DelegationCount)
	}
	code, raw = admin.do("POST", "/api/admin/org/departments/"+itoa(shSales)+"/change", map[string]any{"token": mergePre.Token}, nil)
	expect(t, "apply merge without reviewer", code, 200, raw)

	code, raw = admin.do("GET", "/api/admin/org/collaboration", nil, nil)
	expect(t, "collaboration after merge", code, 200, raw)
	var collab store.Collaboration
	_ = json.Unmarshal(raw, &collab)
	if len(collab.ReviewDelegations) != 0 {
		t.Fatalf("expected delegations for archived shSales to be deleted, got %+v", collab.ReviewDelegations)
	}

	// 5) users.manage-only admin can assign department membership & lead, but CANNOT grant can_review or role_ids.
	code, raw = admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "hr-only", "name": "HR 组织专员",
		"permissions": []string{rbac.PortalView, rbac.LLMUse, rbac.KeysSelf, rbac.RegistryUse, rbac.RegistryPublish, rbac.UsersView, rbac.UsersManage},
	}, nil)
	expect(t, "create hr-only role", code, 201, raw)
	var hrRole store.Role
	_ = json.Unmarshal(raw, &hrRole)

	code, raw = admin.do("POST", "/api/admin/users", map[string]any{
		"username": "hr.admin", "password": "strong-pass-123", "role_ids": []int64{hrRole.ID},
	}, nil)
	expect(t, "create hr.admin", code, 201, raw)

	hr := newClient(t, ts.URL)
	code, raw = hr.do("POST", "/api/admin/login", map[string]any{"username": "hr.admin", "password": "strong-pass-123"}, nil)
	expect(t, "hr login", code, 200, raw)

	// Allowed: assign bjSales membership + title + is_lead without roles/can_review.
	code, raw = hr.do("PUT", "/api/admin/org/users/"+itoa(lisi.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{
			{"department_id": bjSales, "is_primary": true, "title": "大区主管", "is_lead": true, "can_review": false, "role_ids": []int64{}},
		},
	}, nil)
	expect(t, "hr assign membership and lead", code, 200, raw)

	// Denied: attempting to grant can_review=true without roles.manage.
	code, raw = hr.do("PUT", "/api/admin/org/users/"+itoa(lisi.ID)+"/appointments", map[string]any{
		"appointments": []map[string]any{
			{"department_id": bjSales, "is_primary": true, "title": "大区主管", "is_lead": true, "can_review": true, "role_ids": []int64{}},
		},
	}, nil)
	expect(t, "hr blocked from granting can_review", code, 403, raw)
}
