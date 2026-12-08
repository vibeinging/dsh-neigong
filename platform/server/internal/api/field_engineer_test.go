package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestFieldEngineerCapabilityGateAndMultiProtocolConnect(t *testing.T) {
	f := newPrincipalFixture(t)

	// 1. 普通员工：whoami 不开实施团队标记，目录中也不暴露 ent-field-engineer
	emp := f.user(t, "fe-member", nil)
	f.token(t, emp.ID, "ent_at_fe_emp", agentScopes, nil, nil)
	empCli := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_fe_emp"}}

	code, whoRaw, _ := empCli.do("GET", "/api/agent/whoami", nil, nil)
	expect(t, "普通员工 whoami", code, 200, whoRaw)
	var empWho struct {
		CanConnect           bool `json:"can_connect"`
		CanDevelopExtensions bool `json:"can_develop_extensions"`
		CanPublishApps       bool `json:"can_publish_apps"`
	}
	if err := json.Unmarshal(whoRaw, &empWho); err != nil {
		t.Fatalf("decode emp whoami: %v", err)
	}
	if empWho.CanConnect || empWho.CanDevelopExtensions {
		t.Fatalf("普通员工不应开放实施团队标记: %+v", empWho)
	}
	if slices.Contains(empCli.catalog().skillNames(), "ent-field-engineer") {
		t.Fatalf("普通员工目录不应包含 ent-field-engineer: %v", empCli.catalog().skillNames())
	}
	if sCode, _, _ := empCli.do("GET", "/api/agent/skills/ent-field-engineer", nil, nil); sCode != 404 {
		t.Fatalf("普通员工读取 ent-field-engineer 应为 404，实际 %d", sCode)
	}

	// 2. 实施研发工程师：赋予 ConnectionsManage + ExtensionsDevelop + RegistryPublish
	code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "field-eng",
		"name": "现场实施工程师",
		"permissions": []string{
			rbac.PortalView,
			rbac.LLMUse,
			rbac.RegistryUse,
			rbac.RegistryPublish,
			rbac.ConnectionsManage,
			rbac.ExtensionsDevelop,
		},
	}, nil)
	expect(t, "新建实施工程师角色", code, 201, body)
	role := decodeAs[struct{ ID int64 }](t, body)

	eng := f.user(t, "fe-engineer", nil)
	code, body = f.admin.do("PUT", fmt.Sprintf("/api/admin/users/%d/roles", eng.ID), map[string]any{
		"role_ids": []int64{role.ID},
	}, nil)
	expect(t, "授予实施工程师角色", code, 200, body)
	f.token(t, eng.ID, "ent_at_fe_eng", agentScopes, nil, nil)
	engCli := agent{entClient{t: t, base: f.ts.URL, token: "ent_at_fe_eng"}}

	code, whoRaw, _ = engCli.do("GET", "/api/agent/whoami", nil, nil)
	expect(t, "工程师 whoami", code, 200, whoRaw)
	var engWho struct {
		CanConnect           bool `json:"can_connect"`
		CanDevelopExtensions bool `json:"can_develop_extensions"`
		CanPublishApps       bool `json:"can_publish_apps"`
	}
	if err := json.Unmarshal(whoRaw, &engWho); err != nil {
		t.Fatalf("decode eng whoami: %v", err)
	}
	if !engWho.CanConnect || !engWho.CanDevelopExtensions || !engWho.CanPublishApps {
		t.Fatalf("实施工程师 whoami 应开启连接/扩展/发布能力: %+v", engWho)
	}
	if !slices.Contains(engCli.catalog().skillNames(), "ent-field-engineer") {
		t.Fatalf("实施工程师应可见 ent-field-engineer 技能: %v", engCli.catalog().skillNames())
	}
	if sCode, sBody, _ := engCli.do("GET", "/api/agent/skills/ent-field-engineer", nil, nil); sCode != 200 || !strings.Contains(string(sBody), "ent_connect") || !strings.Contains(string(sBody), "subagent") || !strings.Contains(string(sBody), "team_task_create") {
		t.Fatalf("读取 ent-field-engineer 失败或缺少协作指引: %d %s", sCode, sBody)
	}

	// 3. 若配置了本地测试 Postgres，端到端验证 ent_connect replay + create + ent_hub validate SQL 微应用
	dsn := strings.TrimSpace(os.Getenv("DSH_NEIGONG_TEST_DSN"))
	if dsn == "" {
		return
	}
	c, err := pgx.Connect(context.Background(), dsn)
	if err != nil {
		t.Fatalf("pgx connect: %v", err)
	}
	_, err = c.Exec(context.Background(), `
		DROP TABLE IF EXISTS field_orders_demo;
		CREATE TABLE field_orders_demo (
			id SERIAL PRIMARY KEY,
			order_no TEXT NOT NULL,
			amount_yuan INT NOT NULL
		);
		INSERT INTO field_orders_demo (order_no, amount_yuan) VALUES ('FO-01', 1200);
	`)
	_ = c.Close(context.Background())
	if err != nil {
		t.Fatalf("seed field_orders_demo: %v", err)
	}
	t.Cleanup(func() {
		if cc, err := pgx.Connect(context.Background(), dsn); err == nil {
			_, _ = cc.Exec(context.Background(), `DROP TABLE IF EXISTS field_orders_demo`)
			_ = cc.Close(context.Background())
		}
	})

	sqlSpec := map[string]any{
		"title": "现场实施采购只读库",
		"type":  "sql",
		"sql": map[string]any{
			"dialect":        "postgres",
			"schema":         "public",
			"allowed_tables": []string{"field_orders_demo"},
			"max_rows":       20,
		},
	}

	// 3a. 写入类 SQL 在 replay 阶段被护栏拦截
	badReplay := engCli.ok("ent_connect", map[string]any{
		"action": "replay",
		"spec":   sqlSpec,
		"secret": dsn,
		"sample": map[string]any{"body": "DELETE FROM field_orders_demo"},
	})
	if okFlag, _ := badReplay["ok"].(bool); okFlag {
		t.Fatalf("replay 写入语句必须失败，却返回 ok=true: %+v", badReplay)
	}

	// 3b. 只读查询 replay 通过且不回显 DSN
	goodReplay := engCli.ok("ent_connect", map[string]any{
		"action": "replay",
		"spec":   sqlSpec,
		"secret": dsn,
		"sample": map[string]any{"body": "SELECT order_no, amount_yuan FROM field_orders_demo"},
	})
	if okFlag, _ := goodReplay["ok"].(bool); !okFlag {
		t.Fatalf("合法只读 SQL replay 失败: %+v", goodReplay)
	}
	if raw, _ := json.Marshal(goodReplay); strings.Contains(string(raw), "postgres://") {
		t.Fatalf("replay 响应不能回显 DSN: %s", raw)
	}

	// 3c. create 创建连接并自动同步 2 个 SQL 只读工具，再通过 ent_hub validate 校验微应用草案
	created := engCli.ok("ent_connect", map[string]any{
		"action": "create",
		"slug":   "field-erp-sql",
		"spec":   sqlSpec,
		"secret": dsn,
	})
	if gotTools, _ := created["tools_synced"].(float64); gotTools != 2 {
		t.Fatalf("SQL 连接应自动同步 2 个工具，实际 %+v", created)
	}

	validated := engCli.ok("ent_hub", map[string]any{
		"action":        "validate",
		"kind":          "app",
		"probe_sources": true,
		"spec": map[string]any{
			"title":       "现场 ERP 订单看板",
			"description": "连接刚接入的现场 ERP 只读订单表",
			"persona":     "帮助采购和实施人员快速查看 field_orders_demo 订单。",
			"connections": []string{"field-erp-sql"},
			"workbench": map[string]any{
				"panes": []any{
					map[string]any{
						"id":    "home",
						"type":  "panel",
						"title": "订单概览",
						"widgets": []any{
							map[string]any{
								"type":  "table",
								"title": "订单列表",
								"home":  true,
								"source": map[string]any{
									"connection": "field-erp-sql",
									"tool":       "sql_query",
									"args":       map[string]any{"query": "SELECT order_no, amount_yuan FROM field_orders_demo"},
								},
								"rows": "rows",
								"columns": []any{
									map[string]any{"field": "order_no", "title": "订单号"},
									map[string]any{"field": "amount_yuan", "title": "金额"},
								},
							},
						},
					},
				},
			},
		},
	})
	if validFlag, _ := validated["valid"].(bool); !validFlag {
		t.Fatalf("引用受控 SQL 连接的微应用 validate 失败: %+v", validated)
	}
}
