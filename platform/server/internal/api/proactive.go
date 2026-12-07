package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/im"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	proactivePollInterval      = 15 * time.Second
	proactiveStaleRunAge       = 10 * time.Minute
	proactiveLeaseWindow       = 5 * time.Minute
	proactiveMaxRounds         = 6
	proactiveWriteActionTTL    = 24 * time.Hour
	proactiveMaxConcurrentRuns = 4

	maxPersonalRoutinesPerUser = 10
	minPersonalHeartbeatSec    = 300
	maxPersonalMonthlyFen      = 2000

	auditProactiveRun           = "proactive.run"
	auditProactiveNotify        = "proactive.notify"
	auditProactiveWriteQueued   = "proactive.write_queued"
	auditProactiveWriteConfirm  = "proactive.write_confirm"
	auditProactiveAutoPaused    = "proactive.auto_paused"
	auditProactiveWebhookReject = "proactive.webhook_rejected"
	auditProactiveTaskChange    = "proactive.task"
)

func canManageProactive(a *rbac.Access) bool {
	if a == nil {
		return false
	}
	return a.Has(rbac.PluginsManage) || a.Has(rbac.ConnectionsManage) || a.Has(rbac.SettingsManage)
}

func (s *Server) auditProactive(ctx context.Context, actor *store.User, action, target string, detail map[string]any) {
	if s.store == nil {
		return
	}
	var actorID *int64
	actorName := "proactive-scheduler"
	if actor != nil {
		id := actor.ID
		actorID = &id
		actorName = actor.Username
	}
	_ = s.store.InsertAudit(context.WithoutCancel(ctx), &store.AuditLog{
		ActorID:   actorID,
		ActorName: actorName,
		Action:    action,
		Target:    target,
		Detail:    detail,
		Via:       "system",
	})
}

func (s *Server) syncProactiveActionFromIM(ctx context.Context, imActionID, status, resultText string) {
	if s.store == nil || strings.TrimSpace(imActionID) == "" {
		return
	}
	taskID, err := s.store.SyncProactivePendingActionByIM(context.WithoutCancel(ctx), imActionID, status, resultText)
	if err == nil && taskID > 0 {
		_ = s.store.ResetProactiveUnreadStreak(context.WithoutCancel(ctx), taskID)
	}
}

func (s *Server) resolveProactiveIMDriver(ctx context.Context, channelID int64) (*store.IMChannel, im.Driver, error) {
	ch, err := s.store.GetIMChannel(ctx, channelID)
	if err != nil {
		return nil, nil, err
	}
	if !ch.Enabled {
		return ch, nil, errors.New("目标 IM 渠道已停用")
	}
	if s.imMgr != nil {
		if drv, ok := s.imMgr.Driver(channelID); ok {
			return ch, drv, nil
		}
	}
	creds, cfg, err := s.decodeIMChannel(ch)
	if err != nil {
		return ch, nil, err
	}
	drv, err := s.imDriverFor(ch.Platform, creds, cfg)
	if err != nil {
		return ch, nil, err
	}
	return ch, drv, nil
}

// runProactiveScheduler 是服务端 24×7 主动巡检常驻调度循环，由 Server.RunBackground 拉起。
func (s *Server) runProactiveScheduler(ctx context.Context) {
	if s.store == nil {
		return
	}
	if n, err := s.store.FailStaleProactiveRuns(ctx, proactiveStaleRunAge); err != nil {
		s.log.Warn("回收遗留主动巡检记录失败", "err", err)
	} else if n > 0 {
		s.log.Info("已回收遗留中断的主动巡检记录", "count", n)
	}

	sem := make(chan struct{}, proactiveMaxConcurrentRuns)
	var wg sync.WaitGroup
	ticker := time.NewTicker(proactivePollInterval)
	defer func() {
		ticker.Stop()
		wg.Wait()
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := s.FlushDueMorningBriefings(ctx, time.Now().UTC()); err != nil {
				s.log.Warn("推送个人晨报聚合失败", "err", err)
			}
			due, err := s.store.ClaimDueProactiveTasks(ctx, proactiveMaxConcurrentRuns, time.Now().UTC(), proactiveLeaseWindow)
			if err != nil {
				s.log.Warn("拉取到期主动任务失败", "err", err)
				continue
			}
			for _, task := range due {
				tCopy := task
				select {
				case sem <- struct{}{}:
				case <-ctx.Done():
					return
				}
				wg.Add(1)
				go func() {
					defer func() {
						<-sem
						wg.Done()
					}()
					if _, err := s.executeProactiveTask(ctx, tCopy, store.ProactiveSourceSchedule, "", nil, false); err != nil {
						s.log.Warn("主动任务执行异常", "task_id", tCopy.ID, "slug", tCopy.Slug, "err", err)
					}
				}()
			}
		}
	}
}

func computeNextTaskRun(task *store.ProactiveTask, from time.Time) (*time.Time, error) {
	switch task.TriggerKind {
	case store.ProactiveTriggerCron:
		nxt, err := NextCronTime(task.CronExpr, task.Timezone, from)
		if err != nil {
			return nil, err
		}
		return &nxt, nil
	case store.ProactiveTriggerHeartbeat:
		sec := task.IntervalSec
		if sec <= 0 {
			sec = 1800
		}
		nxt := from.Add(time.Duration(sec) * time.Second).UTC()
		return &nxt, nil
	default:
		return nil, nil
	}
}

type proactiveDraftWrite struct {
	Asset    *store.Asset
	Tool     *store.ConnectionTool
	ArgsJSON json.RawMessage
	ArgsHash string
	Preview  string
}

type proactiveExecutionResult struct {
	Run             *store.ProactiveRun    `json:"run"`
	DryRun          bool                   `json:"dry_run"`
	Summary         string                 `json:"summary"`
	CardPayload     map[string]any         `json:"card_payload"`
	WouldWriteTools []map[string]any       `json:"would_write_tools,omitempty"`
	PendingActionIDs []string              `json:"pending_action_ids,omitempty"`
	PromptTokens    int                    `json:"prompt_tokens"`
	CompletionTokens int                   `json:"completion_tokens"`
	CostFen         int64                  `json:"cost_fen"`
	DurationMs      int                    `json:"duration_ms"`
}

func proactiveFingerprint(summary string, writes []proactiveDraftWrite) string {
	h := sha256.New()
	_, _ = h.Write([]byte(strings.TrimSpace(summary)))
	for _, w := range writes {
		_, _ = h.Write([]byte("|"))
		_, _ = h.Write([]byte(w.Asset.Slug))
		_, _ = h.Write([]byte(":"))
		_, _ = h.Write([]byte(w.Tool.Name))
		_, _ = h.Write([]byte(":"))
		_, _ = h.Write([]byte(w.ArgsHash))
	}
	return hex.EncodeToString(h.Sum(nil))[:24]
}

