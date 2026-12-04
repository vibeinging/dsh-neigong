package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// 内部专用零成本 OpenAI 兼容流式演示模型服务（仅监听 Docker 内网，不对公网暴露）：
// 支持：
// 1. 真实企业 MCP 工具并发调用（NocoDB / Gitea 1.22 / 差旅 / ITSM / CRM / ⌘J 管理助手）
// 2. 真实写操作工具调用（create_purchase_request / create_issue / create_claim / create_ticket / log_visit），
//    触发桌面端原生写前人工确认审批卡并真实落库
// 3. 自动二次调用 ent_workbench 工具实时刷新右侧「AI 看板」与勾选「值班/入职 SOP 清单」

type openAIChatReq struct {
	Model    string          `json:"model"`
	Stream   bool            `json:"stream"`
	Messages []openAIMessage `json:"messages"`
	Tools    []openAITool    `json:"tools"`
}

type openAIMessage struct {
	Role       string           `json:"role"`
	Content    any              `json:"content"`
	ToolCallID string           `json:"tool_call_id,omitempty"`
	Name       string           `json:"name,omitempty"`
	ToolCalls  []openAIToolCall `json:"tool_calls,omitempty"`
}

type openAIToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type openAITool struct {
	Type     string `json:"type"`
	Function struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	} `json:"function"`
}

type plannedCall struct {
	Name string
	Args string
}

type toolResultEntry struct {
	ToolName string
	Raw      string
	Parsed   any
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

func findToolBySubstr(tools []openAITool, substr string) string {
	for _, t := range tools {
		if t.Function.Name == substr || strings.HasSuffix(t.Function.Name, "__"+substr) || strings.Contains(t.Function.Name, substr) {
			return t.Function.Name
		}
	}
	return ""
}

func findExactTool(tools []openAITool, exact string) string {
	for _, t := range tools {
		if t.Function.Name == exact {
			return t.Function.Name
		}
	}
	return ""
}

func detectActiveApp(messages []openAIMessage, userText string) string {
	known := []string{
		"nocodb-erp-workbench",
		"gitea-ops",
		"exec-governance-hub",
		"travel-expense",
		"it-service-desk",
		"customer-brief",
		"onboarding-buddy",
	}
	// 优先扫描最近用户消息和系统提示中显式出现的微应用标识
	for i := len(messages) - 1; i >= 0; i-- {
		txt := msgText(messages[i].Content)
		for _, slug := range known {
			if strings.Contains(txt, "/"+slug) || strings.Contains(txt, "app` 写 `"+slug) || strings.Contains(txt, "`"+slug+"`") {
				return slug
			}
		}
	}
	q := strings.ToLower(userText)
	switch {
	case strings.Contains(q, "早会") || strings.Contains(q, "经营") || strings.Contains(q, "驾驶舱") || strings.Contains(q, "跨 5 系统") || strings.Contains(q, "跨部门"):
		return "exec-governance-hub"
	case strings.Contains(q, "gitea") || strings.Contains(q, "pr") || strings.Contains(q, "值班") || strings.Contains(q, "quote_guard") || strings.Contains(q, "commit") || strings.Contains(q, "erp-procurement-service") || strings.Contains(q, "研发工单"):
		return "gitea-ops"
	case strings.Contains(q, "nocodb") || strings.Contains(q, "库存") || strings.Contains(q, "补货") || strings.Contains(q, "比价") || strings.Contains(q, "请购") || strings.Contains(q, "mtr-sv400") || strings.Contains(q, "plc-fx5u") || strings.Contains(q, "供应商"):
		return "nocodb-erp-workbench"
	case strings.Contains(q, "出差") || strings.Contains(q, "报销") || strings.Contains(q, "差旅"):
		return "travel-expense"
	case strings.Contains(q, "vpn") || strings.Contains(q, "打印机") || strings.Contains(q, "报修") || strings.Contains(q, "it 服务台") || strings.Contains(q, "电脑很卡"):
		return "it-service-desk"
	case strings.Contains(q, "拜访") || strings.Contains(q, "客户") || strings.Contains(q, "续约") || strings.Contains(q, "简报"):
		return "customer-brief"
	case strings.Contains(q, "入职") || strings.Contains(q, "第一周"):
		return "onboarding-buddy"
	}
	return ""
}

var (
	reSKU    = regexp.MustCompile(`(?i)\b(MTR-SV400|PLC-FX5U|INV-FR820|SCR-BS2005|SNS-OM24V|CNT-LC1D)\b`)
	reQty    = regexp.MustCompile(`(?:数量[：:\s]*|补货\s*|请购\s*|采购\s*)(\d+)\s*(?:台|套|根|件|个)?|(\d+)\s*(?:台|套|根|件)`)
	reDays   = regexp.MustCompile(`(\d+)\s*天`)
	reHotel  = regexp.MustCompile(`(?:住宿每晚|每晚|酒店)\s*(\d+(?:\.\d+)?)`)
	reFare   = regexp.MustCompile(`(?:交通费|来回|往返[^0-9]{0,8}共?)\s*(\d+(?:\.\d+)?)`)
	reCity   = regexp.MustCompile(`(北京|上海|广州|深圳|杭州|南京|苏州|成都|重庆|武汉|西安|天津|厦门|青岛|长沙)`)
	rePRForm = regexp.MustCompile(`物料[：:\s]*([A-Za-z0-9-]+)`)
)

type skuCatalogEntry struct {
	SKU      string
	Name     string
	Supplier string
	Price    float64
}

var skuCatalog = map[string]skuCatalogEntry{
	"MTR-SV400":  {SKU: "MTR-SV400", Name: "松下伺服电机 400W", Supplier: "华东精工机电（优选）", Price: 1760},
	"PLC-FX5U":   {SKU: "PLC-FX5U", Name: "三菱 PLC 主控模块", Supplier: "沪苏自动化配件", Price: 2620},
	"INV-FR820":  {SKU: "INV-FR820", Name: "工业变频器 3.7kW", Supplier: "沪苏自动化配件", Price: 2150},
	"SCR-BS2005": {SKU: "SCR-BS2005", Name: "上银滚珠丝杠", Supplier: "昆山精密传动", Price: 630},
	"SNS-OM24V":  {SKU: "SNS-OM24V", Name: "欧姆龙光电传感器", Supplier: "华东精工机电（优选）", Price: 132},
	"CNT-LC1D":   {SKU: "CNT-LC1D", Name: "施耐德交流接触器", Supplier: "昆山精密传动", Price: 96},
}

func extractInt(re *regexp.Regexp, s string, def int) int {
	m := re.FindStringSubmatch(s)
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			if n, err := strconv.Atoi(m[i]); err == nil && n > 0 {
				return n
			}
		}
	}
	return def
}

func extractFloat(re *regexp.Regexp, s string, def float64) float64 {
	m := re.FindStringSubmatch(s)
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			if v, err := strconv.ParseFloat(m[i], 64); err == nil && v >= 0 {
				return v
			}
		}
	}
	return def
}

func extractQuotedOrField(s, prefix string) string {
	idx := strings.Index(s, prefix)
	if idx < 0 {
		return ""
	}
	rest := strings.TrimSpace(s[idx+len(prefix):])
	for _, sep := range []string{"\n", "。", "，", "；", "）"} {
		if p := strings.Index(rest, sep); p >= 0 {
			rest = rest[:p]
		}
	}
	return strings.Trim(strings.TrimSpace(rest), "「」\"' ")
}

