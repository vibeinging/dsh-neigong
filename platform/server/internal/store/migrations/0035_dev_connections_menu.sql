-- 连接管理从管理后台挪到「造」（开发者的能力区）：接入企业系统是开发动作，不是平台治理。
-- 只改仍是默认路径的行，管理员自定义过的不动。幂等：第二次跑 WHERE 不再命中。
UPDATE menus SET title = '能力与审核', updated_at = now()
WHERE kind = 'group' AND title = '能力与连接';

UPDATE menus SET
  path = '/build/connections',
  page_key = 'dev-connections',
  parent_id = (SELECT id FROM menus WHERE kind = 'group' AND title = '造' ORDER BY id LIMIT 1),
  sort = COALESCE((SELECT MAX(c.sort) + 1 FROM menus c
                   WHERE c.parent_id = (SELECT id FROM menus WHERE kind = 'group' AND title = '造' ORDER BY id LIMIT 1)), 0),
  updated_at = now()
WHERE page_key = 'admin-connections' AND path = '/admin/connections';
