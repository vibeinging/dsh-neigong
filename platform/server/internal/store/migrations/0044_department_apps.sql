-- 只有经部门审核上架的新应用使用此归属。存量应用保留原共享规则。
ALTER TABLE assets ADD COLUMN IF NOT EXISTS owner_department_id BIGINT REFERENCES departments(id)
  CHECK (owner_department_id IS NULL OR (kind = 'app' AND owner_kind = 'dept'));
ALTER TABLE assets ALTER COLUMN owner_dept TYPE VARCHAR(128);
CREATE INDEX IF NOT EXISTS assets_owner_department ON assets(owner_department_id) WHERE owner_department_id IS NOT NULL;
