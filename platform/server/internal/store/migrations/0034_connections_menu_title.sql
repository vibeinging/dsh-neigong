-- 管理后台菜单改名：企业连接 → 连接管理（区分员工侧「原料/市场里的连接」与管理视角）。
-- 只改仍是默认标题的行，管理员自定义过的标题不动。
UPDATE menus SET title = '连接管理', updated_at = now()
WHERE page_key = 'admin-connections' AND title = '企业连接';
