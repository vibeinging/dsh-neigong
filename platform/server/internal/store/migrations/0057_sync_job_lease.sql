-- 同步任务执行实例归属与心跳租约，避免多实例或滚动升级启动时误标其他实例仍在执行的任务。
ALTER TABLE sync_jobs ADD COLUMN IF NOT EXISTS owner_id VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE sync_jobs ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ(3) NULL;
