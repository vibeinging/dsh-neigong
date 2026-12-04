package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type LowStockItem struct {
	SKU        string  `json:"sku"`
	Name       string  `json:"name"`
	Spec       string  `json:"spec"`
	Stock      int     `json:"stock"`
	SafetyMin  int     `json:"safety_min"`
	Unit       string  `json:"unit"`
	AvgPrice   float64 `json:"avg_price_cny"`
	Warehouse  string  `json:"warehouse"`
	Department string  `json:"department"`
}

type POItem struct {
	PONo       string  `json:"po_no"`
	Supplier   string  `json:"supplier"`
	SKU        string  `json:"sku"`
	Name       string  `json:"name"`
	Qty        int     `json:"qty"`
	AmountCNY  float64 `json:"amount_cny"`
	ETA        string  `json:"eta"`
	Status     string  `json:"status"`
}

type SupplierQuote struct {
	Supplier   string  `json:"supplier"`
	SKU        string  `json:"sku"`
	Name       string  `json:"name"`
	QuoteCNY   float64 `json:"quote_cny"`
	AvgCNY     float64 `json:"hist_avg_cny"`
	DiffPct    float64 `json:"diff_pct"`
	LeadDays   int     `json:"lead_days"`
	Rating     string  `json:"rating"`
	Flag       string  `json:"flag"`
}

type PricePoint struct {
	Month  string  `json:"month"`
	SKU    string  `json:"sku"`
	AvgCNY float64 `json:"avg_price_cny"`
	Spend  float64 `json:"monthly_spend_cny"`
}

type PurchaseRequest struct {
	PRNo       string  `json:"pr_no"`
	SKU        string  `json:"sku"`
	ItemName   string  `json:"item_name"`
	Qty        int     `json:"qty"`
	Supplier   string  `json:"supplier"`
	UnitPrice  float64 `json:"unit_price_cny"`
	TotalCNY   float64 `json:"total_cny"`
	Department string  `json:"department"`
	CreatedBy  string  `json:"created_by"`
	Reason     string  `json:"reason"`
	Status     string  `json:"status"`
	CreatedAt  string  `json:"created_at"`
}

type AuditEntry struct {
	Time       string `json:"time"`
	Method     string `json:"method"`
	Path       string `json:"path"`
	AppID      string `json:"app_id"`
	UID        string `json:"uid"`
	Dept       string `json:"dept"`
	SigPrefix  string `json:"sig_prefix"`
	Verified   bool   `json:"verified"`
	StatusCode int    `json:"status_code"`
	Note       string `json:"note"`
}

type ERPStore struct {
	mu           sync.RWMutex
	secret       string
	appID        string
	lowStock     []LowStockItem
	inTransit    []POItem
	suppliers    []SupplierQuote
	priceHistory []PricePoint
	prs          []PurchaseRequest
	audits       []AuditEntry
	nextPRSeq    int
}

