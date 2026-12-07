package api

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// 员工侧 Agent 工具。键是路由表里的路由（"方法 路径"），一条路由最多对应一个 action。
// 要给某个工具加 action，在这里加一项，再确认 agentToolDocs 里有这个工具。

func dec(b []byte) map[string]any {
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func pick(m map[string]any, keys ...string) map[string]any {
	out := make(map[string]any, len(keys))
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			out[k] = v
		}
	}
	return out
}

func items(m map[string]any, key string) []map[string]any {
	arr, _ := m[key].([]any)
	out := make([]map[string]any, 0, len(arr))
	for _, v := range arr {
		if o, ok := v.(map[string]any); ok {
			out = append(out, o)
		}
	}
	return out
}

func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func argStr(args map[string]any, k string) string {
	s, _ := args[k].(string)
	return strings.ToLower(strings.TrimSpace(s))
}

func argLimit(args map[string]any, def, max int) int {
	if f, ok := args["limit"].(float64); ok && f > 0 {
		return min(int(f), max)
	}
	return def
}

func contains(haystack string, needle string) bool {
	return strings.Contains(strings.ToLower(haystack), needle)
}

var pLimit = agentParam{Name: "limit", Type: "integer", Desc: "最多返回几条", In: "local"}

// 技能、提示词、微应用的内容。服务端会按类型再校验一遍。
var specSchema = map[string]any{
	"type": "object",
	"description": "内容。skill/prompt：title、description、body（Markdown 正文）必填，skill 可加 when_to_use；" +
		"app：title、description、persona 必填，可加 icon（一个 emoji）、starters、skills、plugins、connections、" +
		"tables（自带数据表）和 workbench（右侧工作台）。表：{name, title, visibility: own 各自填写 | shared 共同维护 | author 作者发布, " +
		"fields: [{name, title, kind: text|number|money|date|select|bool|user, options, required}]}。" +
		"工作台的数据源可以写 {\"table\": 表名}（统计写 {\"table\": 表名, \"args\": {\"group_by\": 字段}}，返回 items 里的 count），" +
		"表单的 submit 写 {\"label\": …, \"table\": 表名} 直接插入一行（不写 fields 就按表生成）；" +
		"表格的行按钮写 {\"label\": …, \"table\": 表名, \"set\": {字段: 值}} 改这一行，或 {\"label\": …, \"table\": 表名, \"delete\": true} 删除这一行。" +
		"每个组件写 width（full / wide / half / third / quarter）按仪表盘排；核心的 1～2 个只读数据源组件（metric / table / chart / checklist）可加 \"home\": true 默认钉到员工首页工作台；状态列用 format: status。注意字段差异：table.columns 与 tables[].fields 显示名用 title，form.fields 显示名用 label、类型用 kind；tables[].fields 类型用 kind。创建/更新前先调 validate 预检数据源。版式与规范见技能 ent-app-design，做应用前先读。",
	"properties": map[string]any{
		"title":           map[string]any{"type": "string"},
		"description":     map[string]any{"type": "string", "description": "一两句话，Agent 靠它判断什么时候用"},
		"when_to_use":     map[string]any{"type": "string"},
		"body":            map[string]any{"type": "string"},
		"model_invocable": map[string]any{"type": "boolean"},
		"persona":         map[string]any{"type": "string"},
		"starters":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		"skills":          map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		"plugins":         map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		"icon":            map[string]any{"type": "string"},
		"launch":          map[string]any{"type": "string", "enum": []string{"new", "resume", "dedicated"}, "description": "dedicated 打开专属会话，固定该发布版本的角色与工作方式"},
		"connections":     map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		"tables":          map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
		"workbench":       map[string]any{"type": "object", "description": "{panes: [{id, type: panel, title, widgets: [...]}]}，组件类型 metric / table / chart / checklist / form / actions / markdown / heading / board，每个组件可写 width（full / wide / half / third / quarter），最多 2 个带只读数据源的 metric / table / chart / checklist 可加 \"home\": true 默认展示在员工首页工作台"},
		"web":             map[string]any{"type": "boolean", "description": "开放网页版：能用的人可以在浏览器（含手机）里打开 /a/<标识> 使用工作台，没有 AI"},
	},
}