type travelCalc struct {
	City        string
	Tier        string
	Days        int
	Nights      int
	HotelRate   float64
	HotelCap    float64
	HotelReimb  float64
	HotelSelf   float64
	MealPerDay  float64
	MealTotal   float64
	TransitTotal float64
	Fare        float64
	TotalReimb  float64
	TotalSelf   float64
	IsManager   bool
}

func computeTravel(prompt string) *travelCalc {
	city := "上海"
	if m := reCity.FindStringSubmatch(prompt); len(m) > 1 {
		city = m[1]
	}
	days := extractInt(reDays, prompt, 3)
	hotel := extractFloat(reHotel, prompt, 650)
	fare := extractFloat(reFare, prompt, 1100)
	isMgr := strings.Contains(prompt, "经理") || strings.Contains(prompt, "总监")

	tier := "三类城市"
	capPerNight := 350.0
	meal := 60.0
	switch city {
	case "北京", "上海", "广州", "深圳":
		tier = "一类城市"
		capPerNight = 550
		if isMgr {
			capPerNight = 700
		}
		meal = 100
	case "杭州", "南京", "苏州", "成都", "重庆", "武汉", "西安", "天津", "厦门", "青岛":
		tier = "二类城市"
		capPerNight = 450
		if isMgr {
			capPerNight = 550
		}
		meal = 80
	default:
		if isMgr {
			capPerNight = 450
		}
	}
	nights := days - 1
	if nights < 0 {
		nights = 0
	}
	hotelReimb := math.Min(hotel, capPerNight) * float64(nights)
	hotelSelf := math.Max(0, hotel-capPerNight) * float64(nights)
	mealTotal := meal * float64(days)
	transitTotal := 50.0 * float64(days)
	return &travelCalc{
		City:         city,
		Tier:         tier,
		Days:         days,
		Nights:       nights,
		HotelRate:    hotel,
		HotelCap:     capPerNight,
		HotelReimb:   hotelReimb,
		HotelSelf:    hotelSelf,
		MealPerDay:   meal,
		MealTotal:    mealTotal,
		TransitTotal: transitTotal,
		Fare:         fare,
		TotalReimb:   hotelReimb + mealTotal + transitTotal + fare,
		TotalSelf:    hotelSelf,
		IsManager:    isMgr,
	}
}

func isTravelCalcPrompt(q string) bool {
	return (strings.Contains(q, "能报多少") || strings.Contains(q, "帮我算一笔") || strings.Contains(q, "报销计算")) &&
		(strings.Contains(q, "天") || strings.Contains(q, "住宿") || strings.Contains(q, "城市"))
}

