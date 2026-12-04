package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

type ProjectMember struct {
	UserID   int64      `json:"user_id"`
	RoleIDs  []int64    `json:"role_ids"`
	StartsAt *time.Time `json:"starts_at"`
	EndsAt   *time.Time `json:"ends_at"`
}
type OrgProject struct {
	ID         int64           `json:"id"`
	Name       string          `json:"name"`
	Archived   bool            `json:"archived"`
	LeadUserID *int64          `json:"lead_user_id"`
	StartsAt   *time.Time      `json:"starts_at"`
	EndsAt     *time.Time      `json:"ends_at"`
	Members    []ProjectMember `json:"members"`
}
type ReportingLine struct {
	UserID    int64  `json:"user_id"`
	ManagerID int64  `json:"manager_id"`
	Kind      string `json:"kind"`
}
type Delegation struct {
	ID             int64      `json:"id"`
	DepartmentID   int64      `json:"department_id"`
	SourceUserID   int64      `json:"source_user_id"`
	DelegateUserID int64      `json:"delegate_user_id"`
	StartsAt       *time.Time `json:"starts_at"`
	EndsAt         *time.Time `json:"ends_at"`
}
type Collaboration struct {
	Projects          []OrgProject    `json:"projects"`
	ReportingLines    []ReportingLine `json:"reporting_lines"`
	ReviewDelegations []Delegation    `json:"review_delegations"`
}
type ProjectRef struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

