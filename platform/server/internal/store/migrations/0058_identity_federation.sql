-- 平台级跨系统身份枢纽与工具级部门授权（身份映射 + 多源外部身份 + 工具部门限定）

-- 1. 按连接的员工外部账号映射表（一员工一连接一映射，外部账号同连接下唯一，防串号）
CREATE TABLE IF NOT EXISTS user_connection_identities (
    asset_id          BIGINT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    user_id           BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    external_user_id  VARCHAR(191) NOT NULL,
    external_username VARCHAR(191) NOT NULL DEFAULT '',
    external_dept_id  VARCHAR(191) NOT NULL DEFAULT '',
    source            VARCHAR(32) NOT NULL DEFAULT 'manual',
    updated_by        BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at        TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
    PRIMARY KEY (asset_id, user_id),
    CONSTRAINT uq_user_conn_ext_id UNIQUE (asset_id, external_user_id)
);
CREATE INDEX IF NOT EXISTS idx_user_conn_identities_user ON user_connection_identities(user_id);

-- 2. 一人多外部身份源绑定表（支持 AD/LDAP + OIDC + 飞书 + 钉钉 + 企微 + SCIM 2.0 多源共存）
CREATE TABLE IF NOT EXISTS user_identities (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider    VARCHAR(32) NOT NULL,
    issuer      VARCHAR(255) NOT NULL DEFAULT '',
    external_id VARCHAR(255) NOT NULL,
    username    VARCHAR(191) NOT NULL DEFAULT '',
    email       VARCHAR(191) NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_user_identities_ext UNIQUE (provider, issuer, external_id)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

-- 兼容平滑升级：将既有 LDAP / OIDC 外部绑定回填到 user_identities
INSERT INTO user_identities (user_id, provider, issuer, external_id, username, email, updated_at)
SELECT id, auth_source, COALESCE(external_issuer, ''), external_dn, username, COALESCE(email, ''), updated_at
FROM users
WHERE auth_source IN ('ldap', 'oidc') AND external_dn IS NOT NULL AND external_dn <> ''
ON CONFLICT (provider, issuer, external_id) DO NOTHING;

-- 3. 工具级部门授权（在角色限定之外，支持按部门及子部门限定单个连接工具）
ALTER TABLE connection_tools
    ADD COLUMN IF NOT EXISTS department_ids TEXT NOT NULL DEFAULT '[]';
