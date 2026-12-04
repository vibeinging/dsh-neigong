package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 应用的依赖与一键申请（M7）：详情里标出缺什么；申请写明应用；审批人按对象分（技能审核 / 连接管理员）；
// 通过后依赖变成可用，「自选」的能力顺手启用。
func TestAccessRequests(t *testing.T) {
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
	rest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`{"total":1}`)) }))
	defer rest.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)
	login := func(name string) (*client, int64) {
		t.Helper()
		code, body := admin.do("POST", "/api/admin/users", map[string]any{"username": name, "password": name + "-password-1", "department": "研发部"}, nil)
		expect(t, "建用户 "+name, code, 201, body)
		var u struct {
			ID int64 `json:"id"`
		}
		_ = json.Unmarshal(body, &u)
		grantTestConsoleRead(t, st, u.ID)
		c := newClient(t, ts.URL)
		code, body = c.do("POST", "/api/auth/login", map[string]string{"username": name, "password": name + "-password-1"}, nil)
		expect(t, name+" 登录", code, 200, body)
		return c, u.ID
	}
	bob, bobID := login("bob")
	prepareDepartmentPublisher(t, st, bobID)
	carol, carolID := login("carol")

	// carol 只管技能审核：看不到连接的申请
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "skill-reviewer", "name": "技能审核", "permissions": []string{"portal.view", "plugins.manage"}}, nil)
	expect(t, "建角色", code, 201, body)
	var role struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(body, &role)
	code, body = admin.do("PUT", "/api/admin/users/"+itoa(carolID)+"/roles", map[string]any{"role_ids": []int64{role.ID}}, nil)
	expect(t, "给 carol 分角色", code, 200, body)
	code, _ = carol.do("POST", "/api/auth/login", map[string]string{"username": "carol", "password": "carol-password-1"}, nil)
	expect(t, "carol 重新登录", code, 200, nil)

	sales := map[string]any{"departments": []string{"销售部"}}
	doc := `{"openapi":"3.0.0","info":{"title":"CRM"},"paths":{"/summary":{"get":{"operationId":"summary"}}}}`
	for _, slug := range []string{"crm", "erp"} {
		code, body = admin.do("POST", "/api/hub", map[string]any{"kind": "connection", "slug": slug, "delivery": "auto", "scope": sales,
			"spec": map[string]any{"title": slug + " 系统", "type": "openapi", "url": rest.URL, "openapi": doc, "auth": map[string]any{"type": "none"}}}, nil)
		expect(t, "接入连接 "+slug, code, 201, body)
	}
	code, body = admin.do("POST", "/api/hub", map[string]any{"kind": "skill", "slug": "brief-skill", "delivery": "optional", "scope": sales,
		"spec": map[string]any{"title": "简报写法", "description": "怎么写拜访简报", "body": "先写合同，再写风险"}}, nil)
	expect(t, "建技能", code, 201, body)
	code, body = admin.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "visit-brief", "delivery": "auto", "scope": map[string]any{"all": true},
		"spec": map[string]any{"title": "客户拜访简报", "description": "x", "persona": "x", "connections": []string{"crm", "erp"}, "skills": []string{"brief-skill"}}}, nil)
	expect(t, "建应用", code, 201, body)
	var created struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}
	_ = json.Unmarshal(body, &created)
	publishTestVersion(t, admin, created.Asset.ID, 1)
	appPath := "/api/hub/" + itoa(created.Asset.ID)

	type dep struct {
		Kind    string `json:"kind"`
		Slug    string `json:"slug"`
		Title   string `json:"title"`
		ID      int64  `json:"id"`
		Status  string `json:"status"`
		Request *struct {
			Status string `json:"status"`
			Note   string `json:"note"`
		} `json:"request"`
	}
	deps := func(c *client) map[string]dep {
		t.Helper()
		code, body := c.do("GET", appPath, nil, nil)
		expect(t, "应用详情", code, 200, body)
		var d struct {
			Deps []dep `json:"deps"`
		}
		_ = json.Unmarshal(body, &d)
		out := map[string]dep{}
		for _, x := range d.Deps {
			out[x.Slug] = x
		}
		return out
	}
	d := deps(bob)
	for _, slug := range []string{"crm", "erp", "brief-skill"} {
		if d[slug].Status != "missing" || d[slug].ID != 0 {
			t.Fatalf("员工缺 %s 的权限，应是 missing 且不给 id：%+v", slug, d[slug])
		}
	}
	if d["crm"].Title != "crm 系统" {
		t.Fatalf("依赖应带名称：%+v", d)
	}
	if d := deps(admin); d["crm"].Status != "missing" || d["crm"].ID == 0 {
		t.Fatalf("依赖状态按范围算；管理员不在范围里也给 id 方便去改：%+v", d["crm"])
	}

	// 申请页：没权限也能看到名称与说明，看不到 id
	code, body = bob.do("GET", "/api/me/access-target?kind=connection&slug=crm&app=visit-brief", nil, nil)
	expect(t, "申请页信息", code, 200, body)
	var target map[string]any
	_ = json.Unmarshal(body, &target)
	if target["title"] != "crm 系统" || target["allowed"] != false || target["id"] != nil || target["app"].(map[string]any)["title"] != "客户拜访简报" {
		t.Fatalf("申请页信息不对：%s", body)
	}
	code, body = bob.do("GET", "/api/me/access-target?kind=connection&slug=nope", nil, nil)
	expect(t, "不存在的对象", code, 404, body)

	// 一键申请：写明应用时不用填理由；重复申请不新建
	request := func(c *client, kind, slug string) int64 {
		t.Helper()
		code, body := c.do("POST", "/api/me/access-requests", map[string]any{"kind": kind, "slug": slug, "app": "visit-brief"}, nil)
		expect(t, "申请 "+slug, code, 201, body)
		var r struct {
			ID int64 `json:"id"`
		}
		_ = json.Unmarshal(body, &r)
		return r.ID
	}
	crmReq := request(bob, "connection", "crm")
	erpReq := request(bob, "connection", "erp")
	skillReq := request(bob, "skill", "brief-skill")
	if again := request(bob, "connection", "crm"); again != crmReq {
		t.Fatalf("重复申请应返回原来那条：%d / %d", again, crmReq)
	}
	code, body = bob.do("POST", "/api/me/access-requests", map[string]any{"kind": "connection", "slug": "crm"}, nil)
	expect(t, "没写应用也没写理由", code, 400, body)
	if d := deps(bob); d["crm"].Request == nil || d["crm"].Request.Status != "pending" {
		t.Fatalf("依赖上应显示在审的申请：%+v", d["crm"])
	}

	// 待我审批：技能审核只看到技能的；不能处理连接的
	type lists struct {
		Mine []struct {
			ID       int64  `json:"id"`
			Status   string `json:"status"`
			AppTitle string `json:"app_title"`
			Title    string `json:"title"`
			Reason   string `json:"reason"`
		} `json:"mine"`
		ToReview []struct {
			ID   int64  `json:"id"`
			Kind string `json:"kind"`
		} `json:"to_review"`
	}
	get := func(c *client) lists {
		t.Helper()
		code, body := c.do("GET", "/api/me/access-requests", nil, nil)
		expect(t, "我的申请", code, 200, body)
		var l lists
		_ = json.Unmarshal(body, &l)
		return l
	}
	if l := get(carol); len(l.ToReview) != 1 || l.ToReview[0].ID != skillReq {
		t.Fatalf("技能审核只该看到技能的申请：%+v", l.ToReview)
	}
	if l := get(admin); len(l.ToReview) != 3 {
		t.Fatalf("管理员看到全部 3 条：%+v", l.ToReview)
	}
	if l := get(bob); len(l.ToReview) != 0 || len(l.Mine) != 3 || l.Mine[0].AppTitle != "客户拜访简报" || l.Mine[0].Reason != "为了使用应用「客户拜访简报」" {
		t.Fatalf("申请人的列表不对：%+v", l)
	}
	resolve := func(c *client, id int64, decision, note string, want int) {
		t.Helper()
		code, body := c.do("POST", "/api/me/access-requests/"+itoa(id), map[string]any{"decision": decision, "note": note}, nil)
		expect(t, "处理申请", code, want, body)
	}
	resolve(carol, crmReq, "approve", "", 403)
	resolve(bob, skillReq, "approve", "", 403)
	resolve(carol, skillReq, "approve", "", 200)
	resolve(carol, skillReq, "approve", "", 404)
	resolve(admin, crmReq, "approve", "", 200)
	resolve(admin, erpReq, "reject", "ERP 只给财务", 200)

	d = deps(bob)
	if d["crm"].Status != "ok" || d["brief-skill"].Status != "ok" {
		t.Fatalf("通过后应能用（自选的技能顺手启用）：%+v", d)
	}
	if d["erp"].Status != "missing" || d["erp"].Request == nil || d["erp"].Request.Status != "rejected" || d["erp"].Request.Note != "ERP 只给财务" {
		t.Fatalf("被驳回的应显示原因：%+v", d["erp"])
	}
	code, body = bob.do("POST", "/api/me/access-requests", map[string]any{"kind": "connection", "slug": "crm", "app": "visit-brief"}, nil)
	expect(t, "已经能用了还申请", code, 400, body)

	// 管理员原来的连接申请队列只列连接
	code, body = bob.do("POST", "/api/me/access-requests", map[string]any{"kind": "connection", "slug": "erp", "reason": "我也要报销"}, nil)
	expect(t, "驳回后可以再申请", code, 201, body)
	code, body = carol.do("POST", "/api/me/access-requests", map[string]any{"kind": "skill", "slug": "brief-skill", "reason": "学习"}, nil)
	expect(t, "carol 申请技能", code, 201, body)
	code, body = admin.do("GET", "/api/admin/connection-requests", nil, nil)
	expect(t, "管理员的连接申请", code, 200, body)
	var adminList struct {
		Requests []struct {
			Kind string `json:"kind"`
			Slug string `json:"slug"`
		} `json:"requests"`
	}
	_ = json.Unmarshal(body, &adminList)
	if len(adminList.Requests) != 1 || adminList.Requests[0].Slug != "erp" {
		t.Fatalf("管理员的连接申请队列只列连接：%s", body)
	}
}

