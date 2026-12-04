package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// 改上下架与写审计同一事务，两个审核人不能同时恢复或下架同一版本。
func (s *Store) ChangeDepartmentAvailability(ctx context.Context, id int64, version int, userID int64, restore bool, rules []DepartmentRule, record *AuditLog) error {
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
	var live int
	if err = tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(version),0) FROM asset_versions WHERE asset_id=$1 AND status='published'", id).Scan(&live); err != nil {
		return err
	}
	if live == 0 || version != live || restore != (a.Status == AssetUnpublished) {
		return ErrDepartmentState
	}
	if restore {
		if len(rules) == 0 {
			return ErrDepartmentRule
		}
		scope, err := validatedDepartmentScope(ctx, tx, a.OwnerDepartmentID, rules)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "UPDATE assets SET status='active',scope=$2,updated_at=now() WHERE id=$1", id, scope)
		if err != nil {
			return err
		}
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE assets SET status='unpublished',updated_at=now() WHERE id=$1", id)
		if err != nil {
			return err
		}
	}
	if err = insertAuditRecord(ctx, tx, record); err != nil {
		return err
	}
	return tx.Commit()
}

type AudienceEmployee struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Allowed bool   `json:"allowed"`
}

// 向负责审核的人提供所选部门的一小批实际任职人员；只返回姓名和判断结果。
func (s *Store) DepartmentAudience(ctx context.Context, assetID, reviewer, dept, project int64, q string, rules []DepartmentRule) ([]AudienceEmployee, error) {
	if dept < 0 || project < 0 || (dept == 0) == (project == 0) {
		return nil, ErrDepartmentRule
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	a, err := lockDepartmentApp(ctx, tx, assetID)
	if err != nil {
		return nil, err
	}
	if err = lockDepartmentReviewer(ctx, tx, reviewer, a.OwnerDepartmentID); err != nil {
		return nil, err
	}
	scopeText, err := validatedDepartmentScope(ctx, tx, a.OwnerDepartmentID, rules)
	if err != nil {
		return nil, err
	}
	var exists int64
	unitID := dept
	check := "SELECT id FROM departments WHERE id=$1 AND archived_at IS NULL"
	roster := "SELECT user_id FROM active_department_appointments WHERE department_id=$1"
	if project > 0 {
		unitID = project
		check = "SELECT id FROM active_org_projects WHERE id=$1"
		roster = "SELECT user_id FROM active_org_project_members WHERE project_id=$1"
	}
	err = tx.QueryRowContext(ctx, check, unitID).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrDepartmentRule
	}
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT u.id,COALESCE(NULLIF(u.display_name,''),u.username) FROM users u
 JOIN (`+roster+`) m ON m.user_id=u.id WHERE
 (u.username ILIKE $2 OR u.display_name ILIKE $2) ORDER BY 2,u.id LIMIT 10`, unitID, "%"+escapeLike(strings.TrimSpace(q))+"%")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	employees := []AudienceEmployee{}
	for rows.Next() {
		var emp AudienceEmployee
		if err = rows.Scan(&emp.ID, &emp.Name); err != nil {
			return nil, err
		}
		employees = append(employees, emp)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	// 不在占用事务连接时向池中申请第二个连接。
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	scope := parseScope(scopeText)
	for i := range employees {
		access, err := s.UserAccess(ctx, employees[i].ID)
		if err != nil {
			return nil, err
		}
		employees[i].Allowed = scope.AllowsAccess(employees[i].ID, "", access)
	}
	return employees, nil
}

func (s *Store) LastDepartmentVersionStates(ctx context.Context) (map[int64]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT DISTINCT ON (v.asset_id) v.asset_id,v.status FROM asset_versions v JOIN assets a ON a.id=v.asset_id
 WHERE a.owner_department_id IS NOT NULL ORDER BY v.asset_id,v.version DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var status string
		if err = rows.Scan(&id, &status); err != nil {
			return nil, err
		}
		out[id] = status
	}
	return out, rows.Err()
}
