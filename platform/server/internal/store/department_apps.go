package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

var (
	ErrDepartmentMember   = errors.New("需要该部门的有效任职")
	ErrDepartmentReviewer = errors.New("需要归属部门的审核权限")
	ErrDepartmentState    = errors.New("版本状态已变化，请刷新后再试")
	ErrDepartmentRule     = errors.New("共享规则中的部门、项目、角色或权限无效")
)

type DepartmentRule struct {
	ProjectID          int64    `json:"project_id,omitempty"`
	DepartmentID       int64    `json:"department_id,omitempty"`
	IncludeDescendants bool     `json:"include_descendants"`
	RoleIDs            []int64  `json:"role_ids,omitempty"`
	Permissions        []string `json:"permissions,omitempty"`
}

func (rule DepartmentRule) allows(access *rbac.Access, assignment rbac.Appointment) bool {
	if rule.DepartmentID == 0 {
		return false
	}
	if assignment.DepartmentID != rule.DepartmentID && !(rule.IncludeDescendants && slices.Contains(assignment.AncestorIDs, rule.DepartmentID)) {
		return false
	}
	return rule.matchesRoles(access, assignment.RoleIDs, assignment.Permissions)
}
func (rule DepartmentRule) matchesRoles(access *rbac.Access, roles []int64, permissions []string) bool {
	if len(rule.RoleIDs) == 0 && len(rule.Permissions) == 0 {
		return true
	}
	for _, role := range rule.RoleIDs {
		if slices.Contains(roles, role) || slices.Contains(access.RoleIDs, role) {
			return true
		}
	}
	for _, code := range rule.Permissions {
		if slices.Contains(permissions, code) || access.AccountPermissions[code] || access.Perms[code] {
			return true
		}
	}
	return false
}

func (s Scope) AllowsAccess(userID int64, legacyDepartment string, access *rbac.Access) bool {
	if access == nil {
		return false
	}
	if len(s.DepartmentRules) == 0 {
		return s.Allows(userID, legacyDepartment, access.RoleIDs)
	}
	if slices.Contains(s.Users, userID) {
		return true
	}
	for _, rule := range s.DepartmentRules {
		if rule.ProjectID > 0 {
			for _, member := range access.Projects {
				if member.ProjectID == rule.ProjectID && rule.matchesRoles(access, member.RoleIDs, member.Permissions) {
					return true
				}
			}
			continue
		}
		for _, assignment := range access.Appointments {
			if rule.allows(access, assignment) {
				return true
			}
		}
	}
	return false
}

func lockDepartmentMember(ctx context.Context, tx *sql.Tx, userID, departmentID int64, reviewer bool) error {
	var lockedID int64
	err := tx.QueryRowContext(ctx, "SELECT id FROM users WHERE id=$1 AND NOT disabled FOR SHARE", userID).Scan(&lockedID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDepartmentMember
	}
	if err != nil {
		return err
	}
	err = tx.QueryRowContext(ctx, "SELECT user_id FROM department_appointments WHERE user_id=$1 AND department_id=$2 FOR SHARE", userID, departmentID).Scan(&lockedID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDepartmentMember
	}
	if err != nil {
		return err
	}
	// Read the effective appointment with a fresh snapshot after acquiring the row lock.
	var canReview bool
	err = tx.QueryRowContext(ctx, "SELECT can_review FROM active_department_appointments WHERE user_id=$1 AND department_id=$2", userID, departmentID).Scan(&canReview)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDepartmentMember
	}
	if err != nil {
		return err
	}
	if reviewer && !canReview {
		return ErrDepartmentReviewer
	}
	return nil
}

// A delegation protects both assignments and its original grant while the decision is written.
func lockDepartmentReviewer(ctx context.Context, tx *sql.Tx, userID, departmentID int64) error {
	err := lockDepartmentMember(ctx, tx, userID, departmentID, true)
	if !errors.Is(err, ErrDepartmentReviewer) {
		return err
	}
	var id int64
	err = tx.QueryRowContext(ctx, `SELECT d.id FROM active_review_delegations live
 JOIN org_review_delegations d ON d.id=live.id
 JOIN users src ON src.id=d.source_user_id
 JOIN department_appointments m ON m.user_id=d.source_user_id AND m.department_id=d.department_id
 WHERE d.delegate_user_id=$1 AND d.department_id=$2 ORDER BY d.id LIMIT 1 FOR SHARE OF d,src,m`, userID, departmentID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDepartmentReviewer
	}
	if err != nil {
		return err
	}
	// Recheck after a concurrent revocation or reassignment waiting on those rows.
	var active bool
	err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM active_review_delegations WHERE id=$1)", id).Scan(&active)
	if err != nil {
		return err
	}
	if !active {
		return ErrDepartmentReviewer
	}
	return nil
}

func lockDepartmentEditor(ctx context.Context, tx *sql.Tx, a *Asset, userID int64) error {
	return lockDepartmentMember(ctx, tx, userID, a.OwnerDepartmentID, !slices.Contains(a.Maintainers, userID))
}

// 所有部门版本的状态变化都持有归属资产行锁，与新增版本串行。
func lockDepartmentApp(ctx context.Context, tx *sql.Tx, id int64) (*Asset, error) {
	return scanAsset(tx.QueryRowContext(ctx, "SELECT "+assetCols+" FROM assets a WHERE a.id=$1 AND a.owner_department_id IS NOT NULL FOR UPDATE OF a", id))
}

