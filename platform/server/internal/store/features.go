package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

var (
	ErrFeatureInvalid = errors.New("参数不符合功能权限规则")
	ErrFeatureDenied  = errors.New("没有该范围的管理或审批权限")
	ErrFeatureState   = errors.New("功能申请状态已变更")
)

const featureCacheTTL = 5 * time.Second

type featurePolicyCache struct {
	mu          sync.RWMutex
	loadedAt    time.Time
	policies    map[string]FeaturePolicy
	grants      []FeatureGrant
	deptParents map[int64]*int64
}

type FeaturePolicy struct {
	Feature     string    `json:"feature"`
	Name        string    `json:"name"`
	Group       string    `json:"group"`
	Description string    `json:"description"`
	DefaultMode string    `json:"default_mode"` // whitelist | all_except
	Delegatable bool      `json:"delegatable"`
	UpdatedBy   *int64    `json:"updated_by,omitempty"`
	UpdatedAt   time.Time `json:"updated_at"`
}

type FeatureGrant struct {
	ID                 int64      `json:"id"`
	Feature            string     `json:"feature"`
	TargetType         string     `json:"target_type"` // global_role | department | project | user
	TargetID           int64      `json:"target_id"`
	TargetName         string     `json:"target_name,omitempty"`
	Effect             string     `json:"effect"` // allow | deny
	IncludeDescendants bool       `json:"include_descendants"`
	ScopedRoleID       *int64     `json:"scoped_role_id,omitempty"`
	ScopedRoleName     string     `json:"scoped_role_name,omitempty"`
	BoundScopeType     string     `json:"bound_scope_type,omitempty"`
	BoundScopeID       int64      `json:"bound_scope_id,omitempty"`
	BoundScopeName     string     `json:"bound_scope_name,omitempty"`
	StartsAt           *time.Time `json:"starts_at,omitempty"`
	ExpiresAt          *time.Time `json:"expires_at,omitempty"`
	Reason             string     `json:"reason,omitempty"`
	GrantedBy          *int64     `json:"granted_by,omitempty"`
	GrantedByName      string     `json:"granted_by_name,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
}

type ScopedAdminGrant struct {
	ID                 int64      `json:"id"`
	UserID             int64      `json:"user_id"`
	Username           string     `json:"username,omitempty"`
	DisplayName        string     `json:"display_name,omitempty"`
	ScopeType          string     `json:"scope_type"` // department | project
	ScopeID            int64      `json:"scope_id"`
	ScopeName          string     `json:"scope_name,omitempty"`
	IncludeDescendants bool       `json:"include_descendants"`
	DelegatedFeatures  []string   `json:"delegated_features"`
	CanApproveRequests bool       `json:"can_approve_requests"`
	StartsAt           *time.Time `json:"starts_at,omitempty"`
	ExpiresAt          *time.Time `json:"expires_at,omitempty"`
	Reason             string     `json:"reason,omitempty"`
	GrantedBy          *int64     `json:"granted_by,omitempty"`
	GrantedByName      string     `json:"granted_by_name,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
}

