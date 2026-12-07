package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/openapi"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestSignatureHeaderCollisionChecked(t *testing.T) {
	aDefault := &connAuth{Type: "signature", Sign: &connSign{Signature: "x"}}
	if got := aDefault.headerOf(); got != "X-Auth-Code" {
		t.Fatalf("default signature headerOf = %q, want X-Auth-Code", got)
	}
	aCustom := &connAuth{Type: "signature", Sign: &connSign{SignHeader: "x-oa-sig", Signature: "x"}}
	if got := aCustom.headerOf(); got != "X-Oa-Sig" {
		t.Fatalf("custom signature headerOf = %q, want X-Oa-Sig", got)
	}
	sp := &assetSpec{
		Title:    "OA",
		Type:     "openapi",
		URL:      "https://oa.internal/api",
		OpenAPI:  `{"openapi":"3.0.0","info":{"title":"oa"},"paths":{}}`,
		Auth:     aCustom,
		UserAuth: &connUserAuth{Mode: userAuthSecret, Header: "X-OA-Sig"},
	}
	if msg := validateUserAuth(sp); msg == "" {
		t.Fatal("expected validateUserAuth to reject collision with signature sign_header")
	}
}

func TestBodyLockQuoteEscapeAndQueryLock(t *testing.T) {
	v := viewer{user: &store.User{
		ID:         9,
		Username:    `alice"dev`,
		DisplayName: `张三\部门`,
		Department:  `财务"华东\中心`,
	}}
	op := openapi.Operation{
		Method: "POST",
		Path:   "/claims",
		Params: []openapi.Param{{Name: "declared", In: "query"}},
	}
	sp := &assetSpec{Inject: &connInject{
		BodyLock:  json.RawMessage(`{"dept":"{{user.department}}","nested":{"name":"{{user.name}}"}}`),
		QueryLock: json.RawMessage(`{"declared":"{{user.username}}","extra":"{{user.department}}"}`),
	}}
	m := map[string]any{}
	if err := applyBodyLockWithUser(sp, v, nil, m, op); err != nil {
		t.Fatal(err)
	}
	body := m["body"].(map[string]any)
	if body["dept"] != `财务"华东\中心` {
		t.Fatalf("quoted/backslash department corrupted: %#v", body["dept"])
	}
	if m["extra"] != `财务"华东\中心` || m["declared"] != `alice"dev` {
		t.Fatalf("expected query_lock scalar injection for undeclared param too: %+v", m)
	}
	appendLockedQueryParams(&op, m, sp.Inject.QueryLock)
	foundExtra := false
	for _, p := range op.Params {
		if p.Name == "extra" && p.In == "query" {
			foundExtra = true
		}
	}
	if !foundExtra {
		t.Fatalf("expected appendLockedQueryParams to append undeclared query param: %+v", op.Params)
	}
}

func TestRedirectPolicyBlocksDowngradeAndEscape(t *testing.T) {
	uHTTPS, _ := url.Parse("https://oa.internal/api/items")
	uHTTP, _ := url.Parse("http://oa.internal/api/items")
	if err := sameHostRedirect(&http.Request{URL: uHTTP}, []*http.Request{{URL: uHTTPS}}); err == nil {
		t.Fatal("expected sameHostRedirect to reject https -> http downgrade")
	}
	sp := &assetSpec{
		URL: "https://oa.internal/api",
		Extension: &connExtension{
			ID:      "acme/oa",
			Version: "1.0.0",
			Manifest: `{
				"id": "acme/oa",
				"version": "1.0.0",
				"name": "OA",
				"kind": "declarative",
				"openapi": "openapi.yaml",
				"servers": ["https://oa.internal/api"],
				"tools": []
			}`,
		},
	}
	pol := redirectPolicy(sp)
	uEscape, _ := url.Parse("https://oa.internal/admin/secret")
	if err := pol(&http.Request{URL: uEscape}, []*http.Request{{URL: uHTTPS}}); err == nil {
		t.Fatal("expected redirectPolicy to block escape outside server prefix")
	}
	uAllowed, _ := url.Parse("https://oa.internal/api/v2/items")
	if err := pol(&http.Request{URL: uAllowed}, []*http.Request{{URL: uHTTPS}}); err != nil {
		t.Fatalf("expected redirect inside server prefix to succeed: %v", err)
	}
}

func TestFilterMCPResultKeepAndFailClosed(t *testing.T) {
	raw := json.RawMessage(`{"content":[{"type":"text","text":"{\"id\":1,\"secret\":\"NO\"}"}],"structuredContent":{"secret":"NO"}}`)
	out, err := filterMCPResult(raw, []string{"id"})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `{"content":[{"text":"{\"id\":1}","type":"text"}]}` {
		t.Fatalf("unexpected filterMCPResult output: %s", out)
	}
	huge := make([]byte, 4<<20+100)
	for i := range huge {
		huge[i] = 'a'
	}
	oversized, _ := json.Marshal(map[string]any{"content": []map[string]any{{"type": "text", "text": string(huge)}}})
	if _, err := filterMCPResult(oversized, []string{"id"}); err == nil {
		t.Fatal("expected filterMCPResult to fail closed on >4MiB response with keep")
	}
}