func (s *Store) SubmitDepartmentApp(ctx context.Context, id int64, version int, userID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	a, err := lockDepartmentApp(ctx, tx, id)
	if err != nil {
		return err
	}
	if err = lockDepartmentEditor(ctx, tx, a, userID); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `UPDATE asset_versions SET status='pending',review_note='',reviewed_by=NULL,reviewed_at=NULL
		WHERE asset_id=$1 AND version=$2 AND status IN ('draft','rejected')
		AND NOT EXISTS (SELECT 1 FROM asset_versions WHERE asset_id=$1 AND (status='pending' OR version>$2))`, id, version)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrDepartmentState
	}
	return tx.Commit()
}

type DepartmentReviewItem struct {
	Asset   *Asset        `json:"asset"`
	Version *AssetVersion `json:"version"`
}

func (s *Store) DepartmentReviewQueue(ctx context.Context, userID int64) ([]DepartmentReviewItem, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+assetListCols+`,v.asset_id,v.version,v.spec,v.status,v.review_note,
		v.created_by,v.reviewed_by,v.reviewed_at,v.created_at FROM asset_versions v
		JOIN assets a ON a.id=v.asset_id
		JOIN active_department_reviewers m ON m.department_id=a.owner_department_id
		WHERE v.status='pending' AND m.user_id=$1 ORDER BY v.created_at,v.asset_id,v.version`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DepartmentReviewItem{}
	for rows.Next() {
		var version AssetVersion
		var raw string
		var live, pending int
		asset, err := scanAsset(rows, &live, &pending, &version.AssetID, &version.Version, &raw, &version.Status, &version.ReviewNote,
			&version.CreatedBy, &version.ReviewedBy, &version.ReviewedAt, &version.CreatedAt)
		if err != nil {
			return nil, err
		}
		asset.LiveVersion, asset.Pending = live, pending
		version.Spec = json.RawMessage(raw)
		items = append(items, DepartmentReviewItem{Asset: asset, Version: &version})
	}
	return items, rows.Err()
}

func validatedDepartmentScope(ctx context.Context, tx *sql.Tx, owner int64, rules []DepartmentRule) (string, error) {
	if rules == nil {
		rules = []DepartmentRule{{DepartmentID: owner}}
	}
	if len(rules) == 0 {
		return "", ErrDepartmentRule
	}
	for _, rule := range rules {
		if (rule.DepartmentID > 0) == (rule.ProjectID > 0) || rule.DepartmentID < 0 || rule.ProjectID < 0 || (rule.ProjectID > 0 && rule.IncludeDescendants) {
			return "", ErrDepartmentRule
		}
		for _, id := range rule.RoleIDs {
			if id <= 0 {
				return "", ErrDepartmentRule
			}
		}
		for _, p := range rule.Permissions {
			if p == "" || p != strings.TrimSpace(p) {
				return "", ErrDepartmentRule
			}
		}
	}
	raw, err := json.Marshal(rules)
	if err != nil {
		return "", err
	}
	var valid bool
	err = tx.QueryRowContext(ctx, `WITH rules AS (SELECT value AS r FROM jsonb_array_elements($1::jsonb))
		SELECT NOT EXISTS (
			SELECT 1 FROM rules WHERE (r ? 'department_id' AND NOT EXISTS(SELECT 1 FROM departments WHERE id=(r->>'department_id')::bigint AND archived_at IS NULL))
			OR (r ? 'project_id' AND NOT EXISTS(SELECT 1 FROM active_org_projects WHERE id=(r->>'project_id')::bigint))
			OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(r->'role_ids') t(id) WHERE NOT EXISTS(SELECT 1 FROM roles WHERE roles.id=t.id::bigint))
			OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(r->'permissions') t(code) WHERE NOT EXISTS(SELECT 1 FROM permissions p WHERE p.code=t.code))
		)`, string(raw)).Scan(&valid)
	if err != nil {
		return "", err
	}
	if !valid {
		return "", ErrDepartmentRule
	}
	return scopeText(Scope{DepartmentRules: rules})
}

func (s *Store) ReviewDepartmentApp(ctx context.Context, id int64, version int, userID int64, approve bool, note string, rules []DepartmentRule, record *AuditLog) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	a, err := lockDepartmentApp(ctx, tx, id)
	if err != nil {
		return err
	}
	if err = lockDepartmentReviewer(ctx, tx, userID, a.OwnerDepartmentID); err != nil {
		return err
	}
	next := StatusRejected
	if approve {
		next = StatusPublished
	}
	var title, description string
	err = tx.QueryRowContext(ctx, `UPDATE asset_versions v SET status=$3,review_note=$4,reviewed_by=$5,reviewed_at=now()
		WHERE asset_id=$1 AND version=$2 AND status='pending' AND NOT EXISTS (
			SELECT 1 FROM asset_versions newer WHERE newer.asset_id=$1 AND newer.status='published' AND newer.version>$2
		) RETURNING spec::jsonb->>'title',COALESCE(spec::jsonb->>'description','')`, id, version, next, note, userID).Scan(&title, &description)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDepartmentState
	}
	if err != nil {
		return err
	}
	if approve {
		scope, err := validatedDepartmentScope(ctx, tx, a.OwnerDepartmentID, rules)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE assets SET title=$2,description=$3,scope=$4,status='active',updated_at=now() WHERE id=$1`, id, title, description, scope)
		if err != nil {
			return err
		}
	}
	if err = insertAuditRecord(ctx, tx, record); err != nil {
		return err
	}
	return tx.Commit()
}
