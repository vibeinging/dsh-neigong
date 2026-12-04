package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 老个人应用继续按原范围工作。新建部门应用仅通过部门审核上架。
func TestBuildSelfUse(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)

	users := map[string]*client{}
	ids := map[string]int64{}
	agent := map[string]entClient{}
	for _, u := range []struct{ name, dept string }{{"alice", "销售部"}, {"bob", "销售部"}, {"carol", "财务部"}} {
		code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": u.name, "password": u.name + "-password-1", "department": u.dept}, nil)
		expect(t, "建用户", code, 201, body)
		ids[u.name] = decodeAs[struct{ ID int64 }](t, body).ID
		if u.name != "carol" {
			grantTestConsoleRead(t, st, ids[u.name])
		}
		c := newClient(t, ts.URL)
		code, body = c.do("POST", "/api/auth/login", map[string]string{"username": u.name, "password": u.name + "-password-1"}, nil)
		expect(t, "登录", code, 200, body)
		users[u.name] = c
		token := "ent_at_self_use_" + u.name
		(&principalFixture{st: st}).token(t, ids[u.name], token, []string{"hub"}, nil, nil)
		agent[u.name] = entClient{t: t, base: ts.URL, token: token}
	}
	alice, bob := users["alice"], users["bob"]
	appNames := func(c catalog) []string {
		var out []string
		for _, a := range c.Apps {
			out = append(out, a.Name)
		}
		return out
	}
	app := func(slug string, scope map[string]any) map[string]any {
		return map[string]any{"kind": "app", "slug": slug, "scope": scope, "spec": map[string]any{
			"title": "拜访助手 " + slug, "description": "整理客户拜访要点", "persona": "你是销售助理。"}}
	}
	type created struct {
		Asset  store.Asset
		Status string
	}

	// 模拟组织迁移之前已经上架并启用的个人应用。
	owner := ids["alice"]
	mine := created{Asset: store.Asset{Kind: store.KindApp, Slug: "visit-brief", Title: "拜访助手", Description: "整理客户拜访要点", OwnerID: &owner, Scope: store.Scope{Users: []int64{owner}}, Delivery: store.DeliveryOptional}}
	raw := json.RawMessage(`{"title":"拜访助手","description":"整理客户拜访要点","persona":"你是销售助理。"}`)
	if err := st.CreateAsset(ctx, &mine.Asset, raw, store.StatusPublished, owner); err != nil {
		t.Fatal(err)
	}
	if err := st.Subscribe(ctx, owner, mine.Asset.ID); err != nil {
		t.Fatal(err)
	}
	if got := appNames(agent["alice"].catalog()); !slices.Contains(got, "visit-brief") {
		t.Fatalf("作者的 Agent 终端里应能打开：%v", got)
	}
	for _, other := range []string{"bob", "carol"} {
		if got := appNames(agent[other].catalog()); slices.Contains(got, "visit-brief") {
			t.Fatalf("%s 不应看到别人自己用的应用：%v", other, got)
		}
	}
	code, body = bob.do("GET", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), nil, nil)
	expect(t, "别人看不到详情", code, 404, body)

	// 存量个人应用在自己的原范围内更新版本。
	code, body = alice.do("POST", fmt.Sprintf("/api/hub/%d/versions", mine.Asset.ID), map[string]any{"spec": map[string]any{
		"title": "拜访助手", "description": "整理客户拜访要点（改）", "persona": "你是销售助理。"}}, nil)
	expect(t, "自己用的新版本", code, 201, body)
	if decodeAs[struct{ Status string }](t, body).Status != store.StatusPublished {
		t.Fatalf("自己用的新版本应直接生效：%s", body)
	}

	// 新建应用即使携带旧客户端的个人或全员范围，也只能创建归属部门的草稿。
	for i, sc := range []map[string]any{
		{"users": []int64{owner}},
		{"departments": []string{"销售部"}},
		{"users": []int64{ids["alice"]}, "departments": []string{"销售部"}},
		{"users": []int64{ids["alice"]}, "roles": []int64{2}},
		{"users": []int64{ids["alice"], ids["bob"]}},
		{"all": true},
	} {
		code, body = alice.do("POST", "/api/hub", app(fmt.Sprintf("shared-%d", i), sc), nil)
		expect(t, "分享的应用", code, 201, body)
		newApp := decodeAs[created](t, body)
		if newApp.Status != store.StatusDraft || newApp.Asset.OwnerDepartmentID == 0 || newApp.Asset.OwnerKind != "dept" || newApp.Asset.LiveVersion != 0 || newApp.Asset.Pending != 0 || len(newApp.Asset.Scope.DepartmentRules) != 1 || newApp.Asset.Scope.DepartmentRules[0].DepartmentID != newApp.Asset.OwnerDepartmentID {
			t.Fatalf("新应用应是尚未提交的部门草稿，旧范围 %v：%s", sc, body)
		}
	}

	// ---- 改范围即提交审核：通过前作者照常能用，别人看不到 ----
	code, body = alice.do("PATCH", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), map[string]any{"scope": map[string]any{"departments": []string{"销售部"}}}, nil)
	expect(t, "申请扩大范围", code, 200, body)
	patched := decodeAs[store.Asset](t, body)
	if patched.PendingScope == nil || !patched.Scope.OnlyUser(ids["alice"]) {
		t.Fatalf("扩大的范围应进审核、现有范围不变：%s", body)
	}
	if got := appNames(agent["bob"].catalog()); slices.Contains(got, "visit-brief") {
		t.Fatalf("审核通过前 bob 不应看到：%v", got)
	}
	if got := appNames(agent["alice"].catalog()); !slices.Contains(got, "visit-brief") {
		t.Fatalf("审核期间作者照常能用：%v", got)
	}
	code, body = alice.do("POST", "/api/admin/hub/scope-review", map[string]any{"asset_id": mine.Asset.ID, "action": "approve"}, nil)
	expect(t, "员工不能审核范围", code, 403, body)
	code, body = admin.do("GET", "/api/admin/hub/review", nil, nil)
	expect(t, "审核队列", code, 200, body)
	queue := decodeAs[struct {
		Scopes []struct {
			Asset     store.Asset
			Requested store.Scope
			Publisher string
		}
	}](t, body)
	if len(queue.Scopes) != 1 || queue.Scopes[0].Asset.ID != mine.Asset.ID || queue.Scopes[0].Publisher != "alice" || !slices.Equal(queue.Scopes[0].Requested.Departments, []string{"销售部"}) {
		t.Fatalf("审核队列里应有范围申请：%s", body)
	}
	code, body = admin.do("POST", "/api/admin/hub/scope-review", map[string]any{"asset_id": mine.Asset.ID, "action": "reject"}, nil)
	expect(t, "驳回要写原因", code, 400, body)
	code, body = admin.do("POST", "/api/admin/hub/scope-review", map[string]any{"asset_id": mine.Asset.ID, "action": "approve"}, nil)
	expect(t, "通过范围申请", code, 204, body)
	code, body = bob.do("POST", fmt.Sprintf("/api/hub/%d/subscription", mine.Asset.ID), nil, nil)
	expect(t, "bob 启用", code, 204, body)
	if got := appNames(agent["bob"].catalog()); !slices.Contains(got, "visit-brief") {
		t.Fatalf("通过后同部门的 bob 能用：%v", got)
	}
	if got := appNames(agent["carol"].catalog()); slices.Contains(got, "visit-brief") {
		t.Fatalf("范围外的 carol 仍看不到：%v", got)
	}
	code, body = admin.do("POST", "/api/admin/hub/scope-review", map[string]any{"asset_id": mine.Asset.ID, "action": "approve"}, nil)
	expect(t, "没有在审的申请", code, 409, body)

	// 再扩大到全员 → 驳回：范围不变，作者看到原因
	code, body = alice.do("PATCH", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), map[string]any{"scope": map[string]any{"all": true}}, nil)
	expect(t, "申请全员", code, 200, body)
	code, body = admin.do("POST", "/api/admin/hub/scope-review", map[string]any{"asset_id": mine.Asset.ID, "action": "reject", "note": "先在部门里试一个月"}, nil)
	expect(t, "驳回范围申请", code, 204, body)
	code, body = alice.do("GET", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), nil, nil)
	expect(t, "作者看详情", code, 200, body)
	det := decodeAs[struct{ Asset store.Asset }](t, body)
	if det.Asset.PendingScope != nil || det.Asset.ScopeNote != "先在部门里试一个月" || det.Asset.Scope.All {
		t.Fatalf("驳回后范围不变并带原因：%s", body)
	}

	// 收窄范围直接生效，并作废在审的申请
	code, body = alice.do("PATCH", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), map[string]any{"scope": map[string]any{"all": true}}, nil)
	expect(t, "又申请全员", code, 200, body)
	code, body = alice.do("PATCH", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), map[string]any{"scope": map[string]any{"users": []int64{ids["alice"]}}}, nil)
	expect(t, "收回到自己用", code, 200, body)
	back := decodeAs[store.Asset](t, body)
	if back.PendingScope != nil || !back.Scope.OnlyUser(ids["alice"]) {
		t.Fatalf("收窄应直接生效并撤销申请：%s", body)
	}
	if got := appNames(agent["bob"].catalog()); slices.Contains(got, "visit-brief") {
		t.Fatalf("收回后 bob 不应再有：%v", got)
	}

	// 管理员改范围直接生效
	code, body = admin.do("PATCH", fmt.Sprintf("/api/hub/%d", mine.Asset.ID), map[string]any{"scope": map[string]any{"all": true}}, nil)
	expect(t, "管理员改范围", code, 200, body)
	if a := decodeAs[store.Asset](t, body); !a.Scope.All || a.PendingScope != nil {
		t.Fatalf("管理员改范围不用审核：%s", body)
	}

	// 只有管理员能把应用设为样板
	code, body = alice.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "tpl-try", "scope": map[string]any{"users": []int64{ids["alice"]}},
		"spec": map[string]any{"title": "样板", "description": "试试", "persona": "你好", "template": true}}, nil)
	expect(t, "员工带样板标记", code, 201, body)
	code, body = alice.do("GET", fmt.Sprintf("/api/hub/%d", decodeAs[created](t, body).Asset.ID), nil, nil)
	if strings.Contains(string(body), `"template":true`) {
		t.Fatalf("员工不能设样板：%s", body)
	}

	// 普通员工从 Agent 使用应用，后台菜单仍仅供有后台权限的账号使用。
	code, body = users["carol"].do("GET", "/api/me/menus", nil, nil)
	expect(t, "普通员工没有后台菜单", code, 403, body)
	code, body = admin.do("GET", "/api/me/menus", nil, nil)
	expect(t, "管理员菜单", code, 200, body)
	if !strings.Contains(string(body), `"page_key":"admin-departments"`) {
		t.Fatalf("管理员应看到部门管理：%s", body)
	}
}
