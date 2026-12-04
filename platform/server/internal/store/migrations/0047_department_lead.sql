ALTER TABLE department_appointments ADD COLUMN is_lead BOOLEAN NOT NULL DEFAULT FALSE;
CREATE OR REPLACE VIEW active_department_appointments AS
  SELECT a.* FROM department_appointments a JOIN users u ON u.id = a.user_id
  WHERE NOT u.disabled AND (a.starts_at IS NULL OR a.starts_at <= statement_timestamp())
    AND (a.ends_at IS NULL OR a.ends_at > statement_timestamp());