func planRound0Calls(userPrompt, activeApp string, tools []openAITool) []plannedCall {
	if len(tools) == 0 {
		return nil
	}
	q := strings.ToLower(userPrompt)
	hasExact := func(name string) bool { return findExactTool(tools, name) != "" }
	addIfFound := func(calls *[]plannedCall, substr, args string) bool {
		if name := findToolBySubstr(tools, substr); name != "" {
			*calls = append(*calls, plannedCall{Name: name, Args: args})
			return true
		}
		return false
	}

	// 0) 出差报销计算器（纯制度计算 + 写 AI 看板）
	if isTravelCalcPrompt(q) && !strings.Contains(q, "提交") {
		if wb := findToolBySubstr(tools, "ent_workbench"); wb != "" {
			tc := computeTravel(userPrompt)
			payload, _ := json.Marshal(map[string]any{
				"action": "board",
				"app":    "travel-expense",
				"blocks": []map[string]any{
					{"type": "text", "text": fmt.Sprintf("%s（%s）%d 天出差报销测算：可报 ¥%.2f，超标自理 ¥%.2f", tc.City, tc.Tier, tc.Days, tc.TotalReimb, tc.TotalSelf)},
					{
						"type":    "table",
						"columns": []string{"项目", "制度标准", "实际发生", "可报金额", "自理"},
						"rows": [][]string{
							{fmt.Sprintf("住宿（%d 晚）", tc.Nights), fmt.Sprintf("¥%.0f/晚", tc.HotelCap), fmt.Sprintf("¥%.0f/晚", tc.HotelRate), fmt.Sprintf("¥%.2f", tc.HotelReimb), fmt.Sprintf("¥%.2f", tc.HotelSelf)},
							{fmt.Sprintf("伙食补助（%d 天）", tc.Days), fmt.Sprintf("¥%.0f/天包干", tc.MealPerDay), "包干", fmt.Sprintf("¥%.2f", tc.MealTotal), "¥0.00"},
							{fmt.Sprintf("市内交通（%d 天）", tc.Days), "¥50/天包干", "包干", fmt.Sprintf("¥%.2f", tc.TransitTotal), "¥0.00"},
							{"往返交通", "按制度座席", fmt.Sprintf("¥%.2f", tc.Fare), fmt.Sprintf("¥%.2f", tc.Fare), "¥0.00"},
							{"合计", "《差旅费管理办法》", "—", fmt.Sprintf("¥%.2f", tc.TotalReimb), fmt.Sprintf("¥%.2f", tc.TotalSelf)},
						},
					},
				},
			})
			return []plannedCall{{Name: wb, Args: string(payload)}}
		}
		return nil
	}

	// 1) 新人入职清单勾选
	if activeApp == "onboarding-buddy" && (strings.Contains(q, "领到了") || strings.Contains(q, "装好了") || strings.Contains(q, "交了") || strings.Contains(q, "办完了") || strings.Contains(q, "完成了")) {
		if wb := findToolBySubstr(tools, "ent_workbench"); wb != "" {
			var done []string
			if strings.Contains(q, "材料") || strings.Contains(q, "身份证") {
				done = append(done, "docs")
			}
			if strings.Contains(q, "电脑") || strings.Contains(q, "工牌") {
				done = append(done, "laptop")
			}
			if strings.Contains(q, "邮箱") || strings.Contains(q, "账号") {
				done = append(done, "accounts")
			}
			if strings.Contains(q, "vpn") {
				done = append(done, "vpn")
			}
			if strings.Contains(q, "导师") {
				done = append(done, "mentor")
			}
			if strings.Contains(q, "培训") {
				done = append(done, "training")
			}
			if len(done) == 0 {
				done = []string{"laptop"}
			}
			payload, _ := json.Marshal(map[string]any{
				"action": "checklist",
				"app":    "onboarding-buddy",
				"title":  "第一周清单",
				"done":   done,
			})
			return []plannedCall{{Name: wb, Args: string(payload)}}
		}
	}

	// 2) 真实写操作工具调用（会触发桌面端原生写前人工确认审批卡！）
	// 2a) NocoDB 新建采购请购单
	if (strings.Contains(q, "起草") || strings.Contains(q, "新建") || strings.Contains(q, "提交") || strings.Contains(q, "发起") || strings.Contains(q, "写入")) &&
		(strings.Contains(q, "请购") || strings.Contains(q, "补货")) {
		if writeTool := findToolBySubstr(tools, "nocodb-erp__create_purchase_request"); writeTool != "" {
			sku := "MTR-SV400"
			if m := reSKU.FindStringSubmatch(userPrompt); len(m) > 1 {
				sku = strings.ToUpper(m[1])
			} else if m := rePRForm.FindStringSubmatch(userPrompt); len(m) > 1 {
				if _, ok := skuCatalog[strings.ToUpper(m[1])]; ok {
					sku = strings.ToUpper(m[1])
				}
			}
			entry, ok := skuCatalog[sku]
			if !ok {
				entry = skuCatalog["MTR-SV400"]
			}
			qty := extractInt(reQty, userPrompt, 20)
			supplier := entry.Supplier
			if s := extractQuotedOrField(userPrompt, "供应商："); s != "" {
				supplier = s
			}
			dept := "供应链采购部"
			if d := extractQuotedOrField(userPrompt, "部门："); d != "" {
				dept = d
			}
			prNo := fmt.Sprintf("PR-2026-%04d", 44+(time.Now().Unix()%900))
			argsJSON, _ := json.Marshal(map[string]any{
				"pr_no":      prNo,
				"sku":        entry.SKU,
				"item_name":  entry.Name,
				"qty":        qty,
				"supplier":   supplier,
				"total_cny":  float64(qty) * entry.Price,
				"department": dept,
				"applicant":  "体验工作台用户",
				"status":     "待审批",
			})
			return []plannedCall{{Name: writeTool, Args: string(argsJSON)}}
		}
	}

	// 2b) Gitea 新建研发工单
	if (strings.Contains(q, "提一条") || strings.Contains(q, "新建") || strings.Contains(q, "登记") || strings.Contains(q, "创建")) &&
		(strings.Contains(q, "研发工单") || strings.Contains(q, "回归") || strings.Contains(q, "gitea") || strings.Contains(q, "issue") || activeApp == "gitea-ops") {
		if writeTool := findToolBySubstr(tools, "gitea-rd__create_issue"); writeTool != "" {
			repo := "erp-procurement-service"
			if strings.Contains(q, "finance-reconcile-jobs") {
				repo = "finance-reconcile-jobs"
			} else if strings.Contains(q, "it-ops-runbooks") {
				repo = "it-ops-runbooks"
			}
			title := extractQuotedOrField(userPrompt, "标题：")
			if title == "" {
				title = fmt.Sprintf("【回归验证】采购溢价 +5%% 红线修复上线前核验 (%s)", time.Now().Format("15:04"))
			}
			body := extractQuotedOrField(userPrompt, "说明：")
			if body == "" {
				body = "由内功台桌面端经写前人工确认自动创建：\n\n1. 核验 `quote_guard.go` 已启用 `MaxPremiumPct = 5.0%`；\n2. 复测宏达工控贸易 `+8.4%` 报价是否可靠标红拦截；\n3. 确认与 NocoDB《供应商比价单》联动无异常。"
			}
			argsJSON, _ := json.Marshal(map[string]any{
				"owner": "xinghe-dev",
				"repo":  repo,
				"title": title,
				"body":  body,
			})
			return []plannedCall{{Name: writeTool, Args: string(argsJSON)}}
		}
	}

	// 2c) 差旅提交报销单
	if (strings.Contains(q, "提交") || strings.Contains(q, "报销单")) &&
		(strings.Contains(q, "提交一张报销单") || strings.Contains(q, "提交刚才算的") || strings.Contains(q, "确认提交")) &&
		activeApp == "travel-expense" {
		if writeTool := findToolBySubstr(tools, "demo-travel__create_claim"); writeTool != "" {
			tc := computeTravel(userPrompt)
			argsJSON, _ := json.Marshal(map[string]any{
				"applicant": "体验工作台用户",
				"city":      tc.City,
				"days":      tc.Days,
				"amount":    tc.TotalReimb,
				"reason":    fmt.Sprintf("前往%s出差 %d 天客户项目交付（按制度测算可报金额）", tc.City, tc.Days),
			})
			return []plannedCall{{Name: writeTool, Args: string(argsJSON)}}
		}
	}

	// 2d) IT 服务台新建工单
	if (strings.Contains(q, "建一张工单") || strings.Contains(q, "我要报修") || strings.Contains(q, "提交 it 工单")) &&
		(activeApp == "it-service-desk" || strings.Contains(q, "报修")) {
		if writeTool := findToolBySubstr(tools, "demo-itsm__create_ticket"); writeTool != "" {
			argsJSON, _ := json.Marshal(map[string]any{
				"requester": "体验工作台用户",
				"title":     "macOS 客户端连接内网 VPN 提示 TLS 证书过期",
				"category":  "网络与VPN",
				"priority":  "高",
				"detail":    "已按排障步骤核对系统时间并重启客户端，仍提示 ERR_CERT_DATE_INVALID，申请下发新版企业 CA 证书。",
			})
			return []plannedCall{{Name: writeTool, Args: string(argsJSON)}}
		}
	}

	// 2e) CRM 记拜访纪要
	if (strings.Contains(q, "记一下纪要") || strings.Contains(q, "记一条拜访") || strings.Contains(q, "记录拜访")) &&
		(activeApp == "customer-brief" || strings.Contains(q, "拜访")) {
		if writeTool := findToolBySubstr(tools, "demo-crm__log_visit"); writeTool != "" {
			argsJSON, _ := json.Marshal(map[string]any{
				"customer": "瑞丰银行",
				"visitor":  "体验工作台用户",
				"summary":  "已完成 Q4 续约技术对齐：客户重点关注私有化零密钥托管与写操作人工审批审计能力，约定下周三安排 POC 验收。",
			})
			return []plannedCall{{Name: writeTool, Args: string(argsJSON)}}
		}
	}

	// 3) 跨 5 系统并发经营巡检（高管驾驶舱）
	if activeApp == "exec-governance-hub" || strings.Contains(q, "早会") || strings.Contains(q, "跨 5 系统") || strings.Contains(q, "经营") {
		var calls []plannedCall
		addIfFound(&calls, "nocodb-erp__list_inventory", `{"limit":25}`)
		addIfFound(&calls, "gitea-rd__list_issues", `{"owner":"xinghe-dev","repo":"erp-procurement-service","state":"open","type":"issues"}`)
		addIfFound(&calls, "demo-travel__get_summary", `{}`)
		addIfFound(&calls, "demo-crm__list_renewals", `{"days":60}`)
		if len(calls) > 0 {
			return calls
		}
	}

	// 4) Gitea ↔ NocoDB 跨系统联合排障（P0 #1 溢价漏洞 + 代码 PR 联查）
	if (strings.Contains(q, "p0") || strings.Contains(q, "跨系统") || strings.Contains(q, "联合复盘") || strings.Contains(q, "溢价") && (strings.Contains(q, "pr") || strings.Contains(q, "修复") || strings.Contains(q, "缺陷") || strings.Contains(q, "故障"))) ||
		(activeApp == "gitea-ops" && (strings.Contains(q, "排障") || strings.Contains(q, "汇总") || strings.Contains(q, "复盘"))) {
		var calls []plannedCall
		addIfFound(&calls, "gitea-rd__list_pulls", `{"owner":"xinghe-dev","repo":"erp-procurement-service","state":"open"}`)
		addIfFound(&calls, "gitea-rd__list_issues", `{"owner":"xinghe-dev","repo":"erp-procurement-service","state":"open","type":"issues"}`)
		addIfFound(&calls, "nocodb-erp__list_supplier_quotes", `{"limit":25}`)
		if len(calls) > 0 {
			return calls
		}
	}

	// 5) NocoDB 采购风控与补货决策台
	if activeApp == "nocodb-erp-workbench" || strings.Contains(q, "nocodb") || strings.Contains(q, "比价") || strings.Contains(q, "报价") || strings.Contains(q, "库存") || strings.Contains(q, "缺货") || strings.Contains(q, "补货") || strings.Contains(q, "请购") || strings.Contains(q, "供应商") {
		var calls []plannedCall
		switch {
		case strings.Contains(q, "比价") || strings.Contains(q, "报价") || strings.Contains(q, "溢价"):
			addIfFound(&calls, "nocodb-erp__list_supplier_quotes", `{"limit":25}`)
			addIfFound(&calls, "nocodb-erp__list_inventory", `{"limit":25}`)
		case strings.Contains(q, "请购"):
			addIfFound(&calls, "nocodb-erp__list_purchase_requests", `{"limit":25}`)
			addIfFound(&calls, "nocodb-erp__list_supplier_quotes", `{"limit":25}`)
		default:
			addIfFound(&calls, "nocodb-erp__list_inventory", `{"limit":25}`)
			addIfFound(&calls, "nocodb-erp__list_supplier_quotes", `{"limit":25}`)
		}
		if len(calls) > 0 {
			return calls
		}
	}

	// 6) Gitea 研发效能与值班排障台
	if activeApp == "gitea-ops" || strings.Contains(q, "gitea") || strings.Contains(q, "pr") || strings.Contains(q, "pull") || strings.Contains(q, "评审") || strings.Contains(q, "提交") || strings.Contains(q, "commit") || strings.Contains(q, "仓库") || strings.Contains(q, "故障") {
		var calls []plannedCall
		repo := "erp-procurement-service"
		if strings.Contains(q, "finance-reconcile-jobs") {
			repo = "finance-reconcile-jobs"
		} else if strings.Contains(q, "it-ops-runbooks") {
			repo = "it-ops-runbooks"
		}
		switch {
		case strings.Contains(q, "pr") || strings.Contains(q, "评审") || strings.Contains(q, "变更") || strings.Contains(q, "diff"):
			addIfFound(&calls, "gitea-rd__list_pulls", fmt.Sprintf(`{"owner":"xinghe-dev","repo":%q,"state":"open"}`, repo))
			addIfFound(&calls, "gitea-rd__list_commits", fmt.Sprintf(`{"owner":"xinghe-dev","repo":%q,"limit":6}`, repo))
		case strings.Contains(q, "仓库") || strings.Contains(q, "总览"):
			addIfFound(&calls, "gitea-rd__list_repos", `{"limit":20}`)
			addIfFound(&calls, "gitea-rd__list_pulls", `{"owner":"xinghe-dev","repo":"erp-procurement-service","state":"open"}`)
		default:
			addIfFound(&calls, "gitea-rd__list_issues", fmt.Sprintf(`{"owner":"xinghe-dev","repo":%q,"state":"open","type":"issues"}`, repo))
			addIfFound(&calls, "gitea-rd__list_pulls", fmt.Sprintf(`{"owner":"xinghe-dev","repo":%q,"state":"open"}`, repo))
		}
		if len(calls) > 0 {
			return calls
		}
	}

	// 7) 差旅 / ITSM / CRM
	if activeApp == "travel-expense" || strings.Contains(q, "报销") || strings.Contains(q, "差旅") || strings.Contains(q, "出差") {
		var calls []plannedCall
		addIfFound(&calls, "demo-travel__list_claims", `{}`)
		addIfFound(&calls, "demo-travel__get_summary", `{}`)
		if len(calls) > 0 {
			return calls
		}
	}
	if activeApp == "it-service-desk" || strings.Contains(q, "vpn") || strings.Contains(q, "打印机") || strings.Contains(q, "工单") {
		var calls []plannedCall
		addIfFound(&calls, "demo-itsm__list_tickets", `{}`)
		addIfFound(&calls, "demo-itsm__get_summary", `{}`)
		if len(calls) > 0 {
			return calls
		}
	}
	if activeApp == "customer-brief" || strings.Contains(q, "客户") || strings.Contains(q, "拜访") || strings.Contains(q, "续约") || strings.Contains(q, "简报") {
		var calls []plannedCall
		addIfFound(&calls, "demo-crm__list_customers", `{}`)
		addIfFound(&calls, "demo-crm__list_renewals", `{"days":60}`)
		if len(calls) > 0 {
			return calls
		}
	}

	// 8) ⌘J 管理后台治理助手工具
	switch {
	case strings.Contains(q, "连接") || strings.Contains(q, "老系统") || strings.Contains(q, "erp"):
		if hasExact("ent_hub") {
			return []plannedCall{{Name: "ent_hub", Args: `{"action":"search","kind":"connection"}`}}
		}
	case strings.Contains(q, "应用") || strings.Contains(q, "市场") || strings.Contains(q, "插件") || strings.Contains(q, "工作台"):
		if hasExact("ent_hub_admin") {
			return []plannedCall{{Name: "ent_hub_admin", Args: `{"action":"market"}`}}
		}
		if hasExact("ent_hub") {
			return []plannedCall{{Name: "ent_hub", Args: `{"action":"search","kind":"app"}`}}
		}
	case strings.Contains(q, "部门") || strings.Contains(q, "组织") || strings.Contains(q, "架构"):
		if hasExact("ent_hub") {
			return []plannedCall{{Name: "ent_hub", Args: `{"action":"directory"}`}}
		}
	case strings.Contains(q, "审计") || strings.Contains(q, "日志") || strings.Contains(q, "audit"):
		if hasExact("ent_audit") {
			return []plannedCall{{Name: "ent_audit", Args: `{"action":"query","limit":10}`}}
		}
	case strings.Contains(q, "用户") || strings.Contains(q, "员工") || strings.Contains(q, "账号"):
		if hasExact("ent_users") {
			return []plannedCall{{Name: "ent_users", Args: `{"action":"list"}`}}
		}
	case strings.Contains(q, "模型") || strings.Contains(q, "额度") || strings.Contains(q, "配额"):
		if hasExact("ent_models") {
			return []plannedCall{{Name: "ent_models", Args: `{"action":"providers"}`}}
		}
	case strings.Contains(q, "巡检") || strings.Contains(q, "待办") || strings.Contains(q, "异常") || strings.Contains(q, "统计"):
		if hasExact("ent_stats") {
			return []plannedCall{{Name: "ent_stats", Args: `{"action":"attention"}`}}
		}
	}

	if hasExact("ent_hub") {
		return []plannedCall{{Name: "ent_hub", Args: `{"action":"search","kind":"connection"}`}}
	}
	if name := findToolBySubstr(tools, "nocodb-erp__list_inventory"); name != "" {
		return []plannedCall{{Name: name, Args: `{"limit":25}`}}
	}
	if name := findToolBySubstr(tools, "gitea-rd__list_issues"); name != "" {
		return []plannedCall{{Name: name, Args: `{"owner":"xinghe-dev","repo":"erp-procurement-service","state":"open","type":"issues"}`}}
	}
	return nil
}

