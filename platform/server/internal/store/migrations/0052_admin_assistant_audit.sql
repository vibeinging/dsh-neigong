ALTER TABLE admin_chat_sessions
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS admin_chat_sessions_audit_updated
  ON admin_chat_sessions (updated_at DESC, id DESC);
