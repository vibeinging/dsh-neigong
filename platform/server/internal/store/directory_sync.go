package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

type DirectoryUnit struct {
	ExternalID string `json:"external_id"`
	ParentID   string `json:"parent_external_id"`
	Name       string `json:"name"`
}

type DirectoryPerson struct {
	ExternalID string
	UserID     int64
	// Primary first; when the provider has no primary flag the adapter uses a stable ordering.
	Departments []string
}

type DirectorySnapshot struct {
	Source  string
	Started time.Time
	Units   []DirectoryUnit
	People  []DirectoryPerson
}

type DirectoryMatch struct {
	DirectoryUnit
	Source   string `json:"source"`
	Problem  string `json:"problem"`
	CanMatch bool   `json:"can_match"`
}

const directoryMovePending = "请先在部门管理预览并移动现有部门，再同步目录"

// Replace this directory's grants only. Manually granted roles take precedence,
// including a manual grant of the same role as a directory mapping.
func (s *Store) SetDirectoryRoles(ctx context.Context, user int64, source string, ids []int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := lockSuperUserChanges(ctx, tx); err != nil {
		return err
	}
	ids = normalizeIDs(ids)
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		raw = []byte("[]")
	}
	var removeSuper bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=$1 AND ur.directory_source=$2 AND r.is_super
  AND ur.role_id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text($3::jsonb)))`, user, source, string(raw)).Scan(&removeSuper); err != nil {
		return err
	}
	if removeSuper {
		if err := s.guardSuperUserRemoval(ctx, tx, user); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM user_roles WHERE user_id=$1 AND directory_source=$2
 AND role_id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text($3::jsonb))`, user, source, string(raw)); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO user_roles(user_id,role_id,directory_source) SELECT $1,id,$2 FROM roles WHERE id IN
 (SELECT value::bigint FROM jsonb_array_elements_text($3::jsonb)) ON CONFLICT DO NOTHING`, user, source, string(raw)); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) BindDirectoryIdentity(ctx context.Context, source, externalID string, userID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "INSERT INTO directory_sources(source,started_at) VALUES($1,'epoch') ON CONFLICT DO NOTHING", source); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO directory_people(source,external_id,user_id,positions,present) VALUES($1,$2,$3,'[]',FALSE)
 ON CONFLICT(source,external_id) DO UPDATE SET external_id=excluded.external_id WHERE directory_people.user_id=excluded.user_id`, source, externalID, userID)
	if isDuplicate(err) {
		return ErrOrganization
	}
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrOrganization
	}
	return tx.Commit()
}

func (s *Store) BoundDirectoryUsers(ctx context.Context, source string) (map[int64]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT user_id,external_id FROM directory_people WHERE source=$1", source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var external string
		if err := rows.Scan(&id, &external); err != nil {
			return nil, err
		}
		out[id] = external
	}
	return out, rows.Err()
}

func (s *Store) DirectoryIdentity(ctx context.Context, source, externalID string, userID int64) (int64, error) {
	var known int64
	var storedSource, storedID string
	err := s.db.QueryRowContext(ctx, `SELECT user_id,source,external_id FROM directory_people
  WHERE (source=$1 AND external_id=$2) OR user_id=$3 ORDER BY user_id=$3 DESC LIMIT 1`, source, externalID, userID).Scan(&known, &storedSource, &storedID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if storedSource != source || storedID != externalID || (userID != 0 && known != userID) {
		return 0, fmt.Errorf("%w：账号已绑定到其他目录身份", ErrOrganization)
	}
	return known, nil
}

func (s *Store) ApplyDirectorySnapshot(ctx context.Context, v DirectorySnapshot) error {
	if v.Source == "" || v.Started.IsZero() {
		return ErrOrganization
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = lockDepartmentTree(ctx, tx); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO directory_sources(source,started_at) VALUES($1,$2) ON CONFLICT(source)
 DO UPDATE SET started_at=excluded.started_at WHERE directory_sources.started_at<=excluded.started_at`, v.Source, v.Started)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil || n == 0 {
		return err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE directory_units SET present=FALSE WHERE source=$1", v.Source); err != nil {
		return err
	}
	for _, u := range v.Units {
		if u.ExternalID == "" || strings.TrimSpace(u.Name) == "" {
			return fmt.Errorf("%w：部门缺少外部 ID 或名称", ErrOrganization)
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO directory_units(source,external_id,parent_external_id,name) VALUES($1,$2,$3,$4)
  ON CONFLICT(source,external_id) DO UPDATE SET parent_external_id=excluded.parent_external_id,name=excluded.name,present=TRUE`, v.Source, u.ExternalID, u.ParentID, strings.TrimSpace(u.Name))
		if err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, "UPDATE directory_people SET present=FALSE WHERE source=$1", v.Source); err != nil {
		return err
	}
	for _, p := range v.People {
		if p.ExternalID == "" || p.UserID <= 0 {
			return ErrOrganization
		}
		raw, err := json.Marshal(p.Departments)
		if err != nil {
			return err
		}
		res, err = tx.ExecContext(ctx, `INSERT INTO directory_people(source,external_id,user_id,positions) VALUES($1,$2,$3,$4)
  ON CONFLICT(source,external_id) DO UPDATE SET positions=excluded.positions,present=TRUE WHERE directory_people.user_id=excluded.user_id`, v.Source, p.ExternalID, p.UserID, string(raw))
		if isDuplicate(err) {
			return fmt.Errorf("%w：账号已绑定其他目录身份", ErrOrganization)
		}
		if err != nil {
			return err
		}
		n, err = res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("%w：外部身份已绑定其他账号", ErrOrganization)
		}
	}
	if err = reconcileDirectory(ctx, tx, v.Source); err != nil {
		return err
	}
	return tx.Commit()
}

