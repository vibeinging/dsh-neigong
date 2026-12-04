INSERT INTO menus (parent_id, kind, title, path, page_key, icon, permission, sort, visible, created_at, updated_at)
SELECT anchor.parent_id, 'page', item.title, item.path, item.page_key, item.icon,
       item.permission, anchor.sort + 1, TRUE, now(), now()
FROM (VALUES
    ('admin-users', '部门管理', '/admin/departments', 'admin-departments', 'Network', 'users.manage'),
    ('admin-review', '部门应用审核', '/admin/department-app-reviews', 'department-app-reviews', 'ClipboardCheck', '')
) AS item(anchor_key, title, path, page_key, icon, permission)
JOIN LATERAL (SELECT parent_id, sort FROM menus WHERE page_key = item.anchor_key ORDER BY id LIMIT 1) anchor ON TRUE
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE page_key = item.page_key OR path = item.path);