type FeatureRequest struct {
	ID            int64      `json:"id"`
	UserID        int64      `json:"user_id"`
	Username      string     `json:"username,omitempty"`
	DisplayName   string     `json:"display_name,omitempty"`
	Feature       string     `json:"feature"`
	ScopeType     string     `json:"scope_type,omitempty"`
	ScopeID       int64      `json:"scope_id,omitempty"`
	ScopeName     string     `json:"scope_name,omitempty"`
	Reason        string     `json:"reason"`
	RequestedDays int        `json:"requested_days"`
	Status        string     `json:"status"` // pending | approved | rejected | cancelled
	ReviewedBy    *int64     `json:"reviewed_by,omitempty"`
	ReviewerName  string     `json:"reviewer_name,omitempty"`
	ReviewedAt    *time.Time `json:"reviewed_at,omitempty"`
	ReviewNote    string     `json:"review_note,omitempty"`
	GrantID       *int64     `json:"grant_id,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
}

type ScopedScopeMember struct {
	UserID       int64                         `json:"user_id"`
	Username     string                        `json:"username"`
	DisplayName  string                        `json:"display_name,omitempty"`
	DepartmentID int64                         `json:"department_id,omitempty"`
	Title        string                        `json:"title,omitempty"`
	IsLead       bool                          `json:"is_lead,omitempty"`
	RoleIDs      []int64                       `json:"role_ids"`
	Features     map[string]rbac.FeatureTrace  `json:"features"`
}

func (s *Store) invalidateFeatureCache() {
	s.featureCache.mu.Lock()
	s.featureCache.loadedAt = time.Time{}
	s.featureCache.mu.Unlock()
}

func (s *Store) cachedFeatureSnapshot(ctx context.Context) (map[string]FeaturePolicy, []FeatureGrant, map[int64]*int64, error) {
	s.featureCache.mu.RLock()
	if !s.featureCache.loadedAt.IsZero() && time.Since(s.featureCache.loadedAt) < featureCacheTTL {
		pols := s.featureCache.policies
		grants := s.featureCache.grants
		parents := s.featureCache.deptParents
		s.featureCache.mu.RUnlock()
		return pols, grants, parents, nil
	}
	s.featureCache.mu.RUnlock()

	s.featureCache.mu.Lock()
	defer s.featureCache.mu.Unlock()
	if !s.featureCache.loadedAt.IsZero() && time.Since(s.featureCache.loadedAt) < featureCacheTTL {
		return s.featureCache.policies, s.featureCache.grants, s.featureCache.deptParents, nil
	}

	policies := map[string]FeaturePolicy{}
	for _, cp := range rbac.ControllableFeatures() {
		policies[cp.Code] = FeaturePolicy{
			Feature:     cp.Code,
			Name:        cp.Name,
			Group:       cp.Group,
			Description: cp.Description,
			DefaultMode: cp.DefaultMode,
			Delegatable: cp.Delegatable,
		}
	}
	prows, err := s.db.QueryContext(ctx, `SELECT feature, default_mode, description, updated_by, updated_at FROM feature_policies`)
	if err != nil {
		return nil, nil, nil, err
	}
	for prows.Next() {
		var f, mode, desc string
		var updBy sql.NullInt64
		var updAt time.Time
		if err := prows.Scan(&f, &mode, &desc, &updBy, &updAt); err != nil {
			prows.Close()
			return nil, nil, nil, err
		}
		p, ok := policies[f]
		if !ok {
			continue
		}
		p.Feature = f
		p.DefaultMode = mode
		if desc != "" {
			p.Description = desc
		}
		p.UpdatedAt = updAt
		if updBy.Valid {
			v := updBy.Int64
			p.UpdatedBy = &v
		}
		policies[f] = p
	}
	prows.Close()
	if err := prows.Err(); err != nil {
		return nil, nil, nil, err
	}

	grows, err := s.db.QueryContext(ctx, `
		SELECT id, feature, target_type, target_id, effect, include_descendants,
		       scoped_role_id, bound_scope_type, bound_scope_id, starts_at, expires_at,
		       reason, granted_by, created_at
		FROM active_feature_grants
		ORDER BY id`)
	if err != nil {
		return nil, nil, nil, err
	}
	grants := []FeatureGrant{}
	for grows.Next() {
		var g FeatureGrant
		var scopedRole, grantedBy sql.NullInt64
		var startsAt, expiresAt sql.NullTime
		if err := grows.Scan(
			&g.ID, &g.Feature, &g.TargetType, &g.TargetID, &g.Effect, &g.IncludeDescendants,
			&scopedRole, &g.BoundScopeType, &g.BoundScopeID, &startsAt, &expiresAt,
			&g.Reason, &grantedBy, &g.CreatedAt,
		); err != nil {
			grows.Close()
			return nil, nil, nil, err
		}
		if scopedRole.Valid {
			v := scopedRole.Int64
			g.ScopedRoleID = &v
		}
		if grantedBy.Valid {
			v := grantedBy.Int64
			g.GrantedBy = &v
		}
		if startsAt.Valid {
			t := startsAt.Time
			g.StartsAt = &t
		}
		if expiresAt.Valid {
			t := expiresAt.Time
			g.ExpiresAt = &t
		}
		grants = append(grants, g)
	}
	grows.Close()
	if err := grows.Err(); err != nil {
		return nil, nil, nil, err
	}

	drows, err := s.db.QueryContext(ctx, `SELECT id, parent_id FROM departments`)
	if err != nil {
		return nil, nil, nil, err
	}
	parents := map[int64]*int64{}
	for drows.Next() {
		var id int64
		var pid sql.NullInt64
		if err := drows.Scan(&id, &pid); err != nil {
			drows.Close()
			return nil, nil, nil, err
		}
		if pid.Valid {
			v := pid.Int64
			parents[id] = &v
		} else {
			parents[id] = nil
		}
	}
	drows.Close()
	if err := drows.Err(); err != nil {
		return nil, nil, nil, err
	}

	s.featureCache.policies = policies
	s.featureCache.grants = grants
	s.featureCache.deptParents = parents
	s.featureCache.loadedAt = time.Now()
	return policies, grants, parents, nil
}

func deptInSubtree(parents map[int64]*int64, rootID, deptID int64, includeDescendants bool) bool {
	if rootID <= 0 || deptID <= 0 {
		return false
	}
	if rootID == deptID {
		return true
	}
	if !includeDescendants {
		return false
	}
	seen := map[int64]bool{}
	cur := deptID
	for cur != 0 && !seen[cur] {
		seen[cur] = true
		p, ok := parents[cur]
		if !ok || p == nil {
			break
		}
		if *p == rootID {
			return true
		}
		cur = *p
	}
	return false
}

func featureGrantMatches(userID int64, access *rbac.Access, parents map[int64]*int64, g FeatureGrant) bool {
	switch g.TargetType {
	case "user":
		if g.TargetID != userID {
			return false
		}
		switch g.BoundScopeType {
		case "":
			return true
		case "project":
			for _, pm := range access.Projects {
				if pm.ProjectID == g.BoundScopeID {
					return true
				}
			}
			return false
		case "department":
			for _, ap := range access.Appointments {
				if deptInSubtree(parents, g.BoundScopeID, ap.DepartmentID, g.IncludeDescendants) ||
					(g.IncludeDescendants && slices.Contains(ap.AncestorIDs, g.BoundScopeID)) {
					return true
				}
			}
			return false
		}
		return false
	case "global_role":
		return slices.Contains(access.RoleIDs, g.TargetID)
	case "department":
		for _, ap := range access.Appointments {
			matchDept := ap.DepartmentID == g.TargetID ||
				(g.IncludeDescendants && (slices.Contains(ap.AncestorIDs, g.TargetID) || deptInSubtree(parents, g.TargetID, ap.DepartmentID, true)))
			if !matchDept {
				continue
			}
			if g.ScopedRoleID != nil && !slices.Contains(ap.RoleIDs, *g.ScopedRoleID) {
				continue
			}
			return true
		}
		return false
	case "project":
		for _, pm := range access.Projects {
			if pm.ProjectID != g.TargetID {
				continue
			}
			if g.ScopedRoleID != nil && !slices.Contains(pm.RoleIDs, *g.ScopedRoleID) {
				continue
			}
			return true
		}
		return false
	}
	return false
}

// ApplyFeatureGrants 计算当前用户的可控功能权限有效态并回填 access.Perms 与 access.FeatureTraces。
// 优先级：1. user（deny 优先于 allow） > 2. department / project（deny 优先于 allow） > 3. global_role / 角色权限（deny 优先于 allow） > 4. feature_policies.default_mode。
// 注意：此处不读取 scoped_admin_grants，以保证认证与网关热路径零额外查询。
func (s *Store) ApplyFeatureGrants(ctx context.Context, userID int64, access *rbac.Access) error {
	if access == nil {
		return nil
	}
	if access.Perms == nil {
		access.Perms = map[string]bool{}
	}
	if access.FeatureTraces == nil {
		access.FeatureTraces = map[string]rbac.FeatureTrace{}
	}
	features := rbac.ControllableFeatures()
	if access.Super {
		for _, f := range features {
			access.Perms[f.Code] = true
			access.FeatureTraces[f.Code] = rbac.FeatureTrace{
				Feature:    f.Code,
				Allowed:    true,
				SourceType: "super",
				Effect:     "allow",
				Reason:     "超级管理员默认拥有全部功能权限",
			}
		}
		return nil
	}

	policies, grants, parents, err := s.cachedFeatureSnapshot(ctx)
	if err != nil {
		return err
	}

	byFeature := map[string][]FeatureGrant{}
	for _, g := range grants {
		if featureGrantMatches(userID, access, parents, g) {
			byFeature[g.Feature] = append(byFeature[g.Feature], g)
		}
	}

	for _, f := range features {
		mode := f.DefaultMode
		if pol, ok := policies[f.Code]; ok && pol.DefaultMode != "" {
			mode = pol.DefaultMode
		}
		rolePermOn := access.Perms[f.Code]
		// 当管理员把「发布能力」的全局默认策略切为默认关闭（whitelist）时，不再让内置 member 角色强制覆盖该关闭策略
		if f.Code == rbac.RegistryPublish && mode == rbac.DefaultPolicyWhitelist && slices.Equal(access.RoleCodes, []string{rbac.RoleMember}) {
			rolePermOn = false
		}
		matched := byFeature[f.Code]

		var userAllow, userDeny *FeatureGrant
		var scopeAllow, scopeDeny *FeatureGrant
		var roleAllow, roleDeny *FeatureGrant
		for i := range matched {
			g := &matched[i]
			switch g.TargetType {
			case "user":
				if g.Effect == "deny" {
					userDeny = g
				} else if userAllow == nil {
					userAllow = g
				}
			case "department", "project":
				if g.Effect == "deny" {
					scopeDeny = g
				} else if scopeAllow == nil {
					scopeAllow = g
				}
			case "global_role":
				if g.Effect == "deny" {
					roleDeny = g
				} else if roleAllow == nil {
					roleAllow = g
				}
			}
		}

		resolveTrace := func(allowed bool, src, eff, reason string) {
			access.Perms[f.Code] = allowed
			access.FeatureTraces[f.Code] = rbac.FeatureTrace{
				Feature:    f.Code,
				Allowed:    allowed,
				SourceType: src,
				Effect:     eff,
				Reason:     reason,
			}
		}

		if userDeny != nil {
			resolveTrace(false, "user", "deny", userDeny.Reason)
			continue
		}
		if userAllow != nil {
			resolveTrace(true, "user", "allow", userAllow.Reason)
			continue
		}
		if scopeDeny != nil {
			resolveTrace(false, scopeDeny.TargetType, "deny", scopeDeny.Reason)
			continue
		}
		if scopeAllow != nil {
			resolveTrace(true, scopeAllow.TargetType, "allow", scopeAllow.Reason)
			continue
		}
		if roleDeny != nil {
			resolveTrace(false, "global_role", "deny", roleDeny.Reason)
			continue
		}
		if roleAllow != nil {
			resolveTrace(true, "global_role", "allow", roleAllow.Reason)
			continue
		}
		if rolePermOn {
			resolveTrace(true, "global_role", "allow", "全局角色授权")
			continue
		}
		if mode == rbac.DefaultPolicyAllExcept {
			if f.Code == rbac.RegistryPublish && !slices.Contains(access.RoleCodes, rbac.RoleMember) {
				resolveTrace(false, "denied", "deny", "受限角色未包含普通员工发布基线")
			} else {
				resolveTrace(true, "policy", "allow", "默认对全员开放")
			}
		} else {
			resolveTrace(false, "denied", "deny", "未获授该功能权限")
		}
	}
	return nil
}

// ListFeaturePolicies 返回全部可控功能权限的策略定义与当前默认模式。
func (s *Store) ListFeaturePolicies(ctx context.Context) ([]FeaturePolicy, error) {
	policies, _, _, err := s.cachedFeatureSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	features := rbac.ControllableFeatures()
	out := make([]FeaturePolicy, 0, len(features))
	for _, f := range features {
		if pol, ok := policies[f.Code]; ok {
			out = append(out, pol)
		} else {
			out = append(out, FeaturePolicy{
				Feature:     f.Code,
				Name:        f.Name,
				Group:       f.Group,
				Description: f.Description,
				DefaultMode: f.DefaultMode,
				Delegatable: f.Delegatable,
			})
		}
	}
	return out, nil
}

// UpdateFeaturePolicy 修改可控功能的默认策略（whitelist / all_except）。
func (s *Store) UpdateFeaturePolicy(ctx context.Context, feature, mode, desc string, actorID int64) (*FeaturePolicy, error) {
	pdef, ok := rbac.PermissionByCode(feature)
	if !ok || pdef.Kind != rbac.PermKindFeature {
		return nil, fmt.Errorf("%w: 未知的功能权限 %q", ErrFeatureInvalid, feature)
	}
	if mode != rbac.DefaultPolicyWhitelist && mode != rbac.DefaultPolicyAllExcept {
		return nil, fmt.Errorf("%w: 默认策略只能是 whitelist 或 all_except", ErrFeatureInvalid)
	}
	desc = strings.TrimSpace(desc)
	if desc == "" {
		desc = pdef.Description
	}
	var out FeaturePolicy
	var updBy sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO feature_policies (feature, default_mode, description, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, now())
		ON CONFLICT (feature) DO UPDATE
		  SET default_mode = EXCLUDED.default_mode,
		      description  = EXCLUDED.description,
		      updated_by   = EXCLUDED.updated_by,
		      updated_at   = now()
		RETURNING feature, default_mode, description, updated_by, updated_at`,
		feature, mode, desc, actorID,
	).Scan(&out.Feature, &out.DefaultMode, &out.Description, &updBy, &out.UpdatedAt)
	if err != nil {
		return nil, err
	}
	out.Name = pdef.Name
	out.Group = pdef.Group
	out.Delegatable = pdef.Delegatable
	if updBy.Valid {
		v := updBy.Int64
		out.UpdatedBy = &v
	}
	s.invalidateFeatureCache()
	return &out, nil
}