func (s *Server) executeProactiveTask(
	ctx context.Context,
	task *store.ProactiveTask,
	triggerSource string,
	deliveryKey string,
	webhookPayload json.RawMessage,
	dryRun bool,
) (*proactiveExecutionResult, error) {
	start := time.Now().UTC()
	nowUTC := start
	nextRun, _ := computeNextTaskRun(task, nowUTC)

	instanceName, _ := os.Hostname()
	if instanceName == "" {
		instanceName = "dsh-neigong"
	}

	var run *store.ProactiveRun
	if !dryRun {
		run = &store.ProactiveRun{
			TaskID:        task.ID,
			DeliveryKey:   strings.TrimSpace(deliveryKey),
			TriggerSource: triggerSource,
			OwnerInstance: instanceName,
			StartedAt:     start,
		}
		if err := s.store.StartProactiveRun(ctx, run); err != nil {
			return nil, err
		}
	} else {
		run = &store.ProactiveRun{
			TaskID:        task.ID,
			TriggerSource: store.ProactiveSourceDryRun,
			StartedAt:     start,
		}
	}

	finishRun := func(status, summary, fp, errText string, pTok, cTok int, cost int64, card map[string]any, pendingIDs []string, notified bool, failDelta int) (*proactiveExecutionResult, error) {
		dur := int(time.Since(start).Milliseconds())
		if card == nil {
			card = map[string]any{}
		}
		if pendingIDs == nil {
			pendingIDs = []string{}
		}
		cardRaw, _ := json.Marshal(card)
		pendRaw, _ := json.Marshal(pendingIDs)
		run.Status = status
		run.Summary = summary
		run.Fingerprint = fp
		run.ErrorText = errText
		run.PromptTokens = pTok
		run.CompletionTokens = cTok
		run.CostFen = cost
		run.DurationMs = dur
		run.CardPayloadJSON = cardRaw
		run.PendingActionIDsJSON = pendRaw

		if !dryRun {
			_ = s.store.FinishProactiveRun(context.WithoutCancel(ctx), run)

			out := store.ProactiveTaskRunOutcome{
				TaskID:              task.ID,
				NextRunAt:           nextRun,
				LastRunAt:           time.Now().UTC(),
				Notified:            notified,
				Fingerprint:         fp,
				ConsecutiveFailures: task.ConsecutiveFailures,
				UnreadStreak:        task.UnreadStreak,
			}
			if failDelta > 0 {
				out.ConsecutiveFailures += failDelta
				if task.AutoPauseFailures > 0 && out.ConsecutiveFailures >= task.AutoPauseFailures {
					out.StatusOverride = store.ProactiveStatusPaused
					out.PausedReasonOverride = fmt.Sprintf("连续失败 %d 次，系统已自动暂停：%s", out.ConsecutiveFailures, clipRunes(errText, 120))
				}
			} else if status != store.ProactiveRunSkippedQuiet && status != store.ProactiveRunSkippedBudget && status != store.ProactiveRunSkippedOffboarded {
				out.ConsecutiveFailures = 0
			}
			if notified {
				tNow := time.Now().UTC()
				out.LastNotifiedAt = &tNow
				out.UnreadStreak++
				if task.AutoPauseUnread > 0 && out.UnreadStreak >= task.AutoPauseUnread {
					out.StatusOverride = store.ProactiveStatusPausedFatigue
					out.PausedReasonOverride = fmt.Sprintf("连续 %d 次推送未处理，系统已按抗疲劳策略自动暂停", out.UnreadStreak)
				}
			}
			_ = s.store.UpdateProactiveTaskAfterRun(context.WithoutCancel(ctx), out)
		}

		return &proactiveExecutionResult{
			Run:              run,
			DryRun:           dryRun,
			Summary:          summary,
			CardPayload:      card,
			PendingActionIDs: pendingIDs,
			PromptTokens:     pTok,
			CompletionTokens: cTok,
			CostFen:          cost,
			DurationMs:       dur,
		}, nil
	}

	// 1. 离职热熔断 & RBAC 实时重验（最高优先级安全不变量）
	user, err := s.store.GetUser(ctx, task.RunAsUserID)
	if err != nil || user.Disabled || user.AccountType != store.AccountHuman {
		reason := "绑定负责人已停用或离职，主动任务已自动熔断"
		if !dryRun {
			_ = s.store.PauseProactiveTask(ctx, task.ID, store.ProactiveStatusPausedOffboarded, reason)
			s.auditProactive(ctx, user, auditProactiveAutoPaused, "proactive:"+task.Slug, map[string]any{
				"task_id": task.ID, "reason": "offboarded",
			})
		}
		return finishRun(store.ProactiveRunSkippedOffboarded, reason, "", reason, 0, 0, 0, nil, nil, false, 0)
	}
	access, err := s.store.UserAccess(ctx, user.ID)
	if err != nil || !access.Has(rbac.PortalView) || !access.Has(rbac.LLMUse) {
		reason := "绑定负责人已丧失工作台或大模型调用权限，主动任务已自动熔断"
		if !dryRun {
			_ = s.store.PauseProactiveTask(ctx, task.ID, store.ProactiveStatusPausedOffboarded, reason)
			s.auditProactive(ctx, user, auditProactiveAutoPaused, "proactive:"+task.Slug, map[string]any{
				"task_id": task.ID, "reason": "permission_revoked",
			})
		}
		return finishRun(store.ProactiveRunSkippedOffboarded, reason, "", reason, 0, 0, 0, nil, nil, false, 0)
	}

	// 2. 静默时段与预算预检
	if !dryRun && triggerSource == store.ProactiveSourceSchedule && task.Priority != store.ProactivePriorityP0 {
		if !InActiveHours(task.ActiveHoursJSON, task.Timezone, nowUTC) {
			return finishRun(store.ProactiveRunSkippedQuiet, "当前处于静默免打扰时段，已跳过巡检", "", "", 0, 0, 0, nil, nil, false, 0)
		}
	}

	if !dryRun && task.MonthlyFenLimit > 0 {
		spent, err := s.store.MonthCostFenByProactiveTask(ctx, task.ID)
		if err == nil && spent >= task.MonthlyFenLimit {
			reason := fmt.Sprintf("本月主动巡检消耗已达上限（%d / %d 分），已自动暂停", spent, task.MonthlyFenLimit)
			_ = s.store.PauseProactiveTask(ctx, task.ID, store.ProactiveStatusPausedBudget, reason)
			s.auditProactive(ctx, user, auditProactiveAutoPaused, "proactive:"+task.Slug, map[string]any{
				"task_id": task.ID, "reason": "monthly_budget_exceeded", "spent_fen": spent, "limit_fen": task.MonthlyFenLimit,
			})
			return finishRun(store.ProactiveRunSkippedBudget, reason, "", reason, 0, 0, 0, nil, nil, false, 0)
		}
	}

	v := viewer{user: user, access: access}
	p := imPrincipal(user, access, "proactive")
	quota := p.quota()
	if quota.QuotaExpiresAt != nil && !quota.QuotaExpiresAt.After(nowUTC) {
		reason := "绑定负责人的账号大模型额度已过期"
		if !dryRun {
			_ = s.store.PauseProactiveTask(ctx, task.ID, store.ProactiveStatusPausedBudget, reason)
		}
		return finishRun(store.ProactiveRunSkippedBudget, reason, "", reason, 0, 0, 0, nil, nil, false, 0)
	}
	if quota.MonthlyTokenLimit != nil {
		used, err := s.store.MonthTokensByUser(ctx, user.ID)
		if err == nil && used >= *quota.MonthlyTokenLimit {
			reason := "绑定负责人的月度 Token 额度已耗尽"
			if !dryRun {
				_ = s.store.PauseProactiveTask(ctx, task.ID, store.ProactiveStatusPausedBudget, reason)
			}
			return finishRun(store.ProactiveRunSkippedBudget, reason, "", reason, 0, 0, 0, nil, nil, false, 0)
		}
	}

	modelName, err := s.pickIMModel(ctx, p, quota, task.ModelName)
	if err != nil {
		return finishRun(store.ProactiveRunFailed, "", "", err.Error(), 0, 0, 0, nil, nil, false, 1)
	}

	// 3. 构造隔离会话上下文（按 RunAsUserID 加载受控目录与 body_lock 身份）
	cat, err := s.userCatalog(ctx, v)
	if err != nil {
		return finishRun(store.ProactiveRunFailed, "", "", "加载企业连接目录失败："+err.Error(), 0, 0, 0, nil, nil, false, 1)
	}
	var activeApp *store.Asset
	var activeSpec *assetSpec
	if task.AppSlug != "" {
		if a := cat.assets[task.AppSlug]; a != nil && a.Kind == store.KindApp {
			activeApp = a
			activeSpec = cat.specs[task.AppSlug]
		}
	}
	resolvedTools, toolDefs := buildIMConnectionTools(cat, activeSpec, false)
	if sbxDef := s.sandboxLLMToolDef(ctx); sbxDef != nil {
		toolDefs = append(toolDefs, sbxDef)
	}
	states, _ := s.store.ListProactiveStates(ctx, task.ID, 10)
	memories, _ := s.store.ListPersonalMemories(ctx, user.ID, 15)
	sysPrompt := buildProactiveSystemPrompt(task, user, activeApp, activeSpec, states, memories)

	var userPrompt strings.Builder
	userPrompt.WriteString(task.PromptTemplate)
	if len(webhookPayload) > 0 {
		userPrompt.WriteString("\n\n【外部事件 Webhook 载荷】\n```json\n")
		userPrompt.WriteString(clipRunes(string(webhookPayload), 4000))
		userPrompt.WriteString("\n```")
	}

	llmMsgs := []map[string]any{
		{"role": "system", "content": sysPrompt},
		{"role": "user", "content": userPrompt.String()},
	}

	base, _ := s.connectBase(ctx, nil)
	var finalSummary string
	var totalPromptTok, totalCompTok int
	var totalCostFen float64
	var draftWrites []proactiveDraftWrite
	var readTools []string

	// 4. 受控 LLM 循环：只读工具直连网关，写工具强制拦截为待确认草稿
	for round := 0; round < proactiveMaxRounds; round++ {
		if !dryRun && round > 0 {
			_ = s.store.TouchProactiveRunHeartbeat(ctx, run.ID)
		}
		if task.MaxTokensPerRun > 0 && (totalPromptTok+totalCompTok) >= task.MaxTokensPerRun {
			break
		}

		resp, err := s.callAdminAssistantLLM(ctx, p, modelName, llmMsgs, toolDefs, nil)
		if err != nil {
			return finishRun(store.ProactiveRunFailed, "", "", redactAssistantSecrets(err.Error()), totalPromptTok, totalCompTok, int64(math.Round(totalCostFen)), nil, nil, false, 1)
		}
		totalPromptTok += resp.PromptTokens
		totalCompTok += resp.CompletionTokens
		totalCostFen += resp.CostFen

		if len(resp.ToolCalls) == 0 {
			finalSummary = redactAssistantSecrets(strings.TrimSpace(resp.Content))
			break
		}

		assistantMsg := map[string]any{
			"role":       "assistant",
			"content":    redactAssistantSecrets(strings.TrimSpace(resp.Content)),
			"tool_calls": encodeToolCallsForLLM(resp.ToolCalls),
		}
		llmMsgs = append(llmMsgs, assistantMsg)

		queuedWrite := false
		for _, tc := range resp.ToolCalls {
			rawArgs := json.RawMessage(strings.TrimSpace(tc.Arguments))
			if len(rawArgs) == 0 {
				rawArgs = json.RawMessage(`{}`)
			}
			if tc.Name == sandboxLLMToolName {
				toolText, _ := s.executeSandboxLLMTool(ctx, user, "proactive", rawArgs)
				llmMsgs = append(llmMsgs, map[string]any{
					"role":         "tool",
					"tool_call_id": tc.ID,
					"content":      clipRunes(toolText, 12000),
				})
				continue
			}

			rt, ok := resolvedTools[tc.Name]
			if !ok {
				llmMsgs = append(llmMsgs, map[string]any{
					"role":         "tool",
					"tool_call_id": tc.ID,
					"content":      "无权限调用该工具或工具不存在：" + tc.Name,
				})
				continue
			}
			if len(rawArgs) == 0 {
				rawArgs = json.RawMessage(`{}`)
			}

			if rt.Tool.ReadOnly {
				readTools = append(readTools, rt.Asset.Slug+"__"+rt.Tool.Name)
				mcpRaw := s.callConnectionTool(ctx, rt.Asset, rt.Tool, v, base, rawArgs)
				toolText, _ := extractMCPText(mcpRaw)
				llmMsgs = append(llmMsgs, map[string]any{
					"role":         "tool",
					"tool_call_id": tc.ID,
					"content":      redactAssistantSecrets(clipRunes(toolText, 12000)),
				})
				continue
			}

			// 写工具永不在无人值守后台直接执行！一律拦截为待确认草稿
			canonText, argsHashVal := canonicalArgs(rawArgs)
			preview := formatIMWritePreview(rt.Asset, rt.Tool, canonText)
			draftWrites = append(draftWrites, proactiveDraftWrite{
				Asset:    rt.Asset,
				Tool:     rt.Tool,
				ArgsJSON: json.RawMessage(canonText),
				ArgsHash: argsHashVal,
				Preview:  preview,
			})
			queuedWrite = true
			note, _ := json.Marshal(map[string]any{
				"status": "pending_confirmation",
				"system": rt.Asset.Title,
				"tool":   rt.Tool.Name,
				"note":   "写操作已被服务端安全策略拦截并准备生成人工确认卡片，绝不能在未获真人确认前声称已执行。请基于已读数据简明归纳异常并提示员工核对确认。",
			})
			llmMsgs = append(llmMsgs, map[string]any{
				"role":         "tool",
				"tool_call_id": tc.ID,
				"content":      string(note),
			})
		}

		if queuedWrite || round == proactiveMaxRounds-1 {
			sumResp, sumErr := s.callAdminAssistantLLM(ctx, p, modelName, llmMsgs, nil, nil)
			if sumErr == nil {
				totalPromptTok += sumResp.PromptTokens
				totalCompTok += sumResp.CompletionTokens
				totalCostFen += sumResp.CostFen
				if txt := redactAssistantSecrets(strings.TrimSpace(sumResp.Content)); txt != "" {
					finalSummary = txt
				}
			}
			break
		}
	}

	if finalSummary == "" && len(draftWrites) > 0 {
		finalSummary = fmt.Sprintf("巡检「%s」发现异常并起草了 %d 项待确认操作，请核对下方卡片参数后确认。", task.Title, len(draftWrites))
	}

	// 5. NO_ACTION 静默契约与指纹冷却期去重
	roundedCost := int64(math.Round(totalCostFen))
	if len(draftWrites) == 0 && task.SilenceMode == store.ProactiveSilenceActionable && isNoActionReply(finalSummary) {
		if !dryRun {
			s.auditProactive(ctx, user, auditProactiveRun, "proactive:"+task.Slug, map[string]any{
				"task_id": task.ID, "status": store.ProactiveRunNoAction, "read_tools": readTools, "cost_fen": roundedCost,
			})
		}
		return finishRun(store.ProactiveRunNoAction, "NO_ACTION", "", "", totalPromptTok, totalCompTok, roundedCost, nil, nil, false, 0)
	}

	fp := proactiveFingerprint(finalSummary, draftWrites)
	if !dryRun && len(draftWrites) == 0 && task.SilenceMode == store.ProactiveSilenceActionable &&
		fp != "" && fp == task.LastFingerprint && task.LastNotifiedAt != nil &&
		task.CooldownSec > 0 && time.Since(*task.LastNotifiedAt) < time.Duration(task.CooldownSec)*time.Second {
		return finishRun(store.ProactiveRunSkippedCooldown, finalSummary, fp, "", totalPromptTok, totalCompTok, roundedCost, nil, nil, false, 0)
	}

	cardPayload := map[string]any{
		"task_slug":   task.Slug,
		"task_title":  task.Title,
		"priority":    task.Priority,
		"summary":     finalSummary,
		"write_count": len(draftWrites),
	}

	// 6. Dry-Run 仅返回预览与预估费用，绝不发 IM 也不创建真实待确认记录
	if dryRun {
		res, _ := finishRun(store.ProactiveRunNotified, finalSummary, fp, "", totalPromptTok, totalCompTok, roundedCost, cardPayload, nil, false, 0)
		for _, w := range draftWrites {
			res.WouldWriteTools = append(res.WouldWriteTools, map[string]any{
				"asset":   w.Asset.Slug,
				"title":   w.Asset.Title,
				"tool":    w.Tool.Name,
				"args":    json.RawMessage(w.ArgsJSON),
				"preview": w.Preview,
			})
		}
		if len(draftWrites) > 0 {
			res.Run.Status = store.ProactiveRunPendingWrite
		}
		return res, nil
	}

	// 7. 持久化待确认动作、推送 IM 通知/交互卡、更新状态与审计
	deferToBriefing := !dryRun && task.DeliveryMode == store.ProactiveDeliveryBriefing &&
		task.Priority != store.ProactivePriorityP0 && len(draftWrites) == 0 && finalSummary != ""

	var pendingIDs []string
	var imDrv im.Driver
	var imCh *store.IMChannel
	if !deferToBriefing && task.TargetChannelID != nil && *task.TargetChannelID > 0 && strings.TrimSpace(task.TargetExternalID) != "" {
		if ch, drv, err := s.resolveProactiveIMDriver(ctx, *task.TargetChannelID); err == nil {
			imCh = ch
			imDrv = drv
		} else {
			s.log.Warn("获取主动推卡 IM 驱动失败", "task_id", task.ID, "channel_id", *task.TargetChannelID, "err", err)
		}
	}

	if deferToBriefing {
		bHour := task.BriefingHour
		if bHour < 0 || bHour > 23 {
			bHour = 9
		}
		_ = s.store.InsertProactiveDigestItem(ctx, &store.ProactiveDigestItem{
			UserID:           user.ID,
			TaskID:           task.ID,
			RunID:            &run.ID,
			Priority:         task.Priority,
			Title:            task.Title,
			Summary:          clipRunes(finalSummary, 1000),
			Fingerprint:      fp,
			BriefingHour:     bHour,
			Timezone:         task.Timezone,
			TargetChannelID:  task.TargetChannelID,
			TargetExternalID: task.TargetExternalID,
		})
	} else if finalSummary != "" && imDrv != nil {
		msgText := fmt.Sprintf("【%s · 主动巡检】\n\n%s", task.Title, finalSummary)
		if _, err := imDrv.SendDirectText(ctx, task.TargetExternalID, msgText); err != nil {
			s.log.Warn("发送主动巡检摘要失败", "task_id", task.ID, "err", err)
		}
	}

	for _, w := range draftWrites {
		if !task.AllowWriteDraft {
			continue
		}
		ppaID := "ppa_" + secret.Token()[:16]
		var imActID string
		if imCh != nil && imDrv != nil {
			chatType := task.TargetChatType
			if chatType == "" {
				chatType = "single"
			}
			sess, err := s.store.GetOrCreateIMSession(ctx, imCh.ID, task.TargetExternalID, chatType, user.ID, task.AppSlug)
			if err == nil {
				actionSecret := secret.Token()
				shortCode := randomShortCode()
				ima := &store.IMPendingAction{
					ID:         "ima_" + secret.Token()[:16],
					ShortCode:  shortCode,
					ActionHash: secret.Hash(actionSecret),
					ChannelID:  imCh.ID,
					SessionID:  sess.ID,
					ChatID:     task.TargetExternalID,
					UserID:     user.ID,
					AssetID:    w.Asset.ID,
					AssetSlug:  w.Asset.Slug,
					AssetTitle: w.Asset.Title,
					ToolName:   w.Tool.Name,
					ToolDesc:   w.Tool.Description,
					ArgsJSON:   w.ArgsJSON,
					ArgsHash:   w.ArgsHash,
					Preview:    w.Preview,
					ExpiresAt:  time.Now().UTC().Add(proactiveWriteActionTTL),
				}
				if err := s.store.CreateIMPendingAction(ctx, ima); err == nil {
					imActID = ima.ID
					card := im.ConfirmCard{
						Title:      fmt.Sprintf("主动巡检确认 · %s", w.Asset.Title),
						Detail:     w.Preview,
						ShortCode:  shortCode,
						ActionID:   actionSecret,
						ApproveLbl: "确认执行",
						RejectLbl:  "忽略",
					}
					if mid, err := imDrv.SendDirectConfirmCard(ctx, task.TargetExternalID, card); err != nil {
						s.log.Warn("发送主动巡检 IM 写确认卡失败", "task_id", task.ID, "err", err)
					} else if mid != "" {
						_ = s.store.SetIMPendingActionMessageID(ctx, ima.ID, mid)
					}
				}
			}
		}

		ppa := &store.ProactivePendingAction{
			ID:                ppaID,
			TaskID:            task.ID,
			RunID:             &run.ID,
			UserID:            user.ID,
			AssetID:           w.Asset.ID,
			AssetSlug:         w.Asset.Slug,
			AssetTitle:        w.Asset.Title,
			ToolName:          w.Tool.Name,
			ToolDesc:          w.Tool.Description,
			ArgsJSON:          w.ArgsJSON,
			ArgsHash:          w.ArgsHash,
			Preview:           w.Preview,
			IMPendingActionID: imActID,
			ExpiresAt:         time.Now().UTC().Add(proactiveWriteActionTTL),
		}
		if err := s.store.CreateProactivePendingAction(ctx, ppa); err == nil {
			pendingIDs = append(pendingIDs, ppa.ID)
		}
	}

	latestState, _ := json.Marshal(map[string]any{
		"summary":    clipRunes(finalSummary, 1000),
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	})
	tNow := time.Now().UTC()
	_ = s.store.UpsertProactiveState(ctx, store.ProactiveState{
		TaskID:         task.ID,
		StateKey:       "_latest",
		StateJSON:      latestState,
		Fingerprint:    fp,
		LastNotifiedAt: &tNow,
	})

	runStatus := store.ProactiveRunNotified
	if len(pendingIDs) > 0 {
		runStatus = store.ProactiveRunPendingWrite
		s.auditProactive(ctx, user, auditProactiveWriteQueued, "proactive:"+task.Slug, map[string]any{
			"task_id": task.ID, "pending_ids": pendingIDs, "cost_fen": roundedCost,
		})
	} else {
		s.auditProactive(ctx, user, auditProactiveNotify, "proactive:"+task.Slug, map[string]any{
			"task_id": task.ID, "summary": clipRunes(finalSummary, 240), "cost_fen": roundedCost, "digest": deferToBriefing,
		})
	}

	return finishRun(runStatus, finalSummary, fp, "", totalPromptTok, totalCompTok, roundedCost, cardPayload, pendingIDs, true, 0)
}

