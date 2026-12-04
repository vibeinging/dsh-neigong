package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"
)

// 内部专用零成本 OpenAI 兼容流式演示模型服务（仅监听 Docker 内网，不对公网暴露）：
// 为公开体验站的 ⌘J AI 管理助手提供真实工具调用（Tool Calling）与 SSE 流式响应，零外部付费 API Key 风险。

type openAIChatReq struct {
	Model    string          `json:"model"`
	Stream   bool            `json:"stream"`
	Messages []openAIMessage `json:"messages"`
	Tools    []openAITool    `json:"tools"`
}

type openAIMessage struct {
	Role       string `json:"role"`
	Content    any    `json:"content"`
	ToolCallID string `json:"tool_call_id,omitempty"`
	Name       string `json:"name,omitempty"`
}

type openAITool struct {
	Type     string `json:"type"`
	Function struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	} `json:"function"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func msgText(content any) string {
	switch v := content.(type) {
	case string:
		return v
	case []any:
		var parts []string
		for _, item := range v {
			if m, ok := item.(map[string]any); ok {
				if txt, ok := m["text"].(string); ok {
					parts = append(parts, txt)
				}
			}
		}
		return strings.Join(parts, "\n")
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

func pickDemoTool(userPrompt string, tools []openAITool) (string, string) {
	if len(tools) == 0 {
		return "", ""
	}
	q := strings.ToLower(userPrompt)
	hasTool := func(exact string) bool {
		for _, t := range tools {
			if t.Function.Name == exact {
				return true
			}
		}
		return false
	}

	switch {
	case strings.Contains(q, "nocodb") || strings.Contains(q, "gitea") || strings.Contains(q, "erp") || strings.Contains(q, "连接") || strings.Contains(q, "老系统") || strings.Contains(q, "工单") || strings.Contains(q, "仓库") || strings.Contains(q, "采购"):
		if hasTool("ent_hub") {
			return "ent_hub", `{"action":"search","kind":"connection"}`
		}
	case strings.Contains(q, "应用") || strings.Contains(q, "市场") || strings.Contains(q, "插件") || strings.Contains(q, "工作台"):
		if hasTool("ent_hub_admin") {
			return "ent_hub_admin", `{"action":"market"}`
		}
		if hasTool("ent_hub") {
			return "ent_hub", `{"action":"search","kind":"app"}`
		}
	case strings.Contains(q, "部门") || strings.Contains(q, "组织") || strings.Contains(q, "架构"):
		if hasTool("ent_hub") {
			return "ent_hub", `{"action":"directory"}`
		}
	case strings.Contains(q, "审计") || strings.Contains(q, "日志") || strings.Contains(q, "audit"):
		if hasTool("ent_audit") {
			return "ent_audit", `{"action":"query","limit":10}`
		}
	case strings.Contains(q, "用户") || strings.Contains(q, "员工") || strings.Contains(q, "账号"):
		if hasTool("ent_users") {
			return "ent_users", `{"action":"list"}`
		}
	case strings.Contains(q, "模型") || strings.Contains(q, "额度") || strings.Contains(q, "配额") || strings.Contains(q, "供应商"):
		if hasTool("ent_models") {
			return "ent_models", `{"action":"providers"}`
		}
	case strings.Contains(q, "巡检") || strings.Contains(q, "待办") || strings.Contains(q, "异常") || strings.Contains(q, "统计"):
		if hasTool("ent_stats") {
			return "ent_stats", `{"action":"attention"}`
		}
	}

	if hasTool("ent_hub") {
		return "ent_hub", `{"action":"search","kind":"connection"}`
	}
	if hasTool("ent_stats") {
		return "ent_stats", `{"action":"attention"}`
	}
	return "", ""
}

func renderJSONSummary(v any) string {
	m, ok := v.(map[string]any)
	if !ok {
		if arr, ok := v.([]any); ok {
			return fmt.Sprintf("- 共返回 **%d** 条实时记录。\n", len(arr))
		}
		return ""
	}
	var lines []string
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		val := m[k]
		if arr, ok := val.([]any); ok {
			lines = append(lines, fmt.Sprintf("### `%s`（共 %d 项）", k, len(arr)))
			limit := len(arr)
			if limit > 8 {
				limit = 8
			}
			for i := 0; i < limit; i++ {
				if row, ok := arr[i].(map[string]any); ok {
					var parts []string
					for _, fld := range []string{"title", "name", "display_name", "username", "slug", "action", "target", "department", "status"} {
						if fv, exists := row[fld]; exists && fv != nil && fmt.Sprint(fv) != "" {
							parts = append(parts, fmt.Sprintf("%s=%v", fld, fv))
						}
					}
					if len(parts) > 0 {
						lines = append(lines, "- "+strings.Join(parts, " · "))
					}
				}
			}
		} else if num, ok := val.(float64); ok {
			lines = append(lines, fmt.Sprintf("- **%s**：`%.0f`", k, num))
		} else if str, ok := val.(string); ok && len(str) > 0 && len(str) < 120 {
			lines = append(lines, fmt.Sprintf("- **%s**：%s", k, str))
		}
	}
	return strings.Join(lines, "\n")
}

func summarizeToolOutputs(toolPayloads []string) string {
	var b strings.Builder
	b.WriteString("已通过 **内功台服务端受控工具** 实时查询到最新数据：\n\n")
	for idx, raw := range toolPayloads {
		var parsed any
		if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
			if summary := renderJSONSummary(parsed); summary != "" {
				b.WriteString(summary)
				b.WriteString("\n")
				continue
			}
		}
		snippet := strings.TrimSpace(raw)
		if len(snippet) > 480 {
			snippet = snippet[:480] + "…"
		}
		b.WriteString(fmt.Sprintf("- 工具返回 #%d：`%s`\n", idx+1, snippet))
	}
	b.WriteString("\n---\n")
	b.WriteString("> 💡 **体验站说明**：当前由内置零成本演示模型驱动（已真实调用服务端只读治理工具并流式返回）。本体验站已零改源码对接 **官方原版 NocoDB**（`/demo-nocodb/`，采购库存/供应商比价/请购申请多维库 + 自动 OpenAPI）与 **官方原版 Gitea 1.22**（`/demo-gitea/`，托管 PAT + 写前确认）。你还可以继续问我 **「查看部门组织架构」**、**「查看应用市场」** 或 **「查最近 10 条审计日志」**。")
	return b.String()
}

func streamToolCall(w http.ResponseWriter, model, toolName, toolArgs string) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	flusher, _ := w.(http.Flusher)
	chunk := map[string]any{
		"id":      "chatcmpl-demo-tool",
		"object":  "chat.completion.chunk",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []map[string]any{{
			"index": 0,
			"delta": map[string]any{
				"role": "assistant",
				"tool_calls": []map[string]any{{
					"index": 0,
					"id":    "call_demo_1",
					"type":  "function",
					"function": map[string]string{
						"name":      toolName,
						"arguments": toolArgs,
					},
				}},
			},
			"finish_reason": "tool_calls",
		}},
		"usage": map[string]int{"prompt_tokens": 120, "completion_tokens": 24, "total_tokens": 144},
	}
	b, _ := json.Marshal(chunk)
	_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", b)
	if flusher != nil {
		flusher.Flush()
	}
}

func streamTextReply(w http.ResponseWriter, model, text string) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	flusher, _ := w.(http.Flusher)
	runes := []rune(text)
	step := 14
	for i := 0; i < len(runes); i += step {
		end := i + step
		if end > len(runes) {
			end = len(runes)
		}
		chunk := map[string]any{
			"id":      "chatcmpl-demo-stream",
			"object":  "chat.completion.chunk",
			"created": time.Now().Unix(),
			"model":   model,
			"choices": []map[string]any{{
				"index": 0,
				"delta": map[string]any{"content": string(runes[i:end])},
			}},
		}
		b, _ := json.Marshal(chunk)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		if flusher != nil {
			flusher.Flush()
		}
		time.Sleep(10 * time.Millisecond)
	}
	doneChunk := map[string]any{
		"id":      "chatcmpl-demo-stream",
		"object":  "chat.completion.chunk",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"}},
		"usage":   map[string]int{"prompt_tokens": 180, "completion_tokens": len(runes), "total_tokens": 180 + len(runes)},
	}
	b, _ := json.Marshal(doneChunk)
	_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", b)
	if flusher != nil {
		flusher.Flush()
	}
}

func handleModels(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"object": "list",
		"data": []map[string]any{
			{"id": "neigong-demo-assistant", "object": "model", "owned_by": "dsh-neigong-demo"},
		},
	})
}

func handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	var req openAIChatReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]any{"error": map[string]string{"message": "invalid json"}})
		return
	}
	model := req.Model
	if model == "" {
		model = "neigong-demo-assistant"
	}

	lastUserIdx := -1
	var lastUserText string
	for i, m := range req.Messages {
		if m.Role == "user" {
			lastUserIdx = i
			lastUserText = msgText(m.Content)
		}
	}
	var toolPayloads []string
	if lastUserIdx >= 0 {
		for i := lastUserIdx + 1; i < len(req.Messages); i++ {
			if req.Messages[i].Role == "tool" {
				toolPayloads = append(toolPayloads, msgText(req.Messages[i].Content))
			}
		}
	}

	if len(toolPayloads) == 0 && len(req.Tools) > 0 {
		if toolName, toolArgs := pickDemoTool(lastUserText, req.Tools); toolName != "" {
			if req.Stream {
				streamToolCall(w, model, toolName, toolArgs)
				return
			}
			writeJSON(w, 200, map[string]any{
				"id":      "chatcmpl-demo-tool",
				"object":  "chat.completion",
				"created": time.Now().Unix(),
				"model":   model,
				"choices": []map[string]any{{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "call_demo_1",
							"type": "function",
							"function": map[string]string{
								"name":      toolName,
								"arguments": toolArgs,
							},
						}},
					},
					"finish_reason": "tool_calls",
				}},
				"usage": map[string]int{"prompt_tokens": 120, "completion_tokens": 24, "total_tokens": 144},
			})
			return
		}
	}

	var reply string
	if len(toolPayloads) > 0 {
		reply = summarizeToolOutputs(toolPayloads)
	} else {
		reply = fmt.Sprintf("收到你的问题：「%s」。\n\n本体验站已零改源码真实接入两套现代开源企业系统：\n1. **官方原版 NocoDB**（`/demo-nocodb/`）：企业采购库存、供应商比价与请购申请多维业务库，自动生成 OpenAPI 3.0 + 服务端托管 `xc-token`；\n2. **官方原版 Gitea 1.22**（`/demo-gitea/`）：企业研发代码与工单仓库，托管 PAT + 写前人工确认。\n\n试着问我：**「查当前已接入的企业连接」**、**「查看部门组织架构」** 或 **「查最近 10 条审计日志」**，我会真实调用受控工具并返回实时数据。", strings.TrimSpace(lastUserText))
	}

	if req.Stream {
		streamTextReply(w, model, reply)
		return
	}
	writeJSON(w, 200, map[string]any{
		"id":      "chatcmpl-demo-reply",
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []map[string]any{{
			"index":         0,
			"message":       map[string]any{"role": "assistant", "content": reply},
			"finish_reason": "stop",
		}},
		"usage": map[string]int{"prompt_tokens": 180, "completion_tokens": len([]rune(reply)), "total_tokens": 180 + len([]rune(reply))},
	})
}

func main() {
	addr := strings.TrimSpace(os.Getenv("LLM_ADDR"))
	if addr == "" {
		addr = "0.0.0.0:9001"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"status": "ok", "service": "dsh-neigong-demo-llm"})
	})
	mux.HandleFunc("GET /v1/models", handleModels)
	mux.HandleFunc("POST /v1/chat/completions", handleChatCompletions)
	log.Printf("DSH Neigong internal demo-llm listening on %s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}