func (s *Store) ListFeatureGrants(ctx context.Context, feature, targetType string, targetID int64) ([]FeatureGrant, error) {
	where := []string{"1=1"}
	args := []any{}
	idx := 1
	if feature != "" {
		where = append(where, fmt.Sprintf("g.feature = $%d", idx))
		args = append(args, feature)
		idx++
	}
	if targetType != "" {
		where = append(where, fmt.Sprintf("g.target_type = $%d", idx))
		args = append(args, targetType)
		idx++
	}
	if targetID > 0 {
		where = append(where, fmt.Sprintf("g.target_id = $%d", idx))
		args = append(args, targetID)
		idx++
	}
	return s.listFeatureGrantsWhere(ctx, strings.Join(where, " AND "), args...)
}

// ListGrantsForScope 返回影响指定组织范围（部门/可选子部门 或 项目组）的有效授权，包含范围级授权及绑定到该范围的个人授权。
func (s *Store) ListGrantsForScope(ctx context.Context, scopeType string, scopeID int64, includeDescendants bool) ([]FeatureGrant, error) {
	if scopeType == "department" && includeDescendants {
		where := `((g.target_type = 'department' AND g.target_id IN (
				WITH RECURSIVE dt(id) AS (
					SELECT $1::bigint
					UNION ALL
					SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
				) SELECT id FROM dt
			)) OR (g.target_type = 'user' AND g.bound_scope_type = 'department' AND g.bound_scope_id IN (
				WITH RECURSIVE dt(id) AS (
					SELECT $1::bigint
					UNION ALL
					SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
				) SELECT id FROM dt
			)))`
		return s.listFeatureGrantsWhere(ctx, where, scopeID)
	}
	where := `((g.target_type = $1 AND g.target_id = $2) OR (g.target_type = 'user' AND g.bound_scope_type = $1 AND g.bound_scope_id = $2))`
	return s.listFeatureGrantsWhere(ctx, where, scopeType, scopeID)
}