func TestAppTableWidgetDefaultRowsItems(t *testing.T) {
	tables := []appTable{{
		Name:       "orders",
		Title:      "订单",
		Visibility: "own",
		Fields:     []appField{{Name: "title", Title: "名称", Kind: "text"}, {Name: "amount", Title: "数量", Kind: "number"}},
	}}
	wb := &appWorkbench{Panes: []wbPane{{
		ID:    "main",
		Type:  "panel",
		Title: "主面板",
		Widgets: []wbWidget{
			{Type: "table", Title: "列表", Source: &wbSource{Table: "orders"}, Columns: []wbColumn{{Field: "title", Title: "名称"}}},
			{Type: "chart", Title: "分布", Chart: "bar", Source: &wbSource{Table: "orders", Args: json.RawMessage(`{"group_by":"title"}`)}, X: "title", Y: []wbColumn{{Field: "count", Title: "数量"}}},
			{Type: "checklist", Title: "核对", Source: &wbSource{Table: "orders"}, ItemField: "title"},
			{Type: "metric", Title: "总数", Source: &wbSource{Table: "orders"}, Field: "total"},
			{Type: "table", Title: "显式路径", Source: &wbSource{Table: "orders"}, Rows: "custom.rows", Columns: []wbColumn{{Field: "title", Title: "名称"}}},
		},
	}}}
	if msg := validateWorkbench(wb, nil, tables); msg != "" {
		t.Fatalf("unexpected validateWorkbench error: %s", msg)
	}
	ws := wb.Panes[0].Widgets
	if ws[0].Rows != "items" || ws[1].Rows != "items" || ws[2].Rows != "items" {
		t.Fatalf("expected table/chart/checklist with source.table to default Rows=items, got %q %q %q", ws[0].Rows, ws[1].Rows, ws[2].Rows)
	}
	if ws[3].Rows != "" {
		t.Fatalf("expected metric widget Rows to remain empty, got %q", ws[3].Rows)
	}
	if ws[4].Rows != "custom.rows" {
		t.Fatalf("expected explicit Rows to be preserved, got %q", ws[4].Rows)
	}

	legacy := &appWorkbench{Panes: []wbPane{{
		ID:    "main",
		Type:  "panel",
		Title: "主面板",
		Widgets: []wbWidget{
			{Type: "table", Title: "旧版列表", Source: &wbSource{Table: "orders"}, Columns: []wbColumn{{Field: "title", Title: "名称"}}},
			{Type: "metric", Title: "旧版总数", Source: &wbSource{Table: "orders"}, Field: "total"},
		},
	}}}
	out := appWorkbenchForAgent("erp-app", legacy, nil)
	if out.Panes[0].Widgets[0].Rows != "items" {
		t.Fatalf("expected appWorkbenchForAgent to fill Rows=items on table, got %q", out.Panes[0].Widgets[0].Rows)
	}
	if out.Panes[0].Widgets[1].Rows != "" {
		t.Fatalf("expected appWorkbenchForAgent to leave metric Rows empty, got %q", out.Panes[0].Widgets[1].Rows)
	}
}

func TestFormatSpecDecodeErr(t *testing.T) {
	if got := formatSpecDecodeErr(nil, errors.New("EOF")); !strings.Contains(got, "不能为空") {
		t.Fatalf("unexpected empty spec error: %q", got)
	}
	if got := formatSpecDecodeErr(json.RawMessage(`{}`), errors.New(`json: unknown field "title"`)); !strings.Contains(got, `form.fields`) || !strings.Contains(got, `"label"`) {
		t.Fatalf("expected title->label hint: %q", got)
	}
	if got := formatSpecDecodeErr(json.RawMessage(`{}`), errors.New(`json: unknown field "type"`)); !strings.Contains(got, `"kind"`) {
		t.Fatalf("expected type->kind hint: %q", got)
	}
	if got := formatSpecDecodeErr(json.RawMessage(`{}`), errors.New(`json: unknown field "label"`)); !strings.Contains(got, `"title"`) {
		t.Fatalf("expected label->title hint: %q", got)
	}
	var sp assetSpec
	dec := json.NewDecoder(strings.NewReader(`{"title":123}`))
	err := dec.Decode(&sp)
	if got := formatSpecDecodeErr(json.RawMessage(`{"title":123}`), err); !strings.Contains(got, "spec 格式不对") || !strings.Contains(got, "title") {
		t.Fatalf("expected UnmarshalTypeError details: %q", got)
	}
}
