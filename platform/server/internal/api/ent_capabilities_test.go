package api_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestEntCapabilityCatalog(t *testing.T) {
	f := newPrincipalFixture(t)
	user := f.user(t, "capability-employee", nil)
	prepareDepartmentPublisher(t, f.st, user.ID)
	f.token(t, user.ID, "ent_at_capability_test", []string{"hub"}, nil, nil)
	agent := entClient{t: t, base: f.ts.URL, token: "ent_at_capability_test"}
	create := func(kind, slug, delivery string, spec map[string]any) int64 {
		t.Helper()
		code, body := f.admin.do("POST", "/api/hub", map[string]any{
			"kind": kind, "slug": slug, "delivery": delivery, "spec": spec,
		}, nil)
		expect(t, "发布 "+slug, code, 201, body)
		id := decodeAs[struct {
			Asset struct{ ID int64 }
		}](t, body).Asset.ID
		if kind == "app" {
			publishTestVersion(t, f.admin, id, 1)
		}
		return id
	}
	docID := create("connection", "tencent-docs", "auto", map[string]any{"title": "腾讯文档", "type": "desktop"})
	expertSpec := map[string]any{"title": "审核专家", "description": "协助审核报销", "entry_kind": "expert",
		"persona": "按报销规则审核。", "starters": []string{"这笔能报吗？"}, "skills": []string{"expense-check"}}
	for _, sources := range [][]string{{"invalid"}, {"tencent", "tencent"}} {
		expertSpec["meeting_sources"] = sources
		code, body := f.admin.do("POST", "/api/hub", map[string]any{
			"kind": "app", "slug": "invalid-meeting", "delivery": "auto", "spec": expertSpec,
		}, nil)
		expect(t, "拒绝无效会议来源", code, 400, body)
	}
	expertSpec["meeting_sources"] = []string{"feishu", "tencent"}
	for _, documents := range [][]string{{"tencent"}, {"feishu-docs", "feishu-docs"}} {
		expertSpec["document_sources"] = documents
		code, body := f.admin.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "invalid-documents", "delivery": "auto", "spec": expertSpec}, nil)
		expect(t, "拒绝无效文档来源", code, 400, body)
	}
	expertSpec["document_sources"] = []string{"tencent-docs", "feishu-docs"}
	expertID := create("app", "audit-expert", "auto", expertSpec)
	create("skill", "expense-check", "optional", map[string]any{"title": "报销审核", "description": "校验报销单", "body": "检查单据。"})
	type card struct {
		Name      string   `json:"name"`
		Enabled   bool     `json:"enabled"`
		Sources   []string `json:"meeting_sources"`
		Documents []string `json:"document_sources"`
	}
	read := func() (etag string, enabled bool) {
		t.Helper()
		code, body, header := agent.do("GET", "/api/agent/catalog", nil, nil)
		expect(t, "读取目录", code, 200, body)
		catalog := decodeAs[struct {
			Experts      []card `json:"experts"`
			SkillLibrary []card `json:"skill_library"`
			Skills       []card `json:"skills"`
			Apps         []card `json:"apps"`
		}](t, body)
		if len(catalog.Experts) != 1 || catalog.Experts[0].Name != "audit-expert" || !catalog.Experts[0].Enabled ||
			!slices.Equal(catalog.Experts[0].Sources, []string{"feishu", "tencent"}) ||
			!slices.Equal(catalog.Experts[0].Documents, []string{"tencent-docs"}) ||
			slices.ContainsFunc(catalog.Apps, func(c card) bool { return c.Name == "audit-expert" }) ||
			slices.ContainsFunc(catalog.Skills, func(c card) bool { return c.Name == "audit-expert" }) ||
			len(catalog.SkillLibrary) != 1 || catalog.SkillLibrary[0].Name != "expense-check" {
			t.Fatalf("能力目录分类错误：%s", body)
		}
		return header.Get("ETag"), catalog.SkillLibrary[0].Enabled
	}
	before, enabled := read()
	if enabled {
		t.Fatal("自选技能默认不生效")
	}
	call := func(method, path string, want int) []byte {
		t.Helper()
		code, body, _ := agent.do(method, path, nil, nil)
		expect(t, path, code, want, body)
		return body
	}
	call("GET", "/api/agent/skills/expense-check", 404)
	call("GET", "/api/agent/skills/audit-expert", 404)
	call("GET", "/api/agent/experts/audit-expert", 409)
	call("GET", "/api/agent/experts/audit-expert?check=1", 409)
	call("POST", "/api/agent/skills/expense-check/subscription", 200)
	after, enabled := read()
	if before == after || !enabled {
		t.Fatal("启用技能后目录和 ETag 应更新")
	}
	call("GET", "/api/agent/skills/expense-check", 200)
	call("GET", "/api/agent/connections", 200)

	body := call("GET", "/api/agent/experts/audit-expert", 200)
	if !strings.Contains(string(body), expertSpec["persona"].(string)) ||
		!strings.Contains(string(body), "expense-check") {
		t.Fatalf("专家正文缺少角色或可用技能：%s", body)
	}
	check := call("GET", "/api/agent/experts/audit-expert?check=1", 200)
	documents := call("GET", "/api/agent/experts/audit-expert?check=document", 200)
	if !strings.Contains(string(documents), `"document_sources":["tencent-docs"]`) || strings.Contains(string(documents), `"content"`) || !strings.Contains(string(body), "read_shared_document") {
		t.Fatal("专家文档来源或读取工具未下发")
	}
	permission := call("GET", "/api/agent/experts/audit-expert?check=meeting", 200)
	if !strings.Contains(string(permission), `"meeting_sources":["feishu","tencent"]`) || strings.Contains(string(permission), `"content"`) {
		t.Fatalf("个人会议权限检查不应加载专家正文：%s", permission)
	}
	access := decodeAs[struct {
		AssetID int64 `json:"asset_id"`
		UserID  int64 `json:"user_id"`
	}](t, check)
	if access.AssetID != expertID || access.UserID != user.ID || strings.Contains(string(check), "content") {
		t.Fatalf("专家访问检查返回错误：%s", check)
	}
	finance := store.Department{Name: "财务部"}
	if err := f.st.SaveDepartment(context.Background(), &finance); err != nil {
		t.Fatal(err)
	}
	code, out := f.admin.do("POST", "/api/hub/"+itoa(expertID)+"/versions", map[string]any{"spec": expertSpec}, nil)
	expect(t, "创建专家新版本", code, 201, out)
	publishTestVersion(t, f.admin, expertID, 2, store.DepartmentRule{DepartmentID: finance.ID})
	call("GET", "/api/agent/experts/audit-expert?check=1", 404)
	list := call("GET", "/api/agent/connections", 200)
	if !strings.Contains(string(list), `"document_source":"tencent-docs"`) {
		t.Fatal("隐藏专家后员工仍应收到独立文档连接器")
	}
	code, out = f.admin.do("PATCH", "/api/hub/"+itoa(docID), map[string]any{"scope": map[string]any{"departments": []string{"财务部"}}}, nil)
	expect(t, "收回连接器发布范围", code, 200, out)
	list = call("GET", "/api/agent/connections", 200)
	if strings.Contains(string(list), `"document_source":"tencent-docs"`) || !strings.Contains(string(list), `"state":"request"`) {
		t.Fatal("范围外员工只可申请，不能使用文档连接器")
	}
	code, out = f.admin.do("POST", "/api/hub/"+itoa(expertID)+"/versions", map[string]any{"spec": expertSpec}, nil)
	expect(t, "恢复专家新版本", code, 201, out)
	publishTestVersion(t, f.admin, expertID, 3)
	withoutDocument := call("GET", "/api/agent/experts/audit-expert", 200)
	if strings.Contains(string(withoutDocument), "read_shared_document") || strings.Contains(string(withoutDocument), "tencent-docs") {
		t.Fatal("已收回的文档连接器不能通过重新启用专家获得")
	}
	call("DELETE", "/api/agent/skills/expense-check/subscription", 200)
	call("GET", "/api/agent/skills/expense-check", 404)
}

