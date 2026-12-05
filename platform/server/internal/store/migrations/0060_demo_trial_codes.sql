-- 公开体验站专属体验码：一码一独立员工账号，按客户精准绑定预算（默认 500 分 = ¥5.00），不随业务重置清空。
CREATE TABLE IF NOT EXISTS demo_trial_codes (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  budget_fen BIGINT NOT NULL DEFAULT 500,
  user_id BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  redeemed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_demo_trial_codes_user_id ON demo_trial_codes(user_id);