func shapeHubSpec(sp map[string]any) map[string]any {
	s := pick(sp, "when_to_use", "starters", "skills", "connections", "plugins", "instructions", "type", "icon", "launch", "web", "highlights", "tables", "workbench")
	if b, ok := sp["body"].(string); ok {
		s["body"] = clip(b, 6000)
	}
	if b, ok := sp["persona"].(string); ok {
		s["persona"] = clip(b, 3000)
	}
	return s
}

var agentSpecs = map[string]*agentSpec{
	// ---- ent_me ----
	"GET /api/auth/me": {
		Tool: "ent_me", Action: "whoami", Summary: "我是谁：账号、部门、角色", Effect: effRead,
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			m := dec(body)
			out := pick(m, "username", "display_name", "department", "account_type", "is_super", "email")
			roles := []any{}
			for _, r := range items(m, "roles") {
				roles = append(roles, r["name"])
			}
			out["roles"] = roles
			return out
		},
	},
	"GET /api/me/usage": {
		Tool: "ent_me", Action: "usage", Summary: "每月额度、本月用量，以及近 30 天按天、按模型、按令牌的明细", Effect: effRead,
	},
	"GET /api/me/overview": {
		Tool: "ent_me", Action: "overview", Summary: "我装了哪些应用、哪些有更新、同部门在用什么、我发布的东西的采用情况", Effect: effRead,
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			m := dec(body)
			out := pick(m, "updates", "picks_scope", "reach")
			inst := []map[string]any{}
			for _, it := range items(m, "installed") {
				inst = append(inst, pick(it, "name", "title", "version", "latest", "has_update"))
			}
			picks := []map[string]any{}
			for _, it := range items(m, "picks") {
				p := pick(it, "name", "title", "kind", "users")
				p["description"] = clip(fmt.Sprint(it["description"]), 80)
				picks = append(picks, p)
			}
			mine := []map[string]any{}
			for _, it := range items(m, "contributions") {
				mine = append(mine, pick(it, "name", "title", "version", "status", "pending", "users"))
			}
			out["installed"], out["picks"], out["contributions"] = inst, picks, mine
			return out
		},
	},

	// ---- ent_tokens ----
	"GET /api/me/tokens": {
		Tool: "ent_tokens", Action: "list", Summary: "列出我的令牌（不含明文）", Effect: effRead,
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			out := []map[string]any{}
			for _, t := range items(dec(body), "tokens") {
				out = append(out, pick(t, "id", "name", "prefix", "source", "client_name", "scopes", "month_used", "monthly_token_limit", "expires_at", "last_used_at", "revoked_at"))
			}
			return map[string]any{"tokens": out}
		},
	},
	"DELETE /api/me/tokens/{id}": {
		Tool: "ent_tokens", Action: "revoke", Summary: "吊销我的一个令牌，用它的设备下次请求要重新登录", En: "Revoke a token", Effect: effDanger,
		Params: []agentParam{{Name: "id", Type: "string", Required: true, In: "path", Desc: "令牌 id，来自 list，形如 at:12"}},
		Preview: func(ctx context.Context, s *Server, p *Principal, args map[string]any) (string, error) {
			views, err := s.tokenViews(ctx, p.User.ID)
			if err != nil {
				return "", err
			}
			id, _ := args["id"].(string)
			for _, v := range views {
				if v.ID != id {
					continue
				}
				msg := fmt.Sprintf("将吊销令牌「%s」（%s…）。使用它的设备下次请求会要求重新登录。", v.Name, v.Prefix)
				if p.TokenID > 0 && id == fmt.Sprintf("at:%d", p.TokenID) {
					msg += "这正是当前这个 Agent 终端在用的令牌，吊销后需要在 PC 客户端工作台重新登录。"
				}
				return msg, nil
			}
			return "", fmt.Errorf("没有找到令牌 %s，先用 list 查看", id)
		},
	},

	// ---- ent_hub ----
	"GET /api/hub": {
		Tool: "ent_hub", Action: "search", Summary: "在能力中心找技能、提示词、微应用、企业连接", Effect: effRead,
		Params: []agentParam{
			{Name: "q", Type: "string", In: "local", Desc: "关键词，匹配标题、说明、分类"},
			{Name: "kind", Type: "string", In: "local", Enum: []string{"skill", "prompt", "app", "connection"}},
			{Name: "only", Type: "string", In: "local", Enum: []string{"enabled", "available", "mine"}, Desc: "enabled 已在我的 Agent 终端生效；available 我能启用；mine 我负责的"},
			pLimit,
		},
		Shape: func(p *Principal, args map[string]any, body []byte) any {
			q, kind, only := argStr(args, "q"), argStr(args, "kind"), argStr(args, "only")
			limit := argLimit(args, 15, 40)
			out := []map[string]any{}
			total := 0
			for _, a := range items(dec(body), "assets") {
				if kind != "" && a["kind"] != kind {
					continue
				}
				enabled, _ := a["enabled"].(bool)
				avail, _ := a["available"].(bool)
				owned := a["owner"] == p.User.Username
				if maintainers, ok := a["maintainers"].([]any); ok {
					for _, id := range maintainers {
						owned = owned || id == float64(p.User.ID)
					}
				}
				switch only {
				case "enabled":
					if !enabled {
						continue
					}
				case "available":
					if !avail {
						continue
					}
				case "mine":
					if !owned {
						continue
					}
				}
				if q != "" && !contains(fmt.Sprint(a["title"], " ", a["description"], " ", a["category"], " ", a["slug"]), q) {
					continue
				}
				total++
				if len(out) < limit {
					o := pick(a, "id", "slug", "kind", "title", "category", "status", "delivery", "available", "enabled", "uses", "users", "owner_name", "department", "owner_department_id", "owner_dept", "live_version", "pending")
					o["description"] = clip(fmt.Sprint(a["description"]), 120)
					out = append(out, o)
				}
			}
			return map[string]any{"total": total, "assets": out}
		},
	},
	"GET /api/hub/{id}": {
		Tool: "ent_hub", Action: "detail", Summary: "看一项能力的详情与正文（含线上版 spec 及未发布草稿/待审版 latest_spec）", Effect: effRead,
		Params: []agentParam{{Name: "id", Type: "integer", Required: true, In: "path", Desc: "能力 id，来自 search"}},
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			m := dec(body)
			a, _ := m["asset"].(map[string]any)
			out := pick(a, "id", "slug", "kind", "title", "description", "category", "status", "delivery", "available", "enabled", "owner_name", "department", "owner_department_id", "owner_dept", "scope", "can_manage", "live_version")
			if sp, ok := a["spec"].(map[string]any); ok {
				out["spec"] = shapeHubSpec(sp)
			}
			tools := []map[string]any{}
			for _, t := range items(m, "tools") {
				tools = append(tools, pick(t, "name", "description", "read_only", "enabled"))
			}
			if len(tools) > 0 {
				out["tools"] = tools
			}
			vsRaw := items(m, "versions")
			vs := []map[string]any{}
			for _, v := range vsRaw {
				vs = append(vs, pick(v, "version", "status", "created_at", "review_note"))
			}
			if len(vs) > 0 {
				out["versions"] = vs
				out["latest_version"] = vsRaw[0]["version"]
				out["latest_status"] = vsRaw[0]["status"]
				if vsRaw[0]["version"] != a["live_version"] {
					if lsp, ok := vsRaw[0]["spec"].(map[string]any); ok {
						out["latest_spec"] = shapeHubSpec(lsp)
					}
				}
			}
			// 企业连接的最近调用（只有能管理这个连接的人才会拿到）
			calls := []map[string]any{}
			for i, c := range items(m, "calls") {
				if i == 20 {
					break
				}
				calls = append(calls, pick(c, "tool", "username", "ok", "error", "latency_ms", "created_at"))
			}
			if len(calls) > 0 {
				out["calls"] = calls
			}
			return out
		},
	},
	"POST /api/hub/{id}/subscription": {
		Tool: "ent_hub", Action: "enable", Summary: "在我的 Agent 终端里启用一项能力", En: "Enable a capability", Effect: effWrite,
		Params: []agentParam{{Name: "id", Type: "integer", Required: true, In: "path"}},
	},
	"DELETE /api/hub/{id}/subscription": {
		Tool: "ent_hub", Action: "disable", Summary: "在我的 Agent 终端里停用一项能力", En: "Disable a capability", Effect: effWrite,
		Params: []agentParam{{Name: "id", Type: "integer", Required: true, In: "path"}},
	},
	"POST /api/hub/validate": {
		Tool: "ent_hub", Action: "validate", Summary: "提交前校验技能、提示词或微应用定义（只读无副作用；微应用会试调只读连接核对 rows 和列名，指出错写的字段名）", Effect: effRead,
		Params: []agentParam{
			{Name: "kind", Type: "string", Required: true, Enum: []string{"skill", "prompt", "app"}},
			{Name: "spec", Required: true, Schema: specSchema},
			{Name: "asset_id", Type: "integer", Desc: "可选，升级已有应用时传入 id 以校验数据表变更兼容性"},
			{Name: "probe_sources", Type: "boolean", Desc: "可选，默认 true；微应用会对工作台绑定的只读连接工具试调取样并校验字段名"},
		},
	},
	"POST /api/hub": {
		Tool: "ent_hub", Action: "create", Summary: "创建技能、提示词或微应用。微应用先存为部门草稿，用 submit 提交审核", En: "Create a capability", Effect: effWrite,
		Params: []agentParam{
			{Name: "kind", Type: "string", Required: true, Enum: []string{"skill", "prompt", "app"}},
			{Name: "slug", Type: "string", Required: true, Desc: "标识，小写字母数字和连字符，如 expense-policy，也是 /命令名"},
			{Name: "category", Type: "string"},
			{Name: "owner_department_id", Type: "integer", Desc: "微应用所属的任职部门，省略时使用主部门。用 directory 查看可选部门"},
			{Name: "spec", Required: true, Schema: specSchema},
			{Name: "for_me", Type: "boolean", In: "local", Desc: "技能和提示词可选，仅供本人使用"},
		},
		Body: func(_ context.Context, _ *Server, p *Principal, args map[string]any) (map[string]any, error) {
			out := map[string]any{}
			for _, k := range []string{"kind", "slug", "category", "spec", "owner_department_id"} {
				if v, ok := args[k]; ok {
					out[k] = v
				}
			}
			if mine, _ := args["for_me"].(bool); mine {
				out["scope"] = map[string]any{"all": false, "departments": []string{}, "roles": []int64{}, "users": []int64{p.User.ID}}
			}
			return out, nil
		},
	},
	"POST /api/hub/{id}/versions": {
		Tool: "ent_hub", Action: "new_version", Summary: "给我负责的能力提交新版本（默认开启 reuse_draft，未提审草稿会原位覆盖不产生废版本）", En: "Submit a new version", Effect: effWrite,
		Params: []agentParam{
			{Name: "id", Type: "integer", Required: true, In: "path"},
			{Name: "spec", Required: true, Schema: specSchema},
			{Name: "reuse_draft", Type: "boolean", Desc: "默认 true：若最新版本仍是本人未提审草稿则原位覆盖更新"},
		},
		Body: func(_ context.Context, _ *Server, _ *Principal, args map[string]any) (map[string]any, error) {
			reuse := true
			if v, ok := args["reuse_draft"].(bool); ok {
				reuse = v
			}
			return map[string]any{"spec": args["spec"], "reuse_draft": reuse}, nil
		},
	},
	"DELETE /api/hub/{id}/versions/{version}": {
		Tool: "ent_hub", Action: "discard_draft", Summary: "删除尚未提审的多余草稿版本（仅限非唯一草稿）", En: "Discard an unpublished draft version", Effect: effWrite,
		Params: []agentParam{
			{Name: "id", Type: "integer", Required: true, In: "path"},
			{Name: "version", Type: "integer", Required: true, In: "path"},
		},
	},
	"GET /api/org/directory": {
		Tool: "ent_hub", Action: "directory", Summary: "查看部门层级、我的主岗和兼任、可选共享角色及权限", Effect: effRead,
	},
	"POST /api/hub/import/check": {
		Tool: "ent_hub", Action: "import_check", Summary: "导入应用文件前预检（不落库）：检查同名冲突、是否可升级、依赖技能/连接/扩展及工作台裁剪情况", Effect: effRead,
		Params: []agentParam{
			{Name: "file", Type: "object", Required: true, Desc: "导出的 .ent-app.json 文件内容"},
			{Name: "slug", Type: "string", Desc: "可选，指定目标应用标识"},
			{Name: "owner_department_id", Type: "integer", Desc: "可选，目标归属部门"},
		},
	},
	"POST /api/hub/import": {
		Tool: "ent_hub", Action: "import_app", Summary: "导入导出的应用文件：新建部门应用草稿（或 mode=upgrade 升级已有应用为新版本，submit=true 直接提交审核）", En: "Import a department app", Effect: effWrite,
		Params: []agentParam{
			{Name: "file", Type: "object", Required: true, Desc: "导出的 .ent-app.json 文件内容"},
			{Name: "slug", Type: "string", Desc: "可选，目标应用标识"},
			{Name: "owner_department_id", Type: "integer", Desc: "归属部门 ID（管理员可选企业任意有效部门，新建时未填则默认主岗）"},
			{Name: "mode", Type: "string", Enum: []string{"create", "upgrade"}, Desc: "create 新建（默认）/ upgrade 升级同名已有应用为新版本"},
			{Name: "submit", Type: "boolean", Desc: "true 时导入后直接提交归属部门审核"},
		},
	},
	"POST /api/hub/{id}/submit": {
		Tool: "ent_hub", Action: "submit", Summary: "将指定应用版本交给归属部门审核", En: "Submit an app for department review", Effect: effWrite,
		Params: []agentParam{{Name: "id", Type: "integer", Required: true, In: "path"}, {Name: "version", Type: "integer", Required: true}},
	},
	"GET /api/org/app-reviews": {
		Tool: "ent_hub", Action: "department_reviews", Summary: "查看本人有审核权的部门及其待审应用版本", Effect: effRead,
		Show: func(p *Principal) bool { return departmentReviewer(p.Access) },
	},
	"POST /api/org/app-reviews/{id}": {
		Tool: "ent_hub", Action: "review_app", Summary: "批准并选择应用共享范围，或驳回一个待审版本", En: "Review a department app version", Effect: effWrite,
		Show: func(p *Principal) bool { return departmentReviewer(p.Access) },
		Params: []agentParam{
			{Name: "id", Type: "integer", Required: true, In: "path"}, {Name: "version", Type: "integer", Required: true},
			{Name: "approve", Type: "boolean", Required: true}, {Name: "note", Type: "string"},
			{Name: "department_rules", Type: "array", Items: "object", Desc: "每条选 department_id 或 project_id，可限定 role_ids 或 permissions；仅部门支持 include_descendants。多条取并集"},
		},
	},

	// ---- ent_plugins ----
	"GET /api/catalog": {
		Tool: "ent_plugins", Action: "catalog", Summary: "浏览应用市场里已上架的应用", Effect: effRead,
		Params: []agentParam{
			{Name: "q", Type: "string", In: "local", Desc: "关键词"},
			{Name: "category", Type: "string", In: "local"},
			pLimit,
		},
		Shape: func(p *Principal, args map[string]any, body []byte) any {
			q, cat := argStr(args, "q"), argStr(args, "category")
			limit := argLimit(args, 15, 40)
			out := []map[string]any{}
			total := 0
			for _, it := range items(dec(body), "plugins") {
				if cat != "" && strings.ToLower(fmt.Sprint(it["category"])) != cat {
					continue
				}
				if q != "" && !contains(fmt.Sprint(it["name"], " ", it["title"], " ", it["description"], " ", it["category"]), q) {
					continue
				}
				total++
				if len(out) < limit {
					o := pick(it, "name", "title", "kind", "category", "version", "installs", "origin", "status")
					o["description"] = clip(fmt.Sprint(it["description"]), 100)
					out = append(out, o)
				}
			}
			return map[string]any{"total": total, "plugins": out}
		},
	},
	"GET /api/catalog/{name...}": {
		Tool: "ent_plugins", Action: "detail", Summary: "看一个应用的详情", Effect: effRead,
		Params: []agentParam{{Name: "name", Type: "string", Required: true, In: "path", Desc: "包名，如 @acme/foo"}},
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			m := dec(body)
			out := pick(m, "name", "title", "description", "kind", "category", "version", "installs", "origin", "status", "score", "stars", "has_install_script", "dist_tags", "dependencies", "engines")
			out["readme"] = clip(fmt.Sprint(m["readme"]), 1500)
			vs := []map[string]any{}
			for _, v := range items(m, "versions") {
				vs = append(vs, pick(v, "version", "status", "created_at"))
			}
			out["versions"] = vs
			return out
		},
	},
	"GET /api/me/packages": {
		Tool: "ent_plugins", Action: "my_packages", Summary: "我发布的应用及每个版本的审核进度", Effect: effRead,
		Shape: func(_ *Principal, _ map[string]any, body []byte) any {
			out := []map[string]any{}
			for _, p := range items(dec(body), "packages") {
				o := pick(p, "name", "title", "version", "status", "pending")
				vs := []map[string]any{}
				for _, v := range items(p, "versions") {
					vs = append(vs, pick(v, "version", "status", "created_at"))
				}
				o["versions"] = vs
				out = append(out, o)
			}
			return map[string]any{"packages": out}
		},
	},
	"POST /api/agent/packages": {
		Tool: "ent_plugins", Action: "upload", Summary: "把本机 npm pack 出来的 .tgz 上传为应用（由接入应用在本机读取文件）", En: "Upload a plugin package", Effect: effWrite, Local: true,
		Params: []agentParam{{Name: "path", Type: "string", Required: true, In: "local", Desc: ".tgz 文件的本机路径"}},
	},
	"POST /api/me/import-requests": {
		Tool: "ent_plugins", Action: "import_request", Summary: "申请把社区里的 npm 应用引入企业源（进入待审核）", En: "Request importing a community plugin", Effect: effWrite,
		Params: []agentParam{
			{Name: "name", Type: "string", Required: true, Desc: "npm 包名"},
			{Name: "version", Type: "string"},
			{Name: "reason", Type: "string", Required: true, Desc: "用途，管理员据此审核"},
		},
	},

	// ---- ent_connections ----
	"GET /api/me/connections": {
		Tool: "ent_connections", Action: "mine", Summary: "我能用哪些内部系统及工具；哪些要我先在网页上填自己的凭据（credential.filled 为 false）；还没权限但可以申请的系统", Effect: effRead,
	},
	"POST /api/me/connection-requests": {
		Tool: "ent_connections", Action: "request_access", Summary: "申请使用某个内部系统（记入审计，管理员处理）", En: "Request access to a connection", Effect: effWrite,
		Params: []agentParam{
			{Name: "slug", Type: "string", Required: true, Desc: "连接标识，来自 mine 的 requestable"},
			{Name: "reason", Type: "string", Required: true, Desc: "用途"},
		},
	},
	"GET /api/me/access-requests": {
		Tool: "ent_connections", Action: "requests", Summary: "我提交的权限申请（连接、技能、微应用）和状态，以及待我审批的", Effect: effRead,
	},
	"POST /api/me/access-requests": {
		Tool: "ent_connections", Action: "request_for_app", Summary: "申请使用受限的连接、技能或部门微应用（审批人是对应部门审核人或管理员）", En: "Request access to a connection, skill, or app", Effect: effWrite,
		Params: []agentParam{
			{Name: "kind", Type: "string", Required: true, Enum: []string{"connection", "skill", "app"}},
			{Name: "slug", Type: "string", Required: true, Desc: "连接、技能或应用的标识"},
			{Name: "app", Type: "string", Desc: "为了哪个应用（应用标识）；写了可以不填用途"},
			{Name: "reason", Type: "string", Desc: "用途"},
		},
	},

	// ---- ent_records ----
	"GET /api/me/calls/model": {
		Tool: "ent_records", Action: "model_calls", Summary: "我最近的模型调用", Effect: effRead,
		Params: []agentParam{{Name: "limit", Type: "integer", Desc: "最多几条，默认 20"}},
	},
	"GET /api/me/calls/connection": {
		Tool: "ent_records", Action: "connection_calls", Summary: "我最近的企业连接调用", Effect: effRead,
		Params: []agentParam{{Name: "limit", Type: "integer"}},
	},

	// ---- ent_doctor ----
	"GET /api/me/doctor": {
		Tool: "ent_doctor", Action: "check", Summary: "检查账号、额度、可用模型、能力目录，逐项给出 ok / warn / fail 与修复建议", Effect: effRead,
	},
}