func isNoActionReply(s string) bool {
	trimmed := strings.TrimSpace(strings.Trim(strings.ToUpper(s), ".!`\"'"))
	return trimmed == "" || trimmed == "NO_ACTION" || trimmed == "HEARTBEAT_OK"
}

func encodeToolCallsForLLM(calls []store.AdminChatToolCall) []map[string]any {
	out := make([]map[string]any, 0, len(calls))
	for _, tc := range calls {
		out = append(out, map[string]any{
			"id":   tc.ID,
			"type": "function",
			"function": map[string]any{
				"name":      tc.Name,
				"arguments": tc.Arguments,
			},
		})
	}
	return out
}

func buildProactiveSystemPrompt(
	task *store.ProactiveTask,
	owner *store.User,
	activeApp *store.Asset,
	activeSpec *assetSpec,
	states []store.ProactiveState,
	memories []*store.PersonalMemory,
) string {
	var b strings.Builder
	b.WriteString("你是「内功台」24×7 企业主动巡检数字员工，正在独立隔离上下文中代表企业负责人执行周期/事件检查。\n")
	b.WriteString(fmt.Sprintf("当前执行责任人：%s（%s", owner.DisplayName, owner.Username))
	if owner.Department != "" {
		b.WriteString(" / " + owner.Department)
	}
	b.WriteString("）。\n")
	b.WriteString(fmt.Sprintf("任务名称：%s（%s · 优先级 %s）\n", task.Title, task.Slug, task.Priority))
	if activeApp != nil {
		b.WriteString(fmt.Sprintf("绑定微应用：%s（%s）\n", activeApp.Title, activeApp.Slug))
		if activeSpec != nil && strings.TrimSpace(activeSpec.Persona) != "" {
			b.WriteString("微应用指引：\n" + clipRunes(activeSpec.Persona, 1500) + "\n")
		}
	}
	if memBlock := formatPersonalMemoriesPrompt(memories, "【负责人个人记忆与偏好】"); memBlock != "" {
		b.WriteString(memBlock)
	}
	if len(states) > 0 {
		b.WriteString("\n【上次状态快照（跨次记忆，避免重复预警）】\n")
		for _, st := range states {
			b.WriteString(fmt.Sprintf("- %s: %s\n", st.StateKey, clipRunes(string(st.StateJSON), 600)))
		}
	}
	b.WriteString("\n核心行为规范：\n")
	b.WriteString("1. 只允许依据真实只读工具查回的数据下判断，禁止编造任何数据。\n")
	if task.SilenceMode == store.ProactiveSilenceActionable {
		b.WriteString("2. 如果一切正常、没有达到需要人工处理的异常阈值、或和上次状态快照相比没有新增问题，请只回复 `NO_ACTION`，不要输出客套话。\n")
	}
	b.WriteString("3. 如发现需要写入/修改业务系统的问题，可调用对应写工具生成待确认草稿；写工具会被系统安全拦截并发给人类审批，切勿声称已经修改成功。\n")
	return b.String()
}