type savedUnit struct {
	DirectoryUnit
	id             sql.NullInt64
	managed        bool
	visiting, done bool
	ready          int64
}

func reconcileDirectory(ctx context.Context, tx *sql.Tx, source string) error {
	rows, err := tx.QueryContext(ctx, "SELECT external_id,parent_external_id,name,department_id,managed FROM directory_units WHERE source=$1 AND present ORDER BY external_id", source)
	if err != nil {
		return err
	}
	units := map[string]*savedUnit{}
	var ids []string
	for rows.Next() {
		u := new(savedUnit)
		if err = rows.Scan(&u.ExternalID, &u.ParentID, &u.Name, &u.id, &u.managed); err != nil {
			rows.Close()
			return err
		}
		units[u.ExternalID] = u
		ids = append(ids, u.ExternalID)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	var resolve func(*savedUnit) error
	resolve = func(u *savedUnit) error {
		if u.done {
			return nil
		}
		if u.visiting {
			return fmt.Errorf("%w：外部部门出现循环层级", ErrOrganization)
		}
		u.visiting = true
		var parentID int64
		var problem string
		if u.ParentID != "" {
			if p := units[u.ParentID]; p != nil {
				if err := resolve(p); err != nil {
					return err
				}
				parentID = p.ready
			}
			if parentID == 0 {
				problem = "上级部门尚未匹配"
			}
		}
		if problem == "" {
			var err error
			u.ready, problem, err = resolveDirectoryUnit(ctx, tx, u, parentID)
			if err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, "UPDATE directory_units SET problem=$3,department_id=$4,managed=$5 WHERE source=$1 AND external_id=$2", source, u.ExternalID, problem, u.id, u.managed)
		u.done = true
		return err
	}
	for _, id := range ids {
		if err = resolve(units[id]); err != nil {
			return err
		}
	}
	rows, err = tx.QueryContext(ctx, "SELECT user_id,positions FROM directory_people WHERE source=$1 AND present ORDER BY user_id", source)
	if err != nil {
		return err
	}
	var people []DirectoryPerson
	for rows.Next() {
		var person DirectoryPerson
		var raw []byte
		if err := rows.Scan(&person.UserID, &raw); err != nil {
			rows.Close()
			return err
		}
		if err := json.Unmarshal(raw, &person.Departments); err != nil {
			rows.Close()
			return err
		}
		people = append(people, person)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, p := range people {
		var positions []int64
		for _, key := range p.Departments {
			if u := units[key]; u != nil && u.ready != 0 {
				positions = append(positions, u.ready)
			}
		}
		if err := syncDirectoryPositions(ctx, tx, source, p.UserID, positions); err != nil {
			return err
		}
	}
	return nil
}

func resolveDirectoryUnit(ctx context.Context, tx *sql.Tx, u *savedUnit, parent int64) (int64, string, error) {
	id := u.id.Int64
	if !u.id.Valid && strings.HasPrefix(u.ExternalID, "unresolved-ldap:") {
		return 0, "目录只给出了部门标签或无法识别的引用，请核对该员工的任职", nil
	}
	if u.id.Valid {
		var active bool
		var currentParent int64
		err := tx.QueryRowContext(ctx, "SELECT archived_at IS NULL,COALESCE(parent_id,0) FROM departments WHERE id=$1", id).Scan(&active, &currentParent)
		if err != nil {
			return 0, "", err
		}
		if !active {
			return 0, "已绑定的部门已归档", nil
		}
		if !u.managed {
			return id, "", nil
		}
		if currentParent != parent {
			return id, directoryMovePending, nil
		}
	}
	var conflict, archived bool
	err := tx.QueryRowContext(ctx, `SELECT count(*) FILTER(WHERE archived_at IS NULL)>0,count(*) FILTER(WHERE archived_at IS NOT NULL)>0 FROM departments
        WHERE id<>$1 AND parent_id IS NOT DISTINCT FROM NULLIF($2::bigint,0) AND name=$3`, id, parent, u.Name).Scan(&conflict, &archived)
	if err != nil {
		return 0, "", err
	}
	if conflict {
		return 0, "同一上级已有同名部门，请确认归属", nil
	}
	if !u.id.Valid {
		if archived {
			return 0, "同名部门已归档，请确认承接部门", nil
		}
		err = tx.QueryRowContext(ctx, "INSERT INTO departments(parent_id,name) VALUES(NULLIF($1::bigint,0),$2) RETURNING id", parent, u.Name).Scan(&id)
		if err != nil {
			return 0, "", err
		}
		u.id = sql.NullInt64{Int64: id, Valid: true}
		u.managed = true
		return id, "", nil
	}
	_, err = tx.ExecContext(ctx, "UPDATE departments SET name=$1 WHERE id=$2 AND name<>$1", u.Name, id)
	return id, "", err
}

func syncDirectoryPositions(ctx context.Context, tx *sql.Tx, source string, userID int64, positions []int64) error {
	var managed bool
	if err := tx.QueryRowContext(ctx, "SELECT appointments_managed FROM users WHERE id=$1 FOR UPDATE", userID).Scan(&managed); err != nil {
		return err
	}
	if !managed {
		// Pre-organization accounts may have one unverified, name-derived assignment.
		if _, err := tx.ExecContext(ctx, `DELETE FROM department_appointments WHERE user_id=$1 AND directory_source='' AND NOT can_review AND NOT is_lead
   AND NOT EXISTS(SELECT 1 FROM department_appointment_roles WHERE user_id=$1)`, userID); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "UPDATE department_appointments SET directory_active=FALSE,is_primary=FALSE WHERE user_id=$1 AND directory_source=$2", userID, source); err != nil {
		return err
	}
	var primary bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM department_appointments WHERE user_id=$1 AND is_primary)", userID).Scan(&primary); err != nil {
		return err
	}
	seen := map[int64]bool{}
	for _, id := range positions {
		if seen[id] {
			continue
		}
		seen[id] = true
		_, err := tx.ExecContext(ctx, `INSERT INTO department_appointments(user_id,department_id,is_primary,directory_source) VALUES($1,$2,$3,$4)
   ON CONFLICT(user_id,department_id) DO UPDATE SET directory_active=TRUE,is_primary=(department_appointments.is_primary OR excluded.is_primary)`, userID, id, !primary, source)
		if err != nil {
			return err
		}
		primary = true
	}
	_, err := tx.ExecContext(ctx, `UPDATE users SET appointments_managed=TRUE,department=COALESCE((SELECT d.name FROM department_appointments a JOIN departments d ON d.id=a.department_id WHERE a.user_id=$1 AND a.is_primary),'') WHERE id=$1`, userID)
	return err
}

