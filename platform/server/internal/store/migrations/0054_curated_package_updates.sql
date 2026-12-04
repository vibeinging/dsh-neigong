ALTER TABLE npm_packages ADD COLUMN IF NOT EXISTS curated_version VARCHAR(128) NOT NULL DEFAULT '';

-- 只迁移旧任务中确实完成了核验的根包。混合结果按成功日志逐项识别。
WITH pins AS (
  SELECT DISTINCT ON (v.name) v.name, v.version
  FROM sync_jobs j
  CROSS JOIN LATERAL jsonb_array_elements(j.params::jsonb->'roots') AS r
  JOIN npm_versions v ON v.name = r->>'name' AND v.version = r->>'version'
  WHERE j.kind = 'preload' AND r->'catalog'->>'feed_source' = 'neigong-market'
    AND r->>'audit_sha256' ~ '^[0-9A-Fa-f]{64}$'
    AND (j.status = 'succeeded' OR strpos(j.log, '✔ ' || v.name || '@' || v.version || '：') > 0)
  ORDER BY v.name, j.finished_at DESC NULLS LAST, j.id DESC
)
UPDATE npm_packages p SET curated_version = pins.version,
  dist_tags = jsonb_build_object('latest', pins.version)::text
FROM pins WHERE pins.name = p.name AND p.origin = 'upstream';
