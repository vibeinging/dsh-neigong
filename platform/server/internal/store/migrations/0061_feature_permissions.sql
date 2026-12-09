-- 可控功能权限策略、多维度功能授权、一级管理下放（Scoped Admin）与功能申请流

CREATE TABLE IF NOT EXISTS feature_policies (
  feature     TEXT PRIMARY KEY,
  default_mode TEXT NOT NULL CHECK (default_mode IN ('whitelist', 'all_except')),
  description TEXT NOT NULL DEFAULT '',
  updated_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO feature_policies (feature, default_mode, description) VALUES
  ('creative.use', 'whitelist', '召唤 AI 开发团队（含看屏探针、老系统勘测、扩展开发与个人草稿连接/微应用创建）'),
  ('registry.publish', 'all_except', '将做好的微应用、连接、技能或插件包提交审核、发布到企业能力中心共享')
ON CONFLICT (feature) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT role_id, 'creative.use'
FROM role_permissions
WHERE permission_code IN ('extensions.develop', 'desktop.probe', 'connections.author')
ON CONFLICT DO NOTHING;

DELETE FROM role_permissions WHERE permission_code IN ('extensions.develop', 'desktop.probe', 'connections.author');
DELETE FROM permissions WHERE code IN ('extensions.develop', 'desktop.probe', 'connections.author');
DELETE FROM feature_policies WHERE feature IN ('extensions.develop', 'desktop.probe', 'connections.author');

CREATE TABLE IF NOT EXISTS feature_grants (
  id                  BIGSERIAL PRIMARY KEY,
  feature             TEXT NOT NULL,
  target_type         TEXT NOT NULL CHECK (target_type IN ('global_role', 'department', 'project', 'user')),
  target_id           BIGINT NOT NULL,
  effect              TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  include_descendants BOOLEAN NOT NULL DEFAULT FALSE,
  scoped_role_id      BIGINT REFERENCES roles(id) ON DELETE CASCADE,
  bound_scope_type    TEXT NOT NULL DEFAULT '' CHECK (bound_scope_type IN ('', 'department', 'project')),
  bound_scope_id      BIGINT NOT NULL DEFAULT 0,
  starts_at           TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  reason              TEXT NOT NULL DEFAULT '',
  granted_by          BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at          TIMESTAMPTZ,
  revoked_by          BIGINT REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS feature_grants_active_uniq
  ON feature_grants (
    feature,
    target_type,
    target_id,
    COALESCE(scoped_role_id, 0),
    bound_scope_type,
    bound_scope_id
  )
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS feature_grants_lookup_idx
  ON feature_grants (feature, target_type, target_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS feature_grants_bound_scope_idx
  ON feature_grants (bound_scope_type, bound_scope_id)
  WHERE revoked_at IS NULL AND bound_scope_type <> '';

CREATE TABLE IF NOT EXISTS scoped_admin_grants (
  id                    BIGSERIAL PRIMARY KEY,
  user_id               BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_type            TEXT NOT NULL CHECK (scope_type IN ('department', 'project')),
  scope_id              BIGINT NOT NULL,
  include_descendants   BOOLEAN NOT NULL DEFAULT FALSE,
  delegated_features    TEXT[] NOT NULL DEFAULT '{}',
  can_approve_requests  BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at             TIMESTAMPTZ,
  expires_at            TIMESTAMPTZ,
  reason                TEXT NOT NULL DEFAULT '',
  granted_by            BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at            TIMESTAMPTZ,
  revoked_by            BIGINT REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS scoped_admin_grants_active_uniq
  ON scoped_admin_grants (user_id, scope_type, scope_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS scoped_admin_grants_scope_idx
  ON scoped_admin_grants (scope_type, scope_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS feature_requests (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature        TEXT NOT NULL,
  scope_type     TEXT NOT NULL DEFAULT '' CHECK (scope_type IN ('', 'department', 'project')),
  scope_id       BIGINT NOT NULL DEFAULT 0,
  reason         TEXT NOT NULL DEFAULT '',
  requested_days INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at    TIMESTAMPTZ,
  review_note    TEXT NOT NULL DEFAULT '',
  grant_id       BIGINT REFERENCES feature_grants(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS feature_requests_status_idx
  ON feature_requests (status, created_at DESC);

CREATE INDEX IF NOT EXISTS feature_requests_user_idx
  ON feature_requests (user_id, created_at DESC);

CREATE OR REPLACE VIEW active_feature_grants AS
WITH RECURSIVE dept_tree(root_id, dept_id) AS (
  SELECT id, id FROM departments
  UNION ALL
  SELECT dt.root_id, d.id FROM departments d JOIN dept_tree dt ON d.parent_id = dt.dept_id
)
SELECT g.*
FROM feature_grants g
WHERE g.revoked_at IS NULL
  AND (g.starts_at IS NULL OR g.starts_at <= statement_timestamp())
  AND (g.expires_at IS NULL OR g.expires_at > statement_timestamp())
  AND (
    g.target_type <> 'department'
    OR EXISTS (SELECT 1 FROM departments d WHERE d.id = g.target_id AND d.archived_at IS NULL)
  )
  AND (
    g.target_type <> 'project'
    OR EXISTS (SELECT 1 FROM active_org_projects p WHERE p.id = g.target_id)
  )
  AND (
    g.target_type <> 'user'
    OR (
      EXISTS (SELECT 1 FROM users u WHERE u.id = g.target_id AND NOT u.disabled)
      AND (
        g.bound_scope_type = ''
        OR (
          g.bound_scope_type = 'project'
          AND EXISTS (SELECT 1 FROM active_org_project_members pm WHERE pm.project_id = g.bound_scope_id AND pm.user_id = g.target_id)
        )
        OR (
          g.bound_scope_type = 'department'
          AND EXISTS (
            SELECT 1 FROM active_department_appointments a
            WHERE a.user_id = g.target_id
              AND (
                a.department_id = g.bound_scope_id
                OR (g.include_descendants AND EXISTS (SELECT 1 FROM dept_tree dt WHERE dt.root_id = g.bound_scope_id AND dt.dept_id = a.department_id))
              )
          )
        )
      )
    )
  );

CREATE OR REPLACE VIEW active_scoped_admin_grants AS
WITH RECURSIVE dept_tree(root_id, dept_id) AS (
  SELECT id, id FROM departments
  UNION ALL
  SELECT dt.root_id, d.id FROM departments d JOIN dept_tree dt ON d.parent_id = dt.dept_id
)
SELECT sg.*
FROM scoped_admin_grants sg
JOIN users u ON u.id = sg.user_id AND NOT u.disabled
WHERE sg.revoked_at IS NULL
  AND (sg.starts_at IS NULL OR sg.starts_at <= statement_timestamp())
  AND (sg.expires_at IS NULL OR sg.expires_at > statement_timestamp())
  AND (
    (
      sg.scope_type = 'project'
      AND EXISTS (SELECT 1 FROM active_org_project_members pm WHERE pm.project_id = sg.scope_id AND pm.user_id = sg.user_id)
    )
    OR (
      sg.scope_type = 'department'
      AND EXISTS (
        SELECT 1 FROM active_department_appointments a
        WHERE a.user_id = sg.user_id
          AND (
            a.department_id = sg.scope_id
            OR (sg.include_descendants AND EXISTS (SELECT 1 FROM dept_tree dt WHERE dt.root_id = sg.scope_id AND dt.dept_id = a.department_id))
          )
      )
    )
  );
