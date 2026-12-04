ALTER TABLE departments ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS successor_id BIGINT REFERENCES departments(id);
DROP INDEX IF EXISTS departments_sibling_name;
CREATE UNIQUE INDEX IF NOT EXISTS active_departments_sibling_name ON departments(COALESCE(parent_id,0),name) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS department_change_previews (
 token TEXT PRIMARY KEY, actor_id BIGINT NOT NULL, source_id BIGINT NOT NULL REFERENCES departments(id),
 request JSONB NOT NULL, fingerprint TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS department_previews_expiry ON department_change_previews(expires_at);
CREATE TABLE IF NOT EXISTS department_changes (
 id BIGSERIAL PRIMARY KEY, source_id BIGINT NOT NULL REFERENCES departments(id),
 target_id BIGINT REFERENCES departments(id), reviewer_id BIGINT, actor_id BIGINT NOT NULL,
 action TEXT NOT NULL, snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS department_history_source ON department_changes(source_id,id DESC);
