package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/jackc/pgx/v5/pgconn"
)

var ErrOrganization = errors.New("组织数据无效")

type Department struct {
	ID          int64  `json:"id"`
	ParentID    *int64 `json:"parent_id"`
	Name        string `json:"name"`
	MemberCount int    `json:"member_count"`
}

func (s *Store) OrganizationDepartments(ctx context.Context) ([]Department, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT d.id, d.parent_id, d.name,
		(SELECT count(DISTINCT a.user_id) FROM active_department_appointments a WHERE a.department_id = d.id)
		FROM departments d WHERE d.archived_at IS NULL ORDER BY d.name, d.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Department{}
	for rows.Next() {
		var d Department
		if err := rows.Scan(&d.ID, &d.ParentID, &d.Name, &d.MemberCount); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// Changing parent links must be serialized: two individually valid moves
// made at the same time could otherwise create a loop.
func lockDepartmentTree(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "LOCK TABLE departments IN SHARE ROW EXCLUSIVE MODE")
	return err
}

func (s *Store) SaveDepartment(ctx context.Context, d *Department) error {
	d.Name = strings.TrimSpace(d.Name)
	if d.Name == "" || utf8.RuneCountInString(d.Name) > 128 {
		return fmt.Errorf("%w：部门名称应为 1 至 128 个字符", ErrOrganization)
	}
	if d.ParentID != nil && *d.ParentID == 0 {
		d.ParentID = nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := lockDepartmentTree(ctx, tx); err != nil {
		return err
	}
	if d.ParentID != nil {
		var active bool
		if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM departments WHERE id=$1 AND archived_at IS NULL)", *d.ParentID).Scan(&active); err != nil {
			return err
		}
		if !active {
			return fmt.Errorf("%w：上级部门不存在或已归档", ErrOrganization)
		}
	}
	if d.ID != 0 {
		var same bool
		err = tx.QueryRowContext(ctx, "SELECT parent_id IS NOT DISTINCT FROM $2::bigint FROM departments WHERE id=$1 AND archived_at IS NULL", d.ID, d.ParentID).Scan(&same)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !same {
			return fmt.Errorf("%w：变更上级请先预览部门移动", ErrOrganization)
		}
	}
	if d.ID == 0 {
		err = tx.QueryRowContext(ctx, "INSERT INTO departments(name,parent_id) VALUES($1,$2) RETURNING id", d.Name, d.ParentID).Scan(&d.ID)
	} else {
		err = tx.QueryRowContext(ctx, "UPDATE departments SET name=$1,parent_id=$2 WHERE id=$3 RETURNING id", d.Name, d.ParentID, d.ID).Scan(&d.ID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if isDuplicate(err) {
		return ErrDuplicate
	}
	if err != nil {
		return organizationReferenceError(err)
	}
	// Keep existing displays and name-based legacy policies aligned with
	// the primary department. New sharing rules always use stable IDs.
	if _, err := tx.ExecContext(ctx, `UPDATE users u SET department=$1 WHERE department<>$1 AND EXISTS
		(SELECT 1 FROM department_appointments a WHERE a.user_id=u.id AND a.department_id=$2 AND a.is_primary)`, d.Name, d.ID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.invalidateFeatureCache()
	return nil
}

func organizationReferenceError(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" {
		return fmt.Errorf("%w：所选部门或角色已不存在", ErrOrganization)
	}
	return err
}

// UserAppointments includes scheduled and expired appointments for the editor.
// Access checks use only the active view and get all data in one snapshot.
func (s *Store) UserAppointments(ctx context.Context, userID int64, activeOnly bool) ([]rbac.Appointment, error) {
	table := "department_appointments"
	if activeOnly {
		table = "active_department_appointments"
	}
	rows, err := s.db.QueryContext(ctx, `WITH RECURSIVE parents(dept_id, ancestor_id) AS (
		SELECT a.department_id,d.parent_id FROM `+table+` a JOIN departments d ON d.id=a.department_id
		WHERE a.user_id=$1 AND d.parent_id IS NOT NULL
		UNION ALL SELECT p.dept_id,d.parent_id FROM parents p JOIN departments d ON d.id=p.ancestor_id WHERE d.parent_id IS NOT NULL
	)
	SELECT a.department_id,a.is_primary,a.is_lead,a.can_review,a.title,a.starts_at,a.ends_at,
		ARRAY_TO_JSON(ARRAY(SELECT r.role_id FROM department_appointment_roles r
			WHERE r.user_id=a.user_id AND r.department_id=a.department_id ORDER BY r.role_id)),
		ARRAY_TO_JSON(ARRAY(SELECT DISTINCT rp.permission_code FROM department_appointment_roles r JOIN role_permissions rp ON rp.role_id=r.role_id
			WHERE r.user_id=a.user_id AND r.department_id=a.department_id ORDER BY rp.permission_code)),
		ARRAY_TO_JSON(ARRAY(SELECT ancestor_id FROM parents WHERE dept_id=a.department_id ORDER BY ancestor_id))
	FROM `+table+` a WHERE a.user_id=$1 AND a.directory_active ORDER BY a.is_primary DESC,a.department_id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []rbac.Appointment{}
	for rows.Next() {
		var a rbac.Appointment
		var roles, perms, parents []byte
		if err := rows.Scan(&a.DepartmentID, &a.IsPrimary, &a.IsLead, &a.CanReview, &a.Title, &a.StartsAt, &a.EndsAt, &roles, &perms, &parents); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(roles, &a.RoleIDs); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(perms, &a.Permissions); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(parents, &a.AncestorIDs); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) SetAppointments(ctx context.Context, userID int64, items []rbac.Appointment) error {
	primary := int64(0)
	seen := map[int64]bool{}
	for _, a := range items {
		if a.DepartmentID <= 0 || seen[a.DepartmentID] {
			return fmt.Errorf("%w：每个任职部门只能出现一次", ErrOrganization)
		}
		seen[a.DepartmentID] = true
		if a.StartsAt != nil && a.EndsAt != nil && !a.EndsAt.After(*a.StartsAt) {
			return fmt.Errorf("%w：结束时间必须晚于开始时间", ErrOrganization)
		}
		if utf8.RuneCountInString(a.Title) > 128 {
			return fmt.Errorf("%w：岗位名称最多 128 个字符", ErrOrganization)
		}
		if a.IsPrimary {
			if primary != 0 {
				return fmt.Errorf("%w：只能有一个主岗", ErrOrganization)
			}
			primary = a.DepartmentID
		}
	}
	if len(items) > 0 && primary == 0 {
		return fmt.Errorf("%w：请选择主岗", ErrOrganization)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Parallel employee edits can share the tree; renames take the stronger
	// tree lock before updating employees' legacy department labels.
	if _, err := tx.ExecContext(ctx, "LOCK TABLE departments IN SHARE MODE"); err != nil {
		return err
	}
	if err := tx.QueryRowContext(ctx, "SELECT id FROM users WHERE id=$1 FOR UPDATE", userID).Scan(&userID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	var selected []int64
	for _, a := range items {
		selected = append(selected, a.DepartmentID)
	}
	rawIDs, err := json.Marshal(selected)
	if err != nil {
		return err
	}
	if len(selected) == 0 {
		rawIDs = []byte("[]")
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM department_appointments WHERE user_id=$1 AND directory_active AND department_id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text($2::jsonb))`, userID, string(rawIDs)); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE department_appointments SET is_primary=FALSE WHERE user_id=$1 AND is_primary", userID); err != nil {
		return err
	}
	for _, a := range items {
		res, err := tx.ExecContext(ctx, `INSERT INTO department_appointments(user_id,department_id,is_primary,title,can_review,starts_at,ends_at,is_lead)
			SELECT $1,id,$3,$4,$5,$6,$7,$8 FROM departments WHERE id=$2 AND archived_at IS NULL
            ON CONFLICT(user_id,department_id) DO UPDATE SET is_primary=excluded.is_primary,title=excluded.title,can_review=excluded.can_review,
            starts_at=excluded.starts_at,ends_at=excluded.ends_at,is_lead=excluded.is_lead,
            directory_source=CASE WHEN department_appointments.directory_active THEN department_appointments.directory_source ELSE '' END,directory_active=TRUE`, userID, a.DepartmentID, a.IsPrimary, strings.TrimSpace(a.Title), a.CanReview, a.StartsAt, a.EndsAt, a.IsLead)
		if err != nil {
			return organizationReferenceError(err)
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return fmt.Errorf("%w：部门不存在或已归档", ErrOrganization)
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM department_appointment_roles WHERE user_id=$1 AND department_id=$2", userID, a.DepartmentID); err != nil {
			return err
		}
		for _, roleID := range normalizeIDs(a.RoleIDs) {
			res, err := tx.ExecContext(ctx, `INSERT INTO department_appointment_roles(user_id,department_id,role_id)
				SELECT $1,$2,id FROM roles WHERE id=$3 AND NOT is_super`, userID, a.DepartmentID, roleID)
			if err != nil {
				return err
			}
			n, err := res.RowsAffected()
			if err != nil {
				return err
			}
			if n == 0 {
				return fmt.Errorf("%w：任职角色不存在或是超级管理员角色", ErrOrganization)
			}
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE users SET appointments_managed=TRUE,department=COALESCE((SELECT name FROM departments WHERE id=$2),''),
		updated_at=$3 WHERE id=$1`, userID, primary, now()); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.invalidateFeatureCache()
	return nil
}

// Old invitations and external directories supply only a department name.
// A unique match can be adopted; ambiguous names wait for manual selection.
// Manual appointments always take precedence over subsequent name-only syncs.
func syncLegacyAppointment(ctx context.Context, tx *sql.Tx, userID int64, name string) error {
	var managed bool
	if err := tx.QueryRowContext(ctx, "SELECT appointments_managed FROM users WHERE id=$1 FOR UPDATE", userID).Scan(&managed); err != nil || managed {
		return err
	}
	deptID, err := legacyDepartmentID(ctx, tx, name)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM department_appointments WHERE user_id=$1 AND department_id<>$2", userID, deptID); err != nil {
		return err
	}
	if deptID > 0 {
		_, err := tx.ExecContext(ctx, "INSERT INTO department_appointments(user_id,department_id,is_primary) VALUES($1,$2,TRUE) ON CONFLICT DO NOTHING", userID, deptID)
		return err
	}
	return nil
}

// Caller holds the department tree lock so a concurrent rename cannot
// change a unique match into a different assignment before commit.
func legacyDepartmentID(ctx context.Context, tx *sql.Tx, name string) (int64, error) {
	name = strings.TrimSpace(name)
	var count int
	var deptID int64
	if name != "" {
		var archived int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FILTER(WHERE archived_at IS NULL),COALESCE(min(id) FILTER(WHERE archived_at IS NULL),0),
        count(*) FILTER(WHERE archived_at IS NOT NULL) FROM departments WHERE name=$1`, name).Scan(&count, &deptID, &archived); err != nil {
			return 0, err
		}
		if count == 0 {
			if archived > 0 {
				return 0, nil
			}
			if err := tx.QueryRowContext(ctx, "INSERT INTO departments(name) VALUES($1) RETURNING id", name).Scan(&deptID); err != nil {
				return 0, err
			}
		}
		if count > 1 {
			deptID = 0
		}
	}
	return deptID, nil
}

func createInvitedUser(ctx context.Context, tx *sql.Tx, u *User, iv *Invite) error {
	if iv.PresetDepartment == "" {
		return createUser(ctx, tx, u)
	}
	if _, err := tx.ExecContext(ctx, "LOCK TABLE departments IN SHARE MODE"); err != nil {
		return err
	}
	u.Department = iv.PresetDepartment
	if iv.PresetDepartmentID != nil {
		if err := tx.QueryRowContext(ctx, "SELECT name FROM departments WHERE id=$1 AND archived_at IS NULL", *iv.PresetDepartmentID).Scan(&u.Department); err != nil {
			return err
		}
	}
	if err := insertUser(ctx, tx, u); err != nil {
		return err
	}
	if iv.PresetDepartmentID == nil {
		return nil
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO department_appointments(user_id,department_id,is_primary) VALUES($1,$2,TRUE)", u.ID, *iv.PresetDepartmentID)
	return err
}
