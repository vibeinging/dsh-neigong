-- 0061_proactive_tasks.sql: 服务端 24×7 主动式 AI 巡检任务、执行记录、增量状态集与待确认草稿队列。

CREATE TABLE IF NOT EXISTS proactive_tasks (
  id                     BIGSERIAL PRIMARY KEY,
  slug                   TEXT NOT NULL UNIQUE,
  title                  TEXT NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  trigger_kind           TEXT NOT NULL CHECK (trigger_kind IN ('heartbeat', 'cron', 'webhook')),
  cron_expr              TEXT NOT NULL DEFAULT '',
  timezone               TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  interval_sec           INTEGER NOT NULL DEFAULT 0,
  webhook_secret_enc     BYTEA NOT NULL DEFAULT ''::bytea,
  webhook_secret_hash    TEXT NOT NULL DEFAULT '',
  webhook_secret_hint    TEXT NOT NULL DEFAULT '',

  run_as_user_id         BIGINT NOT NULL REFERENCES users(id),
  app_slug               TEXT NOT NULL DEFAULT '',
  source_skill_slug      TEXT NOT NULL DEFAULT '',
  model_name             TEXT NOT NULL DEFAULT '',
  prompt_template        TEXT NOT NULL,

  silence_mode           TEXT NOT NULL DEFAULT 'actionable_only'
                           CHECK (silence_mode IN ('actionable_only', 'always_notify')),
  priority               TEXT NOT NULL DEFAULT 'p1'
                           CHECK (priority IN ('p0', 'p1', 'p2')),
  approval_policy        TEXT NOT NULL DEFAULT 'always_confirm'
                           CHECK (approval_policy IN ('always_confirm', 'low_risk_auto')),
  active_hours_json      JSONB NOT NULL DEFAULT '{"start":"08:30","end":"20:30","weekdays":[1,2,3,4,5]}'::jsonb,
  cooldown_sec           INTEGER NOT NULL DEFAULT 3600,
  allow_write_draft      BOOLEAN NOT NULL DEFAULT TRUE,

  target_channel_id      BIGINT REFERENCES im_channels(id) ON DELETE SET NULL,
  target_chat_type       TEXT NOT NULL DEFAULT 'single' CHECK (target_chat_type IN ('single', 'group')),
  target_external_id     TEXT NOT NULL DEFAULT '',

  max_tokens_per_run     INTEGER NOT NULL DEFAULT 8000,
  monthly_fen_limit      BIGINT NOT NULL DEFAULT 2000,
  auto_pause_failures    INTEGER NOT NULL DEFAULT 5,
  auto_pause_unread      INTEGER NOT NULL DEFAULT 7,
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  unread_streak          INTEGER NOT NULL DEFAULT 0,

  status                 TEXT NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'paused', 'paused_offboarded', 'paused_budget', 'paused_fatigue')),
  paused_reason          TEXT NOT NULL DEFAULT '',
  next_run_at            TIMESTAMPTZ,
  last_run_at            TIMESTAMPTZ,
  last_notified_at       TIMESTAMPTZ,
  last_fingerprint       TEXT NOT NULL DEFAULT '',

  created_by             BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_proactive_tasks_due
  ON proactive_tasks (status, trigger_kind, next_run_at)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS proactive_runs (
  id                      BIGSERIAL PRIMARY KEY,
  task_id                 BIGINT NOT NULL REFERENCES proactive_tasks(id) ON DELETE CASCADE,
  delivery_key            TEXT NOT NULL DEFAULT '',
  trigger_source          TEXT NOT NULL CHECK (trigger_source IN ('schedule', 'webhook', 'dry_run', 'manual')),
  owner_instance          TEXT NOT NULL DEFAULT '',
  heartbeat_at            TIMESTAMPTZ,
  status                  TEXT NOT NULL CHECK (status IN (
                            'running', 'no_action', 'notified', 'pending_write',
                            'failed', 'skipped_quiet', 'skipped_budget',
                            'skipped_offboarded', 'skipped_cooldown'
                          )),
  fingerprint             TEXT NOT NULL DEFAULT '',
  summary                 TEXT NOT NULL DEFAULT '',
  card_payload_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  pending_action_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_tokens           INTEGER NOT NULL DEFAULT 0,
  completion_tokens       INTEGER NOT NULL DEFAULT 0,
  cost_fen                BIGINT NOT NULL DEFAULT 0,
  duration_ms             INTEGER NOT NULL DEFAULT 0,
  error_text              TEXT NOT NULL DEFAULT '',
  started_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at             TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_proactive_runs_delivery_key
  ON proactive_runs (task_id, delivery_key)
  WHERE delivery_key <> '';

CREATE INDEX IF NOT EXISTS idx_proactive_runs_task_started
  ON proactive_runs (task_id, started_at DESC);

CREATE TABLE IF NOT EXISTS proactive_state (
  task_id          BIGINT NOT NULL REFERENCES proactive_tasks(id) ON DELETE CASCADE,
  state_key        TEXT NOT NULL,
  state_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  fingerprint      TEXT NOT NULL DEFAULT '',
  last_notified_at TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_id, state_key)
);

CREATE TABLE IF NOT EXISTS proactive_pending_actions (
  id                   TEXT PRIMARY KEY,
  task_id              BIGINT NOT NULL REFERENCES proactive_tasks(id) ON DELETE CASCADE,
  run_id               BIGINT REFERENCES proactive_runs(id) ON DELETE SET NULL,
  user_id              BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset_id             BIGINT NOT NULL,
  asset_slug           TEXT NOT NULL,
  asset_title          TEXT NOT NULL,
  tool_name            TEXT NOT NULL,
  tool_desc            TEXT NOT NULL DEFAULT '',
  args_json            JSONB NOT NULL,
  args_hash            TEXT NOT NULL,
  preview              TEXT NOT NULL DEFAULT '',
  im_pending_action_id TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'processing', 'executed', 'rejected', 'failed')),
  result_text          TEXT NOT NULL DEFAULT '',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at           TIMESTAMPTZ NOT NULL,
  decided_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_proactive_pending_actions_user
  ON proactive_pending_actions (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_proactive_pending_actions_im
  ON proactive_pending_actions (im_pending_action_id)
  WHERE im_pending_action_id <> '';
