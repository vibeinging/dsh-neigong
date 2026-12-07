package store

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestProactiveStoreLifecycleAndIdempotency(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()

	u := &User{Username: "proactive-owner", DisplayName: "主动巡检负责人", AccountType: AccountHuman}
	if err := st.CreateUser(ctx, u); err != nil {
		t.Fatalf("create user: %v", err)
	}

	due := now().Add(-1 * time.Minute)
	task := &ProactiveTask{
		Slug:              "low-stock-watch",
		Title:             "低库存物料预警",
		Description:       "每早检查 NocoDB 库存并起草采购建议",
		TriggerKind:       ProactiveTriggerCron,
		CronExpr:          "0 9 * * 1-5",
		Timezone:          "Asia/Shanghai",
		RunAsUserID:       u.ID,
		AppSlug:           "erp-procurement",
		PromptTemplate:    "检查库存是否低于安全阈值",
		ActiveHoursJSON:   json.RawMessage(`{"start":"08:30","end":"20:30","weekdays":[1,2,3,4,5]}`),
		CooldownSec:       3600,
		AllowWriteDraft:   true,
		MaxTokensPerRun:   6000,
		MonthlyFenLimit:   1500,
		AutoPauseFailures: 5,
		AutoPauseUnread:   7,
		NextRunAt:         &due,
		CreatedBy:         &u.ID,
	}
	if err := st.CreateProactiveTask(ctx, task); err != nil {
		t.Fatalf("CreateProactiveTask: %v", err)
	}
	if task.ID <= 0 {
		t.Fatalf("expected positive task ID, got %d", task.ID)
	}

	// 到期抢占一次；紧接着再抢占应为空（租约窗口期内不重复触发）
	claimed, err := st.ClaimDueProactiveTasks(ctx, 10, now(), 5*time.Minute)
	if err != nil {
		t.Fatalf("ClaimDueProactiveTasks: %v", err)
	}
	if len(claimed) != 1 || claimed[0].ID != task.ID {
		t.Fatalf("expected 1 claimed task, got %+v", claimed)
	}
	claimed2, err := st.ClaimDueProactiveTasks(ctx, 10, now(), 5*time.Minute)
	if err != nil {
		t.Fatalf("ClaimDueProactiveTasks 2nd: %v", err)
	}
	if len(claimed2) != 0 {
		t.Fatalf("expected 0 tasks on immediate second claim, got %d", len(claimed2))
	}

	// delivery_key 幂等去重校验
	r1 := &ProactiveRun{
		TaskID:        task.ID,
		DeliveryKey:   "wh-delivery-001",
		TriggerSource: ProactiveSourceWebhook,
		OwnerInstance: "node-1",
	}
	if err := st.StartProactiveRun(ctx, r1); err != nil {
		t.Fatalf("StartProactiveRun 1st: %v", err)
	}
	rDup := &ProactiveRun{
		TaskID:        task.ID,
		DeliveryKey:   "wh-delivery-001",
		TriggerSource: ProactiveSourceWebhook,
		OwnerInstance: "node-2",
	}
	if err := st.StartProactiveRun(ctx, rDup); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for duplicate delivery_key, got %v", err)
	}

	r1.Status = ProactiveRunPendingWrite
	r1.Summary = "发现 2 种物料低于安全库存"
	r1.CostFen = 12
	r1.DurationMs = 450
	if err := st.FinishProactiveRun(ctx, r1); err != nil {
		t.Fatalf("FinishProactiveRun: %v", err)
	}

	cost, err := st.MonthCostFenByProactiveTask(ctx, task.ID)
	if err != nil || cost != 12 {
		t.Fatalf("MonthCostFenByProactiveTask got=%d err=%v", cost, err)
	}

	// 持久化 state KV 与 pending action，并验证并发/重复认领只成功一次
	if err := st.UpsertProactiveState(ctx, ProactiveState{
		TaskID:      task.ID,
		StateKey:    "sku-1001",
		StateJSON:   json.RawMessage(`{"stock":3}`),
		Fingerprint: "fp-1",
	}); err != nil {
		t.Fatalf("UpsertProactiveState: %v", err)
	}
	states, err := st.ListProactiveStates(ctx, task.ID, 10)
	if err != nil || len(states) != 1 || states[0].StateKey != "sku-1001" {
		t.Fatalf("ListProactiveStates got=%+v err=%v", states, err)
	}

	act := &ProactivePendingAction{
		ID:                "ppa_test_1",
		TaskID:            task.ID,
		RunID:             &r1.ID,
		UserID:            u.ID,
		AssetID:           99,
		AssetSlug:         "nocodb-erp",
		AssetTitle:        "NocoDB ERP",
		ToolName:          "create_pr",
		ArgsJSON:          json.RawMessage(`{"sku":"1001","qty":50}`),
		ArgsHash:          "hash1001",
		Preview:           "创建采购申请 SKU 1001 × 50",
		IMPendingActionID: "ima_linked_1",
		ExpiresAt:         now().Add(time.Hour),
	}
	if err := st.CreateProactivePendingAction(ctx, act); err != nil {
		t.Fatalf("CreateProactivePendingAction: %v", err)
	}
	// IM 联动回调同步并清零未读连击
	syncedTaskID, err := st.SyncProactivePendingActionByIM(ctx, "ima_linked_1", ProactiveActionExecuted, "已创建 PR-88")
	if err != nil || syncedTaskID != task.ID {
		t.Fatalf("SyncProactivePendingActionByIM got taskID=%d err=%v", syncedTaskID, err)
	}
	// 已被 IM 执行后，Web 端再次抢占必须失败
	if _, err := st.ClaimProactivePendingAction(ctx, act.ID, u.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after action already executed, got %v", err)
	}

	// 验证崩溃孤儿 running 回收
	rStale := &ProactiveRun{TaskID: task.ID, TriggerSource: ProactiveSourceSchedule, OwnerInstance: "dead"}
	if err := st.StartProactiveRun(ctx, rStale); err != nil {
		t.Fatalf("StartProactiveRun stale: %v", err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE proactive_runs SET heartbeat_at = $2, started_at = $2 WHERE id = $1`, rStale.ID, now().Add(-10*time.Minute)); err != nil {
		t.Fatalf("backdate stale run: %v", err)
	}
	n, err := st.FailStaleProactiveRuns(ctx, 2*time.Minute)
	if err != nil || n != 1 {
		t.Fatalf("FailStaleProactiveRuns got n=%d err=%v", n, err)
	}
}

func TestPersonalAgentStoreDigestAndMemoryIsolation(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()

	u1 := &User{Username: "alice-personal", DisplayName: "Alice", AccountType: AccountHuman}
	u2 := &User{Username: "bob-personal", DisplayName: "Bob", AccountType: AccountHuman}
	if err := st.CreateUser(ctx, u1); err != nil {
		t.Fatalf("create u1: %v", err)
	}
	if err := st.CreateUser(ctx, u2); err != nil {
		t.Fatalf("create u2: %v", err)
	}

	pTask := &ProactiveTask{
		Slug:           "alice-daily-brief",
		Scope:          ProactiveScopePersonal,
		Title:          "个人日报巡检",
		TriggerKind:    ProactiveTriggerCron,
		CronExpr:       "45 8 * * 1-5",
		RunAsUserID:    u1.ID,
		PromptTemplate: "总结我的昨日工单与客户进展",
		DeliveryMode:   ProactiveDeliveryBriefing,
		BriefingHour:   9,
		CreatedBy:      &u1.ID,
	}
	if err := st.CreateProactiveTask(ctx, pTask); err != nil {
		t.Fatalf("CreateProactiveTask personal: %v", err)
	}
	cnt, err := st.CountPersonalProactiveTasks(ctx, u1.ID)
	if err != nil || cnt != 1 {
		t.Fatalf("CountPersonalProactiveTasks got=%d err=%v", cnt, err)
	}
	ownerList, err := st.ListProactiveTasksByOwner(ctx, u1.ID, ProactiveScopePersonal)
	if err != nil || len(ownerList) != 1 || ownerList[0].DeliveryMode != ProactiveDeliveryBriefing {
		t.Fatalf("ListProactiveTasksByOwner got=%+v err=%v", ownerList, err)
	}

	d := &ProactiveDigestItem{
		UserID:       u1.ID,
		TaskID:       pTask.ID,
		Priority:     ProactivePriorityP1,
		Title:        pTask.Title,
		Summary:      "共有 3 项客户合同本周五到期。",
		BriefingHour: 9,
		Timezone:     "Asia/Shanghai",
	}
	if err := st.InsertProactiveDigestItem(ctx, d); err != nil {
		t.Fatalf("InsertProactiveDigestItem: %v", err)
	}
	undeliv, err := st.ListUndeliveredProactiveDigestItems(ctx, 20)
	if err != nil || len(undeliv) != 1 || undeliv[0].ID != d.ID {
		t.Fatalf("ListUndeliveredProactiveDigestItems got=%+v err=%v", undeliv, err)
	}
	if err := st.MarkProactiveDigestItemsDelivered(ctx, []int64{d.ID}); err != nil {
		t.Fatalf("MarkProactiveDigestItemsDelivered: %v", err)
	}
	undelivAfter, _ := st.ListUndeliveredProactiveDigestItems(ctx, 20)
	if len(undelivAfter) != 0 {
		t.Fatalf("expected 0 undelivered digest items, got %d", len(undelivAfter))
	}
	u1Recent, _ := st.ListRecentProactiveDigestItemsByUser(ctx, u1.ID, 10)
	if len(u1Recent) != 1 || u1Recent[0].DeliveredAt == nil {
		t.Fatalf("expected delivered digest item in user history, got %+v", u1Recent)
	}

	mem := &PersonalMemory{
		UserID:  u1.ID,
		Kind:    MemoryKindPreference,
		Title:   "周报输出格式",
		Content: "先列重点结论，再列阻塞事项，每周五 17:00 发我。",
		Source:  "manual",
		Pinned:  true,
	}
	if err := st.CreatePersonalMemory(ctx, mem); err != nil {
		t.Fatalf("CreatePersonalMemory: %v", err)
	}
	if _, err := st.UpdatePersonalMemory(ctx, u2.ID, mem.ID, PersonalMemoryPatch{Pinned: new(false)}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound when u2 edits u1 memory, got %v", err)
	}
	if err := st.DeletePersonalMemory(ctx, u2.ID, mem.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound when u2 deletes u1 memory, got %v", err)
	}
	mList, err := st.ListPersonalMemories(ctx, u1.ID, 10)
	if err != nil || len(mList) != 1 || !mList[0].Pinned {
		t.Fatalf("ListPersonalMemories u1 got=%+v err=%v", mList, err)
	}
	if m2, _ := st.ListPersonalMemories(ctx, u2.ID, 10); len(m2) != 0 {
		t.Fatalf("expected 0 memories for u2, got %d", len(m2))
	}
	if err := st.DeletePersonalMemory(ctx, u1.ID, mem.ID); err != nil {
		t.Fatalf("DeletePersonalMemory u1: %v", err)
	}
}
