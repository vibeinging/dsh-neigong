package extension

import (
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/openapi"
)

func TestKeepMultiLevelDottedPaths(t *testing.T) {
	in := `{"code":0,"meta":"ignore","data":{"secret":"DROP","records":[{"id":1,"name":"A","token":"SECRET"},{"id":2,"name":"B","token":"S2"}]}}`
	got := string(Keep([]byte(in), []string{"code", "data.records.id", "data.records.name"}))
	want := `{"code":0,"data":{"records":[{"id":1,"name":"A"},{"id":2,"name":"B"}]}}`
	if got != want {
		t.Fatalf("Keep multi-level = %s, want %s", got, want)
	}
}

func TestEnrichAdminParams(t *testing.T) {
	doc := []byte(`openapi: 3.0.0
info: { title: ERP, version: "1" }
paths:
  /orders:
    post:
      operationId: create_order
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                env: { type: string, enum: [prod, staging] }
      responses:
        200: { description: ok }
`)
	spec, err := openapi.Parse(doc)
	if err != nil {
		t.Fatal(err)
	}
	params := []AdminParam{{Key: "env", Label: "环境", Tools: []string{"create_order"}}}
	EnrichAdminParams(params, spec)
	if params[0].Type != "string" || len(params[0].Enum) != 2 || params[0].Enum[0] != "prod" {
		t.Fatalf("expected EnrichAdminParams to infer type and enum, got %+v", params[0])
	}
}

func TestUnderServerNormalizedAndStrict(t *testing.T) {
	if !UnderServer("https://oa.internal/api/../api/tickets", "https://oa.internal/api") {
		t.Fatal("expected normalized path under server")
	}
	for _, bad := range []string{
		"https://oa.internal/api?redirect=https://evil",
		"https://oa.internal/api#frag",
		"https://user:pass@oa.internal/api",
		"https://oa.internal/api/../other",
	} {
		if UnderServer(bad, "https://oa.internal/api") {
			t.Fatalf("expected %q to fail UnderServer", bad)
		}
	}
}

func TestExtensionReadOnlyBypassClosed(t *testing.T) {
	doc := `openapi: 3.0.0
info: { title: OA, version: "1" }
paths:
  /query:
    post:
      operationId: post_query
      x-read-only: true
      responses:
        200:
          description: ok
          content:
            application/json; charset=utf-8:
              schema:
                type: object
                properties:
                  id: { type: string }
  /unlisted_post:
    post:
      operationId: post_write
      x-read-only: true
      responses:
        200: { description: ok }
`
	m := good()
	m["tools"] = []any{map[string]any{"name": "post_query", "readOnly": true, "keep": []any{"id"}}}
	res := Check(files(m, map[string]string{"./openapi.json": doc}))
	if res.OK {
		t.Fatalf("expected non-GET post_query marked readOnly without checkIgnore to fail Check, got OK")
	}
	shape, known := responseShape([]byte(doc), "POST", "/query")
	if !known || len(shape.fields) != 1 || shape.fields[0] != "id" {
		t.Fatalf("expected shapeFromRoot to handle unquoted 200 and charset media type, got known=%v shape=%+v", known, shape)
	}
	m["checkIgnore"] = []any{map[string]any{"code": "tool.readonly_suspect", "tool": "post_query", "reason": "pure search"}}
	res2 := Check(files(m, map[string]string{"openapi.json": doc}))
	if !res2.OK {
		t.Fatalf("expected checkIgnore to pass Check: %+v", res2.Results)
	}
	for _, ti := range res2.Tools {
		if ti.Name == "post_write" && ti.ReadOnly {
			t.Fatalf("unlisted POST with x-read-only must NOT inherit ReadOnly=true")
		}
	}
}
