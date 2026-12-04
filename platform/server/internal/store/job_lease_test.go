package store

import (
	"context"
	"testing"
	"time"
)

// TestSyncJobLeasePreventsMultiInstanceClobber 覆盖审查项 #11：
// 第二个实例启动回收失联任务时，不会误标第一个实例仍在活跃心跳的同步任务；
// 租约超期的孤儿任务会被标成 interrupted；单实例优雅退出只中断本实例的任务。
func TestSyncJobLeasePreventsMultiInstanceClobber(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()

	live := &SyncJob{Kind: "preload", Params: []byte(`{"roots":["a"]}`), Total: 1, OwnerID: "instance-a"}
	if err := st.CreateJob(ctx, live); err != nil {
		t.Fatalf("create live job: %v", err)
	}
	stale := &SyncJob{Kind: "preload", Params: []byte(`{"roots":["b"]}`), Total: 1, OwnerID: "instance-dead"}
	if err := st.CreateJob(ctx, stale); err != nil {
		t.Fatalf("create stale job: %v", err)
	}
	// 把已崩溃实例的任务心跳回拨到 5 分钟前
	if _, err := st.DB().ExecContext(ctx, "UPDATE sync_jobs SET heartbeat_at = $1, created_at = $1 WHERE id = $2",
		now().Add(-5*time.Minute), stale.ID); err != nil {
		t.Fatalf("backdate stale job: %v", err)
	}

	// 模拟第二个实例启动执行失联回收（90s 租约）
	n, err := st.FailStaleRunningJobs(ctx, 90*time.Second)
	if err != nil {
		t.Fatalf("FailStaleRunningJobs: %v", err)
	}
	if n != 1 {
		t.Fatalf("应只回收 1 个超时任务，实际 %d", n)
	}

	gotLive, err := st.GetJob(ctx, live.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotLive.Status != "running" {
		t.Fatalf("活跃实例任务不应被误标为中断，实际 status=%s", gotLive.Status)
	}
	gotStale, err := st.GetJob(ctx, stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotStale.Status != "interrupted" || gotStale.FinishedAt == nil {
		t.Fatalf("失联实例任务应被标成 interrupted 且记录结束时间：%+v", gotStale)
	}

	// TouchJobHeartbeat 刷新心跳后继续保持活跃
	if err := st.TouchJobHeartbeat(ctx, live.ID, "instance-a"); err != nil {
		t.Fatalf("TouchJobHeartbeat: %v", err)
	}

	// 实例 B 的任务不受实例 A 优雅退出清理影响
	jobB := &SyncJob{Kind: "import", Params: []byte(`{}`), Total: 1, OwnerID: "instance-b"}
	if err := st.CreateJob(ctx, jobB); err != nil {
		t.Fatalf("create jobB: %v", err)
	}
	owned, err := st.FailOwnerRunningJobs(ctx, "instance-a")
	if err != nil {
		t.Fatalf("FailOwnerRunningJobs: %v", err)
	}
	if owned != 1 {
		t.Fatalf("实例 A 退出应只中断自己的 1 个任务，实际 %d", owned)
	}
	gotLive, _ = st.GetJob(ctx, live.ID)
	gotB, _ := st.GetJob(ctx, jobB.ID)
	if gotLive.Status != "interrupted" {
		t.Fatalf("实例 A 的任务应被标为 interrupted，实际 %s", gotLive.Status)
	}
	if gotB.Status != "running" {
		t.Fatalf("实例 B 的任务不应被实例 A 退出影响，实际 %s", gotB.Status)
	}
}
