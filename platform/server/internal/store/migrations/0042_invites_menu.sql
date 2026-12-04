INSERT INTO menus (parent_id, kind, title, path, page_key, icon, permission, sort, visible, created_at, updated_at)
SELECT u.parent_id, 'page', '邀请注册', '/admin/invites', 'admin-invites', 'LogIn', 'users.manage', u.sort + 1, TRUE, now(), now()
FROM menus u
WHERE u.page_key = 'admin-users'
  AND NOT EXISTS (SELECT 1 FROM menus WHERE page_key = 'admin-invites' OR path = '/admin/invites')
ORDER BY u.id
LIMIT 1;