func TestExpertPendingDependency(t *testing.T) {
	f := newPrincipalFixture(t)
	u := f.user(t, "pending-employee", nil)
	prepareDepartmentPublisher(t, f.st, u.ID)
	f.token(t, u.ID, "ent_at_dep_test", []string{"hub"}, nil, nil)
	agent := entClient{t: t, base: f.ts.URL, token: "ent_at_dep_test"}
	up := newFakeMCP(t)
	code, body := f.admin.do("POST", "/api/hub", map[string]any{"kind": "connection", "slug": "records", "delivery": "auto", "scope": map[string]any{"departments": []string{"会议室"}}, "spec": map[string]any{"title": "会议记录", "description": "会议", "type": "mcp", "url": up.URL}}, nil)
	expect(t, "发布只对会议室可见的连接", code, 201, body)
	code, body = f.admin.do("POST", "/api/hub", map[string]any{"kind": "skill", "slug": "actions", "delivery": "optional", "scope": map[string]any{"departments": []string{"会议室"}}, "spec": map[string]any{"title": "整理行动项", "description": "整理会议待办", "body": "按负责人整理待办。"}}, nil)
	expect(t, "发布受限技能", code, 201, body)
	skillID := decodeAs[struct{ Asset struct{ ID int64 } }](t, body).Asset.ID
	code, body = f.admin.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "coach", "delivery": "auto", "spec": map[string]any{"title": "复盘", "description": "复盘", "entry_kind": "expert", "persona": "复盘会议", "skills": []string{"actions"}, "connections": []string{"records"}}}, nil)
	expect(t, "发布专家", code, 201, body)
	publishTestVersion(t, f.admin, decodeAs[struct{ Asset store.Asset }](t, body).Asset.ID, 1)
	state := func(skill, conn string) {
		t.Helper()
		code, body, _ := agent.do("GET", "/api/agent/catalog", nil, nil)
		expect(t, "读专家依赖", code, 200, body)
		d := decodeAs[struct {
			Experts []struct {
				Dependencies []struct{ Name, State string }
			}
		}](t, body)
		if len(d.Experts) != 1 || len(d.Experts[0].Dependencies) != 2 ||
			d.Experts[0].Dependencies[0].State != skill || d.Experts[0].Dependencies[1].State != conn {
			t.Fatalf("expected %s/%s, got %+v", skill, conn, d)
		}
	}
	state("request", "request")
	request := func(kind, slug string) int64 {
		t.Helper()
		code, body, _ := agent.do("POST", "/api/agent/access-requests", map[string]any{"kind": kind, "slug": slug, "app": "coach", "reason": "会议复盘"}, nil)
		expect(t, "从专家申请"+kind, code, 201, body)
		return decodeAs[struct{ ID int64 }](t, body).ID
	}
	request("connection", "records")
	skillRequest := request("skill", "actions")
	if request("skill", "actions") != skillRequest {
		t.Fatal("重复提交须复用待审申请")
	}
	state("pending", "pending")
	code, body = f.admin.do("POST", "/api/me/access-requests/"+itoa(skillRequest), map[string]any{"decision": "approve"}, nil)
	expect(t, "批准员工使用技能", code, 200, body)
	state("ready", "pending")
	code, body, _ = agent.do("GET", "/api/agent/skills/actions", nil, nil)
	expect(t, "批准后可加载技能正文", code, 200, body)
	ctx := context.Background()
	// Later, unrelated requests can push the still-pending one off the history page.
	for i := 0; i < 51; i++ {
		id, _, err := f.st.CreateAccessRequest(ctx, u.ID, store.RequestSkill, skillID, 0, "其他历史申请")
		if err != nil {
			t.Fatal(err)
		}
		if err = f.st.ResolveAccessRequest(ctx, id, "rejected", u.ID, ""); err != nil {
			t.Fatal(err)
		}
	}
	state("ready", "pending")
	code, body, _ = agent.do("GET", "/api/agent/connections", nil, nil)
	expect(t, "读取当前申请", code, 200, body)
	d := decodeAs[struct {
		Requestable []struct{ Slug, State string }
		Requests    []struct{ Slug string }
	}](t, body)
	if len(d.Requestable) != 1 || d.Requestable[0].State != "pending" {
		t.Fatalf("state lost: %+v", d)
	}
}

