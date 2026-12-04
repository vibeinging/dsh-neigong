package store

import (
	"context"
	"strings"
	"testing"
)

func TestSplitStatementsDollarQuotes(t *testing.T) {
	sqlText := `
-- leading comment
CREATE OR REPLACE FUNCTION f()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'no';
END;
$$;
CREATE TRIGGER t BEFORE UPDATE ON x FOR EACH ROW EXECUTE FUNCTION f();
`
	stmts := splitStatements(sqlText)
	if len(stmts) != 2 {
		t.Fatalf("expected 2 statements, got %d: %#v", len(stmts), stmts)
	}
	if !strings.Contains(stmts[0], "RAISE EXCEPTION 'no';") {
		t.Fatalf("dollar-quoted function body was unexpectedly split: %q", stmts[0])
	}
}

func TestAuditLogsAppendOnlyEnforcedByPostgres(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()

	rec := &AuditLog{
		ActorName: "admin",
		Action:    "settings.update",
		Target:    "security",
		Detail:    map[string]any{"append_only": true},
		IP:        "127.0.0.1",
	}
	if err := st.InsertAudit(ctx, rec); err != nil {
		t.Fatalf("InsertAudit failed: %v", err)
	}
	if rec.ID == 0 {
		t.Fatalf("expected inserted audit ID > 0")
	}

	if _, err := st.DB().ExecContext(ctx, "UPDATE audit_logs SET action = 'tampered' WHERE id = $1", rec.ID); err == nil {
		t.Fatalf("expected UPDATE on audit_logs to be blocked by PostgreSQL trigger")
	} else if !strings.Contains(err.Error(), "append-only") {
		t.Fatalf("unexpected UPDATE error: %v", err)
	}

	if _, err := st.DB().ExecContext(ctx, "DELETE FROM audit_logs WHERE id = $1", rec.ID); err == nil {
		t.Fatalf("expected DELETE on audit_logs to be blocked by PostgreSQL trigger")
	} else if !strings.Contains(err.Error(), "append-only") {
		t.Fatalf("unexpected DELETE error: %v", err)
	}

	if _, err := st.DB().ExecContext(ctx, "TRUNCATE audit_logs"); err == nil {
		t.Fatalf("expected TRUNCATE on audit_logs to be blocked by PostgreSQL trigger")
	} else if !strings.Contains(err.Error(), "append-only") {
		t.Fatalf("unexpected TRUNCATE error: %v", err)
	}
}