func asSliceOfMaps(v any, nestedKey string) []map[string]any {
	if arr, ok := v.([]any); ok {
		var out []map[string]any
		for _, item := range arr {
			if m, ok := item.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	}
	if m, ok := v.(map[string]any); ok {
		if nestedKey != "" {
			if sub, exists := m[nestedKey]; exists {
				return asSliceOfMaps(sub, "")
			}
		}
		for _, k := range []string{"list", "items", "data", "assets", "records"} {
			if sub, exists := m[k]; exists {
				if out := asSliceOfMaps(sub, ""); len(out) > 0 {
					return out
				}
			}
		}
	}
	return nil
}

func strField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if strings.Contains(k, ".") {
			parts := strings.Split(k, ".")
			var cur any = m
			for _, p := range parts {
				cm, ok := cur.(map[string]any)
				if !ok {
					cur = nil
					break
				}
				cur = cm[p]
			}
			if cur != nil {
				s := strings.TrimSpace(fmt.Sprint(cur))
				if s != "" && s != "<nil>" {
					return s
				}
			}
			continue
		}
		if v, ok := m[k]; ok && v != nil {
			s := strings.TrimSpace(fmt.Sprint(v))
			if s != "" && s != "<nil>" {
				return s
			}
		}
	}
	return ""
}

