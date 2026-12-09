-- 升级回填：给升级前遗留的「扩大可用范围」申请补上快照标识 scope_requested_at，避免审批校验始终 400/409。
UPDATE assets
SET scope_requested_at = updated_at
WHERE pending_scope IS NOT NULL
  AND pending_scope <> ''
  AND scope_requested_at IS NULL;