func TestApplicationLaunchModeVersions(t *testing.T) {
	f := newPrincipalFixture(t)
	user := f.user(t, "launch-employee", nil)
	prepareDepartmentPublisher(t, f.st, user.ID)
	f.token(t, user.ID, "ent_at_launch_test", []string{"hub"}, nil, nil)
	agent := entClient{t: t, base: f.ts.URL, token: "ent_at_launch_test"}
	spec := map[string]any{
		"title": "会议助手", "description": "整理会议", "launch": "new", "persona": "整理会议。",
		"workbench": map[string]any{"panes": []map[string]any{{
			"id": "notes", "type": "panel", "title": "记录",
			"widgets": []map[string]any{{"type": "markdown", "text": "会议记录"}},
		}}},
	}
	code, body := f.admin.do("POST", "/api/hub", map[string]any{"kind": "app", "slug": "minutes", "delivery": "auto", "spec": spec}, nil)
	expect(t, "创建普通应用", code, 201, body)
	id := decodeAs[struct{ Asset struct{ ID int64 } }](t, body).Asset.ID
	publishTestVersion(t, f.admin, id, 1)
	publish := func(mode, role string) {
		t.Helper()
		spec["launch"], spec["persona"] = mode, role
		code, body := f.admin.do("POST", "/api/hub/"+itoa(id)+"/versions", map[string]any{"spec": spec}, nil)
		expect(t, "发布打开方式", code, 201, body)
		publishTestVersion(t, f.admin, id, decodeAs[struct{ Version int }](t, body).Version)
	}
	publish("dedicated", "只提取有明确负责人的行动项。")
	code, body, _ = agent.do("GET", "/api/agent/catalog", nil, nil)
	expect(t, "读取统一目录", code, 200, body)
	var matches int
	for _, app := range decodeAs[struct {
		Applications []struct {
			Name, Launch string
			Workbench    map[string]any
			Enabled      bool
		}
	}](t, body).Applications {
		if app.Name == "minutes" {
			matches++
			if app.Launch != "dedicated" || !app.Enabled || app.Workbench == nil {
				t.Fatalf("打开方式错误: %+v", app)
			}
		}
	}
	if matches != 1 {
		t.Fatalf("应用在目录中出现 %d 次", matches)
	}
	code, body, _ = agent.do("GET", "/api/agent/apps/minutes/session", nil, nil)
	expect(t, "按已发布版本打开", code, 200, body)
	detail := decodeAs[struct {
		Version int
		Content string
		AssetID int64 `json:"asset_id"`
	}](t, body)
	if detail.Version != 2 || detail.AssetID != id || !strings.Contains(detail.Content, spec["persona"].(string)) {
		t.Fatalf("角色版本错误: %+v", detail)
	}
	publish("resume", "继续处理上次的待办。")
	code, body, _ = agent.do("GET", "/api/agent/apps/minutes/session?check=1", nil, nil)
	expect(t, "历史专属会话仍可复核权限", code, 200, body)
	code, body, _ = agent.do("GET", "/api/agent/apps/minutes/session", nil, nil)
	expect(t, "新会话遵守当前打开方式", code, 404, body)
}

