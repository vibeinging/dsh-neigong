package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestSQLConnectionEndToEndAndRowIsolation(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("DSH_NEIGONG_TEST_DSN"))
	if dsn == "" {
		t.Skip("DSH_NEIGONG_TEST_DSN not set")
	}

	// Seed an isolated legacy SQL table with multi-department rows.
	c, err := pgx.Connect(context.Background(), dsn)
	if err != nil {
		t.Fatalf("pgx connect: %v", err)
	}
	_, err = c.Exec(context.Background(), `
		DROP TABLE IF EXISTS legacy_po_view;
		CREATE TABLE legacy_po_view (
			id SERIAL PRIMARY KEY,
			po_no TEXT NOT NULL,
			department TEXT NOT NULL,
			amount_yuan INT NOT NULL
		);
		INSERT INTO legacy_po_view (po_no, department, amount_yuan) VALUES
			('PO-101', '采购部', 5600),
			('PO-102', '研发部', 99000);
	`)
	_ = c.Close(context.Background())
	if err != nil {
		t.Fatalf("seed legacy_po_view: %v", err)
	}
	t.Cleanup(func() {
		if cc, err := pgx.Connect(context.Background(), dsn); err == nil {
			_, _ = cc.Exec(context.Background(), `DROP TABLE IF EXISTS legacy_po_view`)
			_ = cc.Close(context.Background())
		}
	})

	f := newPrincipalFixture(t)
	emp := f.user(t, "buyer-sql", nil)
	_, err = f.st.DB().ExecContext(context.Background(), `UPDATE users SET department = '采购部' WHERE id = $1`, emp.ID)
	if err != nil {
		t.Fatalf("set user department: %v", err)
	}
	f.token(t, emp.ID, "ent_at_sql_emp", []string{rbac.ScopeAgent, rbac.ScopeConnections, rbac.ScopeHub}, nil, nil)

	admin := newClient(t, f.ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)

	sqlSpec := map[string]any{
		"title": "老 ERP 只读库",
		"type":  "sql",
		"sql": map[string]any{
			"dialect":          "postgres",
			"schema":           "public",
			"allowed_tables":   []string{"legacy_po_view"},
			"max_rows":         50,
			"row_scope_column": "department",
			"row_scope_var":    "{{user.department}}",
		},
	}

	// 1. 试连：发现只读表与 sql_schema / sql_query 工具
	code, body = admin.do("POST", "/api/admin/connections/test", map[string]any{
		"spec":   sqlSpec,
		"secret": dsn,
	}, nil)
	expect(t, "试连受控只读 SQL", code, 200, body)
	testRes := decode[struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Tools []struct {
			Name     string `json:"name"`
			ReadOnly bool   `json:"read_only"`
		} `json:"tools"`
	}](t, body)
	if !testRes.OK || len(testRes.Tools) != 2 || !testRes.Tools[0].ReadOnly || !testRes.Tools[1].ReadOnly {
		t.Fatalf("unexpected SQL test connection result: %+v", testRes)
	}

	// 2. 注册连接（DSN 加密存入 secret，绝不回显在 spec）并同步工具
	code, body = admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "legacy-sql", "scope": map[string]any{"all": true}, "delivery": "auto",
		"spec": sqlSpec, "secret": dsn,
	}, nil)
	expect(t, "创建 SQL 连接", code, 201, body)
	if strings.Contains(string(body), "postgres://") {
		t.Fatalf("DSN leaked in API response: %s", body)
	}
	connID := decode[struct {
		Asset struct {
			ID int64 `json:"id"`
		} `json:"asset"`
	}](t, body).Asset.ID
	code, body = admin.do("POST", fmt.Sprintf("/api/admin/connections/%d/sync", connID), map[string]any{}, nil)
	expect(t, "同步 SQL 工具", code, 200, body)

	// 3. 采购部员工通过 /mcp 调用 sql_query：仅能看到采购部 PO-101，研发部 PO-102 被自动行级隔离屏蔽
	empCli := newClient(t, f.ts.URL)
	callMCP := func(toolName string, args map[string]any) (int, []byte) {
		return empCli.do("POST", "/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": "legacy-sql__" + toolName, "arguments": args},
		}, bearer("ent_at_sql_emp"))
	}

	code, body = callMCP("sql_query", map[string]any{"query": "SELECT id, po_no, department, amount_yuan FROM legacy_po_view"})
	expect(t, "采购员执行只读查询", code, 200, body)
	rawStr := string(body)
	if !strings.Contains(rawStr, "PO-101") || strings.Contains(rawStr, "PO-102") || strings.Contains(rawStr, "研发部") {
		t.Fatalf("expected row-level isolation for 采购部 only, got: %s", rawStr)
	}

	// 4. 写操作或分号堆叠注入必须被拦截
	code, body = callMCP("sql_query", map[string]any{"query": "SELECT * FROM legacy_po_view; DROP TABLE legacy_po_view"})
	expect(t, "拦截危险 SQL", code, 200, body)
	var rpc struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	_ = json.Unmarshal(body, &rpc)
	if !rpc.Result.IsError {
		t.Fatalf("expected stacked SQL injection to fail, got: %s", body)
	}
}
