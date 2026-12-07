package sqlconn

import (
	"context"
	"os"
	"strings"
	"testing"
)

func TestValidateReadOnlySQL(t *testing.T) {
	valid := []string{
		"SELECT id, title FROM orders WHERE status = 'DELETE'",
		"WITH recent AS (SELECT id, dept FROM claims) SELECT * FROM recent;",
		"  -- leading comment\nSELECT count(*) AS cnt FROM items /* ok */ ",
	}
	for _, q := range valid {
		cleaned, err := ValidateReadOnlySQL(q)
		if err != nil {
			t.Fatalf("expected valid SQL %q, got err=%v", q, err)
		}
		if strings.HasSuffix(cleaned, ";") {
			t.Fatalf("expected trailing semicolon stripped, got %q", cleaned)
		}
	}

	invalid := []string{
		"",
		"   ",
		"DELETE FROM users",
		"UPDATE orders SET total = 0",
		"INSERT INTO logs VALUES (1)",
		"SELECT * FROM users; DROP TABLE users",
		"SELECT * FROM users; SELECT 1",
		"WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d",
		"SELECT pg_sleep(10)",
		"SELECT pg_read_file('/etc/passwd')",
		"SELECT * INTO temp_tbl FROM users",
		"SELECT * FROM users FOR UPDATE",
		"DO $$ BEGIN PERFORM 1; END $$",
		"/* unclosed comment SELECT 1",
		"SELECT 'unclosed string",
	}
	for _, q := range invalid {
		if _, err := ValidateReadOnlySQL(q); err == nil {
			t.Fatalf("expected invalid SQL %q to be rejected", q)
		}
	}
}

func TestLivePostgresIntrospectAndRowScope(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("DSH_NEIGONG_TEST_DSN"))
	if dsn == "" {
		t.Skip("DSH_NEIGONG_TEST_DSN not set")
	}
	ctx := context.Background()

	// Seed a tiny isolated test table via direct pgx conn.
	conn, err := openReadOnlyConn(ctx, dsn, 10)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	_, err = conn.Exec(ctx, `
		CREATE TEMP TABLE _tmp_check_skip (id int);
		DROP TABLE IF EXISTS sqlconn_e2e_orders;
		CREATE TABLE sqlconn_e2e_orders (id SERIAL PRIMARY KEY, department TEXT NOT NULL, amount INT NOT NULL);
		INSERT INTO sqlconn_e2e_orders (department, amount) VALUES ('采购部', 1200), ('采购部', 3400), ('财务部', 9900);
	`)
	_ = conn.Close(ctx)
	if err != nil {
		t.Fatalf("seed table: %v", err)
	}
	t.Cleanup(func() {
		if c, err := openReadOnlyConn(context.Background(), dsn, 10); err == nil {
			_, _ = c.Exec(context.Background(), `DROP TABLE IF EXISTS sqlconn_e2e_orders`)
			_ = c.Close(context.Background())
		}
	})

	schema, err := IntrospectSchema(ctx, dsn, Config{
		Dialect:       "postgres",
		Schema:        "public",
		AllowedTables: []string{"sqlconn_e2e_orders"},
	})
	if err != nil {
		t.Fatalf("IntrospectSchema: %v", err)
	}
	if len(schema.Tables) != 1 || schema.Tables[0].Name != "sqlconn_e2e_orders" || len(schema.Tables[0].Columns) != 3 {
		t.Fatalf("unexpected schema: %+v", schema)
	}

	// Row-level department isolation + row cap truncation.
	res, err := ExecuteReadOnlyQuery(ctx, dsn, Config{
		Dialect:        "postgres",
		MaxRows:        1,
		RowScopeColumn: "department",
		RowScopeValue:  "采购部",
	}, "SELECT id, department, amount FROM sqlconn_e2e_orders ORDER BY id")
	if err != nil {
		t.Fatalf("ExecuteReadOnlyQuery: %v", err)
	}
	if !res.Truncated || res.RowCount != 1 || res.Rows[0]["department"] != "采购部" {
		t.Fatalf("unexpected scoped/truncated query result: %+v", res)
	}
}
