-- 资产归属与维护人（docs/design/2026-11-16-asset-ownership.md）：
-- owner_id 保留为创建人（历史记录）；owner_kind/owner_dept 表示归属（个人/部门）；
-- maintainers 是能改内容、发版本、提交分享申请的人。ADD COLUMN IF NOT EXISTS 保证可重复执行。
ALTER TABLE assets ADD COLUMN IF NOT EXISTS owner_kind VARCHAR(8) NOT NULL DEFAULT 'user';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS owner_dept VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS maintainers JSONB NOT NULL DEFAULT '[]';
UPDATE assets SET maintainers = ('[' || owner_id || ']')::jsonb
WHERE owner_id IS NOT NULL AND maintainers = '[]'::jsonb;
