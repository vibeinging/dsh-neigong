CREATE TABLE IF NOT EXISTS im_channels (
  id BIGSERIAL PRIMARY KEY,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  mode TEXT NOT NULL DEFAULT 'longconn',
  credentials_enc BYTEA,
  secret_hint TEXT NOT NULL DEFAULT '',
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'disconnected',
  last_connected_at TIMESTAMPTZ,
  last_error TEXT NOT NULL DEFAULT '',
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS im_channels_platform ON im_channels(platform, id);

CREATE TABLE IF NOT EXISTS im_user_bindings (
  id BIGSERIAL PRIMARY KEY,
  platform TEXT NOT NULL,
  channel_id BIGINT REFERENCES im_channels(id) ON DELETE SET NULL,
  external_user_id TEXT NOT NULL,
  external_name TEXT NOT NULL DEFAULT '',
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'bind_code',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform, external_user_id)
);
CREATE INDEX IF NOT EXISTS im_user_bindings_user ON im_user_bindings(user_id);

CREATE TABLE IF NOT EXISTS im_bind_codes (
  id BIGSERIAL PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  channel_id BIGINT NOT NULL REFERENCES im_channels(id) ON DELETE CASCADE,
  external_user_id TEXT NOT NULL,
  external_name TEXT NOT NULL DEFAULT '',
  chat_id TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  used_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS im_bind_codes_expires ON im_bind_codes(expires_at);

CREATE TABLE IF NOT EXISTS im_sessions (
  id BIGSERIAL PRIMARY KEY,
  channel_id BIGINT NOT NULL REFERENCES im_channels(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'single',
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_app_slug TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel_id, chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS im_sessions_user ON im_sessions(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS im_messages (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES im_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tool_calls JSONB,
  tool_call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  is_error BOOLEAN NOT NULL DEFAULT FALSE,
  external_msg_id TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS im_messages_session_id ON im_messages(session_id, id ASC);

CREATE TABLE IF NOT EXISTS im_pending_actions (
  id TEXT PRIMARY KEY,
  short_code TEXT NOT NULL,
  action_hash TEXT NOT NULL UNIQUE,
  channel_id BIGINT NOT NULL REFERENCES im_channels(id) ON DELETE CASCADE,
  session_id BIGINT NOT NULL REFERENCES im_sessions(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset_id BIGINT NOT NULL,
  asset_slug TEXT NOT NULL,
  asset_title TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_desc TEXT NOT NULL DEFAULT '',
  args_json JSONB NOT NULL,
  args_hash TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  result_text TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS im_pending_actions_user_code ON im_pending_actions(user_id, short_code, status);
CREATE INDEX IF NOT EXISTS im_pending_actions_session ON im_pending_actions(session_id, created_at DESC);
