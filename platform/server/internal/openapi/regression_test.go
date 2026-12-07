package openapi

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestPathTraversalRejected(t *testing.T) {
	for _, bad := range []string{"../admin", "relative/path", "/api/../secret"} {
		doc := fmt.Sprintf(`{"openapi":"3.0.0","info":{"title":"t"},"paths":{%q:{"get":{"operationId":"x"}}}}`, bad)
		if _, err := Parse([]byte(doc)); err == nil {
			t.Fatalf("expected invalid path key %q to fail Parse", bad)
		}
	}
}

func TestCheckRefsUnquotedYAMLStatusCodes(t *testing.T) {
	doc := []byte(`openapi: 3.0.0
info:
  title: Unquoted
  version: "1"
paths:
  /items:
    get:
      operationId: list_items
      responses:
        200:
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/MissingModel"
`)
	broken := CheckRefs(doc)
	if len(broken) != 1 || broken[0] != "#/components/schemas/MissingModel" {
		t.Fatalf("expected broken ref under unquoted 200 status, got %v", broken)
	}
}

type errAfterReader struct {
	data string
	pos  int
	err  error
}

func (r *errAfterReader) Read(p []byte) (int, error) {
	if r.pos >= len(r.data) {
		return 0, r.err
	}
	n := copy(p, r.data[r.pos:])
	r.pos += n
	return n, nil
}

func TestFoldSSELimitAndError(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 250; i++ {
		fmt.Fprintf(&b, "event: chunk\ndata: %d\n\n", i)
	}
	got, err := foldSSE(strings.NewReader(b.String()), "done", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(got), `"data":200`) {
		t.Fatalf("expected SSE folding to stop at 200 events, got %s", got)
	}
	if _, err := foldSSE(&errAfterReader{data: "event: msg\ndata: hi\n\n", err: errors.New("stream reset")}, "", 1<<20); err == nil {
		t.Fatal("expected scanner read error to propagate")
	}
}