func newERPStore(secret, appID string) *ERPStore {
	now := time.Now().Format("2006-01-02 15:04:05")
	return &ERPStore{
		secret: secret,
		appID:  appID,
		lowStock: []LowStockItem{
			{SKU: "MTR-SV400", Name: "松下伺服电机 400W", Spec: "MSMF042L1U2M", Stock: 6, SafetyMin: 25, Unit: "台", AvgPrice: 1820, Warehouse: "华东一号仓", Department: "供应链采购部"},
			{SKU: "PLC-FX5U", Name: "三菱 PLC 主控模块", Spec: "FX5U-32MT/ES", Stock: 4, SafetyMin: 15, Unit: "套", AvgPrice: 2650, Warehouse: "华东一号仓", Department: "供应链采购部"},
			{SKU: "SCR-BS2005", Name: "上银滚珠丝杠", Spec: "R20-5T4-FSI", Stock: 11, SafetyMin: 30, Unit: "根", AvgPrice: 640, Warehouse: "苏州总装仓", Department: "供应链采购部"},
			{SKU: "SNS-OM24V", Name: "欧姆龙光电传感器", Spec: "E3Z-D61 2M", Stock: 18, SafetyMin: 60, Unit: "只", AvgPrice: 135, Warehouse: "苏州总装仓", Department: "制造工程部"},
			{SKU: "INV-FR820", Name: "工业变频器 3.7kW", Spec: "FR-E820-3.7K", Stock: 3, SafetyMin: 12, Unit: "台", AvgPrice: 2180, Warehouse: "华东一号仓", Department: "供应链采购部"},
		},
		inTransit: []POItem{
			{PONo: "PO-2026-1108", Supplier: "华东精工机电", SKU: "MTR-SV400", Name: "松下伺服电机 400W", Qty: 20, AmountCNY: 35600, ETA: "2026-12-08", Status: "在途"},
			{PONo: "PO-2026-1112", Supplier: "沪苏自动化配件", SKU: "PLC-FX5U", Name: "三菱 PLC 主控模块", Qty: 10, AmountCNY: 26200, ETA: "2026-12-10", Status: "报关清关中"},
			{PONo: "PO-2026-1119", Supplier: "昆山精密传动", SKU: "SCR-BS2005", Name: "上银滚珠丝杠", Qty: 40, AmountCNY: 25200, ETA: "2026-12-06", Status: "待入库质检"},
		},
		suppliers: []SupplierQuote{
			{Supplier: "华东精工机电（优选）", SKU: "MTR-SV400", Name: "松下伺服电机 400W", QuoteCNY: 1760, AvgCNY: 1820, DiffPct: -3.3, LeadDays: 3, Rating: "A+", Flag: "低于均价 3.3%，推荐采购"},
			{Supplier: "沪苏自动化配件", SKU: "MTR-SV400", Name: "松下伺服电机 400W", QuoteCNY: 1815, AvgCNY: 1820, DiffPct: -0.3, LeadDays: 5, Rating: "A", Flag: "接近历史均价"},
			{Supplier: "宏达工控贸易", SKU: "MTR-SV400", Name: "松下伺服电机 400W", QuoteCNY: 1973, AvgCNY: 1820, DiffPct: 8.4, LeadDays: 2, Rating: "B", Flag: "溢价 +8.4%（红标预警）"},
		},
		priceHistory: []PricePoint{
			{Month: "2026-07", SKU: "MTR-SV400", AvgCNY: 1850, Spend: 442000},
			{Month: "2026-08", SKU: "MTR-SV400", AvgCNY: 1835, Spend: 478000},
			{Month: "2026-09", SKU: "MTR-SV400", AvgCNY: 1825, Spend: 512000},
			{Month: "2026-10", SKU: "MTR-SV400", AvgCNY: 1810, Spend: 465000},
			{Month: "2026-11", SKU: "MTR-SV400", AvgCNY: 1805, Spend: 498000},
			{Month: "2026-12", SKU: "MTR-SV400", AvgCNY: 1795, Spend: 468000},
		},
		prs: []PurchaseRequest{
			{
				PRNo: "PR-2026-0041", SKU: "MTR-SV400", ItemName: "松下伺服电机 400W", Qty: 30,
				Supplier: "华东精工机电（优选）", UnitPrice: 1760, TotalCNY: 52800,
				Department: "供应链采购部", CreatedBy: "demo.lin.na",
				Reason: "Q4 产线备料补库（低于安全库存 25 台）", Status: "待审批", CreatedAt: now,
			},
			{
				PRNo: "PR-2026-0042", SKU: "PLC-FX5U", ItemName: "三菱 PLC 主控模块", Qty: 15,
				Supplier: "沪苏自动化配件", UnitPrice: 2620, TotalCNY: 39300,
				Department: "研发部", CreatedBy: "demo.zhao.lei",
				Reason: "二期测试工装扩容", Status: "已审批", CreatedAt: now,
			},
		},
		nextPRSeq: 43,
	}
}

