-- 「原料」页下线：市场页（浏览 + 新建入口）与编辑器内的选择器已完整承接，做应用的独立选料页不再需要。
-- 页面移除后菜单行即死链，一并删除。
DELETE FROM menus WHERE page_key = 'materials';