func numField(m map[string]any, keys ...string) float64 {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			switch n := v.(type) {
			case float64:
				return n
			case int:
				return float64(n)
			case string:
				if f, err := strconv.ParseFloat(n, 64); err == nil {
					return f
				}
			}
		}
	}
	return 0
}

func planWorkbenchFollowUp(activeApp string, results []toolResultEntry, tools []openAITool) []plannedCall {
	wbTool := findToolBySubstr(tools, "ent_workbench")
	if wbTool == "" || activeApp == "" || len(results) == 0 {
		return nil
	}
	var calls []plannedCall
	var blocks []map[string]any

	for _, r := range results {
		tn := r.ToolName
		switch {
		case strings.Contains(tn, "create_purchase_request"):
			if m, ok := r.Parsed.(map[string]any); ok {
				prNo := strField(m, "pr_no")
				if prNo == "" {
					prNo = "新请购单"
				}
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("✅ 已通过写前人工确认并实时写入 NocoDB：%s（可切至「NocoDB 实时原库」标签页刷新验真）", prNo)},
					map[string]any{
						"type":    "table",
						"columns": []string{"请购单号", "物料", "数量", "供应商", "状态"},
						"rows": [][]string{{
							prNo,
							strField(m, "item_name", "sku"),
							strField(m, "qty"),
							strField(m, "supplier"),
							strField(m, "status"),
						}},
					},
				)
			}
		case strings.Contains(tn, "create_issue"):
			if m, ok := r.Parsed.(map[string]any); ok {
				num := strField(m, "number")
				title := strField(m, "title")
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("✅ 已通过写前人工确认并在 Gitea 1.22 创建工单 #%s：%s（可切至「Gitea 源码与 PR」标签页刷新验真）", num, title)},
				)
			}
		case strings.Contains(tn, "list_inventory"):
			rows := asSliceOfMaps(r.Parsed, "list")
			var tbl [][]string
			urgent := 0
			for _, row := range rows {
				st := strField(row, "status")
				if strings.Contains(st, "缺货") || strings.Contains(st, "低于") {
					urgent++
				}
				if len(tbl) < 6 {
					tbl = append(tbl, []string{
						strField(row, "sku"),
						strField(row, "item_name"),
						fmt.Sprintf("%.0f / %.0f", numField(row, "stock"), numField(row, "safety_min")),
						st,
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("NocoDB 实时库存巡检：共监控 %d 项物料，其中 %d 项触发库存告警。", len(rows), urgent)},
					map[string]any{"type": "table", "columns": []string{"SKU", "物料", "库存/安全线", "状态"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_supplier_quotes"):
			rows := asSliceOfMaps(r.Parsed, "list")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						strField(row, "supplier"),
						strField(row, "sku"),
						fmt.Sprintf("¥%.0f (%s)", numField(row, "quote_cny"), strField(row, "diff_label")),
						strField(row, "flag"),
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": "NocoDB 供应商比价红标核查（重点关注宏达工控贸易 +8.4% 溢价预警）："},
					map[string]any{"type": "table", "columns": []string{"供应商", "SKU", "报价与偏差", "风控结论"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_pulls"):
			rows := asSliceOfMaps(r.Parsed, "")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						"#" + strField(row, "number"),
						strField(row, "title"),
						strField(row, "head.ref"),
						strField(row, "state"),
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("Gitea 1.22 待评审 PR（共 %d 个）：", len(rows))},
					map[string]any{"type": "table", "columns": []string{"PR", "标题", "分支", "状态"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_issues"):
			rows := asSliceOfMaps(r.Parsed, "")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						"#" + strField(row, "number"),
						strField(row, "title"),
						strField(row, "comments") + " 评论",
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("Gitea 1.22 活跃故障与需求工单（共 %d 条）：", len(rows))},
					map[string]any{"type": "table", "columns": []string{"单号", "标题", "讨论"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_claims"):
			rows := asSliceOfMaps(r.Parsed, "items")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						strField(row, "id"),
						strField(row, "city"),
						fmt.Sprintf("¥%.0f", numField(row, "amount")),
						strField(row, "status"),
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("差旅报销单核查（共 %d 张）：", len(rows))},
					map[string]any{"type": "table", "columns": []string{"单号", "城市", "金额", "状态"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_tickets"):
			rows := asSliceOfMaps(r.Parsed, "items")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						strField(row, "id"),
						strField(row, "title"),
						strField(row, "priority"),
						strField(row, "status"),
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("IT 服务台工单与排障摘要（共 %d 条）：", len(rows))},
					map[string]any{"type": "table", "columns": []string{"单号", "问题", "优先级", "状态"}, "rows": tbl},
				)
			}
		case strings.Contains(tn, "list_renewals") || strings.Contains(tn, "list_customers"):
			rows := asSliceOfMaps(r.Parsed, "items")
			var tbl [][]string
			for _, row := range rows {
				if len(tbl) < 5 {
					tbl = append(tbl, []string{
						strField(row, "name"),
						fmt.Sprintf("¥%.0f", numField(row, "arr")),
						strField(row, "risk"),
						strField(row, "renew_at", "stage"),
					})
				}
			}
			if len(tbl) > 0 {
				blocks = append(blocks,
					map[string]any{"type": "text", "text": fmt.Sprintf("CRM 客户与 60 天续约风险雷达（共 %d 家）：", len(rows))},
					map[string]any{"type": "table", "columns": []string{"客户", "年合同额", "风险", "续约/阶段"}, "rows": tbl},
				)
			}
		}
		if len(blocks) >= 6 {
			break
		}
	}

	if len(blocks) > 0 {
		boardArgs, _ := json.Marshal(map[string]any{
			"action": "board",
			"app":    activeApp,
			"blocks": blocks,
		})
		calls = append(calls, plannedCall{Name: wbTool, Args: string(boardArgs)})
	}

	// 如果是 Gitea 值班排障台，顺带把已完成核查的 SOP 步骤勾上！
	if activeApp == "gitea-ops" {
		var done []string
		for _, r := range results {
			if strings.Contains(r.ToolName, "list_issues") {
				done = append(done, "check-issue")
			}
			if strings.Contains(r.ToolName, "list_pulls") || strings.Contains(r.ToolName, "list_commits") {
				done = append(done, "check-pr")
			}
			if strings.Contains(r.ToolName, "nocodb-erp") {
				done = append(done, "verify-nocodb")
			}
			if strings.Contains(r.ToolName, "create_issue") {
				done = append(done, "file-regression")
			}
		}
		if len(done) > 0 {
			chkArgs, _ := json.Marshal(map[string]any{
				"action": "checklist",
				"app":    "gitea-ops",
				"title":  "P0 采购风控值班排查 SOP",
				"done":   done,
			})
			calls = append(calls, plannedCall{Name: wbTool, Args: string(chkArgs)})
		}
	}

	return calls
}

func renderRowSummary(row map[string]any) string {
	var parts []string
	preferred := []string{"title", "name", "display_name", "username", "slug", "pr_no", "sku", "item_name", "supplier", "diff_label", "flag", "action", "target", "department", "status", "state", "number", "applicant", "city", "amount", "risk"}
	seen := map[string]bool{}
	for _, fld := range preferred {
		if fv, exists := row[fld]; exists && fv != nil {
			s := fmt.Sprint(fv)
			if s != "" && s != "<nil>" && len(s) < 80 {
				parts = append(parts, fmt.Sprintf("%s=%s", fld, s))
				seen[fld] = true
			}
		}
	}
	if len(parts) == 0 {
		keys := make([]string, 0, len(row))
		for k := range row {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if seen[k] || strings.HasPrefix(k, "nc_") || k == "CreatedAt" || k == "UpdatedAt" {
				continue
			}
			if fv := row[k]; fv != nil {
				s := fmt.Sprint(fv)
				if s != "" && len(s) < 60 {
					parts = append(parts, fmt.Sprintf("%s=%s", k, s))
				}
			}
			if len(parts) >= 5 {
				break
			}
		}
	}
	return strings.Join(parts, " · ")
}

func renderStructuredReply(userPrompt, activeApp string, results []toolResultEntry, workbenchUpdated bool) string {
	var b strings.Builder

	// 特殊场景：差旅计算器
	if isTravelCalcPrompt(strings.ToLower(userPrompt)) && len(results) == 0 {
		tc := computeTravel(userPrompt)
		role := "普通员工"
		if tc.IsManager {
			role = "经理及以上"
		}
		b.WriteString(fmt.Sprintf("已按《差旅费管理办法》完成 **%s（%s · %s）%d 天出差** 报销测算，结论已同步至右侧「计算结果」AI 看板：\n\n", tc.City, tc.Tier, role, tc.Days))
		b.WriteString("| 报销项目 | 制度标准（出处） | 实际发生 | 可报金额 | 超标自理 |\n")
		b.WriteString("|---|---|---:|---:|---:|\n")
		b.WriteString(fmt.Sprintf("| 住宿费（%d 晚） | ¥%.0f/晚（制度·住宿） | ¥%.0f/晚 | **¥%.2f** | ¥%.2f |\n", tc.Nights, tc.HotelCap, tc.HotelRate, tc.HotelReimb, tc.HotelSelf))
		b.WriteString(fmt.Sprintf("| 伙食补助（%d 天） | ¥%.0f/天包干（制度·伙食） | 包干免票 | **¥%.2f** | ¥0.00 |\n", tc.Days, tc.MealPerDay, tc.MealTotal))
		b.WriteString(fmt.Sprintf("| 市内交通（%d 天） | ¥50/天包干（制度·市内交通） | 包干免票 | **¥%.2f** | ¥0.00 |\n", tc.Days, tc.TransitTotal))
		b.WriteString(fmt.Sprintf("| 往返交通 | 按制度舱位/座席（制度·交通） | ¥%.2f | **¥%.2f** | ¥0.00 |\n", tc.Fare, tc.Fare))
		b.WriteString(fmt.Sprintf("| **合计** | **《差旅费管理办法》** | — | **¥%.2f** | **¥%.2f** |\n\n", tc.TotalReimb, tc.TotalSelf))
		if tc.HotelSelf > 0 {
			b.WriteString(fmt.Sprintf("> ⚠️ 住宿每晚超出 %s上限 ¥%.0f，超标部分 **¥%.2f** 需员工自理。\n\n", tc.Tier, tc.HotelRate-tc.HotelCap, tc.HotelSelf))
		}
		b.WriteString("如需直接入账，可点击右侧快捷按钮 **「提交刚才算的」**（将触发**写前人工确认**后提交至企业差旅系统）。")
		return b.String()
	}

	if len(results) == 0 && workbenchUpdated && activeApp == "onboarding-buddy" {
		return "✅ 已在右侧 **「第一周清单」** 中为你勾选对应完成项！\n\n如果还有其他入职事项（考勤休假、VPN 开通、首次报销）可以随时告诉我，我会同步把结论写入「答案与出处」看板。"
	}

	if len(results) == 0 {
		return fmt.Sprintf("收到你的请求：「%s」。\n\n你现在正处于 **内功台（DSH Neigong）全栈实景体验环境**，已零改源码真实接入：\n1. **官方原版 NocoDB**（采购库存预警 / 供应商比价 / 请购申请多维库，服务端加密托管 `xc-token`）；\n2. **官方原版 Gitea 1.22**（3 个真实代码仓库、带代码 Diff 的 PR、13 条故障单，服务端加密托管 PAT）；\n3. **企业差旅 / IT 服务台 / CRM** 三套业务工作台。\n\n直接点击右侧面板的**快捷按钮、表格行操作或提交表单**，即可体验「实时查真库 → 写前人工审批 → 真数据落库 + AI 看板同步更新」完整闭环！", strings.TrimSpace(userPrompt))
	}

	b.WriteString("已通过 **内功台服务端受控 MCP 网关** 实时拉取业务系统数据（员工端零密钥落地）：\n\n")

	for _, r := range results {
		tn := r.ToolName
		switch {
		case strings.Contains(tn, "create_purchase_request"):
			if m, ok := r.Parsed.(map[string]any); ok {
				b.WriteString("### ✅ NocoDB 采购请购单已真实写入\n\n")
				b.WriteString(fmt.Sprintf("- **请购单号**：`%s`\n", strField(m, "pr_no")))
				b.WriteString(fmt.Sprintf("- **物料与数量**：%s（`%s`）× **%s**\n", strField(m, "item_name"), strField(m, "sku"), strField(m, "qty")))
				b.WriteString(fmt.Sprintf("- **优选供应商**：%s · 合计 **¥%.2f**\n", strField(m, "supplier"), numField(m, "total_cny")))
				b.WriteString(fmt.Sprintf("- **审批状态**：`%s`（写入记录已自动留痕至内功台审计日志）\n\n", strField(m, "status")))
				b.WriteString("> 🔍 **立即对照验真**：切换到右侧 **「NocoDB 实时原库」** 标签页刷新《采购请购申请》表，或点击下方「采购请购申请单」右上角刷新图标，即可亲眼看到刚刚写入的新记录！\n\n")
				continue
			}
		case strings.Contains(tn, "create_issue"):
			if m, ok := r.Parsed.(map[string]any); ok {
				b.WriteString("### ✅ Gitea 1.22 研发工单已真实创建\n\n")
				b.WriteString(fmt.Sprintf("- **工单编号**：`#%s`\n", strField(m, "number")))
				b.WriteString(fmt.Sprintf("- **标题**：%s\n", strField(m, "title")))
				if u := strField(m, "html_url"); u != "" {
					b.WriteString(fmt.Sprintf("- **Gitea 链接**：%s\n", u))
				}
				b.WriteString("\n> 🔍 **立即对照验真**：切换到右侧 **「Gitea 源码与 PR」** 标签页查看 Issues 列表，即可看到刚刚经你人工批准后落库的真实工单！\n\n")
				continue
			}
		case strings.Contains(tn, "create_claim"):
			if m, ok := r.Parsed.(map[string]any); ok {
				b.WriteString(fmt.Sprintf("### ✅ 差旅报销单已提交：`%s`\n- 城市：%s（%s 天） · 金额：**¥%.2f** · 状态：`%s`\n\n", strField(m, "id"), strField(m, "city"), strField(m, "days"), numField(m, "amount"), strField(m, "status")))
				continue
			}
		case strings.Contains(tn, "create_ticket"):
			if m, ok := r.Parsed.(map[string]any); ok {
				b.WriteString(fmt.Sprintf("### ✅ IT 服务台工单已创建：`%s`\n- 问题：%s · 优先级：`%s` · 状态：`%s`\n\n", strField(m, "id"), strField(m, "title"), strField(m, "priority"), strField(m, "status")))
				continue
			}
		case strings.Contains(tn, "log_visit"):
			b.WriteString("### ✅ CRM 客户拜访纪要已真实写入\n已通过写前确认归档至企业 CRM 并记入操作审计日志。\n\n")
			continue
		case strings.Contains(tn, "list_inventory"):
			rows := asSliceOfMaps(r.Parsed, "list")
			if len(rows) > 0 {
				b.WriteString("### 📊 NocoDB《采购库存预警》实时快照\n\n")
				b.WriteString("| 物料编码 | 物料名称 | 当前库存 | 安全线 | 历史均价 | 仓库 | 状态 |\n|---|---|---:|---:|---:|---|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| `%s` | %s | %.0f | %.0f | ¥%.0f | %s | **%s** |\n",
						strField(row, "sku"), strField(row, "item_name"), numField(row, "stock"), numField(row, "safety_min"), numField(row, "avg_price_cny"), strField(row, "warehouse"), strField(row, "status")))
				}
				b.WriteString("\n**补货优先级建议**：优先处理华东一号仓紧急缺货的 `MTR-SV400`（余 6 / 安全线 25）与 `PLC-FX5U`（余 4 / 安全线 15）。\n\n")
				continue
			}
		case strings.Contains(tn, "list_supplier_quotes"):
			rows := asSliceOfMaps(r.Parsed, "list")
			if len(rows) > 0 {
				b.WriteString("### 💰 NocoDB《供应商比价单》与溢价红标核查\n\n")
				b.WriteString("| 供应商 | SKU | 报价 | 偏差 | 交期 | 评级 | 风控结论 |\n|---|---|---:|---|---:|---|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| %s | `%s` | ¥%.0f | **%s** | %.0f 天 | %s | %s |\n",
						strField(row, "supplier"), strField(row, "sku"), numField(row, "quote_cny"), strField(row, "diff_label"), numField(row, "lead_days"), strField(row, "rating"), strField(row, "flag")))
				}
				b.WriteString("\n> 🚨 **风控红标告警**：**宏达工控贸易** 对 `MTR-SV400` 报价 ¥1,973（溢价 **+8.4%**，超过 +5% 制度红线）；建议选用 **华东精工机电（¥1,760，-3.3%，A+ 评级）** 发起补货请购。\n\n")
				continue
			}
		case strings.Contains(tn, "list_purchase_requests"):
			rows := asSliceOfMaps(r.Parsed, "list")
			if len(rows) > 0 {
				b.WriteString("### 📝 NocoDB《采购请购申请》实时列表\n\n")
				b.WriteString("| 请购单号 | SKU | 物料 | 数量 | 供应商 | 合计金额 | 状态 |\n|---|---|---|---:|---|---:|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| `%s` | `%s` | %s | %.0f | %s | ¥%.0f | **%s** |\n",
						strField(row, "pr_no"), strField(row, "sku"), strField(row, "item_name"), numField(row, "qty"), strField(row, "supplier"), numField(row, "total_cny"), strField(row, "status")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "list_pulls"):
			rows := asSliceOfMaps(r.Parsed, "")
			if len(rows) > 0 {
				b.WriteString("### 🦊 Gitea 1.22 待评审 PR（含代码修复）\n\n")
				b.WriteString("| PR | 标题 | 分支 | 状态 |\n|---|---|---|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| `#%s` | %s | `%s` | **%s** |\n",
						strField(row, "number"), strField(row, "title"), strField(row, "head.ref"), strField(row, "state")))
				}
				b.WriteString("\n> 💡 关键修复定位：`fix/quote-guard-threshold` 已将 `internal/pricing/quote_guard.go` 中的硬编码 `10.0%` 修正为 `MaxPremiumPct = 5.0%`，并补充 `+8.4%` 宏达工控回归单测。\n\n")
				continue
			}
		case strings.Contains(tn, "list_issues"):
			rows := asSliceOfMaps(r.Parsed, "")
			if len(rows) > 0 {
				b.WriteString("### 🛠 Gitea 1.22 活跃故障与需求工单\n\n")
				b.WriteString("| 单号 | 标题 | 评论数 | 状态 |\n|---|---|---:|---|\n")
				limit := len(rows)
				if limit > 6 {
					limit = 6
				}
				for i := 0; i < limit; i++ {
					row := rows[i]
					b.WriteString(fmt.Sprintf("| `#%s` | %s | %s | %s |\n",
						strField(row, "number"), strField(row, "title"), strField(row, "comments"), strField(row, "state")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "list_commits"):
			rows := asSliceOfMaps(r.Parsed, "")
			if len(rows) > 0 {
				b.WriteString("### 📜 最近代码提交记录\n\n")
				for i, row := range rows {
					if i >= 6 {
						break
					}
					msg := strings.Split(strField(row, "commit.message"), "\n")[0]
					b.WriteString(fmt.Sprintf("- `%s` — %s（%s）\n", strField(row, "sha")[:min(7, len(strField(row, "sha")))], msg, strField(row, "commit.author.name")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "list_claims"):
			rows := asSliceOfMaps(r.Parsed, "items")
			if len(rows) > 0 {
				b.WriteString("### 🧳 企业差旅报销单核查\n\n| 单号 | 城市 | 天数 | 金额 | 状态 | 风险提示 |\n|---|---|---:|---:|---|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| `%s` | %s | %.0f | ¥%.0f | %s | %s |\n",
						strField(row, "id"), strField(row, "city"), numField(row, "days"), numField(row, "amount"), strField(row, "status"), strField(row, "flags")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "list_tickets"):
			rows := asSliceOfMaps(r.Parsed, "items")
			if len(rows) > 0 {
				b.WriteString("### 🖥 IT 服务台工单状态\n\n| 单号 | 标题 | 优先级 | 处理人 | 状态 |\n|---|---|---|---|---|\n")
				for _, row := range rows {
					b.WriteString(fmt.Sprintf("| `%s` | %s | %s | %s | %s |\n",
						strField(row, "id"), strField(row, "title"), strField(row, "priority"), strField(row, "assignee"), strField(row, "status")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "list_renewals") || strings.Contains(tn, "list_customers"):
			rows := asSliceOfMaps(r.Parsed, "items")
			if len(rows) > 0 {
				b.WriteString("### 🤝 CRM 客户与 60 天续约风险\n\n| 客户 | 年合同额 | 续约日期 | 风险等级 | 风险原因/阶段 |\n|---|---:|---|---|---|\n")
				for i, row := range rows {
					if i >= 6 {
						break
					}
					b.WriteString(fmt.Sprintf("| **%s** | ¥%.0f | %s | **%s** | %s |\n",
						strField(row, "name"), numField(row, "arr"), strField(row, "renew_at"), strField(row, "risk"), strField(row, "risk_reason", "stage")))
				}
				b.WriteString("\n")
				continue
			}
		case strings.Contains(tn, "get_summary"):
			if m, ok := r.Parsed.(map[string]any); ok {
				b.WriteString("### 📈 实时汇总指标\n")
				keys := make([]string, 0, len(m))
				for k := range m {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for _, k := range keys {
					b.WriteString(fmt.Sprintf("- **%s**：`%v`\n", k, m[k]))
				}
				b.WriteString("\n")
				continue
			}
		}

		// 兜底摘要（⌘J 管理助手等）
		if r.Parsed != nil {
			rows := asSliceOfMaps(r.Parsed, "")
			if len(rows) > 0 {
				b.WriteString(fmt.Sprintf("### 实时返回（`%s`，共 %d 条）\n", tn, len(rows)))
				for i, row := range rows {
					if i >= 8 {
						break
					}
					if line := renderRowSummary(row); line != "" {
						b.WriteString("- " + line + "\n")
					}
				}
				b.WriteString("\n")
				continue
			}
		}
		snippet := strings.TrimSpace(r.Raw)
		if len(snippet) > 400 {
			snippet = snippet[:400] + "…"
		}
		b.WriteString(fmt.Sprintf("- `%s`：`%s`\n\n", tn, snippet))
	}

	if workbenchUpdated {
		b.WriteString("---\n> ✨ **工作台已联动更新**：本轮实时分析结果已写入右侧 **「AI 看板」**（值班排障台同步勾选了已核查的 SOP 步骤）。如需体验**写前人工确认 + 真实落库**，试试点击右侧表单或直接说 **「帮我起草一条 20 台 MTR-SV400 的补货请购单」** / **「提一条上线前回归验证工单」**。")
	} else {
		b.WriteString("---\n> 💡 **体验站说明**：当前由内功台内置零成本演示模型驱动，所有数据均实时拉取自本机独立运行的 **官方原版 NocoDB** 与 **官方原版 Gitea 1.22**（零改源码 · 零密钥落地）。")
	}
	return b.String()
}

func streamToolCalls(w http.ResponseWriter, model string, calls []plannedCall) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	flusher, _ := w.(http.Flusher)
	now := time.Now().Unix()

	tcs := make([]map[string]any, 0, len(calls))
	for i, c := range calls {
		tcs = append(tcs, map[string]any{
			"index": i,
			"id":    fmt.Sprintf("call_demo_%d_%d", now%10000, i+1),
			"type":  "function",
			"function": map[string]string{
				"name":      c.Name,
				"arguments": c.Args,
			},
		})
	}
	deltaChunk := map[string]any{
		"id":      fmt.Sprintf("chatcmpl-demo-tool-%d", now),
		"object":  "chat.completion.chunk",
		"created": now,
		"model":   model,
		"choices": []map[string]any{{
			"index": 0,
			"delta": map[string]any{
				"role":       "assistant",
				"tool_calls": tcs,
			},
			"finish_reason": nil,
		}},
	}
	doneChunk := map[string]any{
		"id":      fmt.Sprintf("chatcmpl-demo-tool-%d", now),
		"object":  "chat.completion.chunk",
		"created": now,
		"model":   model,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{},
			"finish_reason": "tool_calls",
		}},
		"usage": map[string]int{"prompt_tokens": 140, "completion_tokens": 36 * len(calls), "total_tokens": 140 + 36*len(calls)},
	}
	b1, _ := json.Marshal(deltaChunk)
	b2, _ := json.Marshal(doneChunk)
	_, _ = fmt.Fprintf(w, "data: %s\n\ndata: %s\n\ndata: [DONE]\n\n", b1, b2)
	if flusher != nil {
		flusher.Flush()
	}
}

func writeNonStreamToolCalls(w http.ResponseWriter, model string, calls []plannedCall) {
	now := time.Now().Unix()
	tcs := make([]map[string]any, 0, len(calls))
	for i, c := range calls {
		tcs = append(tcs, map[string]any{
			"id":   fmt.Sprintf("call_demo_%d_%d", now%10000, i+1),
			"type": "function",
			"function": map[string]string{
				"name":      c.Name,
				"arguments": c.Args,
			},
		})
	}
	writeJSON(w, 200, map[string]any{
		"id":      fmt.Sprintf("chatcmpl-demo-tool-%d", now),
		"object":  "chat.completion",
		"created": now,
		"model":   model,
		"choices": []map[string]any{{
			"index": 0,
			"message": map[string]any{
				"role":       "assistant",
				"content":    "",
				"tool_calls": tcs,
			},
			"finish_reason": "tool_calls",
		}},
		"usage": map[string]int{"prompt_tokens": 140, "completion_tokens": 36 * len(calls), "total_tokens": 140 + 36*len(calls)},
	})
}

func streamTextReply(w http.ResponseWriter, model, text string) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	flusher, _ := w.(http.Flusher)
	runes := []rune(text)
	step := 18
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
		time.Sleep(8 * time.Millisecond)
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

var activeProxy *realLLMProxy

func handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": map[string]string{"message": "failed to read body"}})
		return
	}
	var req openAIChatReq
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeJSON(w, 400, map[string]any{"error": map[string]string{"message": "invalid json"}})
		return
	}
	model := req.Model
	if model == "" {
		model = "neigong-demo-assistant"
	}

	var fallbackNote string
	if activeProxy != nil {
		handled, note := activeProxy.tryHandle(w, r, rawBody, req)
		if handled {
			return
		}
		fallbackNote = note
	}

	lastUserIdx := -1
	var lastUserText string
	for i, m := range req.Messages {
		if m.Role == "user" {
			lastUserIdx = i
			lastUserText = msgText(m.Content)
		}
	}

	activeApp := detectActiveApp(req.Messages, lastUserText)

	// 映射本轮所有 tool_call_id -> tool name
	callNameByID := map[string]string{}
	var bizResults []toolResultEntry
	workbenchUpdated := false

	if lastUserIdx >= 0 {
		for i := lastUserIdx + 1; i < len(req.Messages); i++ {
			m := req.Messages[i]
			if m.Role == "assistant" {
				for _, tc := range m.ToolCalls {
					callNameByID[tc.ID] = tc.Function.Name
				}
			} else if m.Role == "tool" {
				tname := m.Name
				if tname == "" {
					tname = callNameByID[m.ToolCallID]
				}
				if strings.Contains(tname, "workbench") {
					workbenchUpdated = true
					continue
				}
				raw := msgText(m.Content)
				var parsed any
				_ = json.Unmarshal([]byte(raw), &parsed)
				bizResults = append(bizResults, toolResultEntry{
					ToolName: tname,
					Raw:      raw,
					Parsed:   parsed,
				})
			}
		}
	}

	// Round 0: 调用真实业务系统 MCP 工具（支持并发多工具与写前确认写工具）
	if len(bizResults) == 0 && !workbenchUpdated && len(req.Tools) > 0 {
		if calls := planRound0Calls(lastUserText, activeApp, req.Tools); len(calls) > 0 {
			if req.Stream {
				streamToolCalls(w, model, calls)
			} else {
				writeNonStreamToolCalls(w, model, calls)
			}
			return
		}
	}

	// Round 1: 业务数据已拿到且工作台尚未更新 → 自动写右侧 AI 看板 + 勾选 SOP 清单
	if len(bizResults) > 0 && !workbenchUpdated && len(req.Tools) > 0 {
		if wbCalls := planWorkbenchFollowUp(activeApp, bizResults, req.Tools); len(wbCalls) > 0 {
			if req.Stream {
				streamToolCalls(w, model, wbCalls)
			} else {
				writeNonStreamToolCalls(w, model, wbCalls)
			}
			return
		}
	}

	reply := renderStructuredReply(lastUserText, activeApp, bizResults, workbenchUpdated)
	if fallbackNote != "" {
		reply += "\n\n---\n> ℹ️ " + fallbackNote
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
	cfg := loadRealLLMConfig()
	activeProxy = newRealLLMProxy(cfg)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{
			"status":           "ok",
			"service":          "dsh-neigong-demo-llm",
			"real_llm_enabled": cfg.enabled(),
		})
	})
	mux.HandleFunc("GET /internal/budget", activeProxy.handleBudgetStatus)
	mux.HandleFunc("GET /v1/models", handleModels)
	mux.HandleFunc("POST /v1/chat/completions", handleChatCompletions)
	log.Printf("DSH Neigong internal demo-llm listening on %s (real_llm_enabled=%v model=%s global_daily_fen=%.0f)", addr, cfg.enabled(), cfg.Model, cfg.GlobalDailyFen)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}
