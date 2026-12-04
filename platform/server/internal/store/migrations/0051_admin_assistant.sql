CREATE TABLE IF NOT EXISTS admin_chat_sessions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  page_path TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_chat_sessions_user_updated ON admin_chat_sessions(user_id, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS admin_chat_messages (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES admin_chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tool_calls JSONB,
  tool_call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  is_error BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_chat_messages_session_id ON admin_chat_messages(session_id, id ASC);

CREATE TABLE IF NOT EXISTS admin_chat_confirmations (
  id TEXT PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES admin_chat_sessions(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL,
  action TEXT NOT NULL,
  effect TEXT NOT NULL,
  summary TEXT NOT NULL,
  preview TEXT NOT NULL,
  args_json JSONB NOT NULL,
  args_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result_text TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS admin_chat_confirmations_session ON admin_chat_confirmations(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS admin_chat_confirmations_user_status ON admin_chat_confirmations(user_id, status);
