-- 「企业应用」页改挂应用商店（market 组件：全部/应用/技能/连接四页签）。
-- 原料页下线后，技能与连接的浏览/启用统一到商店；apps 页（仅微应用）冗余下线。
-- 只改仍是默认标题的行；路径 /apps 不变，书签不受影响。
UPDATE menus SET page_key = 'market', updated_at = now()
WHERE page_key = 'apps' AND path = '/apps' AND title = '企业应用';