// ---- HTTP Handlers ----

type proactiveTaskRequest struct {
	Slug              string          `json:"slug"`
	Scope             string          `json:"scope"`
	Title             string          `json:"title"`
	Description       string          `json:"description"`
	TriggerKind       string          `json:"trigger_kind"`
	CronExpr          string          `json:"cron_expr"`
	Timezone          string          `json:"timezone"`
	IntervalSec       int             `json:"interval_sec"`
	RunAsUserID       int64           `json:"run_as_user_id"`
	AppSlug           string          `json:"app_slug"`
	SourceSkillSlug   string          `json:"source_skill_slug"`
	ModelName         string          `json:"model_name"`
	PromptTemplate    string          `json:"prompt_template"`
	SilenceMode       string          `json:"silence_mode"`
	DeliveryMode      string          `json:"delivery_mode"`
	BriefingHour      *int            `json:"briefing_hour"`
	Priority          string          `json:"priority"`
	ApprovalPolicy    string          `json:"approval_policy"`
	ActiveHours       json.RawMessage `json:"active_hours"`
	CooldownSec       *int            `json:"cooldown_sec"`
	AllowWriteDraft   *bool           `json:"allow_write_draft"`
	TargetChannelID   *int64          `json:"target_channel_id"`
	TargetChatType    string          `json:"target_chat_type"`
	TargetExternalID  string          `json:"target_external_id"`
	MaxTokensPerRun   *int            `json:"max_tokens_per_run"`
	MonthlyFenLimit   *int64          `json:"monthly_fen_limit"`
	AutoPauseFailures *int            `json:"auto_pause_failures"`
	AutoPauseUnread   *int            `json:"auto_pause_unread"`
	Status            string          `json:"status"`
}

