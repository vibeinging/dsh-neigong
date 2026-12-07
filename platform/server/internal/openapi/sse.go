// Package openapi 的 SSE 收束（承接层收束轴）：上游以 text/event-stream 推事件时，
// 收到配置的终态事件（x-sse.terminal，默认 done）或流结束，折叠成一个 JSON 工具结果。
// 平台不解释事件语义——事件原样进 events 数组，data 能解析成 JSON 就解析，LLM 自己读懂。
package openapi

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// maxSSEEvents 限制一次折叠的事件条数：防上游狂推事件把结果和模型上下文撑爆。
const maxSSEEvents = 200

// sseEvent 是折叠结果里的一条。
type sseEvent struct {
	Event string `json:"event"`
	Data  any    `json:"data,omitempty"`
}

// foldSSE 读完整条 SSE 流并折叠。terminal 为空表示读到流结束。
// 返回 {"transport":"sse","events":[…],"status":"done|<terminal>|closed"}。
func foldSSE(r io.Reader, terminal string, limit int64) ([]byte, error) {
	events := []sseEvent{}
	status := "closed"
	scanner := bufio.NewScanner(io.LimitReader(r, limit))
	scanner.Buffer(make([]byte, 64<<10), 1<<20)

	var name string
	var dataLines []string
	done := false
	flush := func() {
		if name == "" && len(dataLines) == 0 {
			return
		}
		data := strings.Join(dataLines, "\n")
		var parsed any
		if json.Unmarshal([]byte(data), &parsed) == nil {
			events = append(events, sseEvent{Event: name, Data: parsed})
		} else {
			events = append(events, sseEvent{Event: name, Data: data})
		}
		if terminal != "" && name == terminal {
			status = name
			done = true
		}
		name, dataLines = "", nil
	}
loop:
	for !done && scanner.Scan() {
		line := scanner.Text()
		switch {
		case line == "":
			flush()
			if done || len(events) >= maxSSEEvents {
				break loop
			}
		case strings.HasPrefix(line, "event:"):
			if name != "" || len(dataLines) > 0 {
				flush()
				if done || len(events) >= maxSSEEvents {
					break loop
				}
			}
			name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
			if len(dataLines) > 1000 {
				dataLines = dataLines[len(dataLines)-1000:] // 单事件数据行数兜底
			}
		default:
			// id: / retry: / 注释（:xxx）等忽略
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("读取 SSE 流失败：%w", err)
	}
	if !done && len(events) < maxSSEEvents {
		flush() // 流结束时未收尾的最后一个事件
	}
	out, err := json.Marshal(map[string]any{
		"transport": "sse",
		"events":    events,
		"status":    status,
	})
	if err != nil {
		return nil, err
	}
	return bytes.TrimSpace(out), nil
}