// The aggregations use stable ordering and return empty arrays for empty groups.
func readOrgList(ctx context.Context, q queryExecer, statement string, out any, args ...any) error {
	var raw []byte
	if err := q.QueryRowContext(ctx, statement, args...).Scan(&raw); err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

func (s *Store) ActiveProjects(ctx context.Context) (items []ProjectRef, err error) {
	err = readOrgList(ctx, s.db, `SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id),'[]') FROM active_org_projects`, &items)
	return
}

func (s *Store) Collaboration(ctx context.Context) (*Collaboration, error) {
	items := &Collaboration{}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	err = readOrgList(ctx, tx, `SELECT COALESCE(jsonb_agg(to_jsonb(p)||jsonb_build_object('members',(
   SELECT COALESCE(jsonb_agg(to_jsonb(m)||jsonb_build_object('role_ids',ARRAY(
      SELECT role_id FROM org_project_member_roles r WHERE r.project_id=m.project_id AND r.user_id=m.user_id ORDER BY role_id
   )) ORDER BY m.user_id),'[]') FROM org_project_members m WHERE m.project_id=p.id
 )) ORDER BY p.name,p.id),'[]') FROM org_projects p`, &items.Projects)
	if err != nil {
		return nil, err
	}
	if err = readOrgList(ctx, tx, `SELECT COALESCE(jsonb_agg(to_jsonb(l) ORDER BY user_id,kind,manager_id),'[]') FROM org_reporting_lines l`, &items.ReportingLines); err != nil {
		return nil, err
	}
	if err = readOrgList(ctx, tx, `SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY ends_at DESC,id DESC),'[]') FROM org_review_delegations d`, &items.ReviewDelegations); err != nil {
		return nil, err
	}
	return items, tx.Commit()
}

func (s *Store) loadCollaborationAccess(ctx context.Context, userID int64, access *rbac.Access) error {
	var memberships []struct {
		ProjectID   int64    `json:"project_id"`
		RoleIDs     []int64  `json:"role_ids"`
		Permissions []string `json:"permissions"`
	}
	if err := readOrgList(ctx, s.db, `SELECT COALESCE(jsonb_agg(jsonb_build_object(
 'project_id',m.project_id,'role_ids',ARRAY(SELECT role_id FROM org_project_member_roles r WHERE r.project_id=m.project_id AND r.user_id=m.user_id),
 'permissions',ARRAY(SELECT DISTINCT rp.permission_code FROM org_project_member_roles r JOIN role_permissions rp ON rp.role_id=r.role_id
 WHERE r.project_id=m.project_id AND r.user_id=m.user_id))),'[]') FROM active_org_project_members m WHERE m.user_id=$1`, &memberships, userID); err != nil {
		return err
	}
	for _, m := range memberships {
		access.Projects = append(access.Projects, rbac.ProjectMembership{ProjectID: m.ProjectID, RoleIDs: m.RoleIDs, Permissions: m.Permissions})
	}
	return readOrgList(ctx, s.db, `SELECT COALESCE(jsonb_agg(DISTINCT department_id),'[]') FROM active_review_delegations WHERE delegate_user_id=$1`, &access.DelegatedReviewDepartments, userID)
}

func invalidOrg(msg string) error            { return fmt.Errorf("%w：%s", ErrOrganization, msg) }
func validPeriod(start, end *time.Time) bool { return start == nil || end == nil || end.After(*start) }

var ErrProjectSelfGrant = errors.New("当前管理规则要求由另一位管理员扩大你的项目授权")

func checkSelfProject(ctx context.Context, tx *sql.Tx, p *OrgProject, member ProjectMember) error {
	if p.ID == 0 {
		return ErrProjectSelfGrant
	}
	var locked int64
	if err := tx.QueryRowContext(ctx, "SELECT id FROM org_projects WHERE id=$1 FOR UPDATE", p.ID).Scan(&locked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	// An unchanged or narrower membership is permitted. It may not be extended by changing the project itself.
	raw, err := json.Marshal(normalizeIDs(member.RoleIDs))
	if err != nil {
		return err
	}
	var allowed bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM org_projects p JOIN org_project_members m ON m.project_id=p.id
  WHERE p.id=$1 AND m.user_id=$2 AND (NOT p.archived OR $3)
  AND tstzrange($4,$5,'[)') <@ tstzrange(p.starts_at,p.ends_at,'[)')
  AND tstzrange($6,$7,'[)') <@ tstzrange(m.starts_at,m.ends_at,'[)')
  AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text($8::jsonb) t(id)
    WHERE NOT EXISTS(SELECT 1 FROM org_project_member_roles r WHERE r.project_id=p.id AND r.user_id=m.user_id AND r.role_id=t.id::bigint)))`,
		p.ID, member.UserID, p.Archived, p.StartsAt, p.EndsAt, member.StartsAt, member.EndsAt, string(raw)).Scan(&allowed)
	if err == nil && !allowed {
		return ErrProjectSelfGrant
	}
	return err
}

func (s *Store) SaveProject(ctx context.Context, p *OrgProject, protectedUser int64) error {
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" || utf8.RuneCountInString(p.Name) > 128 || !validPeriod(p.StartsAt, p.EndsAt) {
		return invalidOrg("请填写项目名称和有效起止时间")
	}
	if p.LeadUserID != nil && *p.LeadUserID < 1 {
		return invalidOrg("项目负责人无效")
	}
	if p.Members == nil {
		return invalidOrg("请提供成员列表；空列表表示无成员")
	}
	seen := map[int64]bool{}
	for _, m := range p.Members {
		if m.UserID <= 0 || seen[m.UserID] || !validPeriod(m.StartsAt, m.EndsAt) {
			return invalidOrg("项目成员或任期无效，请检查重复成员和日期")
		}
		for _, role := range m.RoleIDs {
			if role <= 0 {
				return invalidOrg("项目角色无效")
			}
		}
		seen[m.UserID] = true
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, m := range p.Members {
		if m.UserID == protectedUser {
			if err := checkSelfProject(ctx, tx, p, m); err != nil {
				return err
			}
		}
	}
	if p.ID == 0 {
		err = tx.QueryRowContext(ctx, `INSERT INTO org_projects(name,lead_user_id,starts_at,ends_at,archived) VALUES($1,$2,$3,$4,$5) RETURNING id`, p.Name, p.LeadUserID, p.StartsAt, p.EndsAt, p.Archived).Scan(&p.ID)
	} else {
		err = tx.QueryRowContext(ctx, `UPDATE org_projects SET name=$1,lead_user_id=$2,starts_at=$3,ends_at=$4,archived=$5 WHERE id=$6 RETURNING id`, p.Name, p.LeadUserID, p.StartsAt, p.EndsAt, p.Archived, p.ID).Scan(&p.ID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if isDuplicate(err) {
		return invalidOrg("项目名称已被使用")
	}
	if err != nil {
		return organizationReferenceError(err)
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM org_project_members WHERE project_id=$1", p.ID); err != nil {
		return err
	}
	for i, m := range p.Members {
		if _, err = tx.ExecContext(ctx, "INSERT INTO org_project_members(project_id,user_id,starts_at,ends_at) VALUES($1,$2,$3,$4)", p.ID, m.UserID, m.StartsAt, m.EndsAt); err != nil {
			return organizationReferenceError(err)
		}
		p.Members[i].RoleIDs = normalizeIDs(m.RoleIDs)
		for _, role := range p.Members[i].RoleIDs {
			res, err := tx.ExecContext(ctx, "INSERT INTO org_project_member_roles(project_id,user_id,role_id) SELECT $1,$2,id FROM roles WHERE id=$3 AND NOT is_super", p.ID, m.UserID, role)
			if err != nil {
				return err
			}
			n, err := res.RowsAffected()
			if err != nil {
				return err
			}
			if n != 1 {
				return invalidOrg("项目角色不可用")
			}
		}
	}
	return tx.Commit()
}

func (s *Store) SetReporting(ctx context.Context, userID int64, managerID *int64, dotted []int64) error {
	seen := map[int64]bool{userID: true}
	if managerID != nil {
		if *managerID <= 0 || seen[*managerID] {
			return invalidOrg("直属主管无效")
		}
		seen[*managerID] = true
	}
	for _, id := range dotted {
		if id <= 0 || seen[id] {
			return invalidOrg("汇报对象不能重复或指向本人")
		}
		seen[id] = true
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Serialize hierarchy edits to prevent concurrent opposite moves creating a cycle.
	if _, err = tx.ExecContext(ctx, "LOCK TABLE org_reporting_lines IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return err
	}
	var exists bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)", userID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM org_reporting_lines WHERE user_id=$1", userID); err != nil {
		return err
	}
	if managerID != nil {
		var cycle bool
		err = tx.QueryRowContext(ctx, `WITH RECURSIVE chain(id) AS (SELECT $1::bigint UNION SELECT r.manager_id FROM org_reporting_lines r JOIN chain c ON r.user_id=c.id WHERE r.kind='direct') SELECT EXISTS(SELECT 1 FROM chain WHERE id=$2)`, *managerID, userID).Scan(&cycle)
		if err != nil {
			return err
		}
		if cycle {
			return invalidOrg("直属汇报链不能成环")
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO org_reporting_lines(user_id,manager_id,kind) VALUES($1,$2,'direct')", userID, *managerID); err != nil {
			return organizationReferenceError(err)
		}
	}
	for _, id := range dotted {
		if _, err = tx.ExecContext(ctx, "INSERT INTO org_reporting_lines(user_id,manager_id,kind) VALUES($1,$2,'dotted')", userID, id); err != nil {
			return organizationReferenceError(err)
		}
	}
	return tx.Commit()
}

func (s *Store) CreateReviewDelegation(ctx context.Context, d *Delegation) error {
	if d.StartsAt == nil {
		t := now()
		d.StartsAt = &t
	}
	if d.EndsAt == nil || !d.EndsAt.After(now()) || !validPeriod(d.StartsAt, d.EndsAt) || d.SourceUserID == d.DelegateUserID {
		return invalidOrg("选择不同的授权人和代理人，并指定有效结束时间")
	}
	err := s.db.QueryRowContext(ctx, `INSERT INTO org_review_delegations(department_id,source_user_id,delegate_user_id,starts_at,ends_at)
 SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM active_department_appointments WHERE department_id=$1 AND user_id=$2 AND can_review)
 AND EXISTS(SELECT 1 FROM active_department_appointments WHERE department_id=$1 AND user_id=$3)
 RETURNING id`, d.DepartmentID, d.SourceUserID, d.DelegateUserID, d.StartsAt, d.EndsAt).Scan(&d.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return invalidOrg("授权人须在本部门有直接审核权，代理人须在同一部门任职")
	}
	return err
}

func (s *Store) RevokeReviewDelegation(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, "DELETE FROM org_review_delegations WHERE id=$1", id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n == 0 {
		return ErrNotFound
	}
	return err
}