func (s *Server) handleListProactiveTasks(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检任务管理权限")
		return
	}
	list, err := s.store.ListProactiveTasks(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": list})
}

func (s *Server) handleGetProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检任务管理权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	t, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	runs, _ := s.store.ListProactiveRuns(r.Context(), t.ID, 20)
	writeJSON(w, http.StatusOK, map[string]any{"task": t, "runs": runs})
}

func (s *Server) handleCreateProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检任务管理权限")
		return
	}
	var req proactiveTaskRequest
	if !readJSON(w, r, &req) {
		return
	}
	req.Slug = strings.TrimSpace(req.Slug)
	req.Title = strings.TrimSpace(req.Title)
	req.PromptTemplate = strings.TrimSpace(req.PromptTemplate)
	if req.Slug == "" || req.Title == "" || req.PromptTemplate == "" {
		writeErr(w, http.StatusBadRequest, "slug、title 与 prompt_template 均为必填")
		return
	}
	if req.TriggerKind == "" {
		req.TriggerKind = store.ProactiveTriggerCron
	}
	tz := strings.TrimSpace(req.Timezone)
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	switch req.TriggerKind {
	case store.ProactiveTriggerCron:
		if err := ValidateCronAndTimezone(req.CronExpr, tz); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	case store.ProactiveTriggerHeartbeat:
		if req.IntervalSec <= 0 {
			req.IntervalSec = 1800
		}
	case store.ProactiveTriggerWebhook:
	default:
		writeErr(w, http.StatusBadRequest, "trigger_kind 仅支持 cron / heartbeat / webhook")
		return
	}

	actor := currentUser(r)
	runAs := req.RunAsUserID
	if runAs <= 0 && actor != nil {
		runAs = actor.ID
	}
	u, err := s.store.GetUser(r.Context(), runAs)
	if err != nil || u.Disabled {
		writeErr(w, http.StatusBadRequest, "绑定负责人账号不存在或已停用")
		return
	}

	scope := strings.TrimSpace(req.Scope)
	if scope == "" {
		scope = store.ProactiveScopeOrg
	}
	if scope != store.ProactiveScopeOrg && scope != store.ProactiveScopePersonal {
		writeErr(w, http.StatusBadRequest, "scope 仅支持 org 或 personal")
		return
	}
	deliveryMode := strings.TrimSpace(req.DeliveryMode)
	if deliveryMode == "" {
		deliveryMode = store.ProactiveDeliveryImmediate
	}
	if deliveryMode != store.ProactiveDeliveryImmediate && deliveryMode != store.ProactiveDeliveryBriefing {
		writeErr(w, http.StatusBadRequest, "delivery_mode 仅支持 immediate 或 morning_briefing")
		return
	}
	briefingHour := 9
	if req.BriefingHour != nil && *req.BriefingHour >= 0 && *req.BriefingHour <= 23 {
		briefingHour = *req.BriefingHour
	}

	task := &store.ProactiveTask{
		Slug:              req.Slug,
		Scope:             scope,
		Title:             req.Title,
		Description:       strings.TrimSpace(req.Description),
		TriggerKind:       req.TriggerKind,
		CronExpr:          strings.TrimSpace(req.CronExpr),
		Timezone:          tz,
		IntervalSec:       req.IntervalSec,
		RunAsUserID:       runAs,
		AppSlug:           strings.TrimSpace(req.AppSlug),
		SourceSkillSlug:   strings.TrimSpace(req.SourceSkillSlug),
		ModelName:         strings.TrimSpace(req.ModelName),
		PromptTemplate:    req.PromptTemplate,
		SilenceMode:       req.SilenceMode,
		DeliveryMode:      deliveryMode,
		BriefingHour:      briefingHour,
		Priority:          req.Priority,
		ApprovalPolicy:    req.ApprovalPolicy,
		ActiveHoursJSON:   req.ActiveHours,
		CooldownSec:       3600,
		AllowWriteDraft:   true,
		TargetChannelID:   req.TargetChannelID,
		TargetChatType:    req.TargetChatType,
		TargetExternalID:  strings.TrimSpace(req.TargetExternalID),
		MaxTokensPerRun:   8000,
		MonthlyFenLimit:   2000,
		AutoPauseFailures: 5,
		AutoPauseUnread:   7,
		Status:            store.ProactiveStatusActive,
	}
	if req.CooldownSec != nil {
		task.CooldownSec = *req.CooldownSec
	}
	if req.AllowWriteDraft != nil {
		task.AllowWriteDraft = *req.AllowWriteDraft
	}
	if req.MaxTokensPerRun != nil {
		task.MaxTokensPerRun = *req.MaxTokensPerRun
	}
	if req.MonthlyFenLimit != nil {
		task.MonthlyFenLimit = *req.MonthlyFenLimit
	}
	if req.AutoPauseFailures != nil {
		task.AutoPauseFailures = *req.AutoPauseFailures
	}
	if req.AutoPauseUnread != nil {
		task.AutoPauseUnread = *req.AutoPauseUnread
	}
	if req.Status != "" {
		task.Status = req.Status
	}
	if actor != nil {
		id := actor.ID
		task.CreatedBy = &id
	}

	var plainWebhookSecret string
	if task.TriggerKind == store.ProactiveTriggerWebhook {
		plainWebhookSecret = "whsec_" + secret.Token()
		enc, err := s.box.Seal([]byte(plainWebhookSecret))
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		task.WebhookSecretEnc = enc
		task.WebhookSecretHash = secret.Hash(plainWebhookSecret)
		task.WebhookSecretHint = plainWebhookSecret[:10] + "…"
	}

	if task.Status == store.ProactiveStatusActive {
		nxt, err := computeNextTaskRun(task, time.Now().UTC())
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		task.NextRunAt = nxt
	}

	if err := s.store.CreateProactiveTask(r.Context(), task); err != nil {
		if errors.Is(err, store.ErrExists) {
			writeErr(w, http.StatusConflict, "相同 slug 的主动任务已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}

	s.auditProactive(r.Context(), actor, auditProactiveTaskChange, "proactive:"+task.Slug, map[string]any{
		"action": "create", "task_id": task.ID, "trigger_kind": task.TriggerKind,
	})
	resp := map[string]any{"task": task}
	if plainWebhookSecret != "" {
		resp["webhook_secret"] = plainWebhookSecret
	}
	writeJSON(w, http.StatusCreated, resp)
}

func (s *Server) handlePatchProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检任务管理权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	cur, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req proactiveTaskRequest
	if !readJSON(w, r, &req) {
		return
	}
	if s := strings.TrimSpace(req.Title); s != "" {
		cur.Title = s
	}
	if req.Description != "" {
		cur.Description = strings.TrimSpace(req.Description)
	}
	if req.CronExpr != "" {
		cur.CronExpr = strings.TrimSpace(req.CronExpr)
	}
	if req.Timezone != "" {
		cur.Timezone = strings.TrimSpace(req.Timezone)
	}
	if req.IntervalSec > 0 {
		cur.IntervalSec = req.IntervalSec
	}
	if req.TriggerKind != "" {
		cur.TriggerKind = req.TriggerKind
	}
	if cur.TriggerKind == store.ProactiveTriggerCron {
		if err := ValidateCronAndTimezone(cur.CronExpr, cur.Timezone); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if req.PromptTemplate != "" {
		cur.PromptTemplate = strings.TrimSpace(req.PromptTemplate)
	}
	if req.ModelName != "" {
		cur.ModelName = strings.TrimSpace(req.ModelName)
	}
	if req.AppSlug != "" {
		cur.AppSlug = strings.TrimSpace(req.AppSlug)
	}
	if req.SourceSkillSlug != "" {
		cur.SourceSkillSlug = strings.TrimSpace(req.SourceSkillSlug)
	}
	if req.SilenceMode != "" {
		cur.SilenceMode = req.SilenceMode
	}
	if req.DeliveryMode == store.ProactiveDeliveryImmediate || req.DeliveryMode == store.ProactiveDeliveryBriefing {
		cur.DeliveryMode = req.DeliveryMode
	}
	if req.BriefingHour != nil && *req.BriefingHour >= 0 && *req.BriefingHour <= 23 {
		cur.BriefingHour = *req.BriefingHour
	}
	if req.Priority != "" {
		cur.Priority = req.Priority
	}
	if req.ApprovalPolicy != "" {
		cur.ApprovalPolicy = req.ApprovalPolicy
	}
	if len(req.ActiveHours) > 0 {
		cur.ActiveHoursJSON = req.ActiveHours
	}
	if req.CooldownSec != nil {
		cur.CooldownSec = *req.CooldownSec
	}
	if req.AllowWriteDraft != nil {
		cur.AllowWriteDraft = *req.AllowWriteDraft
	}
	if req.TargetChannelID != nil {
		cur.TargetChannelID = req.TargetChannelID
	}
	if req.TargetChatType != "" {
		cur.TargetChatType = req.TargetChatType
	}
	if req.TargetExternalID != "" {
		cur.TargetExternalID = strings.TrimSpace(req.TargetExternalID)
	}
	if req.MaxTokensPerRun != nil {
		cur.MaxTokensPerRun = *req.MaxTokensPerRun
	}
	if req.MonthlyFenLimit != nil {
		cur.MonthlyFenLimit = *req.MonthlyFenLimit
	}
	if req.Status != "" {
		cur.Status = req.Status
		if req.Status == store.ProactiveStatusActive {
			cur.PausedReason = ""
			nxt, err := computeNextTaskRun(cur, time.Now().UTC())
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			cur.NextRunAt = nxt
		}
	}

	if err := s.store.UpdateProactiveTask(r.Context(), cur); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), currentUser(r), auditProactiveTaskChange, "proactive:"+cur.Slug, map[string]any{
		"action": "update", "task_id": cur.ID, "status": cur.Status,
	})
	writeJSON(w, http.StatusOK, map[string]any{"task": cur})
}

