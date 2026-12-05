package api

import (
	"encoding/json"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 示例内容本身：演示差旅系统的接口文档、技能、提示词与微应用。见 demo.go。

const (
	auditDemoImport   = "demo.import"
	demoMonthlyTokens = 1_000_000
)

type demoUser struct {
	Username, DisplayName, Department string
	// 职务，只在导入结果与设定文档里出现
	Title string
}

type demoAsset struct {
	Kind, Slug, Delivery string
	Spec                 assetSpec
	// 连接：导入后打开的写工具
	EnableTools []string
}

func demoAssets() []demoAsset {
	invocable := true
	return append([]demoAsset{
		{
			Kind: store.KindConnection, Slug: demoConn, Delivery: store.DeliveryAuto,
			EnableTools: []string{"create_claim"},
			Spec: assetSpec{
				Title:        "差旅系统（示例）",
				Description:  "dsh-neigong 自带的演示接口：本月报销汇总、报销单列表、提交报销单。数据在内存里，重启后复原。",
				Type:         "openapi",
				OpenAPI:      demoTravelOpenAPI,
				Auth:         &connAuth{Type: "header", Header: demoKeyHeader},
				Inject:       &connInject{BodyLock: json.RawMessage(`{"applicant":"{{user.name}}"}`)},
				Instructions: "这是演示系统。提交报销单前先把单据内容给用户确认。",
			},
		},
		{
			Kind: store.KindConnection, Slug: demoCRMConn, Delivery: store.DeliveryAuto,
			EnableTools: []string{"log_visit"},
			Spec: assetSpec{
				Title:        "CRM 客户系统（示例）",
				Description:  "星河科技的客户、合同、拜访记录与续约日期，约 50 个客户。数据在内存里，重启后复原。",
				Type:         "openapi",
				OpenAPI:      demoCRMOpenAPI,
				Auth:         &connAuth{Type: "header", Header: demoKeyHeader},
				Inject:       &connInject{BodyLock: json.RawMessage(`{"by":"{{user.name}}"}`)},
				Instructions: "这是演示系统。记录拜访前先把纪要给用户确认。金额单位是元。",
			},
		},
		{
			Kind: store.KindConnection, Slug: demoITSMConn, Delivery: store.DeliveryAuto,
			EnableTools: []string{"create_ticket"},
			Spec: assetSpec{
				Title:        "IT 工单系统（示例）",
				Description:  "星河科技 IT 部的工单与常见故障分类，能新建工单。数据在内存里，重启后复原。",
				Type:         "openapi",
				OpenAPI:      demoITSMOpenAPI,
				Auth:         &connAuth{Type: "header", Header: demoKeyHeader},
				Inject:       &connInject{BodyLock: json.RawMessage(`{"requester":"{{user.name}}"}`)},
				Instructions: "这是演示系统。先按 IT 排障手册帮用户自己排查，解决不了再建工单；建工单前把标题、分类、优先级给用户确认。",
			},
		},
		{
			Kind: store.KindSkill, Slug: "meeting-minutes", Delivery: store.DeliveryAuto,
			Spec: assetSpec{
				Title:          "会议纪要整理（示例）",
				Description:    "把会议记录、录音转写整理成结构化纪要：结论、待办（负责人 + 截止时间）、遗留问题。",
				WhenToUse:      "用户给了一段会议记录、聊天记录或转写文字，想要纪要、待办或会议总结时",
				ModelInvocable: &invocable,
				Body:           demoMinutesSkill,
			},
		},
		{
			Kind: store.KindPrompt, Slug: "weekly-report", Delivery: store.DeliveryOptional,
			Spec: assetSpec{
				Title:       "写周报（示例）",
				Description: "按「本周完成 / 下周计划 / 风险与求助」三段写周报，先问清楚再写。",
				Body:        demoWeeklyPrompt,
			},
		},
	}, demoSampleApps()...)
}

const demoMinutesSkill = `# 会议纪要整理

把用户给的会议记录整理成下面的格式，不要编造记录里没有的内容。

## 输出格式

**会议**：主题（日期、参会人，记录里有才写）

**结论**
1. ……

**待办**

| 事项 | 负责人 | 截止时间 |
|---|---|---|

记录里没说负责人或时间的，写「待定」，并在最后提醒用户补上。

**遗留问题**
- ……

## 要求

- 结论只写会上明确定下来的事；还在讨论的放进「遗留问题」。
- 同一件事说了好几遍的，合并成一条。
- 口语改成书面语，但数字、日期、人名照原样写。`

const demoWeeklyPrompt = `帮我写这周的周报。

先问我三个问题（一次问完）：这周做了哪些事、下周打算做什么、有没有风险或需要别人帮忙的地方。我回答后，按下面的格式写：

**本周完成**
- 每条一句话，先说结果，再说做了什么；有数字的带上数字

**下周计划**
- 每条带预计完成时间

**风险与求助**
- 没有就写「无」

总长度不超过 300 字，不要客套话。`

const demoTravelOpenAPI = `{
  "openapi": "3.0.3",
  "info": { "title": "差旅系统（示例）", "version": "1.0.0" },
  "paths": {
    "/demo/travel/summary": {
      "get": {
        "operationId": "get_summary",
        "summary": "本月差旅报销汇总：已报金额、单数、待审批数、待处理的异常单据数、部门预算与剩余预算"
      }
    },
    "/demo/travel/monthly": {
      "get": {
        "operationId": "monthly",
        "summary": "近 6 个月每月的报销金额与单数（不含驳回的）"
      }
    },
    "/demo/travel/claims": {
      "get": {
        "operationId": "list_claims",
        "summary": "报销单列表，最新的在前。flags 是系统发现的异常（超标、重复发票、缺票据等）",
        "parameters": [
          { "name": "status", "in": "query", "required": false, "description": "按状态过滤：待审批 / 已通过 / 已驳回 / 待补票据，或「异常」只看有异常的", "schema": { "type": "string" } },
          { "name": "applicant", "in": "query", "required": false, "description": "申请人姓名", "schema": { "type": "string" } }
        ]
      },
      "post": {
        "operationId": "create_claim",
        "summary": "提交一张差旅报销单，状态为待审批",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": ["applicant", "city", "days", "amount"],
                "properties": {
                  "applicant": { "type": "string", "description": "申请人姓名" },
                  "city": { "type": "string", "description": "出差城市" },
                  "days": { "type": "integer", "description": "出差天数" },
                  "amount": { "type": "number", "description": "报销金额（元），按制度算出的可报金额" },
                  "reason": { "type": "string", "description": "出差事由" }
                }
              }
            }
          }
        }
      }
    }
  }
}`