func (s *Store) listFeatureGrantsWhere(ctx context.Context, where string, args ...any) ([]FeatureGrant, error) {
	q := fmt.Sprintf(`
		SELECT g.id, g.feature, g.target_type, g.target_id,
		       CASE g.target_type
		         WHEN 'user' THEN COALESCE((SELECT NULLIF(u.display_name,'') FROM users u WHERE u.id = g.target_id), (SELECT u.username FROM users u WHERE u.id = g.target_id), '')
		         WHEN 'department' THEN COALESCE((SELECT d.name FROM departments d WHERE d.id = g.target_id), '')
		         WHEN 'project' THEN COALESCE((SELECT p.name FROM org_projects p WHERE p.id = g.target_id), '')
		         WHEN 'global_role' THEN COALESCE((SELECT r.name FROM roles r WHERE r.id = g.target_id), '')
		         ELSE ''
		       END AS target_name,
		       g.effect, g.include_descendants, g.scoped_role_id,
		       COALESCE((SELECT r.name FROM roles r WHERE r.id = g.scoped_role_id), ''),
		       g.bound_scope_type, g.bound_scope_id,
		       CASE g.bound_scope_type
		         WHEN 'department' THEN COALESCE((SELECT d.name FROM departments d WHERE d.id = g.bound_scope_id), '')
		         WHEN 'project' THEN COALESCE((SELECT p.name FROM org_projects p WHERE p.id = g.bound_scope_id), '')
		         ELSE ''
		       END AS bound_scope_name,
		       g.starts_at, g.expires_at, g.reason, g.granted_by,
		       COALESCE((SELECT COALESCE(NULLIF(u.display_name,''), u.username) FROM users u WHERE u.id = g.granted_by), ''),
		       g.created_at
		FROM active_feature_grants g
		WHERE %s
		ORDER BY g.created_at DESC, g.id DESC`, where)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FeatureGrant{}
	for rows.Next() {
		var g FeatureGrant
		var scopedRole, grantedBy sql.NullInt64
		var startsAt, expiresAt sql.NullTime
		if err := rows.Scan(
			&g.ID, &g.Feature, &g.TargetType, &g.TargetID, &g.TargetName,
			&g.Effect, &g.IncludeDescendants, &scopedRole, &g.ScopedRoleName,
			&g.BoundScopeType, &g.BoundScopeID, &g.BoundScopeName,
			&startsAt, &expiresAt, &g.Reason, &grantedBy, &g.GrantedByName, &g.CreatedAt,
		); err != nil {
			return nil, err
		}
		if scopedRole.Valid {
			v := scopedRole.Int64
			g.ScopedRoleID = &v
		}
		if grantedBy.Valid {
			v := grantedBy.Int64
			g.GrantedBy = &v
		}
		if startsAt.Valid {
			t := startsAt.Time
			g.StartsAt = &t
		}
		if expiresAt.Valid {
			t := expiresAt.Time
			g.ExpiresAt = &t
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// CreateFeatureGrant 创建或更新一条生效中的功能授权规则。
func (s *Store) CreateFeatureGrant(ctx context.Context, g FeatureGrant, actorID int64) (*FeatureGrant, error) {
	if !rbac.IsControllableFeature(g.Feature) {
		return nil, fmt.Errorf("%w: 不支持的可控功能 %q", ErrFeatureInvalid, g.Feature)
	}
	switch g.TargetType {
	case "global_role", "department", "project", "user":
	default:
		return nil, fmt.Errorf("%w: target_type 必须是 global_role / department / project / user", ErrFeatureInvalid)
	}
	if g.TargetID <= 0 {
		return nil, fmt.Errorf("%w: target_id 无效", ErrFeatureInvalid)
	}
	if g.Effect != "allow" && g.Effect != "deny" {
		return nil, fmt.Errorf("%w: effect 必须是 allow 或 deny", ErrFeatureInvalid)
	}
	if g.ScopedRoleID != nil && *g.ScopedRoleID <= 0 {
		g.ScopedRoleID = nil
	}
	if g.ScopedRoleID != nil && g.TargetType != "department" && g.TargetType != "project" {
		return nil, fmt.Errorf("%w: scoped_role_id 仅适用于部门或项目组授权", ErrFeatureInvalid)
	}
	if g.TargetType != "department" && !(g.TargetType == "user" && g.BoundScopeType == "department") {
		g.IncludeDescendants = false
	}
	if g.TargetType != "user" {
		g.BoundScopeType = ""
		g.BoundScopeID = 0
	} else if g.BoundScopeType != "" {
		if g.BoundScopeType != "department" && g.BoundScopeType != "project" {
			return nil, fmt.Errorf("%w: bound_scope_type 仅支持 department 或 project", ErrFeatureInvalid)
		}
		if g.BoundScopeID <= 0 {
			return nil, fmt.Errorf("%w: bound_scope_id 无效", ErrFeatureInvalid)
		}
	}
	if g.StartsAt != nil && g.ExpiresAt != nil && !g.ExpiresAt.After(*g.StartsAt) {
		return nil, fmt.Errorf("%w: 失效时间必须晚于生效时间", ErrFeatureInvalid)
	}

	if err := s.validateGrantTargetExists(ctx, g); err != nil {
		return nil, err
	}

	var id int64
	var scopedRole sql.NullInt64
	if g.ScopedRoleID != nil {
		scopedRole = sql.NullInt64{Int64: *g.ScopedRoleID, Valid: true}
	}
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO feature_grants (
			feature, target_type, target_id, effect, include_descendants, scoped_role_id,
			bound_scope_type, bound_scope_id, starts_at, expires_at, reason, granted_by
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
		ON CONFLICT (feature, target_type, target_id, COALESCE(scoped_role_id, 0), bound_scope_type, bound_scope_id)
		WHERE revoked_at IS NULL
		DO UPDATE SET
			effect              = EXCLUDED.effect,
			include_descendants = EXCLUDED.include_descendants,
			starts_at           = EXCLUDED.starts_at,
			expires_at          = EXCLUDED.expires_at,
			reason              = EXCLUDED.reason,
			granted_by          = EXCLUDED.granted_by,
			created_at          = now()
		RETURNING id`,
		g.Feature, g.TargetType, g.TargetID, g.Effect, g.IncludeDescendants, scopedRole,
		g.BoundScopeType, g.BoundScopeID, g.StartsAt, g.ExpiresAt, strings.TrimSpace(g.Reason), actorID,
	).Scan(&id)
	if err != nil {
		return nil, err
	}
	s.invalidateFeatureCache()
	items, err := s.ListFeatureGrants(ctx, g.Feature, g.TargetType, g.TargetID)
	if err == nil {
		for i := range items {
			if items[i].ID == id {
				return &items[i], nil
			}
		}
	}
	g.ID = id
	return &g, nil
}

func (s *Store) validateGrantTargetExists(ctx context.Context, g FeatureGrant) error {
	var exists bool
	var err error
	switch g.TargetType {
	case "global_role":
		err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM roles WHERE id=$1)`, g.TargetID).Scan(&exists)
	case "department":
		err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id=$1 AND archived_at IS NULL)`, g.TargetID).Scan(&exists)
	case "project":
		err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_org_projects WHERE id=$1)`, g.TargetID).Scan(&exists)
	case "user":
		err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id=$1 AND NOT disabled)`, g.TargetID).Scan(&exists)
	}
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("%w: 目标对象不存在或已停用", ErrNotFound)
	}
	if g.ScopedRoleID != nil {
		err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM roles WHERE id=$1)`, *g.ScopedRoleID).Scan(&exists)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: 限定角色不存在", ErrNotFound)
		}
	}
	if g.TargetType == "user" && g.BoundScopeType != "" {
		inScope, err := s.UserInScope(ctx, g.TargetID, g.BoundScopeType, g.BoundScopeID, g.IncludeDescendants)
		if err != nil {
			return err
		}
		if !inScope {
			return fmt.Errorf("%w: 员工当前不在指定的部门或项目组范围内", ErrFeatureInvalid)
		}
	}
	return nil
}