func (s *Server) handleDeleteProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检任务管理权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	if err := s.store.DeleteProactiveTask(r.Context(), id); notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	} else if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListProactiveRuns(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检日志查看权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	runs, err := s.store.ListProactiveRuns(r.Context(), id, 50)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": runs})
}

func (s *Server) handleDryRunProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检试跑权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	t, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	res, err := s.executeProactiveTask(r.Context(), t, store.ProactiveSourceDryRun, "", nil, true)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleTriggerProactiveTask(w http.ResponseWriter, r *http.Request) {
	if !canManageProactive(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有主动巡检触发权限")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return
	}
	t, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	res, err := s.executeProactiveTask(r.Context(), t, store.ProactiveSourceManual, "", nil, false)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// POST /api/hooks/proactive/{id}：最小权限独立隔离的外部事件 Webhook 触发入口。
func (s *Server) handleProactiveWebhook(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的 Webhook 任务 ID")
		return
	}
	t, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "主动任务不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if t.TriggerKind != store.ProactiveTriggerWebhook || len(t.WebhookSecretEnc) == 0 {
		writeErr(w, http.StatusForbidden, "该任务未开启 Webhook 触发")
		return
	}
	if t.Status != store.ProactiveStatusActive {
		writeErr(w, http.StatusConflict, "主动任务当前处于暂停状态："+t.Status)
		return
	}

	plainSecret, err := s.box.Open(t.WebhookSecretEnc)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 256<<10))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "读取请求体失败")
		return
	}

	sigHeader := strings.TrimSpace(r.Header.Get("X-Neigong-Signature"))
	sigHex := strings.TrimPrefix(strings.ToLower(sigHeader), "sha256=")
	mac := hmac.New(sha256.New, plainSecret)
	_, _ = mac.Write(body)
	expectedSig := hex.EncodeToString(mac.Sum(nil))
	if sigHex == "" || !hmac.Equal([]byte(sigHex), []byte(expectedSig)) {
		s.auditProactive(r.Context(), nil, auditProactiveWebhookReject, "proactive:"+t.Slug, map[string]any{
			"task_id": t.ID, "ip": clientIP(r), "reason": "invalid_hmac_signature",
		})
		writeErr(w, http.StatusUnauthorized, "Webhook 签名校验失败")
		return
	}

	deliveryID := strings.TrimSpace(r.Header.Get("X-Delivery-ID"))
	if deliveryID == "" {
		deliveryID = strings.TrimSpace(r.Header.Get("X-GitHub-Delivery"))
	}
	if deliveryID == "" {
		sum := sha256.Sum256(body)
		deliveryID = "sha256:" + hex.EncodeToString(sum[:16])
	}

	res, err := s.executeProactiveTask(r.Context(), t, store.ProactiveSourceWebhook, deliveryID, json.RawMessage(body), false)
	if errors.Is(err, store.ErrConflict) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": true, "delivery_key": deliveryID})
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// GET /api/proactive/inbox：脱离线性聊天流的「待办确认与发现中心」。
func (s *Server) handleProactiveInbox(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	actions, err := s.store.ListProactivePendingActions(r.Context(), u.ID, "", 50)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	findings, err := s.store.ListRecentProactiveFindings(r.Context(), u.ID, 20)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	digests, _ := s.store.ListRecentProactiveDigestItemsByUser(r.Context(), u.ID, 30)
	writeJSON(w, http.StatusOK, map[string]any{
		"pending_actions": actions,
		"recent_findings": findings,
		"digest_items":    digests,
	})
}

// POST /api/proactive/inbox/{id}/decide：在待办确认中心批准或拒绝某项主动巡检拟定的写操作。
func (s *Server) handleDecideProactiveInboxAction(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少确认单 ID")
		return
	}
	var req struct {
		Approve bool `json:"approve"`
	}
	if !readJSON(w, r, &req) {
		return
	}

	if !req.Approve {
		act, err := s.store.RejectProactivePendingAction(r.Context(), id, u.ID, "用户在待办确认中心拒绝")
		if notFound(err) {
			writeErr(w, http.StatusNotFound, "待确认项不存在、已处理或已过期")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if act.IMPendingActionID != "" {
			_ = s.store.FinishIMPendingAction(r.Context(), act.IMPendingActionID, store.IMActionRejected, "用户在待办确认中心拒绝")
		}
		_ = s.store.ResetProactiveUnreadStreak(r.Context(), act.TaskID)
		s.auditProactive(r.Context(), u, auditProactiveWriteConfirm, "connection:"+act.AssetSlug, map[string]any{
			"task_id": act.TaskID, "action_id": act.ID, "tool": act.ToolName, "approve": false, "via": "inbox",
		})
		writeJSON(w, http.StatusOK, map[string]any{"action": act})
		return
	}

	act, err := s.store.ClaimProactivePendingAction(r.Context(), id, u.ID)
	if notFound(err) {
		writeErr(w, http.StatusConflict, "该待确认项已处理、已过期或无权操作")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}

	// 1. 完整性校验（防篡改）
	_, curHash := canonicalArgs(act.ArgsJSON)
	if curHash != act.ArgsHash {
		_ = s.store.FinishProactivePendingAction(r.Context(), act.ID, store.ProactiveActionFailed, "参数完整性校验失败")
		writeErr(w, http.StatusConflict, "参数完整性校验失败")
		return
	}

	// 2. 实时二次鉴权（复核最新 RBAC 与目标连接写工具权限）
	v := viewer{user: u, access: currentAccess(r)}
	cat, err := s.userCatalog(r.Context(), v)
	if err != nil {
		_ = s.store.FinishProactivePendingAction(r.Context(), act.ID, store.ProactiveActionFailed, "无法加载权限目录")
		s.internalErr(w, r, err)
		return
	}
	var targetAsset *store.Asset
	var targetTool *store.ConnectionTool
	for _, cn := range cat.conns {
		if cn.asset.ID != act.AssetID {
			continue
		}
		for _, t := range cn.tools {
			if t.Name == act.ToolName {
				targetAsset = cn.asset
				targetTool = t
				break
			}
		}
	}
	if targetAsset == nil || targetTool == nil {
		_ = s.store.FinishProactivePendingAction(r.Context(), act.ID, store.ProactiveActionFailed, "当前账号已不再拥有该工具的执行权限")
		writeErr(w, http.StatusForbidden, "你的账号已不再拥有该写工具权限")
		return
	}

	// 3. 经企业连接网关落库
	base, _ := s.connectBase(r.Context(), r)
	mcpRaw := s.callConnectionTool(r.Context(), targetAsset, targetTool, v, base, act.ArgsJSON)
	toolText, isErr := extractMCPText(mcpRaw)
	toolText = clipRunes(redactAssistantSecrets(strings.TrimSpace(toolText)), 4000)
	if toolText == "" {
		if isErr {
			toolText = "上游返回了错误但未提供详情"
		} else {
			toolText = "执行成功"
		}
	}
	status := store.ProactiveActionExecuted
	imStatus := store.IMActionExecuted
	if isErr {
		status = store.ProactiveActionFailed
		imStatus = store.IMActionFailed
	}
	_ = s.store.FinishProactivePendingAction(r.Context(), act.ID, status, toolText)
	if act.IMPendingActionID != "" {
		_ = s.store.FinishIMPendingAction(r.Context(), act.IMPendingActionID, imStatus, toolText)
	}
	_ = s.store.ResetProactiveUnreadStreak(r.Context(), act.TaskID)
	s.auditProactive(r.Context(), u, auditProactiveWriteConfirm, "connection:"+act.AssetSlug, map[string]any{
		"task_id": act.TaskID, "action_id": act.ID, "tool": act.ToolName, "approve": true, "ok": !isErr, "via": "inbox",
	})
	act.Status = status
	act.ResultText = toolText
	writeJSON(w, http.StatusOK, map[string]any{"action": act, "ok": !isErr})
}