func (s *ERPStore) addAudit(e AuditEntry) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.audits = append([]AuditEntry{e}, s.audits...)
	if len(s.audits) > 40 {
		s.audits = s.audits[:40]
	}
}

// verifySM3 按内功台 internal/sign 标准规则校验国密 SM3 签名：
// X-Auth-Code == SM3("rawBody=" + SM3(body) + "&secretKey=" + secret + "&x-app-id=" + appId + "&x-nonce=" + nonce + "&x-timestamp=" + ts + "&x-uid=" + uid)
func (s *ERPStore) verifySM3(r *http.Request, body []byte) (bool, AuditEntry) {
	appID := strings.TrimSpace(r.Header.Get("X-App-Id"))
	nonce := strings.TrimSpace(r.Header.Get("X-Nonce"))
	ts := strings.TrimSpace(r.Header.Get("X-Timestamp"))
	uid := strings.TrimSpace(r.Header.Get("X-Uid"))
	dept := strings.TrimSpace(r.Header.Get("X-Dept"))
	gotSig := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Auth-Code")))

	sigPrefix := gotSig
	if len(sigPrefix) > 16 {
		sigPrefix = sigPrefix[:16] + "…"
	}
	entry := AuditEntry{
		Time:      time.Now().Format("15:04:05"),
		Method:    r.Method,
		Path:      r.URL.Path,
		AppID:     appID,
		UID:       uid,
		Dept:      dept,
		SigPrefix: sigPrefix,
	}

	if appID == "" || appID != s.appID || nonce == "" || ts == "" || gotSig == "" {
		entry.Verified = false
		entry.StatusCode = http.StatusUnauthorized
		entry.Note = "缺少 SM3 必填头（x-app-id / x-nonce / x-timestamp / x-auth-code）"
		return false, entry
	}
	bodySum := sm3Hex(body)
	plain := fmt.Sprintf("rawBody=%s&secretKey=%s&x-app-id=%s&x-nonce=%s&x-timestamp=%s&x-uid=%s",
		bodySum, s.secret, appID, nonce, ts, uid)
	wantSig := sm3Hex([]byte(plain))
	if subtle.ConstantTimeCompare([]byte(gotSig), []byte(wantSig)) != 1 {
		entry.Verified = false
		entry.StatusCode = http.StatusUnauthorized
		entry.Note = "国密 SM3 签名不匹配（拒绝篡改或未授权调用）"
		return false, entry
	}
	entry.Verified = true
	entry.StatusCode = http.StatusOK
	entry.Note = "国密 SM3 验签通过（凭据由内功台服务端托管）"
	return true, entry
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *ERPStore) wrapERP(h func(http.ResponseWriter, *http.Request, []byte, *AuditEntry)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 256<<10))
		ok, entry := s.verifySM3(r, body)
		if !ok {
			s.addAudit(entry)
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error":   "SM3 signature verification failed",
				"message": entry.Note,
			})
			return
		}
		h(w, r, body, &entry)
		s.addAudit(entry)
	}
}