func (s *Store) GetFeatureGrant(ctx context.Context, id int64) (*FeatureGrant, error) {
	var g FeatureGrant
	var scopedRole, grantedBy sql.NullInt64
	var startsAt, expiresAt sql.NullTime
	err := s.db.QueryRowContext(ctx, `
		SELECT id, feature, target_type, target_id, effect, include_descendants, scoped_role_id,
		       bound_scope_type, bound_scope_id, starts_at, expires_at, reason, granted_by, created_at
		FROM feature_grants
		WHERE id = $1 AND revoked_at IS NULL`, id,
	).Scan(
		&g.ID, &g.Feature, &g.TargetType, &g.TargetID, &g.Effect, &g.IncludeDescendants, &scopedRole,
		&g.BoundScopeType, &g.BoundScopeID, &startsAt, &expiresAt, &g.Reason, &grantedBy, &g.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if scopedRole.Valid {
		v := scopedRole.Int64
		g.ScopedRoleID = &v
	}
	if grantedBy.Valid {
		v := grantedBy.Int64
		g.GrantedBy = &v
	}
	if startsAt.Valid {
		t := startsAt.Time
		g.StartsAt = &t
	}
	if expiresAt.Valid {
		t := expiresAt.Time
		g.ExpiresAt = &t
	}
	return &g, nil
}

func (s *Store) RevokeFeatureGrant(ctx context.Context, id, actorID int64) error {
	res, err := s.db.ExecContext(ctx, `UPDATE feature_grants SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL`, id, actorID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	s.invalidateFeatureCache()
	return nil
}

// UserInScope 检查员工是否在指定部门（可选含子部门）或项目组中处于有效成员/任职状态。
func (s *Store) UserInScope(ctx context.Context, userID int64, scopeType string, scopeID int64, includeDescendants bool) (bool, error) {
	if userID <= 0 || scopeID <= 0 {
		return false, nil
	}
	switch scopeType {
	case "project":
		var ok bool
		err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_org_project_members WHERE project_id=$1 AND user_id=$2)`, scopeID, userID).Scan(&ok)
		return ok, err
	case "department":
		var ok bool
		if !includeDescendants {
			err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_department_appointments WHERE department_id=$1 AND user_id=$2)`, scopeID, userID).Scan(&ok)
			return ok, err
		}
		err := s.db.QueryRowContext(ctx, `
			WITH RECURSIVE dt(id) AS (
				SELECT $1::bigint
				UNION ALL
				SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
			)
			SELECT EXISTS(SELECT 1 FROM active_department_appointments a JOIN dt ON dt.id = a.department_id WHERE a.user_id = $2)`,
			scopeID, userID,
		).Scan(&ok)
		return ok, err
	default:
		return false, nil
	}
}