// resolveUserDefaultIMTarget looks up an enabled IM channel + external user ID bound to userID.
func (s *Server) resolveUserDefaultIMTarget(ctx context.Context, userID int64) (*int64, string) {
	bindings, err := s.store.ListIMBindings(ctx, "")
	if err != nil {
		return nil, ""
	}
	channels, err := s.store.ListIMChannels(ctx)
	if err != nil {
		return nil, ""
	}
	enabledCh := map[int64]*store.IMChannel{}
	firstByPlat := map[string]*store.IMChannel{}
	for _, ch := range channels {
		if !ch.Enabled {
			continue
		}
		enabledCh[ch.ID] = ch
		if _, ok := firstByPlat[ch.Platform]; !ok {
			firstByPlat[ch.Platform] = ch
		}
	}
	for _, b := range bindings {
		if b.UserID != userID || strings.TrimSpace(b.ExternalUserID) == "" {
			continue
		}
		var ch *store.IMChannel
		if b.ChannelID != nil {
			ch = enabledCh[*b.ChannelID]
		}
		if ch == nil {
			ch = firstByPlat[b.Platform]
		}
		if ch != nil {
			chID := ch.ID
			return &chID, b.ExternalUserID
		}
	}
	return nil, ""
}

// FlushDueMorningBriefings groups undelivered digest items per user, pushes ONE consolidated briefing card
// once the user's configured briefing_hour is reached in their timezone, and marks those items delivered.
func (s *Server) FlushDueMorningBriefings(ctx context.Context, nowUTC time.Time) (int, error) {
	items, err := s.store.ListUndeliveredProactiveDigestItems(ctx, 200)
	if err != nil || len(items) == 0 {
		return 0, err
	}

	byUser := map[int64][]*store.ProactiveDigestItem{}
	userOrder := []int64{}
	for _, it := range items {
		if _, ok := byUser[it.UserID]; !ok {
			userOrder = append(userOrder, it.UserID)
		}
		byUser[it.UserID] = append(byUser[it.UserID], it)
	}

	flushedUsers := 0
	for _, uid := range userOrder {
		group := byUser[uid]
		if len(group) == 0 {
			continue
		}
		u, err := s.store.GetUser(ctx, uid)
		if err != nil || u.Disabled || u.AccountType != store.AccountHuman {
			ids := make([]int64, 0, len(group))
			for _, it := range group {
				ids = append(ids, it.ID)
			}
			_ = s.store.MarkProactiveDigestItemsDelivered(ctx, ids)
			continue
		}

		first := group[0]
		tzName := strings.TrimSpace(first.Timezone)
		if tzName == "" {
			tzName = "Asia/Shanghai"
		}
		loc, err := time.LoadLocation(tzName)
		if err != nil {
			loc = time.FixedZone("CST", 8*3600)
		}
		localNow := nowUTC.In(loc)
		bHour := first.BriefingHour
		if bHour < 0 || bHour > 23 {
			bHour = 9
		}
		if localNow.Hour() < bHour {
			continue
		}

		var chID *int64
		var extID string
		for _, it := range group {
			if it.TargetChannelID != nil && *it.TargetChannelID > 0 && strings.TrimSpace(it.TargetExternalID) != "" {
				chID = it.TargetChannelID
				extID = it.TargetExternalID
				break
			}
		}
		if chID == nil || extID == "" {
			chID, extID = s.resolveUserDefaultIMTarget(ctx, uid)
		}

		if chID != nil && extID != "" {
			if _, drv, err := s.resolveProactiveIMDriver(ctx, *chID); err == nil {
				var msg strings.Builder
				fmt.Fprintf(&msg, "☀️ **今日个人分身晨报（%d 条动态）**\n", len(group))
				for i, it := range group {
					fmt.Fprintf(&msg, "\n%d. **%s**（%s）\n%s\n", i+1, it.Title, strings.ToUpper(it.Priority), clipRunes(it.Summary, 400))
				}
				if _, err := drv.SendDirectText(ctx, extID, msg.String()); err != nil {
					s.log.Warn("发送个人晨报汇总失败", "user_id", uid, "err", err)
				}
			}
		}

		ids := make([]int64, 0, len(group))
		for _, it := range group {
			ids = append(ids, it.ID)
		}
		if err := s.store.MarkProactiveDigestItemsDelivered(ctx, ids); err == nil {
			flushedUsers++
			s.auditProactive(ctx, u, auditProactiveNotify, "briefing:user:"+strconv.FormatInt(uid, 10), map[string]any{
				"items": len(ids), "via": "morning_briefing",
			})
		}
	}
	return flushedUsers, nil
}

// ---- 员工个人分身（Personal Routines）自助接口 ----

func (s *Server) requireOwnedPersonalTask(w http.ResponseWriter, r *http.Request) (*store.User, *store.ProactiveTask, bool) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return nil, nil, false
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的任务 ID")
		return nil, nil, false
	}
	t, err := s.store.GetProactiveTask(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "个人主动任务不存在")
		return nil, nil, false
	}
	if err != nil {
		s.internalErr(w, r, err)
		return nil, nil, false
	}
	if t.Scope != store.ProactiveScopePersonal || t.RunAsUserID != u.ID {
		writeErr(w, http.StatusForbidden, "仅支持管理本人创建的个人主动任务")
		return nil, nil, false
	}
	return u, t, true
}

// GET /api/proactive/my/tasks
func (s *Server) handleListMyProactiveTasks(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	items, err := s.store.ListProactiveTasksByOwner(r.Context(), u.ID, store.ProactiveScopePersonal)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	chID, extID := s.resolveUserDefaultIMTarget(r.Context(), u.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"items":    items,
		"limit":    maxPersonalRoutinesPerUser,
		"im_bound": chID != nil && extID != "",
	})
}

