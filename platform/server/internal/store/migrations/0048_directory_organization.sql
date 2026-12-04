CREATE TABLE directory_sources (source TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL);
CREATE TABLE directory_units (
  source TEXT NOT NULL REFERENCES directory_sources(source), external_id TEXT NOT NULL,
  parent_external_id TEXT NOT NULL, name TEXT NOT NULL, department_id BIGINT REFERENCES departments(id),
  managed BOOLEAN NOT NULL DEFAULT FALSE, present BOOLEAN NOT NULL DEFAULT TRUE, problem TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(source,external_id)
);
CREATE UNIQUE INDEX directory_unit_bound_department ON directory_units(source,department_id)
  WHERE external_id NOT LIKE 'unresolved-ldap:%';
CREATE TABLE directory_people (
  source TEXT NOT NULL REFERENCES directory_sources(source), external_id TEXT NOT NULL, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  positions JSONB NOT NULL, present BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY(source,external_id), UNIQUE(user_id)
);
ALTER TABLE department_appointments ADD COLUMN directory_source TEXT NOT NULL DEFAULT '';
ALTER TABLE department_appointments ADD COLUMN directory_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE user_roles ADD COLUMN directory_source TEXT NOT NULL DEFAULT '';
CREATE OR REPLACE VIEW active_department_appointments AS
  SELECT a.* FROM department_appointments a JOIN users u ON u.id = a.user_id
  WHERE NOT u.disabled AND a.directory_active AND (a.starts_at IS NULL OR a.starts_at <= statement_timestamp())
    AND (a.ends_at IS NULL OR a.ends_at > statement_timestamp());