// LoadScopedAdminGrants 按需加载某人当前生效的一级管理下放委派（仅在 whoami / catalog / scoped API 中调用）。
func (s *Store) LoadScopedAdminGrants(ctx context.Context, userID int64) ([]ScopedAdminGrant, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT sg.id, sg.user_id,
		       COALESCE(u.username, ''), COALESCE(u.display_name, ''),
		       sg.scope_type, sg.scope_id,
		       CASE sg.scope_type
		         WHEN 'department' THEN COALESCE((SELECT d.name FROM departments d WHERE d.id = sg.scope_id), '')
		         WHEN 'project' THEN COALESCE((SELECT p.name FROM org_projects p WHERE p.id = sg.scope_id), '')
		         ELSE ''
		       END AS scope_name,
		       sg.include_descendants,
		       COALESCE(to_jsonb(sg.delegated_features), '[]'::jsonb),
		       sg.can_approve_requests, sg.starts_at, sg.expires_at, sg.reason, sg.granted_by,
		       COALESCE((SELECT COALESCE(NULLIF(g.display_name,''), g.username) FROM users g WHERE g.id = sg.granted_by), ''),
		       sg.created_at
		FROM active_scoped_admin_grants sg
		JOIN users u ON u.id = sg.user_id
		WHERE ($1::bigint = 0 OR sg.user_id = $1)
		ORDER BY sg.created_at DESC, sg.id DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ScopedAdminGrant{}
	for rows.Next() {
		var item ScopedAdminGrant
		var rawFeatures json.RawMessage
		var startsAt, expiresAt sql.NullTime
		var grantedBy sql.NullInt64
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.Username, &item.DisplayName,
			&item.ScopeType, &item.ScopeID, &item.ScopeName, &item.IncludeDescendants,
			&rawFeatures, &item.CanApproveRequests, &startsAt, &expiresAt, &item.Reason,
			&grantedBy, &item.GrantedByName, &item.CreatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(rawFeatures, &item.DelegatedFeatures)
		if item.DelegatedFeatures == nil {
			item.DelegatedFeatures = []string{}
		}
		if startsAt.Valid {
			t := startsAt.Time
			item.StartsAt = &t
		}
		if expiresAt.Valid {
			t := expiresAt.Time
			item.ExpiresAt = &t
		}
		if grantedBy.Valid {
			v := grantedBy.Int64
			item.GrantedBy = &v
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) CreateScopedAdminGrant(ctx context.Context, sg ScopedAdminGrant, actorID int64) (*ScopedAdminGrant, error) {
	if sg.UserID <= 0 || sg.ScopeID <= 0 {
		return nil, fmt.Errorf("%w: 用户与范围不能为空", ErrFeatureInvalid)
	}
	if sg.ScopeType != "department" && sg.ScopeType != "project" {
		return nil, fmt.Errorf("%w: scope_type 必须是 department 或 project", ErrFeatureInvalid)
	}
	if len(sg.DelegatedFeatures) == 0 {
		return nil, fmt.Errorf("%w: 请至少选择一项可下放的功能权限", ErrFeatureInvalid)
	}
	seen := map[string]bool{}
	cleanFeatures := make([]string, 0, len(sg.DelegatedFeatures))
	for _, f := range sg.DelegatedFeatures {
		f = strings.TrimSpace(f)
		if !rbac.IsControllableFeature(f) {
			return nil, fmt.Errorf("%w: %q 不支持下放", ErrFeatureInvalid, f)
		}
		if !seen[f] {
			seen[f] = true
			cleanFeatures = append(cleanFeatures, f)
		}
	}
	if sg.ScopeType != "department" {
		sg.IncludeDescendants = false
	}
	if sg.StartsAt != nil && sg.ExpiresAt != nil && !sg.ExpiresAt.After(*sg.StartsAt) {
		return nil, fmt.Errorf("%w: 失效时间必须晚于生效时间", ErrFeatureInvalid)
	}
	inScope, err := s.UserInScope(ctx, sg.UserID, sg.ScopeType, sg.ScopeID, sg.IncludeDescendants)
	if err != nil {
		return nil, err
	}
	if !inScope {
		return nil, fmt.Errorf("%w: 被委派人必须处于该部门或项目组的有效成员中", ErrOrganization)
	}

	var id int64
	err = s.db.QueryRowContext(ctx, `
		INSERT INTO scoped_admin_grants (
			user_id, scope_type, scope_id, include_descendants, delegated_features,
			can_approve_requests, starts_at, expires_at, reason, granted_by
		) VALUES ($1,$2,$3,$4,$5::text[],$6,$7,$8,$9,$10)
		ON CONFLICT (user_id, scope_type, scope_id) WHERE revoked_at IS NULL
		DO UPDATE SET
			include_descendants  = EXCLUDED.include_descendants,
			delegated_features   = EXCLUDED.delegated_features,
			can_approve_requests = EXCLUDED.can_approve_requests,
			starts_at            = EXCLUDED.starts_at,
			expires_at           = EXCLUDED.expires_at,
			reason               = EXCLUDED.reason,
			granted_by           = EXCLUDED.granted_by,
			created_at           = now()
		RETURNING id`,
		sg.UserID, sg.ScopeType, sg.ScopeID, sg.IncludeDescendants, cleanFeatures,
		sg.CanApproveRequests, sg.StartsAt, sg.ExpiresAt, strings.TrimSpace(sg.Reason), actorID,
	).Scan(&id)
	if err != nil {
		return nil, err
	}
	all, err := s.LoadScopedAdminGrants(ctx, sg.UserID)
	if err == nil {
		for i := range all {
			if all[i].ID == id {
				return &all[i], nil
			}
		}
	}
	sg.ID = id
	sg.DelegatedFeatures = cleanFeatures
	return &sg, nil
}

func (s *Store) RevokeScopedAdminGrant(ctx context.Context, id, actorID int64) (int64, error) {
	var uid int64
	err := s.db.QueryRowContext(ctx, `UPDATE scoped_admin_grants SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING user_id`, id, actorID).Scan(&uid)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return uid, err
}

// MatchScopedAdminGrant 检查 scoped admin 是否可管理指定范围内的指定功能；命中则返回对应委派记录。
func (s *Store) MatchScopedAdminGrant(ctx context.Context, actorID int64, scopeType string, scopeID int64, feature string, needApprove bool) (*ScopedAdminGrant, error) {
	grants, err := s.LoadScopedAdminGrants(ctx, actorID)
	if err != nil {
		return nil, err
	}
	if len(grants) == 0 {
		return nil, nil
	}
	_, _, parents, err := s.cachedFeatureSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	for i := range grants {
		sg := &grants[i]
		if sg.ScopeType != scopeType {
			continue
		}
		if scopeType == "project" && sg.ScopeID != scopeID {
			continue
		}
		if scopeType == "department" && !deptInSubtree(parents, sg.ScopeID, scopeID, sg.IncludeDescendants) {
			continue
		}
		if feature != "" && !slices.Contains(sg.DelegatedFeatures, feature) {
			continue
		}
		if needApprove && !sg.CanApproveRequests {
			continue
		}
		return sg, nil
	}
	return nil, nil
}

// CanScopedAdminTouchGrant 检查某个非 HQ 的一级下放管理员是否有权操作既有授权或给特定目标授权。
func (s *Store) CanScopedAdminTouchGrant(ctx context.Context, actorID int64, g FeatureGrant) (*ScopedAdminGrant, error) {
	if !rbac.IsControllableFeature(g.Feature) {
		return nil, nil
	}
	grants, err := s.LoadScopedAdminGrants(ctx, actorID)
	if err != nil || len(grants) == 0 {
		return nil, err
	}
	_, _, parents, err := s.cachedFeatureSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	for i := range grants {
		sg := &grants[i]
		if !slices.Contains(sg.DelegatedFeatures, g.Feature) {
			continue
		}
		switch g.TargetType {
		case "department":
			if sg.ScopeType == "department" && deptInSubtree(parents, sg.ScopeID, g.TargetID, sg.IncludeDescendants) {
				return sg, nil
			}
		case "project":
			if sg.ScopeType == "project" && sg.ScopeID == g.TargetID {
				return sg, nil
			}
		case "user":
			if g.BoundScopeType != "" && g.BoundScopeType == sg.ScopeType {
				if (sg.ScopeType == "project" && g.BoundScopeID == sg.ScopeID) ||
					(sg.ScopeType == "department" && deptInSubtree(parents, sg.ScopeID, g.BoundScopeID, sg.IncludeDescendants)) {
					return sg, nil
				}
			}
			// 创建新授权时若尚未显式指定 bound_scope，则校验被授权人是否在其当前管辖范围中
			if g.ID == 0 && g.BoundScopeType == "" {
				ok, err := s.UserInScope(ctx, g.TargetID, sg.ScopeType, sg.ScopeID, sg.IncludeDescendants)
				if err != nil {
					return nil, err
				}
				if ok {
					return sg, nil
				}
			}
		}
	}
	return nil, nil
}

// ListScopedMembers 返回某个部门（可选子部门）或项目组下的成员及功能权限生效详情。
func (s *Store) ListScopedMembers(ctx context.Context, scopeType string, scopeID int64, includeDescendants bool, features []string) ([]ScopedScopeMember, error) {
	if len(features) == 0 {
		for _, cp := range rbac.ControllableFeatures() {
			features = append(features, cp.Code)
		}
	}
	type baseRow struct {
		userID      int64
		username    string
		displayName string
		deptID      int64
		title       string
		isLead      bool
		roleIDs     []int64
	}
	var rows *sql.Rows
	var err error
	if scopeType == "department" {
		q := `
			SELECT DISTINCT ON (u.id) u.id, u.username, COALESCE(u.display_name,''), a.department_id, a.title, a.is_lead,
			       COALESCE((SELECT to_jsonb(array_agg(dar.role_id ORDER BY dar.role_id)) FROM department_appointment_roles dar WHERE dar.user_id=a.user_id AND dar.department_id=a.department_id), '[]'::jsonb)
			FROM active_department_appointments a
			JOIN users u ON u.id = a.user_id
			WHERE a.department_id = $1
			ORDER BY u.id, a.is_primary DESC`
		if includeDescendants {
			q = `
			WITH RECURSIVE dt(id) AS (
				SELECT $1::bigint
				UNION ALL
				SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
			)
			SELECT DISTINCT ON (u.id) u.id, u.username, COALESCE(u.display_name,''), a.department_id, a.title, a.is_lead,
			       COALESCE((SELECT to_jsonb(array_agg(dar.role_id ORDER BY dar.role_id)) FROM department_appointment_roles dar WHERE dar.user_id=a.user_id AND dar.department_id=a.department_id), '[]'::jsonb)
			FROM active_department_appointments a
			JOIN dt ON dt.id = a.department_id
			JOIN users u ON u.id = a.user_id
			ORDER BY u.id, (a.department_id = $1) DESC, a.is_primary DESC`
		}
		rows, err = s.db.QueryContext(ctx, q, scopeID)
	} else if scopeType == "project" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT pm.user_id, u.username, COALESCE(u.display_name,''), 0::bigint, '', false,
			       COALESCE((SELECT to_jsonb(array_agg(pmr.role_id ORDER BY pmr.role_id)) FROM org_project_member_roles pmr WHERE pmr.project_id=pm.project_id AND pmr.user_id=pm.user_id), '[]'::jsonb)
			FROM active_org_project_members pm
			JOIN users u ON u.id = pm.user_id
			WHERE pm.project_id = $1
			ORDER BY pm.user_id`, scopeID)
	} else {
		return nil, fmt.Errorf("%w: scope_type 无效", ErrFeatureInvalid)
	}
	if err != nil {
		return nil, err
	}
	var bases []baseRow
	for rows.Next() {
		var r baseRow
		var rawRoles json.RawMessage
		if err := rows.Scan(&r.userID, &r.username, &r.displayName, &r.deptID, &r.title, &r.isLead, &rawRoles); err != nil {
			rows.Close()
			return nil, err
		}
		_ = json.Unmarshal(rawRoles, &r.roleIDs)
		if r.roleIDs == nil {
			r.roleIDs = []int64{}
		}
		bases = append(bases, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]ScopedScopeMember, 0, len(bases))
	for _, b := range bases {
		acc, err := s.UserAccess(ctx, b.userID)
		if err != nil {
			return nil, err
		}
		fmap := make(map[string]rbac.FeatureTrace, len(features))
		for _, f := range features {
			if tr, ok := acc.FeatureTraces[f]; ok {
				fmap[f] = tr
			} else {
				fmap[f] = rbac.FeatureTrace{Feature: f, Allowed: acc.Has(f), SourceType: "denied", Effect: "deny"}
			}
		}
		out = append(out, ScopedScopeMember{
			UserID:       b.userID,
			Username:     b.username,
			DisplayName:  b.displayName,
			DepartmentID: b.deptID,
			Title:        b.title,
			IsLead:       b.isLead,
			RoleIDs:      b.roleIDs,
			Features:     fmap,
		})
	}
	return out, nil
}

// AffectedUsersForGrant 返回因一条授权变更而可能发生权限变化的用户 ID 列表（用于定向 Hub 推送）。
func (s *Store) AffectedUsersForGrant(ctx context.Context, targetType string, targetID int64, includeDescendants bool) ([]int64, error) {
	switch targetType {
	case "user":
		if targetID > 0 {
			return []int64{targetID}, nil
		}
		return nil, nil
	case "global_role":
		return s.queryUserIDs(ctx, `SELECT user_id FROM user_roles WHERE role_id = $1`, targetID)
	case "project":
		return s.queryUserIDs(ctx, `SELECT user_id FROM active_org_project_members WHERE project_id = $1`, targetID)
	case "department":
		if !includeDescendants {
			return s.queryUserIDs(ctx, `SELECT DISTINCT user_id FROM active_department_appointments WHERE department_id = $1`, targetID)
		}
		return s.queryUserIDs(ctx, `
			WITH RECURSIVE dt(id) AS (
				SELECT $1::bigint
				UNION ALL
				SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
			)
			SELECT DISTINCT a.user_id FROM active_department_appointments a JOIN dt ON dt.id = a.department_id`, targetID)
	}
	return nil, nil
}

func (s *Store) queryUserIDs(ctx context.Context, query string, args ...any) ([]int64, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) CreateFeatureRequest(ctx context.Context, userID int64, feature, scopeType string, scopeID int64, reason string, requestedDays int) (*FeatureRequest, error) {
	if !rbac.IsControllableFeature(feature) {
		return nil, fmt.Errorf("%w: 不支持的可控功能 %q", ErrFeatureInvalid, feature)
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return nil, fmt.Errorf("%w: 请填写申请理由", ErrFeatureInvalid)
	}
	if requestedDays < 0 || requestedDays > 365 {
		return nil, fmt.Errorf("%w: 申请天数需在 0 到 365 之间", ErrFeatureInvalid)
	}
	if scopeType != "" {
		if scopeType != "department" && scopeType != "project" {
			return nil, fmt.Errorf("%w: scope_type 必须是 department 或 project", ErrFeatureInvalid)
		}
		if scopeID <= 0 {
			return nil, fmt.Errorf("%w: scope_id 无效", ErrFeatureInvalid)
		}
		inScope, err := s.UserInScope(ctx, userID, scopeType, scopeID, false)
		if err != nil {
			return nil, err
		}
		if !inScope {
			return nil, fmt.Errorf("%w: 只能在当前所属部门或项目组下提交申请", ErrFeatureInvalid)
		}
	} else {
		scopeID = 0
		// 若未指定 scope，自动挂靠主任职部门以便一级管理员路由（无主部门则留空交总部审批）
		_ = s.db.QueryRowContext(ctx, `SELECT department_id FROM active_department_appointments WHERE user_id = $1 ORDER BY is_primary DESC, department_id LIMIT 1`, userID).Scan(&scopeID)
		if scopeID > 0 {
			scopeType = "department"
		}
	}

	var id int64
	var createdAt time.Time
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO feature_requests (user_id, feature, scope_type, scope_id, reason, requested_days)
		VALUES ($1,$2,$3,$4,$5,$6)
		RETURNING id, created_at`,
		userID, feature, scopeType, scopeID, reason, requestedDays,
	).Scan(&id, &createdAt)
	if err != nil {
		return nil, err
	}
	return s.GetFeatureRequest(ctx, id)
}

func (s *Store) GetFeatureRequest(ctx context.Context, id int64) (*FeatureRequest, error) {
	items, err := s.listFeatureRequestsWhere(ctx, `fr.id = $1`, id)
	if err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return nil, ErrNotFound
	}
	return &items[0], nil
}