func (s *Store) DirectoryMatches(ctx context.Context) ([]DirectoryMatch, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT source,external_id,parent_external_id,name,problem FROM directory_units WHERE present AND problem<>'' ORDER BY source,name,external_id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DirectoryMatch{}
	for rows.Next() {
		var v DirectoryMatch
		if err := rows.Scan(&v.Source, &v.ExternalID, &v.ParentID, &v.Name, &v.Problem); err != nil {
			return nil, err
		}
		v.CanMatch = v.Problem != directoryMovePending && v.Problem != "上级部门尚未匹配"
		out = append(out, v)
	}
	return out, rows.Err()
}
func (s *Store) MatchDirectoryUnit(ctx context.Context, source, externalID string, id int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = lockDepartmentTree(ctx, tx); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `UPDATE directory_units SET department_id=$3,managed=FALSE WHERE source=$1 AND external_id=$2 AND present AND problem NOT IN ('','上级部门尚未匹配',$4)
  AND EXISTS(SELECT 1 FROM departments WHERE id=$3 AND archived_at IS NULL)`, source, externalID, id, directoryMovePending)
	if isDuplicate(err) {
		return fmt.Errorf("%w：目标部门已绑定该来源的其他单位", ErrOrganization)
	}
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	if err = reconcileDirectory(ctx, tx, source); err != nil {
		return err
	}
	return tx.Commit()
}
