package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

type DepartmentMember struct {
	ID           int64            `json:"id"`
	Username     string           `json:"username"`
	DisplayName  string           `json:"display_name"`
	Disabled     bool             `json:"disabled,omitempty"`
	Appointments []MemberPosition `json:"appointments"`
}

type MemberPosition struct {
	DepartmentID int64      `json:"department_id"`
	Title        string     `json:"title"`
	IsPrimary    bool       `json:"is_primary"`
	IsLead       bool       `json:"is_lead"`
	CanReview    bool       `json:"can_review"`
	Active       bool       `json:"active"`
	StartsAt     *time.Time `json:"starts_at,omitempty"`
	EndsAt       *time.Time `json:"ends_at,omitempty"`
	RoleNames    []string   `json:"role_names"`
}

type DepartmentApp struct {
	ID           int64  `json:"id"`
	DepartmentID int64  `json:"department_id"`
	Title        string `json:"title"`
	Slug         string `json:"slug"`
}

type DepartmentOverview struct {
	Department     Department         `json:"department"`
	Members        []DepartmentMember `json:"members"`
	Apps           []DepartmentApp    `json:"apps"`
	PrimaryCount   int                `json:"primary_count"`
	SecondaryCount int                `json:"secondary_count"`
	InactiveCount  int                `json:"inactive_count"`
}

func (s *Store) DepartmentOverview(ctx context.Context, id int64, descendants bool) (*DepartmentOverview, error) {
	return s.DepartmentOverviewOptions(ctx, id, descendants, false)
}

func (s *Store) DepartmentOverviewOptions(ctx context.Context, id int64, descendants, includeInactive bool) (*DepartmentOverview, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	result := &DepartmentOverview{Members: []DepartmentMember{}, Apps: []DepartmentApp{}}
	d := &result.Department
	if err := tx.QueryRowContext(ctx, "SELECT id,parent_id,name FROM departments WHERE id=$1 AND archived_at IS NULL", id).Scan(&d.ID, &d.ParentID, &d.Name); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	const tree = `WITH RECURSIVE tree(id) AS (SELECT id FROM departments WHERE id=$1
		UNION ALL SELECT d.id FROM departments d JOIN tree t ON d.parent_id=t.id WHERE $2 AND d.archived_at IS NULL)`
	if err := tx.QueryRowContext(ctx, tree+` SELECT count(DISTINCT a.user_id)
		FROM tree t JOIN department_appointments a ON a.department_id=t.id JOIN users u ON u.id=a.user_id
		WHERE a.directory_active AND (u.disabled OR (a.starts_at IS NOT NULL AND a.starts_at > statement_timestamp()) OR (a.ends_at IS NOT NULL AND a.ends_at <= statement_timestamp()))`, id, descendants).Scan(&result.InactiveCount); err != nil {
		return nil, err
	}
	sourceTable := "active_department_appointments"
	extraWhere := ""
	if includeInactive {
		sourceTable = "department_appointments"
		extraWhere = " WHERE a.directory_active"
	}
	rows, err := tx.QueryContext(ctx, tree+` SELECT u.id,u.username,u.display_name,u.disabled,a.department_id,a.title,a.is_primary,a.is_lead,a.can_review,
		(NOT u.disabled AND (a.starts_at IS NULL OR a.starts_at <= statement_timestamp()) AND (a.ends_at IS NULL OR a.ends_at > statement_timestamp())),
		a.starts_at,a.ends_at,
		ARRAY_TO_JSON(ARRAY(SELECT r.name FROM department_appointment_roles ar JOIN roles r ON r.id=ar.role_id
			WHERE ar.department_id=a.department_id AND ar.user_id=a.user_id ORDER BY r.name,r.id))
		FROM tree t JOIN `+sourceTable+` a ON a.department_id=t.id JOIN users u ON u.id=a.user_id`+extraWhere+`
		ORDER BY u.id,a.is_primary DESC,a.department_id`, id, descendants)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var member DepartmentMember
		var position MemberPosition
		var roles []byte
		if err := rows.Scan(&member.ID, &member.Username, &member.DisplayName, &member.Disabled, &position.DepartmentID, &position.Title, &position.IsPrimary, &position.IsLead, &position.CanReview, &position.Active, &position.StartsAt, &position.EndsAt, &roles); err != nil {
			rows.Close()
			return nil, err
		}
		if err := json.Unmarshal(roles, &position.RoleNames); err != nil {
			rows.Close()
			return nil, err
		}
		if len(result.Members) == 0 || result.Members[len(result.Members)-1].ID != member.ID {
			result.Members = append(result.Members, member)
		}
		last := &result.Members[len(result.Members)-1]
		last.Appointments = append(last.Appointments, position)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, m := range result.Members {
		// Count active primary/secondary headcount even when include_inactive is toggled on.
		hasPrimary, hasSecondary := false, false
		for _, pos := range m.Appointments {
			if !pos.Active {
				continue
			}
			if pos.IsPrimary {
				hasPrimary = true
			} else {
				hasSecondary = true
			}
		}
		if hasPrimary {
			result.PrimaryCount++
		}
		if hasSecondary {
			result.SecondaryCount++
		}
	}
	rows, err = tx.QueryContext(ctx, tree+` SELECT a.id,t.id,a.title,a.slug FROM tree t JOIN assets a ON a.owner_department_id=t.id
		WHERE a.kind='app' ORDER BY a.title,a.id`, id, descendants)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var app DepartmentApp
		if err := rows.Scan(&app.ID, &app.DepartmentID, &app.Title, &app.Slug); err != nil {
			return nil, err
		}
		result.Apps = append(result.Apps, app)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, tx.Commit()
}
