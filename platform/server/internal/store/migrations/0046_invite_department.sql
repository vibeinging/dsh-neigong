ALTER TABLE invites ADD COLUMN IF NOT EXISTS preset_department_id BIGINT REFERENCES departments(id) ON DELETE RESTRICT;
INSERT INTO departments(name)
  SELECT DISTINCT btrim(i.preset_department) FROM invites i
  WHERE btrim(i.preset_department) <> '' AND NOT EXISTS
    (SELECT 1 FROM departments d WHERE d.name=btrim(i.preset_department))
  ON CONFLICT DO NOTHING;
UPDATE invites i SET preset_department_id=d.id FROM
  (SELECT name, min(id) AS id FROM departments GROUP BY name HAVING count(*)=1) d
  WHERE i.preset_department_id IS NULL AND d.name=btrim(i.preset_department);