func (s *Store) ListFeatureRequests(ctx context.Context, userID int64, status string, scopeType string, scopeID int64, includeDescendants bool, features []string) ([]FeatureRequest, error) {
	where := []string{"1=1"}
	args := []any{}
	idx := 1
	if userID > 0 {
		where = append(where, fmt.Sprintf("fr.user_id = $%d", idx))
		args = append(args, userID)
		idx++
	}
	if status != "" {
		where = append(where, fmt.Sprintf("fr.status = $%d", idx))
		args = append(args, status)
		idx++
	}
	if len(features) > 0 {
		where = append(where, fmt.Sprintf("fr.feature = ANY($%d::text[])", idx))
		args = append(args, features)
		idx++
	}
	if scopeType != "" && scopeID > 0 {
		if scopeType == "department" && includeDescendants {
			where = append(where, fmt.Sprintf(`fr.scope_type = 'department' AND fr.scope_id IN (
				WITH RECURSIVE dt(id) AS (
					SELECT $%d::bigint
					UNION ALL
					SELECT d.id FROM departments d JOIN dt ON d.parent_id = dt.id
				) SELECT id FROM dt
			)`, idx))
			args = append(args, scopeID)
			idx++
		} else {
			where = append(where, fmt.Sprintf("fr.scope_type = $%d AND fr.scope_id = $%d", idx, idx+1))
			args = append(args, scopeType, scopeID)
			idx += 2
		}
	}
	return s.listFeatureRequestsWhere(ctx, strings.Join(where, " AND "), args...)
}

