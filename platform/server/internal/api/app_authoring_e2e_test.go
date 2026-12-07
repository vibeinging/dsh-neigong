package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

// TestAppAuthoringAndLegacyProbeE2E 端到端串联「老系统勘测扩展 → 企业连接安装 →
// DSH 对话造应用（ent_hub create / submit / review_app）→ 首页工作台小组件（home: true）→
// 员工终端实时取数与最小权限隔离」。
func TestAppAuthoringAndLegacyProbeE2E(t *testing.T) {
	f := newPrincipalFixture(t)
	type obj = map[string]any

	// 1. 建部门与角色：研发（有 extensions.develop + registry.publish）、审核人、普通业务员工（无 extensions.develop）
	code, body := f.admin.do("POST", "/api/admin/org/departments", obj{"name": "财务共享中心"}, nil)
	expect(t, "建部门", code, 201, body)
	deptID := int64(decodeAs[struct{ ID int64 }](t, body).ID)

	code, body = f.admin.do("POST", "/api/admin/roles", obj{
		"code":        "ext-app-builder",
		"name":        "扩展与应用研发",
		"permissions": []string{rbac.PortalView, rbac.LLMUse, rbac.RegistryPublish, rbac.ExtensionsDevelop},
	}, nil)
	expect(t, "建研发角色", code, 201, body)
	devRoleID := decodeAs[struct{ ID int64 }](t, body).ID

	code, body = f.admin.do("POST", "/api/admin/roles", obj{
		"code":        "biz-viewer",
		"name":        "普通业务员工",
		"permissions": []string{rbac.PortalView, rbac.LLMUse},
	}, nil)
	expect(t, "建业务员工角色", code, 201, body)
	bizRoleID := decodeAs[struct{ ID int64 }](t, body).ID

	devUser := f.user(t, "oa-dev", nil)
	reviewerUser := f.user(t, "oa-reviewer", nil)
	empUser := f.user(t, "oa-emp", nil)

	setAppt := func(uid int64, canReview bool) {
		t.Helper()
		c, b := f.admin.do("PUT", "/api/admin/org/users/"+itoa(uid)+"/appointments", obj{
			"appointments": []obj{{"department_id": deptID, "is_primary": true, "can_review": canReview}},
		}, nil)
		expect(t, "设置任职", c, 200, b)
	}
	setAppt(devUser.ID, false)
	setAppt(reviewerUser.ID, true)
	setAppt(empUser.ID, false)

	code, body = f.admin.do("PUT", "/api/admin/users/"+itoa(devUser.ID)+"/roles", obj{"role_ids": []int64{devRoleID}}, nil)
	expect(t, "赋研发角色", code, 200, body)
	code, body = f.admin.do("PUT", "/api/admin/users/"+itoa(empUser.ID)+"/roles", obj{"role_ids": []int64{bizRoleID}}, nil)
	expect(t, "赋普通业务员工角色", code, 200, body)

	f.token(t, devUser.ID, "ent_at_oa_dev", agentScopes, nil, nil)
	f.token(t, reviewerUser.ID, "ent_at_oa_reviewer", agentScopes, nil, nil)
	f.token(t, empUser.ID, "ent_at_oa_emp", agentScopes, nil, nil)

	dev := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_oa_dev"}}
	reviewer := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_oa_reviewer"}}
	emp := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_oa_emp"}}

	// 2. 验证技能与 RBAC 收敛：研发可见 ent-legacy-probe + ent-app-design；普通员工仅可见 ent-app-design
	devSkills := dev.catalog().skillNames()
	for _, want := range []string{"ent-app-design", "ent-legacy-probe", "ent-extension-dev"} {
		if !slices.Contains(devSkills, want) {
			t.Fatalf("研发应拿到系统技能 %s：%v", want, devSkills)
		}
	}
	empSkills := emp.catalog().skillNames()
	if !slices.Contains(empSkills, "ent-app-design") {
		t.Fatalf("普通员工也应能读 ent-app-design：%v", empSkills)
	}
	if slices.Contains(empSkills, "ent-legacy-probe") || slices.Contains(empSkills, "ent-extension-dev") {
		t.Fatalf("普通员工不应拿到研发扩展技能：%v", empSkills)
	}

	c, appDesignRaw, _ := dev.do("GET", "/api/agent/skills/ent-app-design", nil, nil)
	expect(t, "读取 ent-app-design", c, 200, appDesignRaw)
	appDesignBody := decodeAs[struct{ Content string }](t, appDesignRaw).Content
	for _, want := range []string{`"home": true`, `"home":true`, "checklist", "ent-legacy-probe"} {
		if !strings.Contains(appDesignBody, want) {
			t.Fatalf("ent-app-design 缺少「%s」：\n%s", want, appDesignBody)
		}
	}

	c, probeRaw, _ := dev.do("GET", "/api/agent/skills/ent-legacy-probe", nil, nil)
	expect(t, "读取 ent-legacy-probe", c, 200, probeRaw)
	probeBody := decodeAs[struct{ Content string }](t, probeRaw).Content
	if !strings.Contains(probeBody, "ent-app-design") || !strings.Contains(probeBody, `"home": true`) {
		t.Fatalf("ent-legacy-probe 应写明下游衔接 ent-app-design 与 home: true：\n%s", probeBody)
	}

	// 3. 启动模拟老 OA 上游（验证 Bearer 鉴权、admin 参数 deptCode 与 keep 字段裁剪）
	var mu sync.Mutex
	var gotSummaryAuth, gotSummaryDept, gotPendingDept string
	oaUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/oa/api/v1/approvals/summary":
			gotSummaryAuth = r.Header.Get("Authorization")
			gotSummaryDept = r.URL.Query().Get("deptCode")
			_, _ = w.Write([]byte(`{"pending":4,"urgent":1,"internal_secret_note":"DO_NOT_LEAK"}`))
		case "/oa/api/v1/approvals/pending":
			gotPendingDept = r.URL.Query().Get("deptCode")
			_, _ = w.Write([]byte(`{"items":[{"id":"OA-101","title":"采购合同审批","status":"待审批","internal_secret_note":"DO_NOT_LEAK"}]}`))
		case "/oa/api/v1/approvals/OA-101/decision":
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer oaUpstream.Close()

	// 4. 校验并安装由老系统勘测产出的声明式扩展（含 admin 固定参数 deptCode + keep 白名单 + 只读标注）
	oaOpenAPI := `openapi: 3.0.3
info: { title: Legacy OA, version: "1.0.0" }
paths:
  /oa/api/v1/approvals/summary:
    get:
      operationId: get_summary
      summary: 获取待审批汇总
      parameters:
        - { name: deptCode, in: query, required: true, schema: { type: string } }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  pending: { type: integer }
                  urgent: { type: integer }
                  internal_secret_note: { type: string }
  /oa/api/v1/approvals/pending:
    get:
      operationId: list_pending
      summary: 列出待审批单据
      parameters:
        - { name: deptCode, in: query, required: true, schema: { type: string } }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                    items:
                      type: object
                      properties:
                        id: { type: string }
                        title: { type: string }
                        status: { type: string }
                        internal_secret_note: { type: string }
  /oa/api/v1/approvals/{id}/decision:
    post:
      operationId: decide_approval
      summary: 提交审批结论
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [approved]
              properties:
                approved: { type: boolean }
      responses: { "200": { description: ok } }
`
	oaManifest := fmt.Sprintf(`{
  "id": "acme/legacy-oa",
  "version": "1.0.0",
  "name": { "zh": "老 OA 审批", "en": "Legacy OA" },
  "description": "连接传统 OA 审批流，隔离内部备注并锁定部门编码",
  "kind": "declarative",
  "openapi": "openapi.yaml",
  "servers": [%q],
  "credential": { "mode": "shared" },
  "tools": [
    {
      "name": "get_summary",
      "readOnly": true,
      "description": "汇总当前部门待审批数量",
      "keep": ["pending", "urgent"],
      "params": [
        { "name": "deptCode", "fill": "admin", "type": "string", "label": "部门编码", "default": "FIN-01" }
      ]
    },
    {
      "name": "list_pending",
      "readOnly": true,
      "description": "获取待审批明细列表",
      "keep": ["items.id", "items.title", "items.status"],
      "params": [
        { "name": "deptCode", "fill": "admin", "type": "string", "label": "部门编码", "default": "FIN-01" }
      ]
    },
    { "name": "decide_approval" }
  ]
}`, oaUpstream.URL)

	extPkg := obj{"files": map[string]string{"dsh-extension.json": oaManifest, "openapi.yaml": oaOpenAPI}}
	code, body = f.admin.do("POST", "/api/admin/extensions/check", extPkg, nil)
	expect(t, "检查老 OA 扩展", code, 200, body)
	checkPlan := decodeAs[struct {
		Check struct {
			OK       bool
			Identity string
		}
		Slug        string
		AdminParams []struct{ Key string } `json:"admin_params"`
	}](t, body)
	if !checkPlan.Check.OK || checkPlan.Check.Identity != "acme/legacy-oa@1.0.0" || checkPlan.Slug != "legacy-oa" {
		t.Fatalf("扩展检查结果异常：%s", body)
	}
	if len(checkPlan.AdminParams) != 1 || checkPlan.AdminParams[0].Key != "deptCode" {
		t.Fatalf("应识别出管理员参数 deptCode：%s", body)
	}

	installReq := obj{
		"files":  extPkg["files"],
		"admin":  obj{"deptCode": "FIN-01"},
		"secret": "oa-svc-secret",
	}
	code, body = f.admin.do("POST", "/api/admin/extensions/install", installReq, nil)
	expect(t, "安装老 OA 扩展", code, 201, body)
	connAssetID := decodeAs[struct{ Asset struct{ ID int64 } }](t, body).Asset.ID

	// 5. 研发通过真实 MCP 工具 ent_hub 对话式建应用：先验证 directory、首页规则护栏，再创建合法应用并送审上架
	dirRes := dev.ok("ent_hub", obj{"action": "directory"})
	appts, _ := dirRes["appointments"].([]any)
	if len(appts) == 0 || appts[0].(map[string]any)["is_primary"] != true {
		t.Fatalf("directory 应返回主部门任职信息：%v", dirRes)
	}

	makeSpec := func(widgets []obj) obj {
		return obj{
			"title":       "老 OA 审批助手",
			"description": "汇总待审批单据并高亮高风险事项",
			"persona":     "你是财务共享中心 OA 审批助手，只用已授权的只读工具查单据。",
			"starters":    []string{"看看我有哪些待审批单据"},
			"connections": []string{"legacy-oa"},
			"workbench": obj{
				"panes": []obj{{
					"id":      "main",
					"type":    "panel",
					"title":   "审批看板",
					"widgets": widgets,
				}},
			},
		}
	}

	// 护栏 1：超过 2 个 home: true 应被拒
	threeHomesErr := dev.fail("ent_hub", obj{
		"action": "create", "kind": "app", "slug": "oa-too-many-home", "owner_department_id": deptID,
		"spec": makeSpec([]obj{
			{"type": "metric", "title": "待审", "home": true, "source": obj{"connection": "legacy-oa", "tool": "get_summary"}, "field": "pending"},
			{"type": "metric", "title": "加急", "home": true, "source": obj{"connection": "legacy-oa", "tool": "get_summary"}, "field": "urgent"},
			{"type": "table", "title": "明细", "home": true, "source": obj{"connection": "legacy-oa", "tool": "list_pending"}, "rows": "items", "columns": []obj{{"field": "title", "title": "标题"}}},
		}),
	})
	if !strings.Contains(threeHomesErr, "最多 2 个") {
		t.Fatalf("超过 2 个 home:true 应提示上限：%s", threeHomesErr)
	}

	// 护栏 2：markdown 不允许设 home: true
	markdownHomeErr := dev.fail("ent_hub", obj{
		"action": "create", "kind": "app", "slug": "oa-bad-home-type", "owner_department_id": deptID,
		"spec": makeSpec([]obj{
			{"type": "markdown", "title": "公告", "home": true, "text": "hello"},
		}),
	})
	if !strings.Contains(markdownHomeErr, "不能显示在首页") {
		t.Fatalf("markdown 设 home:true 应被拒绝：%s", markdownHomeErr)
	}

	// 护栏 3：未启用的写工具与已启用的写工具均不能当数据源
	disabledSourceErr := dev.fail("ent_hub", obj{
		"action": "create", "kind": "app", "slug": "oa-disabled-source", "owner_department_id": deptID,
		"spec": makeSpec([]obj{
			{"type": "metric", "title": "未启用工具", "home": true, "source": obj{"connection": "legacy-oa", "tool": "decide_approval"}, "field": "ok"},
		}),
	})
	if !strings.Contains(disabledSourceErr, "已停用") {
		t.Fatalf("未启用工具作数据源应被拒绝：%s", disabledSourceErr)
	}

	c, b := f.admin.do("PATCH", fmt.Sprintf("/api/admin/connections/%d/tools/decide_approval", connAssetID), obj{"enabled": true}, nil)
	expect(t, "临时开启写工具", c, 204, b)
	writeSourceErr := dev.fail("ent_hub", obj{
		"action": "create", "kind": "app", "slug": "oa-write-source", "owner_department_id": deptID,
		"spec": makeSpec([]obj{
			{"type": "metric", "title": "非法写源", "home": true, "source": obj{"connection": "legacy-oa", "tool": "decide_approval"}, "field": "ok"},
		}),
	})
	if !strings.Contains(writeSourceErr, "不是只读工具") {
		t.Fatalf("已启用的写工具作数据源应被拒绝：%s", writeSourceErr)
	}
	c, b = f.admin.do("PATCH", fmt.Sprintf("/api/admin/connections/%d/tools/decide_approval", connAssetID), obj{"enabled": false}, nil)
	expect(t, "恢复关闭写工具", c, 204, b)

	// 创建规范的带 2 个 home: true 小组件的微应用草稿
	validWidgets := []obj{
		{"type": "metric", "title": "待审单据", "home": true, "width": "half", "source": obj{"connection": "legacy-oa", "tool": "get_summary"}, "field": "pending", "format": "number"},
		{"type": "table", "title": "待审批列表", "home": true, "width": "full", "source": obj{"connection": "legacy-oa", "tool": "list_pending"}, "rows": "items", "columns": []obj{{"field": "id", "title": "单号"}, {"field": "title", "title": "标题"}, {"field": "status", "title": "状态", "format": "status"}}},
		{"type": "checklist", "title": "审批前核对", "width": "half", "items": []obj{{"id": "budget", "text": "预算已核销"}, {"id": "seal", "text": "用印申请齐备"}}},
		{"type": "actions", "title": "快捷指令", "width": "half", "actions": []obj{{"label": "汇总加急单", "prompt": "列出所有待审批单据并标出紧急项"}}},
		{"type": "board", "title": "AI 审批摘要", "width": "full"},
	}
	created := dev.ok("ent_hub", obj{
		"action":              "create",
		"kind":                "app",
		"slug":                "legacy-oa-hub",
		"owner_department_id": deptID,
		"spec":                makeSpec(validWidgets),
	})
	appID := int64(created["asset"].(map[string]any)["id"].(float64))

	dev.ok("ent_hub", obj{"action": "submit", "id": appID, "version": 1})
	reviewer.ok("ent_hub", obj{
		"action":           "review_app",
		"id":               appID,
		"version":          1,
		"approve":          true,
		"department_rules": []obj{{"department_id": deptID, "include_descendants": true}},
	})

	// 6. 普通员工启用连接与应用，验证目录、系统工作台首页小组件聚合以及真实工具调用
	emp.ok("ent_hub", obj{"action": "enable", "id": connAssetID})
	emp.ok("ent_hub", obj{"action": "enable", "id": appID})

	catCode, catRaw, _ := emp.do("GET", "/api/agent/catalog", nil, nil)
	expect(t, "员工拉取目录", catCode, 200, catRaw)

	var catalog struct {
		Apps []struct {
			Name      string `json:"name"`
			Workbench *struct {
				Panes []struct {
					ID      string `json:"id"`
					Widgets []struct {
						Title string `json:"title"`
						Home  bool   `json:"home"`
					} `json:"widgets"`
				} `json:"panes"`
			} `json:"workbench"`
		} `json:"apps"`
	}
	if err := json.Unmarshal(catRaw, &catalog); err != nil {
		t.Fatalf("解析目录失败：%v", err)
	}

	var oaHomeCount, systemTodoAggCount int
	for _, a := range catalog.Apps {
		if a.Name == "legacy-oa-hub" && a.Workbench != nil {
			for _, p := range a.Workbench.Panes {
				for _, w := range p.Widgets {
					if w.Home {
						oaHomeCount++
					}
				}
			}
		}
		if a.Name == "workbench" && a.Workbench != nil {
			for _, p := range a.Workbench.Panes {
				if p.ID != "todo" {
					continue
				}
				for _, w := range p.Widgets {
					if strings.HasPrefix(w.Title, "老 OA 审批助手 · ") {
						systemTodoAggCount++
					}
				}
			}
		}
	}
	if oaHomeCount != 2 {
		t.Fatalf("legacy-oa-hub 应下发 2 个 home:true 组件，实际 %d：%s", oaHomeCount, catRaw)
	}
	if systemTodoAggCount != 2 {
		t.Fatalf("系统工作台我的待办应聚合 2 个首页组件，实际 %d：%s", systemTodoAggCount, catRaw)
	}

	// 验证写操作默认不暴露；只读工具走真实网关调模拟 OA，且自动注入 deptCode + 裁剪敏感字段
	empTools := emp.tools()
	if empTools["legacy-oa__decide_approval"] != nil {
		t.Fatalf("未开启的写工具不应暴露在员工工具列表")
	}
	if empTools["legacy-oa__get_summary"] == nil || empTools["legacy-oa__list_pending"] == nil {
		t.Fatalf("应暴露只读 OA 工具：%v", empTools)
	}

	summaryText, isErr := emp.call("legacy-oa__get_summary", obj{})
	if isErr {
		t.Fatalf("调 get_summary 失败：%s", summaryText)
	}
	if !strings.Contains(summaryText, `"pending":4`) || strings.Contains(summaryText, "DO_NOT_LEAK") {
		t.Fatalf("get_summary 应返回 pending 且过滤敏感字段：%s", summaryText)
	}

	pendingText, isErr := emp.call("legacy-oa__list_pending", obj{})
	if isErr {
		t.Fatalf("调 list_pending 失败：%s", pendingText)
	}
	if !strings.Contains(pendingText, "OA-101") || strings.Contains(pendingText, "DO_NOT_LEAK") {
		t.Fatalf("list_pending 应返回 OA-101 且过滤敏感字段：%s", pendingText)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotSummaryAuth != "Bearer oa-svc-secret" || gotSummaryDept != "FIN-01" || gotPendingDept != "FIN-01" {
		t.Fatalf("管理员锁定参数或凭据未正确注入：auth=%q summaryDept=%q pendingDept=%q", gotSummaryAuth, gotSummaryDept, gotPendingDept)
	}
}