func TestNormalAppDocumentSources(t *testing.T) {
	f := newPrincipalFixture(t)
	user := f.user(t, "normal-app-doc-user", nil)
	prepareDepartmentPublisher(t, f.st, user.ID)
	f.token(t, user.ID, "ent_at_normal_doc_test", []string{"hub"}, nil, nil)
	agent := entClient{t: t, base: f.ts.URL, token: "ent_at_normal_doc_test"}

	code, body := f.admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "feishu-docs", "delivery": "auto",
		"spec": map[string]any{"title": "飞书文档", "type": "desktop"},
	}, nil)
	expect(t, "发布飞书文档连接器", code, 201, body)
	docID := decodeAs[struct{ Asset struct{ ID int64 } }](t, body).Asset.ID

	appSpec := map[string]any{
		"title":            "普通文档助手",
		"description":      "整理飞书文档",
		"launch":           "new",
		"persona":          "协助读取和沉淀飞书文档。",
		"document_sources": []string{"feishu-docs"},
	}
	code, body = f.admin.do("POST", "/api/hub", map[string]any{
		"kind": "app", "slug": "doc-helper", "delivery": "auto", "spec": appSpec,
	}, nil)
	expect(t, "创建带文档源的普通微应用", code, 201, body)
	appID := decodeAs[struct{ Asset struct{ ID int64 } }](t, body).Asset.ID
	publishTestVersion(t, f.admin, appID, 1)

	code, body, _ = agent.do("GET", "/api/agent/catalog", nil, nil)
	expect(t, "读取普通微应用目录", code, 200, body)
	catalog := decodeAs[struct {
		DocumentSources []string `json:"document_sources"`
		Apps            []struct {
			Name            string   `json:"name"`
			DocumentSources []string `json:"document_sources"`
		} `json:"apps"`
	}](t, body)
	if !slices.Equal(catalog.DocumentSources, []string{"feishu-docs"}) {
		t.Fatalf("expected catalog document_sources [feishu-docs], got %v", catalog.DocumentSources)
	}
	if !slices.ContainsFunc(catalog.Apps, func(app struct {
		Name            string   `json:"name"`
		DocumentSources []string `json:"document_sources"`
	}) bool {
		return app.Name == "doc-helper" && slices.Equal(app.DocumentSources, []string{"feishu-docs"})
	}) {
		t.Fatalf("expected normal app document_sources, got %+v", catalog.Apps)
	}

	code, body, _ = agent.do("GET", "/api/agent/apps/doc-helper/session?check=document", nil, nil)
	expect(t, "普通微应用检查文档来源", code, 200, body)
	if !strings.Contains(string(body), `"document_sources":["feishu-docs"]`) {
		t.Fatalf("expected feishu-docs in session check, got %s", body)
	}

	code, body, _ = agent.do("GET", "/api/agent/skills/doc-helper", nil, nil)
	expect(t, "普通微应用技能正文含文档指引", code, 200, body)
	if !strings.Contains(string(body), "read_shared_document") || !strings.Contains(string(body), "search_documents") {
		t.Fatalf("expected document tool instructions in app content, got %s", body)
	}

	finance := store.Department{Name: "法务部"}
	if err := f.st.SaveDepartment(context.Background(), &finance); err != nil {
		t.Fatal(err)
	}
	code, body = f.admin.do("PATCH", "/api/hub/"+itoa(docID), map[string]any{
		"scope": map[string]any{"departments": []string{"法务部"}},
	}, nil)
	expect(t, "收回文档连接器范围", code, 200, body)
	code, body, _ = agent.do("GET", "/api/agent/apps/doc-helper/session?check=document", nil, nil)
	expect(t, "收回后普通微应用不再暴露该文档来源", code, 200, body)
	if strings.Contains(string(body), "feishu-docs") || !strings.Contains(string(body), `"restricted":true`) {
		t.Fatalf("expected restricted empty document_sources after scope revoke, got %s", body)
	}
}
