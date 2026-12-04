-- NPM 插件审批复合对象最长 343 字节：合法包名 214、分隔符 @ 1、semver 128。
-- 大字段只为保存复核对象，不能用无界联合索引；对象查询仍先用 kind 和前 64 个字符缩小范围。

ALTER TABLE feishu_card_actions ALTER COLUMN object_key TYPE VARCHAR(343);

DROP INDEX idx_feishu_card_actions_object;

-- PostgreSQL 没有前缀索引语法，用 left() 表达式索引等价实现 object_key(64)。
CREATE INDEX idx_feishu_card_actions_object_prefix ON feishu_card_actions (kind, left(object_key, 64));