// TestDepartmentAppAccessRequestAndMCPAuthDeniedAttribution 覆盖两项治理增强：
// 1. 员工可直接申请部门受限微应用权限（私人「自己用」微应用不可探测/申请），归属部门审核人可批复，通过后立即放行且保留原部门规则；
// 2. 停用员工或吊销令牌调 /mcp 被拒时，mcp.auth_denied 审计记录反查并保留 actor_id、actor_name、token_id 与 user_disabled。
func TestDepartmentAppAccessRequestAndMCPAuthDeniedAttribution(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()

	// 创建研发部、财务部及对应员工
	rdDept := store.Department{Name: "研发部"}
	if err := f.st.SaveDepartment(ctx, &rdDept); err != nil {
		t.Fatal(err)
	}
	finDept := store.Department{Name: "财务部"}
	if err := f.st.SaveDepartment(ctx, &finDept); err != nil {
		t.Fatal(err)
	}
	mkUser := func(name string, deptID int64, reviewer bool) (*client, int64, string) {
		t.Helper()
		code, body := f.admin.do("POST", "/api/admin/users", map[string]any{"username": name, "password": name + "-pass-123"}, nil)
		expect(t, "创建用户 "+name, code, 201, body)
		uid := decodeAs[struct{ ID int64 }](t, body).ID
		code, body = f.admin.do("PUT", "/api/admin/org/users/"+itoa(uid)+"/appointments", map[string]any{
			"appointments": []map[string]any{{"department_id": deptID, "is_primary": true, "can_review": reviewer}},
		}, nil)
		expect(t, "分配部门任职 "+name, code, 200, body)
		c := newClient(t, f.ts.URL)
		code, body = c.do("POST", "/api/auth/authorize-login", map[string]string{"username": name, "password": name + "-pass-123"}, nil)
		expect(t, "员工登录 "+name, code, 200, body)
		tok := deviceLogin(t, c, false).AccessToken
		return c, uid, tok
	}

	rdRev, rdRevID, _ := mkUser("rd_rev", rdDept.ID, true)
	_, bobID, bobTok := mkUser("fin_bob", finDept.ID, false)
	_, _, daveTok := mkUser("fin_dave", finDept.ID, false)

	// 1. 创建一个归属研发部的受限微应用，和一个归属 rdRev 个人的「自己用」微应用
	rdApp := &store.Asset{
		Kind: store.KindApp, Slug: "rd-restricted-app", Title: "研发专属微应用",
		OwnerKind: "dept", OwnerDepartmentID: rdDept.ID, OwnerID: &rdRevID,
		Delivery: store.DeliveryOptional, Status: store.AssetActive,
		Scope: store.Scope{DepartmentRules: []store.DepartmentRule{{DepartmentID: rdDept.ID}}},
	}
	if err := f.st.CreateAsset(ctx, rdApp, []byte(`{"title":"研发专属微应用","persona":"rd only"}`), store.StatusDraft, rdRevID); err != nil {
		t.Fatal(err)
	}
	if err := f.st.SubmitDepartmentApp(ctx, rdApp.ID, 1, rdRevID); err != nil {
		t.Fatal(err)
	}
	if err := f.st.ReviewDepartmentApp(ctx, rdApp.ID, 1, rdRevID, true, "部门发布", []store.DepartmentRule{{DepartmentID: rdDept.ID}}, &store.AuditLog{Action: "review.approve", Target: "app:rd-restricted-app"}); err != nil {
		t.Fatal(err)
	}
	personalApp := &store.Asset{
		Kind: store.KindApp, Slug: "rd-personal-app", Title: "研发私人应用",
		OwnerKind: "user", OwnerID: &rdRevID,
		Delivery: store.DeliveryOptional, Status: store.AssetActive,
		Scope: store.Scope{Users: []int64{rdRevID}},
	}
	if err := f.st.CreateAsset(ctx, personalApp, []byte(`{"title":"研发私人应用","persona":"personal"}`), store.StatusPublished, rdRevID); err != nil {
		t.Fatal(err)
	}

	bobAgent := entClient{t: t, base: f.ts.URL, token: bobTok}
	daveAgent := entClient{t: t, base: f.ts.URL, token: daveTok}

	// 私人「自己用」微应用不允许同事申请或探测
	code, body, _ := bobAgent.do("POST", "/api/agent/access-requests", map[string]any{"kind": "app", "slug": "rd-personal-app", "reason": "想偷看"}, nil)
	expect(t, "私人应用不可申请", code, 404, body)

	// 部门受限微应用：bob 可用 Bearer 令牌经 /api/agent/access-requests 或 /api/me/access-requests 提交申请
	code, body, _ = bobAgent.do("POST", "/api/agent/access-requests", map[string]any{"kind": "app", "slug": "rd-restricted-app", "reason": "跨部门核对研发数据"}, nil)
	expect(t, "申请部门受限微应用", code, 201, body)
	reqID := decodeAs[struct{ ID int64 }](t, body).ID

	// bob 本人经 Bearer 令牌可查 /api/me/access-requests 看到自己的待审批申请
	code, body, _ = bobAgent.do("GET", "/api/me/access-requests", nil, nil)
	expect(t, "员工 Bearer 查我的申请", code, 200, body)
	var bobReqs struct {
		Mine []struct {
			ID   int64  `json:"id"`
			Kind string `json:"kind"`
			Slug string `json:"slug"`
		} `json:"mine"`
	}
	_ = json.Unmarshal(body, &bobReqs)
	if len(bobReqs.Mine) != 1 || bobReqs.Mine[0].ID != reqID || bobReqs.Mine[0].Kind != "app" {
		t.Fatalf("bob 的申请列表不对：%s", body)
	}

	// 研发部审核人（非超管）在管理台登录即可看到该申请并批准
	rdRevConsole := newClient(t, f.ts.URL)
	code, body = rdRevConsole.do("POST", "/api/auth/login", map[string]string{"username": "rd_rev", "password": "rd_rev-pass-123"}, nil)
	expect(t, "研发部审核人登录管理台", code, 200, body)
	_ = rdRev
	code, body = rdRevConsole.do("GET", "/api/me/access-requests", nil, nil)
	expect(t, "研发部审核人查待审批", code, 200, body)
	var revList struct {
		ToReview []struct {
			ID   int64  `json:"id"`
			Kind string `json:"kind"`
		} `json:"to_review"`
	}
	_ = json.Unmarshal(body, &revList)
	if len(revList.ToReview) != 1 || revList.ToReview[0].ID != reqID || revList.ToReview[0].Kind != "app" {
		t.Fatalf("研发部审核人应看到微应用权限申请：%s", body)
	}

	code, body = rdRevConsole.do("POST", "/api/me/access-requests/"+itoa(reqID), map[string]any{"decision": "approve", "note": "同意协助核对"}, nil)
	expect(t, "研发部审核人通过申请", code, 200, body)

	// 通过后 bob 立即可见该微应用，而未被审批的同部门 dave 仍不可见，且原部门规则保留
	var bobApps, daveApps []string
	for _, a := range bobAgent.catalog().Apps {
		bobApps = append(bobApps, a.Name)
	}
	for _, a := range daveAgent.catalog().Apps {
		daveApps = append(daveApps, a.Name)
	}
	if !slices.Contains(bobApps, "rd-restricted-app") {
		t.Fatalf("通过后 bob 应在目录中看到 rd-restricted-app：%v", bobApps)
	}
	if slices.Contains(daveApps, "rd-restricted-app") {
		t.Fatalf("未审批的 dave 不应看到 rd-restricted-app：%v", daveApps)
	}
	updated, err := f.st.GetAsset(ctx, rdApp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Scope.DepartmentRules) != 1 || !slices.Contains(updated.Scope.Users, bobID) {
		t.Fatalf("通过后应同时保留原部门规则并追加已批员工：%+v", updated.Scope)
	}

	// 2. 停用 bob 后立即拿旧 Bearer 调 /mcp：返回 401 且 mcp.auth_denied 审计带出 actor_id / actor_name / token_id / user_disabled
	code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(bobID), map[string]any{"disabled": true}, nil)
	expect(t, "停用 bob", code, 200, body)
	code, body, _ = bobAgent.do("POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, nil)
	expect(t, "离职员工旧令牌调 /mcp 应 401", code, 401, body)

	logs, err := f.st.ListAudit(ctx, store.AuditFilter{Action: "mcp.auth_denied", Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if len(logs) == 0 {
		t.Fatal("应记录 mcp.auth_denied 审计日志")
	}
	got := logs[0]
	if got.ActorID == nil || *got.ActorID != bobID || got.ActorName != "fin_bob" || got.TokenID == nil || *got.TokenID == 0 {
		t.Fatalf("mcp.auth_denied 应带出被拒令牌归属用户与令牌 ID：%+v", got)
	}
	if got.Detail["code"] != "token_revoked" || got.Detail["user_disabled"] != true {
		t.Fatalf("mcp.auth_denied detail 应含 code=token_revoked 与 user_disabled=true：%+v", got.Detail)
	}
}
