package api_test

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// Covers the same endpoints used by the console, an employee's MCP tools, and Agent launch.
func TestDepartmentApplicationWorkflow(t *testing.T) {
	f := newPrincipalFixture(t)
	type obj = map[string]any
	admin := func(method, path string, req any) obj {
		t.Helper()
		status, body := f.admin.do(method, path, req, nil)
		if status < 200 || status >= 300 {
			t.Fatalf("%s %s: %d %s", method, path, status, body)
		}
		var out obj
		if len(body) != 0 && json.Unmarshal(body, &out) != nil {
			t.Fatalf("%s: %s", path, body)
		}
		return out
	}
	createDepartment := func(name string, parent any) int64 {
		t.Helper()
		data := admin("POST", "/api/admin/org/departments", obj{"name": name, "parent_id": parent})
		id, ok := data["id"].(float64)
		if !ok {
			t.Fatalf("create department: %v", data)
		}
		return int64(id)
	}
	jobs := func(u store.User, assignments ...obj) {
		t.Helper()
		admin("PUT", "/api/admin/org/users/"+itoa(u.ID)+"/appointments", obj{"appointments": assignments})
	}
	employee := func(name string) (store.User, agent) {
		t.Helper()
		u := f.user(t, name, nil)
		token := "ent_at_" + name
		f.token(t, u.ID, token, agentScopes, nil, nil)
		return u, agent{entClient{t: t, base: f.ts.URL, token: token}}
	}
	eng := createDepartment("产品研发", nil)
	legal := createDepartment("法务", nil)
	team := createDepartment("合同组", legal)
	status, body := f.admin.do("PATCH", "/api/admin/org/departments/"+itoa(legal), obj{"name": "法务", "parent_id": team}, nil)
	if status < 400 {
		t.Fatalf("cycle accepted: %s", body)
	}

	admin("POST", "/api/admin/permissions", obj{"code": "contract.use", "name": "使用合同应用"})
	role := int64(admin("POST", "/api/admin/roles", obj{"code": "contract-staff", "name": "合同专员", "permissions": []string{"contract.use"}})["id"].(float64))
	author, builder := employee("org-author")
	reviewer, approver := employee("org-reviewer")
	reader, user := employee("org-reader")
	other, outsider := employee("org-other")
	peer, otherReviewer := employee("org-peer")
	jobs(author, obj{"department_id": legal, "is_primary": true}, obj{"department_id": eng})
	jobs(reviewer, obj{"department_id": eng, "is_primary": true, "can_review": true})
	jobs(reader, obj{"department_id": team, "is_primary": true, "role_ids": []int64{role}})
	// Same two departments, with the relevant role on a different appointment.
	jobs(other, obj{"department_id": team, "is_primary": true}, obj{"department_id": eng, "role_ids": []int64{role}})
	jobs(peer, obj{"department_id": legal, "is_primary": true, "can_review": true})
	spec := obj{"title": "合同检查", "description": "检查合同", "persona": "你是合同助手", "launch": "dedicated"}
	created := builder.ok("ent_hub", obj{"action": "create", "kind": "app", "slug": "org-contract", "spec": spec, "owner_department_id": eng})
	asset := created["asset"].(map[string]any)
	id := int64(asset["id"].(float64))
	if created["status"] != "draft" || int64(asset["owner_department_id"].(float64)) != eng {
		t.Fatalf("created %v", created)
	}
	file := obj{"format": "dsh-ent-app", "version": 1, "app": obj{"slug": "contract-copy", "spec": spec}}
	imported := builder.ok("ent_hub", obj{"action": "import_app", "file": file})
	importedAsset := imported["asset"].(map[string]any)
	if imported["status"] != "draft" || int64(importedAsset["owner_department_id"].(float64)) != legal {
		t.Fatalf("imported %v", imported)
	}
	builder.fail("ent_hub", obj{"action": "import_app", "file": file, "owner_department_id": team})
	builder.ok("ent_hub", obj{"action": "submit", "id": id, "version": 1})
	otherReviewer.fail("ent_hub", obj{"action": "review_app", "id": id, "version": 1, "approve": true})
	otherQueue := otherReviewer.ok("ent_hub", obj{"action": "department_reviews"})
	if len(otherQueue["items"].([]any)) != 0 {
		t.Fatalf("other department queue %v", otherQueue)
	}
	if slices.Contains(outsider.actions("ent_hub"), "review_app") {
		t.Fatal("ordinary member was offered department review")
	}
	queue := approver.ok("ent_hub", obj{"action": "department_reviews"})
	if len(queue["items"].([]any)) != 1 {
		t.Fatalf("queue %v", queue)
	}
	decision := obj{"action": "review_app", "id": id, "version": 1, "approve": false, "note": "请补充说明"}
	approver.ok("ent_hub", decision)
	spec["description"] = "检查合同的签署信息"
	next := builder.ok("ent_hub", obj{"action": "new_version", "id": id, "spec": spec})
	if next["status"] != "draft" {
		t.Fatalf("revision %v", next)
	}
	builder.ok("ent_hub", obj{"action": "submit", "id": id, "version": 2})
	decision["approve"], decision["version"] = true, 2
	decision["department_rules"] = []obj{{"department_id": legal, "include_descendants": true, "permissions": []string{"contract.use"}}}
	approver.ok("ent_hub", decision)
	approver.fail("ent_hub", decision)
	user.ok("ent_hub", obj{"action": "enable", "id": id})
	checkLaunch := func(a agent, want int) {
		t.Helper()
		code, data, _ := a.do("GET", "/api/agent/apps/org-contract/session?check=1", nil, nil)
		expect(t, "launch", code, want, data)
	}
	checkLaunch(user, 200)
	outsider.fail("ent_hub", obj{"action": "enable", "id": id})
	checkLaunch(outsider, 404)
	checkLaunch(builder, 404)
	// 管理界面的任职模拟、真实员工预览和已经订阅的 Agent 应得出同一结果。
	reviewWeb := newClient(t, f.ts.URL)
	status, body = reviewWeb.do("POST", "/api/admin/login", obj{"username": reviewer.Username, "password": "employee-password-1"}, nil)
	expect(t, "部门审核人登录", status, 200, body)
	base := "/api/org/app-reviews/" + itoa(id)
	rules := decision["department_rules"]
	status, body = reviewWeb.do("POST", base+"/preview", obj{"department_rules": rules, "department_id": team}, nil)
	expect(t, "预览示例员工", status, 200, body)
	gotSamples := map[int64]bool{}
	for _, sample := range decodeAs[struct{ Employees []store.AudienceEmployee }](t, body).Employees {
		gotSamples[sample.ID] = sample.Allowed
	}
	otherAllowed, found := gotSamples[other.ID]
	if !gotSamples[reader.ID] || !found || otherAllowed {
		t.Fatalf("任职范围交叉匹配：%s", body)
	}
	nearby := createDepartment("合同组", eng)
	market := func(dept int64, wanted bool) {
		t.Helper()
		s, b := reviewWeb.do("GET", "/api/admin/app-market?department_id="+itoa(dept)+"&role_id="+itoa(role), nil, nil)
		expect(t, "任职预览", s, 200, b)
		items := decodeAs[struct{ Items []struct{ ID int64 } }](t, b).Items
		if slices.ContainsFunc(items, func(item struct{ ID int64 }) bool { return item.ID == id }) != wanted {
			t.Fatalf("任职预览（%d）: %s", dept, b)
		}
	}
	market(team, true)
	market(nearby, false)
	change := func(c *client, action string, version int, note string, scope any, want int) {
		t.Helper()
		s, b := c.do("POST", base+"/availability", obj{"action": action, "version": version, "note": note, "department_rules": scope}, nil)
		expect(t, action, s, want, b)
	}
	change(f.admin, "unpublish", 2, "不具备归属部门审核权", nil, 403)
	status, body = f.admin.do("PATCH", "/api/hub/"+itoa(id), obj{"status": "unpublished", "note": "通用接口不允许操作"}, nil)
	expect(t, "全局管理权限不能代替本部门审核权", status, 403, body)
	change(reviewWeb, "unpublish", 2, "", nil, 400)
	change(reviewWeb, "unpublish", 2, "合同模板停用", nil, 204)
	checkLaunch(user, 404)
	market(team, false)
	change(reviewWeb, "restore", 1, "", rules, 409)
	change(reviewWeb, "restore", 2, "", nil, 400)
	change(reviewWeb, "restore", 2, "", rules, 204)
	checkLaunch(user, 200)
	market(team, true)
	status, body = reviewWeb.do("GET", base+"/history", nil, nil)
	expect(t, "上架记录", status, 200, body)
	history := decodeAs[struct {
		Items []struct{ Action, Actor, Note string }
	}](t, body)
	if len(history.Items) < 4 || history.Items[0].Action != "app.restore" || history.Items[1].Note != "合同模板停用" || history.Items[1].Actor != reviewer.Username {
		t.Fatalf("上架记录不全：%s", body)
	}
	// Assignment changes take effect even with the same token and an existing subscription.
	jobs(reader, obj{"department_id": team, "is_primary": true})
	checkLaunch(user, 404)
	jobs(author, obj{"department_id": team, "is_primary": true})
	got, err := f.st.GetAsset(t.Context(), id)
	if err != nil || got.OwnerDepartmentID != eng {
		t.Fatalf("department after transfer: %v, %v", got, err)
	}
}
