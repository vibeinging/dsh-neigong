CREATE TABLE IF NOT EXISTS departments (
  id BIGSERIAL PRIMARY KEY,
  parent_id BIGINT REFERENCES departments(id) ON DELETE RESTRICT,
  name VARCHAR(128) NOT NULL CHECK (name <> '' AND name = btrim(name)),
  CHECK (id <> parent_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS departments_sibling_name ON departments(COALESCE(parent_id, 0), name);

ALTER TABLE users ADD COLUMN IF NOT EXISTS appointments_managed BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS department_appointments (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_id BIGINT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  is_primary BOOLEAN NOT NULL,
  title VARCHAR(128) NOT NULL DEFAULT '',
  can_review BOOLEAN NOT NULL DEFAULT FALSE,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  PRIMARY KEY (user_id, department_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS department_primary_per_user ON department_appointments(user_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS department_members ON department_appointments(department_id, user_id);
CREATE TABLE IF NOT EXISTS department_appointment_roles (
  user_id BIGINT NOT NULL,
  department_id BIGINT NOT NULL,
  role_id BIGINT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id, department_id, role_id),
  FOREIGN KEY(user_id, department_id) REFERENCES department_appointments(user_id, department_id) ON DELETE CASCADE
);
CREATE OR REPLACE VIEW active_department_appointments AS
  SELECT a.* FROM department_appointments a JOIN users u ON u.id = a.user_id
  WHERE NOT u.disabled AND (a.starts_at IS NULL OR a.starts_at <= statement_timestamp())
    AND (a.ends_at IS NULL OR a.ends_at > statement_timestamp());

INSERT INTO departments(name)
  SELECT DISTINCT btrim(department) FROM users WHERE btrim(department) <> ''
  ON CONFLICT DO NOTHING;
INSERT INTO department_appointments(user_id, department_id, is_primary)
  SELECT u.id, d.id, TRUE FROM users u JOIN departments d ON d.name = btrim(u.department) AND d.parent_id IS NULL
  WHERE NOT u.appointments_managed ON CONFLICT DO NOTHING;

