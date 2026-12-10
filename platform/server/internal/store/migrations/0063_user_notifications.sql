-- 站内实时提醒表（支持权限申请待办、审批结果、直接授权等页面提醒）
CREATE TABLE IF NOT EXISTS user_notifications (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT NOT NULL DEFAULT '',
    action_target TEXT NOT NULL DEFAULT '',
    ref_type      TEXT NOT NULL DEFAULT '',
    ref_id        BIGINT NOT NULL DEFAULT 0,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    read_at       TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_notifications_unread
    ON user_notifications (user_id, created_at DESC)
    WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_notifications_ref
    ON user_notifications (ref_type, ref_id)
    WHERE read_at IS NULL;