func (s *Store) listFeatureRequestsWhere(ctx context.Context, where string, args ...any) ([]FeatureRequest, error) {
	q := fmt.Sprintf(`
		SELECT fr.id, fr.user_id, u.username, COALESCE(u.display_name,''),
		       fr.feature, fr.scope_type, fr.scope_id,
		       CASE fr.scope_type
		         WHEN 'department' THEN COALESCE((SELECT d.name FROM departments d WHERE d.id = fr.scope_id), '')
		         WHEN 'project' THEN COALESCE((SELECT p.name FROM org_projects p WHERE p.id = fr.scope_id), '')
		         ELSE ''
		       END AS scope_name,
		       fr.reason, fr.requested_days, fr.status,
		       fr.reviewed_by,
		       COALESCE((SELECT COALESCE(NULLIF(r.display_name,''), r.username) FROM users r WHERE r.id = fr.reviewed_by), ''),
		       fr.reviewed_at, fr.review_note, fr.grant_id, fr.created_at
		FROM feature_requests fr
		JOIN users u ON u.id = fr.user_id
		WHERE %s
		ORDER BY (fr.status = 'pending') DESC, fr.created_at DESC, fr.id DESC`, where)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FeatureRequest{}
	for rows.Next() {
		var item FeatureRequest
		var reviewedBy, grantID sql.NullInt64
		var reviewedAt sql.NullTime
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.Username, &item.DisplayName,
			&item.Feature, &item.ScopeType, &item.ScopeID, &item.ScopeName,
			&item.Reason, &item.RequestedDays, &item.Status,
			&reviewedBy, &item.ReviewerName, &reviewedAt, &item.ReviewNote, &grantID, &item.CreatedAt,
		); err != nil {
			return nil, err
		}
		if reviewedBy.Valid {
			v := reviewedBy.Int64
			item.ReviewedBy = &v
		}
		if reviewedAt.Valid {
			t := reviewedAt.Time
			item.ReviewedAt = &t
		}
		if grantID.Valid {
			v := grantID.Int64
			item.GrantID = &v
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// DecideFeatureRequest 原子审批功能申请：严格禁止自我审批，仅处理 pending 状态的申请，审批通过时自动写入功能授权。
func (s *Store) DecideFeatureRequest(ctx context.Context, reqID, actorID int64, approve bool, note string, overrideDays *int, boundScopeType string, boundScopeID int64, includeDescendants bool) (*FeatureRequest, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var fr FeatureRequest
	err = tx.QueryRowContext(ctx, `
		SELECT id, user_id, feature, scope_type, scope_id, reason, requested_days, status
		FROM feature_requests
		WHERE id = $1
		FOR UPDATE`, reqID,
	).Scan(&fr.ID, &fr.UserID, &fr.Feature, &fr.ScopeType, &fr.ScopeID, &fr.Reason, &fr.RequestedDays, &fr.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if fr.Status != "pending" {
		return nil, fmt.Errorf("%w: 该申请当前状态为 %s", ErrFeatureState, fr.Status)
	}
	if fr.UserID == actorID {
		return nil, fmt.Errorf("%w: 严禁审批本人提交的功能权限申请", ErrFeatureDenied)
	}

	var grantID sql.NullInt64
	newStatus := "rejected"
	if approve {
		newStatus = "approved"
		days := fr.RequestedDays
		if overrideDays != nil {
			days = *overrideDays
		}
		if days < 0 || days > 365 {
			return nil, fmt.Errorf("%w: 授权天数需在 0 到 365 之间", ErrFeatureInvalid)
		}
		var expiresAt *time.Time
		if days > 0 {
			t := time.Now().Add(time.Duration(days) * 24 * time.Hour)
			expiresAt = &t
		}
		if boundScopeType == "" {
			boundScopeType = fr.ScopeType
			boundScopeID = fr.ScopeID
		}
		if boundScopeType != "department" {
			includeDescendants = false
		}
		if boundScopeType != "" && boundScopeID > 0 {
			inScope, err := s.UserInScope(ctx, fr.UserID, boundScopeType, boundScopeID, includeDescendants)
			if err != nil {
				return nil, err
			}
			if !inScope {
				return nil, fmt.Errorf("%w: 申请人已离开该部门或项目组，无法通过此范围审批", ErrFeatureInvalid)
			}
		}
		grantReason := strings.TrimSpace(note)
		if grantReason == "" {
			grantReason = "功能申请审批通过：" + fr.Reason
		}
		var gid int64
		err = tx.QueryRowContext(ctx, `
			INSERT INTO feature_grants (
				feature, target_type, target_id, effect, include_descendants, scoped_role_id,
				bound_scope_type, bound_scope_id, expires_at, reason, granted_by
			) VALUES ($1,'user',$2,'allow',$3,NULL,$4,$5,$6,$7,$8)
			ON CONFLICT (feature, target_type, target_id, COALESCE(scoped_role_id, 0), bound_scope_type, bound_scope_id)
			WHERE revoked_at IS NULL
			DO UPDATE SET
				effect              = 'allow',
				include_descendants = EXCLUDED.include_descendants,
				expires_at          = EXCLUDED.expires_at,
				reason              = EXCLUDED.reason,
				granted_by          = EXCLUDED.granted_by,
				created_at          = now()
			RETURNING id`,
			fr.Feature, fr.UserID, includeDescendants, boundScopeType, boundScopeID, expiresAt, grantReason, actorID,
		).Scan(&gid)
		if err != nil {
			return nil, err
		}
		grantID = sql.NullInt64{Int64: gid, Valid: true}
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE feature_requests
		SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, grant_id = $5
		WHERE id = $1 AND status = 'pending'`,
		reqID, newStatus, actorID, strings.TrimSpace(note), grantID,
	)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrFeatureState
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	if approve {
		s.invalidateFeatureCache()
	}
	return s.GetFeatureRequest(ctx, reqID)
}

func (s *Store) CancelFeatureRequest(ctx context.Context, reqID, actorID int64) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE feature_requests
		SET status = 'cancelled', reviewed_at = now()
		WHERE id = $1 AND user_id = $2 AND status = 'pending'`, reqID, actorID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// TransferLeftoverUnboundFeatures 返回员工名下尚未绑定组织范围的个人功能授权（转岗时供管理员复核与一键收权）。
func (s *Store) TransferLeftoverUnboundFeatures(ctx context.Context, userID int64) ([]TransferLeftoverFeature, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, feature, reason, created_at
		FROM active_feature_grants
		WHERE target_type = 'user' AND target_id = $1 AND bound_scope_type = '' AND effect = 'allow'
		ORDER BY id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TransferLeftoverFeature
	for rows.Next() {
		var item TransferLeftoverFeature
		if err := rows.Scan(&item.GrantID, &item.Feature, &item.Reason, &item.CreatedAt); err != nil {
			return nil, err
		}
		if def, ok := rbac.PermissionByCode(item.Feature); ok {
			item.FeatureName = def.Name
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
