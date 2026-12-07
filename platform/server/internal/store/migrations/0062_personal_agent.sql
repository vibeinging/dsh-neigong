-- 0062_personal_agent.sql: 个人主动分身（Personal Routines）、晨报聚合与三层个人记忆表

ALTER TABLE proactive_tasks
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'org'
    CHECK (scope IN ('org', 'personal')),
  ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'immediate'
    CHECK (delivery_mode IN ('immediate', 'morning_briefing')),
  ADD COLUMN IF NOT EXISTS briefing_hour SMALLINT NOT NULL DEFAULT 9
    CHECK (briefing_hour >= 0 AND briefing_hour <= 23);

CREATE INDEX IF NOT EXISTS idx_proactive_tasks_user_scope
  ON proactive_tasks (run_as_user_id, scope, status);

CREATE TABLE IF NOT EXISTS proactive_digest_items (
  id                 BIGSERIAL PRIMARY KEY,
  user_id            BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id            BIGINT NOT NULL REFERENCES proactive_tasks(id) ON DELETE CASCADE,
  run_id             BIGINT REFERENCES proactive_runs(id) ON DELETE SET NULL,
  priority           TEXT NOT NULL DEFAULT 'p1',
  title              TEXT NOT NULL,
  summary            TEXT NOT NULL,
  fingerprint        TEXT NOT NULL DEFAULT '',
  briefing_hour      SMALLINT NOT NULL DEFAULT 9,
  timezone           TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  target_channel_id  BIGINT REFERENCES im_channels(id) ON DELETE SET NULL,
  target_external_id TEXT NOT NULL DEFAULT '',
  delivered_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_proactive_digest_pending
  ON proactive_digest_items (user_id, created_at ASC)
  WHERE delivered_at IS NULL;

CREATE TABLE IF NOT EXISTS personal_memories (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'fact'
               CHECK (kind IN ('profile', 'preference', 'fact', 'rule')),
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'manual',
  pinned     BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_personal_memories_user
  ON personal_memories (user_id, pinned DESC, updated_at DESC);