// POST /api/proactive/my/tasks
func (s *Server) handleCreateMyProactiveTask(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	cnt, err := s.store.CountPersonalProactiveTasks(r.Context(), u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if cnt >= maxPersonalRoutinesPerUser {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("个人主动任务最多创建 %d 个", maxPersonalRoutinesPerUser))
		return
	}
	var req proactiveTaskRequest
	if !readJSON(w, r, &req) {
		return
	}
	title := strings.TrimSpace(req.Title)
	prompt := strings.TrimSpace(req.PromptTemplate)
	if title == "" || prompt == "" {
		writeErr(w, http.StatusBadRequest, "任务标题（title）与指令（prompt_template）为必填")
		return
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" {
		slug = fmt.Sprintf("p-%d-%s", u.ID, secret.Token()[:8])
	}
	kind := strings.TrimSpace(req.TriggerKind)
	if kind == "" {
		kind = store.ProactiveTriggerCron
	}
	tz := strings.TrimSpace(req.Timezone)
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	intervalSec := req.IntervalSec
	switch kind {
	case store.ProactiveTriggerCron:
		if err := ValidateCronAndTimezone(req.CronExpr, tz); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	case store.ProactiveTriggerHeartbeat:
		if intervalSec < minPersonalHeartbeatSec {
			intervalSec = minPersonalHeartbeatSec
		}
	default:
		writeErr(w, http.StatusBadRequest, "个人任务仅支持 cron 或 heartbeat 触发")
		return
	}
	deliveryMode := strings.TrimSpace(req.DeliveryMode)
	if deliveryMode != store.ProactiveDeliveryBriefing {
		deliveryMode = store.ProactiveDeliveryImmediate
	}
	briefingHour := 9
	if req.BriefingHour != nil && *req.BriefingHour >= 0 && *req.BriefingHour <= 23 {
		briefingHour = *req.BriefingHour
	}
	silenceMode := strings.TrimSpace(req.SilenceMode)
	if silenceMode != store.ProactiveSilenceAlways {
		silenceMode = store.ProactiveSilenceActionable
	}
	priority := strings.TrimSpace(req.Priority)
	if priority != store.ProactivePriorityP0 && priority != store.ProactivePriorityP2 {
		priority = store.ProactivePriorityP1
	}
	monthlyFen := int64(500)
	if req.MonthlyFenLimit != nil && *req.MonthlyFenLimit > 0 {
		monthlyFen = *req.MonthlyFenLimit
	}
	if monthlyFen > maxPersonalMonthlyFen {
		monthlyFen = maxPersonalMonthlyFen
	}

	chID, extID := s.resolveUserDefaultIMTarget(r.Context(), u.ID)
	allowDraft := true
	if req.AllowWriteDraft != nil {
		allowDraft = *req.AllowWriteDraft
	}
	uid := u.ID
	task := &store.ProactiveTask{
		Slug:              slug,
		Scope:             store.ProactiveScopePersonal,
		Title:             title,
		Description:       strings.TrimSpace(req.Description),
		TriggerKind:       kind,
		CronExpr:          strings.TrimSpace(req.CronExpr),
		Timezone:          tz,
		IntervalSec:       intervalSec,
		RunAsUserID:       u.ID,
		AppSlug:           strings.TrimSpace(req.AppSlug),
		SourceSkillSlug:   strings.TrimSpace(req.SourceSkillSlug),
		ModelName:         strings.TrimSpace(req.ModelName),
		PromptTemplate:    prompt,
		SilenceMode:       silenceMode,
		DeliveryMode:      deliveryMode,
		BriefingHour:      briefingHour,
		Priority:          priority,
		ApprovalPolicy:    store.ProactiveApprovalAlwaysConfirm,
		ActiveHoursJSON:   req.ActiveHours,
		CooldownSec:       3600,
		AllowWriteDraft:   allowDraft,
		TargetChannelID:   chID,
		TargetChatType:    "single",
		TargetExternalID:  extID,
		MaxTokensPerRun:   6000,
		MonthlyFenLimit:   monthlyFen,
		AutoPauseFailures: 5,
		AutoPauseUnread:   7,
		Status:            store.ProactiveStatusActive,
		CreatedBy:         &uid,
	}
	if req.CooldownSec != nil && *req.CooldownSec >= 0 {
		task.CooldownSec = *req.CooldownSec
	}
	nxt, err := computeNextTaskRun(task, time.Now().UTC())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	task.NextRunAt = nxt

	if err := s.store.CreateProactiveTask(r.Context(), task); err != nil {
		if errors.Is(err, store.ErrExists) {
			writeErr(w, http.StatusConflict, "相同标识的个人任务已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), u, auditProactiveTaskChange, "proactive:"+task.Slug, map[string]any{
		"action": "create_personal", "task_id": task.ID, "delivery_mode": task.DeliveryMode,
	})
	writeJSON(w, http.StatusCreated, map[string]any{"task": task})
}

// PATCH /api/proactive/my/tasks/{id}
func (s *Server) handlePatchMyProactiveTask(w http.ResponseWriter, r *http.Request) {
	u, cur, ok := s.requireOwnedPersonalTask(w, r)
	if !ok {
		return
	}
	var req proactiveTaskRequest
	if !readJSON(w, r, &req) {
		return
	}
	if v := strings.TrimSpace(req.Title); v != "" {
		cur.Title = v
	}
	if req.Description != "" {
		cur.Description = strings.TrimSpace(req.Description)
	}
	if req.CronExpr != "" {
		cur.CronExpr = strings.TrimSpace(req.CronExpr)
	}
	if req.Timezone != "" {
		cur.Timezone = strings.TrimSpace(req.Timezone)
	}
	if req.IntervalSec > 0 {
		if req.IntervalSec < minPersonalHeartbeatSec {
			cur.IntervalSec = minPersonalHeartbeatSec
		} else {
			cur.IntervalSec = req.IntervalSec
		}
	}
	if req.TriggerKind == store.ProactiveTriggerCron || req.TriggerKind == store.ProactiveTriggerHeartbeat {
		cur.TriggerKind = req.TriggerKind
	}
	if cur.TriggerKind == store.ProactiveTriggerCron {
		if err := ValidateCronAndTimezone(cur.CronExpr, cur.Timezone); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if req.PromptTemplate != "" {
		cur.PromptTemplate = strings.TrimSpace(req.PromptTemplate)
	}
	if req.AppSlug != "" {
		cur.AppSlug = strings.TrimSpace(req.AppSlug)
	}
	if req.SilenceMode == store.ProactiveSilenceActionable || req.SilenceMode == store.ProactiveSilenceAlways {
		cur.SilenceMode = req.SilenceMode
	}
	if req.DeliveryMode == store.ProactiveDeliveryImmediate || req.DeliveryMode == store.ProactiveDeliveryBriefing {
		cur.DeliveryMode = req.DeliveryMode
	}
	if req.BriefingHour != nil && *req.BriefingHour >= 0 && *req.BriefingHour <= 23 {
		cur.BriefingHour = *req.BriefingHour
	}
	if req.Priority == store.ProactivePriorityP0 || req.Priority == store.ProactivePriorityP1 || req.Priority == store.ProactivePriorityP2 {
		cur.Priority = req.Priority
	}
	if len(req.ActiveHours) > 0 {
		cur.ActiveHoursJSON = req.ActiveHours
	}
	if req.AllowWriteDraft != nil {
		cur.AllowWriteDraft = *req.AllowWriteDraft
	}
	if req.Status == store.ProactiveStatusActive || req.Status == store.ProactiveStatusPaused {
		cur.Status = req.Status
		if cur.Status == store.ProactiveStatusActive {
			cur.PausedReason = ""
			nxt, err := computeNextTaskRun(cur, time.Now().UTC())
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			cur.NextRunAt = nxt
		}
	}
	// 强制锁定个人任务安全不变量
	cur.Scope = store.ProactiveScopePersonal
	cur.RunAsUserID = u.ID
	cur.ApprovalPolicy = store.ProactiveApprovalAlwaysConfirm

	if err := s.store.UpdateProactiveTask(r.Context(), cur); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), u, auditProactiveTaskChange, "proactive:"+cur.Slug, map[string]any{
		"action": "update_personal", "task_id": cur.ID, "status": cur.Status,
	})
	writeJSON(w, http.StatusOK, map[string]any{"task": cur})
}

// DELETE /api/proactive/my/tasks/{id}
func (s *Server) handleDeleteMyProactiveTask(w http.ResponseWriter, r *http.Request) {
	u, cur, ok := s.requireOwnedPersonalTask(w, r)
	if !ok {
		return
	}
	if err := s.store.DeleteProactiveTask(r.Context(), cur.ID); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), u, auditProactiveTaskChange, "proactive:"+cur.Slug, map[string]any{
		"action": "delete_personal", "task_id": cur.ID,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/proactive/my/tasks/{id}/dry-run
func (s *Server) handleDryRunMyProactiveTask(w http.ResponseWriter, r *http.Request) {
	_, cur, ok := s.requireOwnedPersonalTask(w, r)
	if !ok {
		return
	}
	res, err := s.executeProactiveTask(r.Context(), cur, store.ProactiveSourceDryRun, "", nil, true)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// POST /api/proactive/my/tasks/{id}/trigger
func (s *Server) handleTriggerMyProactiveTask(w http.ResponseWriter, r *http.Request) {
	_, cur, ok := s.requireOwnedPersonalTask(w, r)
	if !ok {
		return
	}
	res, err := s.executeProactiveTask(r.Context(), cur, store.ProactiveSourceManual, "", nil, false)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
