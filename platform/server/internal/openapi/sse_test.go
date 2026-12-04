package openapi

import (
	"encoding/json"
	"strings"
	"testing"
)

const sseScript = `event: a2ui
data: {"updateDataModel":{"path":"/progress","value":30}}

event: a2ui
data: {"updateDataModel":{"path":"/progress","value":100}}

event: done
data: {"status":"completed","handle_id":"h_result_9"}

`

func TestFoldSSETerminal(t *testing.T) {
	out, err := foldSSE(strings.NewReader(sseScript), "done", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Transport string     `json:"transport"`
		Events    []sseEvent `json:"events"`
		Status    string     `json:"status"`
	}
	if err := json.Unmarshal(out, &r); err != nil {
		t.Fatal(err)
	}
	if r.Transport != "sse" || r.Status != "done" {
		t.Fatalf("transport/status = %s/%s", r.Transport, r.Status)
	}
	if len(r.Events) != 3 {
		t.Fatalf("事件数 = %d", len(r.Events))
	}
	// data 是 JSON 的应解析成对象
	m, ok := r.Events[2].Data.(map[string]any)
	if !ok || m["handle_id"] != "h_result_9" {
		t.Fatalf("done 事件的 data 应解析为 JSON 对象：%v", r.Events[2].Data)
	}
}

func TestFoldSSEClosedWithoutTerminal(t *testing.T) {
	// 上游没发终态事件就关流：status=closed，事件照收
	out, err := foldSSE(strings.NewReader("event: a\ndata: {\"x\":1}\n\n"), "done", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"status":"closed"`) {
		t.Fatalf("无终态应 closed：%s", out)
	}
}

func TestFoldSSEMultiLineDataAndNonJSON(t *testing.T) {
	script := "event: text\ndata: line1\ndata: line2\n\nevent: done\ndata: ok\n\n"
	out, err := foldSSE(strings.NewReader(script), "done", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Events []sseEvent `json:"events"`
	}
	if err := json.Unmarshal(out, &r); err != nil {
		t.Fatal(err)
	}
	if r.Events[0].Data != "line1\nline2" {
		t.Fatalf("多行 data 应按 \\n 连接：%q", r.Events[0].Data)
	}
	if r.Events[1].Data != "ok" {
		t.Fatalf("非 JSON data 保持字符串：%q", r.Events[1].Data)
	}
}

func TestFoldSSETrailingEventWithoutBlankLine(t *testing.T) {
	// 流结束时最后一个事件后面没有空行：也要收进来
	out, err := foldSSE(strings.NewReader("event: done\ndata: {\"s\":\"done\"}"), "done", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"status":"done"`) || !strings.Contains(string(out), `"s":"done"`) {
		t.Fatalf("未收尾事件丢失：%s", out)
	}
}
