-- 0063_sandbox_runs.sql: L3 云端按需瞬时沙盒运行历史与用户隔离输出产物元数据

CREATE TABLE IF NOT EXISTS sandbox_runs (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source         TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'im', 'proactive')),
  language       TEXT NOT NULL,
  script         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('ok', 'error', 'timeout')),
  exit_code      INTEGER NOT NULL DEFAULT 0,
  stdout         TEXT NOT NULL DEFAULT '',
  stderr         TEXT NOT NULL DEFAULT '',
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  artifacts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sandbox_runs_user_created
  ON sandbox_runs (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sandbox_artifacts (
  id         TEXT PRIMARY KEY,
  run_id     BIGINT NOT NULL REFERENCES sandbox_runs(id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256     TEXT NOT NULL DEFAULT '',
  disk_path  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sandbox_artifacts_user_created
  ON sandbox_artifacts (user_id, created_at DESC);