func main() {
	addr := envOr("ERP_ADDR", "0.0.0.0:9001")
	secret := envOr("ERP_SM3_SECRET", "xinghe-erp-v42-sm3-demo-secret-2026")
	appID := envOr("ERP_APP_ID", "neigong-erp-v42")
	store := newERPStore(secret, appID)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"status": "ok", "system": "xinghe-erp-v4.2"})
	})
	mux.HandleFunc("GET /openapi.yaml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
		_, _ = io.WriteString(w, erpOpenAPIYAML)
	})
	mux.HandleFunc("GET /api/public/state", func(w http.ResponseWriter, r *http.Request) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		writeJSON(w, 200, map[string]any{
			"system":        "星河 ERP V4.2（采购与库存传统老系统）",
			"app_id":        store.appID,
			"auth_protocol": "国密 SM3 动态签名（X-Auth-Code）+ X-Uid / X-Dept",
			"low_stock":     store.lowStock,
			"in_transit":    store.inTransit,
			"suppliers":     store.suppliers,
			"prs":           store.prs,
			"audits":        store.audits,
		})
	})

	// 6 个真实传统 ERP 接口（5 读 1 写，全部强制 SM3 验签）
	mux.HandleFunc("GET /erp/low-stock", store.wrapERP(func(w http.ResponseWriter, r *http.Request, _ []byte, e *AuditEntry) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		e.Note = fmt.Sprintf("查询低于安全库存物料（返回 %d 项）", len(store.lowStock))
		writeJSON(w, 200, map[string]any{"items": store.lowStock, "count": len(store.lowStock), "verified_by": "SM3"})
	}))
	mux.HandleFunc("GET /erp/po-in-transit", store.wrapERP(func(w http.ResponseWriter, r *http.Request, _ []byte, e *AuditEntry) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		e.Note = "查询在途采购单汇总（18 笔在途 / ¥286 万月度采购额）"
		writeJSON(w, 200, map[string]any{"total_in_transit": 18, "monthly_spend_cny": 2863000, "top_orders": store.inTransit})
	}))
	mux.HandleFunc("GET /erp/price-history", store.wrapERP(func(w http.ResponseWriter, r *http.Request, _ []byte, e *AuditEntry) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		e.Note = "查询近 6 个月采购均价基线（¥1,820/台）"
		writeJSON(w, 200, map[string]any{"sku": "MTR-SV400", "baseline_avg_cny": 1820, "history": store.priceHistory})
	}))
	mux.HandleFunc("GET /erp/suppliers", store.wrapERP(func(w http.ResponseWriter, r *http.Request, _ []byte, e *AuditEntry) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		e.Note = "查询 3 家供应商比价（含 +8.4% 溢价红标预警）"
		writeJSON(w, 200, map[string]any{"quotes": store.suppliers, "recommended": "华东精工机电（优选）", "potential_savings_cny": 9650})
	}))
	mux.HandleFunc("GET /erp/pr-status", store.wrapERP(func(w http.ResponseWriter, r *http.Request, _ []byte, e *AuditEntry) {
		store.mu.RLock()
		defer store.mu.RUnlock()
		e.Note = fmt.Sprintf("查询请购单状态（共 %d 单）", len(store.prs))
		writeJSON(w, 200, map[string]any{"requests": store.prs, "total": len(store.prs)})
	}))
	mux.HandleFunc("POST /erp/pr-draft", store.wrapERP(func(w http.ResponseWriter, r *http.Request, body []byte, e *AuditEntry) {
		var req struct {
			SKU        string `json:"sku"`
			Qty        int    `json:"qty"`
			Supplier   string `json:"supplier"`
			Reason     string `json:"reason"`
			Department string `json:"department"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			e.StatusCode = 400
			e.Note = "JSON 参数格式错误"
			writeJSON(w, 400, map[string]string{"error": "invalid json body"})
			return
		}
		if strings.TrimSpace(req.SKU) == "" {
			req.SKU = "MTR-SV400"
		}
		if req.Qty <= 0 {
			req.Qty = 20
		}
		if strings.TrimSpace(req.Supplier) == "" {
			req.Supplier = "华东精工机电（优选）"
		}
		if strings.TrimSpace(req.Reason) == "" {
			req.Reason = "通过内功台写前确认提交的库存补货请购"
		}
		dept := strings.TrimSpace(req.Department)
		if dept == "" {
			dept = e.Dept
		}
		if dept == "" {
			dept = "供应链采购部"
		}

		store.mu.Lock()
		itemName := "松下伺服电机 400W"
		unitPrice := 1760.0
		for _, ls := range store.lowStock {
			if strings.EqualFold(ls.SKU, req.SKU) {
				itemName = ls.Name
				unitPrice = ls.AvgPrice
				break
			}
		}
		pr := PurchaseRequest{
			PRNo:       fmt.Sprintf("PR-2026-%04d", store.nextPRSeq),
			SKU:        req.SKU,
			ItemName:   itemName,
			Qty:        req.Qty,
			Supplier:   req.Supplier,
			UnitPrice:  unitPrice,
			TotalCNY:   unitPrice * float64(req.Qty),
			Department: dept,
			CreatedBy:  e.UID,
			Reason:     req.Reason,
			Status:     "已落库（待财务复核）",
			CreatedAt:  time.Now().Format("2006-01-02 15:04:05"),
		}
		store.nextPRSeq++
		store.prs = append([]PurchaseRequest{pr}, store.prs...)
		if len(store.prs) > 25 {
			store.prs = store.prs[:25]
		}
		store.mu.Unlock()

		e.StatusCode = 201
		e.Note = fmt.Sprintf("写入新请购单 %s（%s × %d，¥%.0f，部门=%s）", pr.PRNo, pr.SKU, pr.Qty, pr.TotalCNY, pr.Department)
		writeJSON(w, 201, map[string]any{"created": true, "pr": pr})
	}))

	// 零成本内置 OpenAI 兼容流式演示模型端点（供体验站 ⌘J AI 管理助手真实调工具 + 流式回复）
	mux.HandleFunc("GET /demo-llm/v1/models", handleDemoModels)
	mux.HandleFunc("POST /demo-llm/v1/chat/completions", handleDemoChatCompletions)

	// 经典 2012 蓝灰传统 ERP 网页界面
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, legacyERPHTML)
	})

	log.Printf("Xinghe Legacy ERP V4.2 (+ Demo Streaming LLM) listening on %s (app_id=%s)", addr, appID)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}

func envOr(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

// ======================== ZERO-COST STREAMING DEMO LLM ========================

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

func handleDemoModels(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"object": "list",
		"data": []map[string]any{
			{"id": "neigong-demo-assistant", "object": "model", "owned_by": "dsh-neigong-demo"},
		},
	})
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
	findBySub := func(subs ...string) string {
		for _, sub := range subs {
			for _, t := range tools {
				name := strings.ToLower(t.Function.Name)
				desc := strings.ToLower(t.Function.Description)
				if strings.Contains(name, sub) || strings.Contains(desc, sub) {
					return t.Function.Name
				}
			}
		}
		return ""
	}

	switch {
	case strings.Contains(q, "erp") || strings.Contains(q, "库存") || strings.Contains(q, "采购") || strings.Contains(q, "比价"):
		if name := findBySub("low_stock"); name != "" {
			return name, `{}`
		}
		if hasTool("ent_hub") {
			return "ent_hub", `{"action":"search","kind":"connection"}`
		}
	case strings.Contains(q, "gitea") || strings.Contains(q, "工单") || strings.Contains(q, "仓库") || strings.Contains(q, "issue"):
		if name := findBySub("list_issues", "list_repos"); name != "" {
			return name, `{}`
		}
		if hasTool("ent_hub") {
			return "ent_hub", `{"action":"search","kind":"connection"}`
		}
	case strings.Contains(q, "连接") || strings.Contains(q, "老系统") || strings.Contains(q, "mcp") || strings.Contains(q, "系统"):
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

	// 默认优先查已接入的企业连接列表，让访客第一眼看到真实接入的星河 ERP V4.2 与 Gitea 1.22
	if hasTool("ent_hub") {
		return "ent_hub", `{"action":"search","kind":"connection"}`
	}
	if hasTool("ent_stats") {
		return "ent_stats", `{"action":"attention"}`
	}
	if name := findBySub("list_", "overview", "query"); name != "" {
		return name, `{}`
	}
	return "", ""
}

func summarizeToolOutputs(userPrompt string, toolPayloads []string) string {
	var b strings.Builder
	b.WriteString("已通过 **内功台服务端受控工具** 实时查询到最新数据：\n\n")
	for idx, raw := range toolPayloads {
		var parsed any
		if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
			summary := renderJSONSummary(parsed)
			if summary != "" {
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
	b.WriteString("> 💡 **公开体验站说明**：当前由内功台零成本演示模型驱动（已真实调用服务端只读治理工具并流式返回）。你可以继续让我查 **「当前接入的老系统与连接」**、**「部门与员工组织架构」** 或 **「最近审计日志」**；也可以直接进入左侧 **企业连接 → 星河 ERP V4.2 / Gitea 1.22** 点击「回放」实时调真实老系统，再切到老系统实景网页刷新验真。")
	return b.String()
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
	// Extract well-known lists cleanly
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
					for _, fld := range []string{"title", "name", "display_name", "username", "slug", "action", "target", "department", "sku", "pr_no", "status"} {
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

func handleDemoChatCompletions(w http.ResponseWriter, r *http.Request) {
	var req openAIChatReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]any{"error": map[string]string{"message": "invalid json"}})
		return
	}
	model := req.Model
	if model == "" {
		model = "neigong-demo-assistant"
	}

	// Find last user message and any tool results AFTER it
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

	// Turn 1: if tools are available and none called yet for this user turn, issue a real tool call!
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
		reply = summarizeToolOutputs(lastUserText, toolPayloads)
	} else {
		reply = fmt.Sprintf("收到你的问题：「%s」。\n\n当前体验站已真实对接两套独立运行的老系统：\n1. **星河 ERP V4.2**（`/legacy-erp/`）：6 个采购库存接口 + 国密 **SM3** 服务端动态签名；\n2. **Gitea 1.22**（`/demo-gitea/`）：真实开源代码与工单仓库，托管凭据 + 写前人工确认锁。\n\n你可以试着问我：**「查一下当前有哪些企业连接」**、**「查看部门组织架构」** 或 **「查最近 10 条审计日志」**，我会实时调用服务端受控工具并返回真实数据。", strings.TrimSpace(lastUserText))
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
	step := 12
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
		time.Sleep(12 * time.Millisecond)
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

const erpOpenAPIYAML = `openapi: 3.0.3
info:
  title: 星河 ERP V4.2 采购与库存接口
  version: "4.2.0"
  description: 传统企业 ERP 采购与库存老系统（仅开放 5 读 1 写 REST 接口，服务端强制校验国密 SM3 动态签名 X-Auth-Code）
paths:
  /erp/low-stock:
    get:
      operationId: low_stock
      summary: 查询低于安全库存的物料清单
      responses:
        "200":
          description: 低于安全库存物料列表
  /erp/po-in-transit:
    get:
      operationId: po_in_transit
      summary: 查询在途采购单与月度采购额汇总
      responses:
        "200":
          description: 在途采购单汇总
  /erp/price-history:
    get:
      operationId: price_history
      summary: 查询近 6 个月核心物料采购均价基线
      responses:
        "200":
          description: 历史采购均价趋势
  /erp/suppliers:
    get:
      operationId: suppliers
      summary: 查询三家供应商报价对比与溢价红标预警
      responses:
        "200":
          description: 供应商报价对比
  /erp/pr-status:
    get:
      operationId: pr_status
      summary: 查询当前采购请购单状态列表
      responses:
        "200":
          description: 请购单列表
  /erp/pr-draft:
    post:
      operationId: pr_draft
      summary: 起草并提交新的采购请购单（写操作 · 建议开启写前人工确认）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [sku, qty, supplier, reason]
              properties:
                sku:
                  type: string
                  description: 物料编码，例如 MTR-SV400
                qty:
                  type: integer
                  description: 采购数量，例如 20
                supplier:
                  type: string
                  description: 供应商名称，例如 华东精工机电（优选）
                reason:
                  type: string
                  description: 请购原因说明
      responses:
        "201":
          description: 请购单已写入 ERP
`

const legacyERPHTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>星河 ERP V4.2 — 采购与库存管理系统（传统老系统实景）</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Microsoft YaHei", "PingFang SC", -apple-system, sans-serif; background: #edf1f5; color: #1f2937; font-size: 13px; }
    .topbar { background: linear-gradient(90deg, #1d426c, #285a8f); color: #fff; padding: 12px 24px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; box-shadow: 0 2px 6px rgba(0,0,0,0.16); }
    .topbar h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: 0.4px; }
    .topbar .meta { font-size: 12px; opacity: 0.9; display: flex; gap: 14px; align-items: center; }
    .topbar a { color: #93c5fd; text-decoration: none; border: 1px solid rgba(255,255,255,0.3); padding: 4px 10px; border-radius: 4px; }
    .topbar a:hover { background: rgba(255,255,255,0.12); color: #fff; }
    .banner { background: #fffbeb; border-bottom: 1px solid #fcd34d; color: #92400e; padding: 10px 24px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
    .btn { background: #2563eb; color: #fff; border: none; border-radius: 4px; padding: 6px 14px; font-size: 12px; cursor: pointer; font-weight: 500; }
    .btn:hover { background: #1d4ed8; }
    .wrap { max-width: 1280px; margin: 18px auto; padding: 0 20px 40px; display: grid; gap: 18px; }
    .card { background: #fff; border: 1px solid #d1d9e0; border-radius: 6px; overflow: hidden; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
    .card-hd { background: #f6f8fa; border-bottom: 1px solid #d1d9e0; padding: 10px 16px; display: flex; justify-content: space-between; align-items: center; font-weight: 600; color: #1e3a5f; }
    .card-hd small { font-weight: 400; color: #64748b; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 9px 14px; border-bottom: 1px solid #e5e7eb; }
    th { background: #f9fafb; color: #475569; font-weight: 600; font-size: 12px; }
    tr:last-child td { border-bottom: none; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .ok { background: #dcfce7; color: #166534; }
    .warn { background: #fee2e2; color: #991b1b; }
    .info { background: #dbeafe; color: #1e40af; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .grid2 { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 18px; }
    @media (max-width: 960px) { .grid2 { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="topbar">
    <h1>星河 ERP V4.2 · 采购与库存管理系统（传统老系统实景）</h1>
    <div class="meta">
      <span>鉴权协议：国密 SM3 动态签名（X-Auth-Code）</span>
      <a href="/">← 返回内功台管理后台</a>
    </div>
  </div>
  <div class="banner">
    <span><strong>零改源码对照验真：</strong>本页是独立运行的传统老系统，仅开放 6 个 REST 接口给内功台。你在内功台「企业连接 → 星河 ERP V4.2」点一次<strong>接口回放</strong>或通过写前确认提交请购单后，点右侧刷新即可立刻看到新的 <strong>SM3 验签流水</strong>与<strong>落库请购单</strong>！</span>
    <button class="btn" id="refresh-btn">立即刷新实景数据</button>
  </div>

  <div class="wrap">
    <div class="card">
      <div class="card-hd">
        <span>① 实时国密 SM3 验签流水（内功台网关 → 本老系统）</span>
        <small id="audit-count">加载中…</small>
      </div>
      <table>
        <thead><tr><th>时间</th><th>方法 / 接口</th><th>AppID</th><th>操作人 (X-Uid)</th><th>签名摘要 (X-Auth-Code)</th><th>验签结果</th><th>业务摘要</th></tr></thead>
        <tbody id="audit-tbody"></tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-hd">
        <span>② 采购请购单列表（POST /erp/pr-draft 写入后实时落库显示）</span>
        <small id="pr-count"></small>
      </div>
      <table>
        <thead><tr><th>请购单号</th><th>物料</th><th>数量</th><th>推荐供应商</th><th>金额 (¥)</th><th>部门</th><th>提交人</th><th>状态</th><th>创建时间</th></tr></thead>
        <tbody id="pr-tbody"></tbody>
      </table>
    </div>

    <div class="grid2">
      <div class="card">
        <div class="card-hd"><span>③ 低于安全库存物料表（GET /erp/low-stock）</span><small>5 项预警</small></div>
        <table>
          <thead><tr><th>SKU</th><th>物料名称</th><th>当前库存</th><th>安全线</th><th>历史均价</th></tr></thead>
          <tbody id="stock-tbody"></tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-hd"><span>④ 三家供应商比价（GET /erp/suppliers）</span><small>MTR-SV400</small></div>
        <table>
          <thead><tr><th>供应商</th><th>报价 (¥)</th><th>偏差</th><th>交期</th><th>预警标记</th></tr></thead>
          <tbody id="sup-tbody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
        return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
      });
    }
    async function load() {
      const r = await fetch('./api/public/state', { cache: 'no-store' });
      const d = await r.json();
      document.getElementById('audit-count').textContent = '共记录 ' + (d.audits || []).length + ' 次 SM3 调用';
      document.getElementById('audit-tbody').innerHTML = (d.audits || []).length
        ? d.audits.map(a => '<tr><td class="mono">' + esc(a.time) + '</td><td class="mono">' + esc(a.method + ' ' + a.path) + '</td><td class="mono">' + esc(a.app_id || '-') + '</td><td class="mono">' + esc(a.uid || '-') + '</td><td class="mono">' + esc(a.sig_prefix || '-') + '</td><td><span class="badge ' + (a.verified ? 'ok' : 'warn') + '">' + (a.verified ? 'SM3 验签通过' : '拒签 ' + a.status_code) + '</span></td><td>' + esc(a.note) + '</td></tr>').join('')
        : '<tr><td colspan="7" style="color:#64748b;text-align:center;padding:18px;">暂无调用记录，请在内功台管理后台对「星河 ERP V4.2」执行一次接口回放或写操作后刷新本页。</td></tr>';

      document.getElementById('pr-count').textContent = '共 ' + (d.prs || []).length + ' 笔请购单';
      document.getElementById('pr-tbody').innerHTML = (d.prs || []).map(p =>
        '<tr><td class="mono"><strong>' + esc(p.pr_no) + '</strong></td><td>' + esc(p.item_name) + ' <span class="mono" style="color:#64748b">(' + esc(p.sku) + ')</span></td><td>' + esc(p.qty) + '</td><td>' + esc(p.supplier) + '</td><td class="mono">¥' + Number(p.total_cny).toLocaleString() + '</td><td>' + esc(p.department) + '</td><td class="mono">' + esc(p.created_by) + '</td><td><span class="badge info">' + esc(p.status) + '</span></td><td class="mono">' + esc(p.created_at) + '</td></tr>'
      ).join('');

      document.getElementById('stock-tbody').innerHTML = (d.low_stock || []).map(s =>
        '<tr><td class="mono">' + esc(s.sku) + '</td><td>' + esc(s.name) + '</td><td><span class="badge warn">' + esc(s.stock) + ' ' + esc(s.unit) + '</span></td><td>' + esc(s.safety_min) + ' ' + esc(s.unit) + '</td><td class="mono">¥' + esc(s.avg_price_cny) + '</td></tr>'
      ).join('');

      document.getElementById('sup-tbody').innerHTML = (d.suppliers || []).map(q =>
        '<tr><td>' + esc(q.supplier) + '</td><td class="mono">¥' + esc(q.quote_cny) + '</td><td class="mono">' + (q.diff_pct > 0 ? '+' : '') + esc(q.diff_pct) + '%</td><td>' + esc(q.lead_days) + ' 天</td><td><span class="badge ' + (q.diff_pct > 5 ? 'warn' : 'ok') + '">' + esc(q.flag) + '</span></td></tr>'
      ).join('');
    }
    document.getElementById('refresh-btn').addEventListener('click', load);
    load();
    setInterval(load, 8000);
  </script>
</body>
</html>
`
