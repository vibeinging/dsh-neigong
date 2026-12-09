package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/jackc/pgx/v5/pgconn"
)

var ErrStaleDepartmentChange = errors.New("预览已过期或组织数据已改变，请重新预览")
var ErrDepartmentChangeForbidden = errors.New("没有权限交接这些任职或指定此审核人")

type DepartmentChangeRequest struct {
	Action         string   `json:"action"`    // move, merge or archive
	TargetID       int64    `json:"target_id"` // zero denotes company root for a move
	ReviewerID     int64    `json:"reviewer_id"`
	TransferShares []string `json:"transfer_shares"` // app:ID or plugin:name, explicit per resource
}
type ChangeDepartmentRef struct {
	ID   int64  `json:"id"`
	Path string `json:"path"`
}
type ChangeMember struct {
	UserID  int64           `json:"user_id"`
	Name    string          `json:"name"`
	Primary bool            `json:"primary"`
	Title   string          `json:"title"`
	Active  bool            `json:"active"`
	Old     json.RawMessage `json:"old"`
	Target  json.RawMessage `json:"target"`
}
type ChangeApp struct {
	Key     string                `json:"key"`
	Title   string                `json:"title"`
	Owned   bool                  `json:"owned"`
	Direct  bool                  `json:"direct"`
	Pending []int                 `json:"pending"`
	Added   []ChangeDepartmentRef `json:"added"`
	Removed []ChangeDepartmentRef `json:"removed"`
	Changed []ChangeDepartmentRef `json:"changed"`
	State   json.RawMessage       `json:"state"`
}
type ChangePreview struct {
	Action          string                `json:"action"`
	Source          ChangeDepartmentRef   `json:"source"`
	Target          ChangeDepartmentRef   `json:"target"`
	ReviewerName    string                `json:"reviewer_name"`
	TransferShares  []string              `json:"transfer_shares"`
	Children        []ChangeDepartmentRef `json:"children"`
	Members         []ChangeMember        `json:"members"`
	Apps            []ChangeApp           `json:"apps"`
	InviteIDs       []int64               `json:"invite_ids"`
	DelegationCount   int                   `json:"delegation_count,omitempty"`
	FeatureGrantCount int                   `json:"feature_grant_count,omitempty"`
	ScopedAdminCount  int                   `json:"scoped_admin_count,omitempty"`
	Token             string                `json:"token,omitempty"`
	ExpiresAt       *time.Time            `json:"expires_at,omitempty"`
}
type changeTree map[int64]Department

func (t changeTree) path(id int64) ChangeDepartmentRef {
	names := []string{}
	for d := t[id]; d.ID != 0; {
		names = append(names, d.Name)
		if d.ParentID == nil {
			break
		}
		d = t[*d.ParentID]
	}
	slices.Reverse(names)
	return ChangeDepartmentRef{id, strings.Join(names, " / ")}
}
func (t changeTree) contains(ancestor, id int64) bool {
	for d := t[id]; d.ID != 0; {
		if d.ID == ancestor {
			return true
		}
		if d.ParentID == nil {
			break
		}
		d = t[*d.ParentID]
	}
	return false
}
func loadChangeTree(ctx context.Context, tx *sql.Tx) (changeTree, error) {
	rows, err := tx.QueryContext(ctx, "SELECT id,parent_id,name FROM departments WHERE archived_at IS NULL ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tree := changeTree{}
	for rows.Next() {
		var d Department
		if err = rows.Scan(&d.ID, &d.ParentID, &d.Name); err != nil {
			return nil, err
		}
		tree[d.ID] = d
	}
	return tree, rows.Err()
}
func changeScope(sc Scope, tree changeTree, id, source, target int64, transfer bool) []string {
	if tree[id].ID == 0 {
		return nil
	}
	filters := []string{}
	for _, r := range sc.DepartmentRules {
		basis := r.DepartmentID
		if basis == source && source != 0 {
			if !transfer {
				continue
			}
			basis = target
		}
		if basis <= 0 || !(basis == id || r.IncludeDescendants && tree.contains(basis, id)) {
			continue
		}
		if len(r.RoleIDs) == 0 && len(r.Permissions) == 0 {
			return []string{"*"}
		}
		for _, v := range r.RoleIDs {
			filters = append(filters, fmt.Sprintf("role:%d", v))
		}
		for _, v := range r.Permissions {
			filters = append(filters, "permission:"+v)
		}
	}
	if slices.Contains(sc.Departments, tree[id].Name) {
		return []string{"*"}
	}
	slices.Sort(filters)
	return slices.Compact(filters)
}
func changeMembers(ctx context.Context, tx *sql.Tx, source, target int64) ([]ChangeMember, error) {
	rows, err := tx.QueryContext(ctx, `SELECT s.user_id,COALESCE(NULLIF(u.display_name,''),u.username),s.is_primary,s.title,
 EXISTS(SELECT 1 FROM active_department_appointments x WHERE x.user_id=s.user_id AND x.department_id=s.department_id),
 to_jsonb(s)||jsonb_build_object('role_ids',(SELECT jsonb_agg(role_id ORDER BY role_id) FROM department_appointment_roles WHERE user_id=s.user_id AND department_id=s.department_id)),
 COALESCE(to_jsonb(d)||jsonb_build_object('role_ids',(SELECT jsonb_agg(role_id ORDER BY role_id) FROM department_appointment_roles WHERE user_id=s.user_id AND department_id=d.department_id)),'null'::jsonb)
 FROM department_appointments s JOIN users u ON u.id=s.user_id LEFT JOIN department_appointments d ON d.user_id=s.user_id AND d.department_id=$2
 WHERE s.department_id=$1 ORDER BY s.user_id`, source, target)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ChangeMember{}
	for rows.Next() {
		var m ChangeMember
		if err = rows.Scan(&m.UserID, &m.Name, &m.Primary, &m.Title, &m.Active, &m.Old, &m.Target); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
func buildChange(ctx context.Context, tx *sql.Tx, source int64, req DepartmentChangeRequest) (*ChangePreview, error) {
	tree, err := loadChangeTree(ctx, tx)
	if err != nil {
		return nil, err
	}
	d, ok := tree[source]
	if !ok {
		return nil, ErrNotFound
	}
	move := req.Action == "move"
	archive := req.Action == "archive"
	if !move && req.Action != "merge" && !archive {
		return nil, ErrOrganization
	}
	target := req.TargetID
	// 撤销空部门允许不选承接部门（target == 0）；移动部门 target == 0 表示企业直属；合并必须指定承接部门。
	if target < 0 || (req.Action == "merge" && target == 0) || (target != 0 && tree[target].ID == 0) || tree.contains(source, target) {
		return nil, fmt.Errorf("%w：请选择有效的承接部门或上级，不能选择自己和下级", ErrOrganization)
	}
	oldParent := int64(0)
	if d.ParentID != nil {
		oldParent = *d.ParentID
	}
	if move && (target == oldParent || req.ReviewerID != 0 || len(req.TransferShares) != 0) {
		return nil, fmt.Errorf("%w：移动部门须选择新的上级", ErrOrganization)
	}
	preview := &ChangePreview{Action: req.Action, Source: tree.path(source), Target: tree.path(target), Children: []ChangeDepartmentRef{}, Members: []ChangeMember{}, Apps: []ChangeApp{}, InviteIDs: []int64{}}
	if !move {
		preview.TransferShares = req.TransferShares
		if req.ReviewerID > 0 {
			if target == 0 {
				return nil, fmt.Errorf("%w：无承接部门时不能指定承接审核人", ErrOrganization)
			}
			err = tx.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(u.display_name,''),u.username) FROM active_department_appointments m JOIN users u ON u.id=m.user_id WHERE m.department_id=$1 AND m.user_id=$2 AND m.can_review`, target, req.ReviewerID).Scan(&preview.ReviewerName)
			if errors.Is(err, sql.ErrNoRows) {
				return nil, fmt.Errorf("%w：请选择承接部门内有审核权的在职员工", ErrOrganization)
			}
			if err != nil {
				return nil, err
			}
		}
		preview.Members, err = changeMembers(ctx, tx, source, target)
		if err != nil {
			return nil, err
		}
		if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM org_review_delegations WHERE department_id=$1", source).Scan(&preview.DelegationCount); err != nil {
			return nil, err
		}
		if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM active_feature_grants WHERE (target_type='department' AND target_id=$1) OR (bound_scope_type='department' AND bound_scope_id=$1)", source).Scan(&preview.FeatureGrantCount); err != nil {
			return nil, err
		}
		if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM active_scoped_admin_grants WHERE scope_type='department' AND scope_id=$1", source).Scan(&preview.ScopedAdminCount); err != nil {
			return nil, err
		}
		inviteRows, err := tx.QueryContext(ctx, "SELECT id FROM invites WHERE preset_department_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AND (max_uses<=0 OR used_count<max_uses) ORDER BY id", source)
		if err != nil {
			return nil, err
		}
		for inviteRows.Next() {
			var id int64
			if err = inviteRows.Scan(&id); err != nil {
				inviteRows.Close()
				return nil, err
			}
			preview.InviteIDs = append(preview.InviteIDs, id)
		}
		if err = inviteRows.Err(); err != nil {
			inviteRows.Close()
			return nil, err
		}
		inviteRows.Close()
	}
	after := changeTree{}
	ids := make([]int64, 0, len(tree))
	for id, unit := range tree {
		after[id] = unit
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		unit := tree[id]
		parent := int64(0)
		if unit.ParentID != nil {
			parent = *unit.ParentID
		}
		if parent == source {
			preview.Children = append(preview.Children, tree.path(id))
		}
		if move && id == source || !move && parent == source {
			unit.ParentID = nil
			if target != 0 {
				unit.ParentID = &target
			}
			after[id] = unit
		}
	}
	if !move {
		delete(after, source)
	}
	// Only the moved subtree changes ancestry. A forwarded rule can also newly
	// cover appointments in the receiving department or its descendants.
	var moved, receiving []int64
	for _, id := range ids {
		if tree.contains(source, id) {
			moved = append(moved, id)
		} else if !move && tree.contains(target, id) {
			receiving = append(receiving, id)
		}
	}
	type sibling struct {
		parent int64
		name   string
	}
	seen := map[sibling]bool{}
	for _, unit := range after {
		parent := int64(0)
		if unit.ParentID != nil {
			parent = *unit.ParentID
		}
		s := sibling{parent, unit.Name}
		if seen[s] {
			return nil, fmt.Errorf("%w：目标位置已有同名下级 %s，请先调整名称", ErrOrganization, s.name)
		}
		seen[s] = true
	}
	// Version numbers and statuses are part of the snapshot so a submission or approval invalidates an obsolete handover.
	rows, err := tx.QueryContext(ctx, `SELECT 'app:'||a.id,a.title,COALESCE(a.owner_department_id=$1,false),a.scope,
 jsonb_build_object('owner_id',a.owner_department_id,'maintainers',a.maintainers,'status',a.status,'scope',a.scope::jsonb,'versions',
 (SELECT jsonb_agg(jsonb_build_array(version,status) ORDER BY version) FROM asset_versions WHERE asset_id=a.id)),
 COALESCE((SELECT jsonb_agg(version ORDER BY version) FROM asset_versions WHERE asset_id=a.id AND status='pending'),'[]'::jsonb)
 FROM assets a WHERE a.kind='app'
 UNION ALL SELECT 'plugin:'||p.name,p.name,false,p.scope,jsonb_build_object('scope',p.scope::jsonb),'[]'::jsonb FROM plugin_policies p ORDER BY 1`, source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	validChoices := map[string]bool{}
	for rows.Next() {
		var app ChangeApp
		var raw string
		var pending []byte
		if err = rows.Scan(&app.Key, &app.Title, &app.Owned, &raw, &app.State, &pending); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(pending, &app.Pending); err != nil {
			return nil, err
		}
		sc := parseScope(raw)
		for _, r := range sc.DepartmentRules {
			if r.DepartmentID == source {
				app.Direct = true
				validChoices[app.Key] = true
			}
		}
		affected := moved
		forward := slices.Contains(req.TransferShares, app.Key)
		if forward {
			affected = slices.Concat(moved, receiving)
		}
		if len(sc.DepartmentRules) == 0 && len(sc.Departments) == 0 {
			affected = nil
		}
		for _, id := range affected {
			prior := changeScope(sc, tree, id, 0, 0, false)
			remapped := int64(0)
			if !move {
				remapped = source
			}
			next := changeScope(sc, after, id, remapped, target, forward)
			switch {
			case len(prior) == 0 && len(next) > 0:
				app.Added = append(app.Added, after.path(id))
			case len(prior) > 0 && len(next) == 0:
				app.Removed = append(app.Removed, tree.path(id))
			case !slices.Equal(prior, next):
				app.Changed = append(app.Changed, after.path(id))
			}
		}
		if app.Owned || app.Direct || len(app.Added)+len(app.Removed)+len(app.Changed) > 0 {
			preview.Apps = append(preview.Apps, app)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, key := range req.TransferShares {
		if !validChoices[key] {
			return nil, fmt.Errorf("%w：所选应用没有共享给原部门", ErrOrganization)
		}
	}
	if !move {
		hasOwnedApps := slices.ContainsFunc(preview.Apps, func(a ChangeApp) bool { return a.Owned })
		if archive && target == 0 {
			if len(preview.Children) > 0 || len(preview.Members) > 0 || hasOwnedApps || len(req.TransferShares) > 0 {
				return nil, fmt.Errorf("%w：该部门仍有下级、成员或归属应用，撤销归档时请选择承接部门", ErrOrganization)
			}
		} else if hasOwnedApps && req.ReviewerID == 0 {
			return nil, fmt.Errorf("%w：原部门名下有归属应用，请选择承接部门内有审核权的在职员工", ErrOrganization)
		}
	}
	return preview, nil
}
func previewHash(p *ChangePreview) (string, []byte, error) {
	body, err := json.Marshal(p)
	if err != nil {
		return "", nil, err
	}
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:]), body, nil
}
func (s *Store) PreviewDepartmentChange(ctx context.Context, source, actor int64, req DepartmentChangeRequest) (*ChangePreview, error) {
	// Expired tokens cannot be applied. Prune a bounded batch outside the
	// repeatable-read snapshot to allow simultaneous previews.
	if _, err := s.db.ExecContext(ctx, `DELETE FROM department_change_previews WHERE token IN (
		SELECT token FROM department_change_previews WHERE expires_at<=now() ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`); err != nil {
		return nil, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	pre, err := buildChange(ctx, tx, source, req)
	if err != nil {
		return nil, err
	}
	digest, _, err := previewHash(pre)
	if err != nil {
		return nil, err
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	var opaque [24]byte
	if _, err = rand.Read(opaque[:]); err != nil {
		return nil, err
	}
	pre.Token = hex.EncodeToString(opaque[:])
	var until time.Time
	err = tx.QueryRowContext(ctx, "INSERT INTO department_change_previews(token,actor_id,source_id,request,fingerprint,expires_at) VALUES ($1,$2,$3,$4,$5,now()+interval '15 minutes') RETURNING expires_at", pre.Token, actor, source, payload, digest).Scan(&until)
	if err != nil {
		return nil, err
	}
	pre.ExpiresAt = &until
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.invalidateFeatureCache()
	return pre, nil
}

func changeLockError(err error) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && (pg.Code == "55P03" || pg.Code == "40P01" || pg.Code == "40001") {
		return ErrStaleDepartmentChange
	}
	return err
}

// All rewrites keep other rules verbatim, including rules for temporary projects.
func handoverScope(ctx context.Context, tx *sql.Tx, key string, source, target int64, transfer bool) error {
	kind, id, ok := strings.Cut(key, ":")
	if !ok {
		return ErrDepartmentRule
	}
	var table, where string
	switch kind {
	case "app":
		table = "assets"
		where = "id=$4::bigint"
	case "plugin":
		table = "plugin_policies"
		where = "name=$4"
	default:
		return ErrDepartmentRule
	}
	_, err := tx.ExecContext(ctx, `UPDATE `+table+` SET updated_at=now(),scope=jsonb_set(scope::jsonb,'{department_rules}',
 COALESCE((SELECT jsonb_agg(CASE WHEN (r->>'department_id')::bigint=$1
 THEN jsonb_set(r,'{department_id}',to_jsonb($2::bigint)) ELSE r END ORDER BY pos)
 FROM jsonb_array_elements(scope::jsonb->'department_rules') WITH ORDINALITY rule(r,pos)
 WHERE (r->>'department_id')::bigint IS DISTINCT FROM $1 OR $3), '[]'::jsonb))::text WHERE `+where, source, target, transfer, id)
	return err
}

func handoverDepartment(ctx context.Context, tx *sql.Tx, req DepartmentChangeRequest, pre *ChangePreview, record AuditLog) error {
	source, target := pre.Source.ID, req.TargetID
	if _, err := tx.ExecContext(ctx, "UPDATE departments SET archived_at=now(),successor_id=NULLIF($2::bigint,0) WHERE id=$1", source, target); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE directory_units SET problem='已绑定的部门已归档' WHERE department_id=$1 AND present", source); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM org_review_delegations WHERE department_id=$1", source); err != nil {
		return err
	}
	if target > 0 {
		if _, err := tx.ExecContext(ctx, "UPDATE departments SET parent_id=$2 WHERE parent_id=$1 AND archived_at IS NULL", source, target); err != nil {
			return err
		}
		// Remove source roles with the old appointment. Existing target roles and validity stay bound to their original appointment.
		if _, err := tx.ExecContext(ctx, `WITH old AS (DELETE FROM department_appointments WHERE department_id=$1 RETURNING *)
 INSERT INTO department_appointments AS dst(user_id,department_id,is_primary,title,starts_at,ends_at,directory_source)
 SELECT user_id,$2,is_primary,title,starts_at,ends_at,directory_source FROM old WHERE directory_active
 ON CONFLICT (user_id,department_id) DO UPDATE SET is_primary=dst.is_primary OR excluded.is_primary`, source, target); err != nil {
			return err
		}
		if len(pre.Members) > 0 {
			ids := make([]int64, 0, len(pre.Members))
			for _, m := range pre.Members {
				ids = append(ids, m.UserID)
			}
			if _, err := tx.ExecContext(ctx, `UPDATE users u SET department=COALESCE((SELECT d.name FROM department_appointments m JOIN departments d ON d.id=m.department_id WHERE m.user_id=u.id AND m.is_primary AND m.directory_active),''),appointments_managed=true WHERE u.id=ANY($1::bigint[])`, ids); err != nil {
				return err
			}
		}
		if req.ReviewerID > 0 {
			if _, err := tx.ExecContext(ctx, `UPDATE assets SET owner_department_id=$2,owner_dept=(SELECT name FROM departments WHERE id=$2),updated_at=now(),
 maintainers=CASE WHEN maintainers @> jsonb_build_array($3::bigint) THEN maintainers ELSE maintainers||jsonb_build_array($3::bigint) END WHERE owner_department_id=$1 AND kind='app'`, source, target, req.ReviewerID); err != nil {
				return err
			}
		}
	}
	for _, app := range pre.Apps {
		if app.Direct {
			if err := handoverScope(ctx, tx, app.Key, source, target, target > 0 && slices.Contains(req.TransferShares, app.Key)); err != nil {
				return err
			}
		}
		if app.Owned {
			record.Action = "app.handoff"
			record.Target = app.Key
			record.Detail = map[string]any{"source_department": pre.Source, "target_department": pre.Target, "reviewer_id": req.ReviewerID, "pending": app.Pending}
			if err := insertAuditRecord(ctx, tx, &record); err != nil {
				return err
			}
		}
	}
	_, err := tx.ExecContext(ctx, "UPDATE invites SET revoked_at=now() WHERE preset_department_id=$1 AND revoked_at IS NULL", source)
	return err
}

type ChangeAuthority struct {
	Access      *rbac.Access
	NoSelfGrant bool
}

// Handover changes the affected employees' appointments. Apply the same
// administrative rank and self-grant checks as an individual appointment edit.
func (s *Store) authorizeDepartmentHandover(ctx context.Context, tx *sql.Tx, actor, reviewer int64, pre *ChangePreview, auth ChangeAuthority) error {
	// 撤销空部门（无成员、无承接审核人交接）不改动任何员工任职与权限，仅需 UsersManage 或 RolesManage。
	if len(pre.Members) == 0 && reviewer == 0 {
		if auth.Access == nil || !auth.Access.Has(rbac.UsersManage, rbac.RolesManage) {
			return ErrDepartmentChangeForbidden
		}
		return nil
	}
	if auth.Access == nil || !auth.Access.Has(rbac.RolesManage) {
		return ErrDepartmentChangeForbidden
	}
	ids := []int64{}
	if reviewer > 0 {
		ids = append(ids, reviewer)
	}
	for _, m := range pre.Members {
		ids = append(ids, m.UserID)
	}
	if auth.NoSelfGrant && slices.Contains(ids, actor) {
		return ErrDepartmentChangeForbidden
	}
	if auth.Access.Super || len(ids) == 0 {
		return nil
	}
	if _, err := tx.ExecContext(ctx, "LOCK TABLE user_roles,role_permissions,roles IN SHARE MODE NOWAIT"); err != nil {
		return err
	}
	perms := make([]string, 0, len(auth.Access.Perms))
	for code, granted := range auth.Access.Perms {
		if granted {
			perms = append(perms, code)
		}
	}
	var protected bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
		LEFT JOIN role_permissions p ON p.role_id=r.id WHERE ur.user_id=ANY($1::bigint[]) AND
		((r.is_super AND NOT $2::boolean) OR (p.permission_code IS NOT NULL AND NOT p.permission_code=ANY($3::text[]))))`, ids, s.superOff.Load(), perms).Scan(&protected)
	if err != nil {
		return err
	}
	if protected {
		return ErrDepartmentChangeForbidden
	}
	return nil
}
func (s *Store) ApplyDepartmentChange(ctx context.Context, source, actor int64, token string, authority ChangeAuthority, record *AuditLog) (result *ChangePreview, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	defer func() { err = changeLockError(err) }()
	var payload []byte
	var expected string
	err = tx.QueryRowContext(ctx, "SELECT request,fingerprint FROM department_change_previews WHERE token=$1 AND actor_id=$2 AND source_id=$3 AND expires_at>clock_timestamp() FOR UPDATE", token, actor, source).Scan(&payload, &expected)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrStaleDepartmentChange
	}
	if err != nil {
		return nil, err
	}
	var req DepartmentChangeRequest
	if err = json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	// 按变更类型收窄锁范围：纯移动部门或归档空部门不再排他锁 users 表，避免被普通登录 TouchLogin 误伤。
	switch {
	case req.Action == "move":
		if _, err = tx.ExecContext(ctx, "LOCK TABLE departments IN EXCLUSIVE MODE NOWAIT"); err != nil {
			return nil, err
		}
		if _, err = tx.ExecContext(ctx, "LOCK TABLE assets,asset_versions,plugin_policies IN SHARE MODE NOWAIT"); err != nil {
			return nil, err
		}
	case req.Action == "archive" && req.TargetID == 0:
		if _, err = tx.ExecContext(ctx, "LOCK TABLE departments,department_appointments,org_review_delegations,assets,asset_versions,plugin_policies,invites IN EXCLUSIVE MODE NOWAIT"); err != nil {
			return nil, err
		}
	default:
		if _, err = tx.ExecContext(ctx, "LOCK TABLE departments,users,department_appointments,department_appointment_roles,org_review_delegations,assets,asset_versions,plugin_policies,invites IN EXCLUSIVE MODE NOWAIT"); err != nil {
			return nil, err
		}
	}
	pre, err := buildChange(ctx, tx, source, req)
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrOrganization) {
		return nil, ErrStaleDepartmentChange
	}
	if err != nil {
		return nil, err
	}
	digest, body, err := previewHash(pre)
	if err != nil {
		return nil, err
	}
	if digest != expected {
		return nil, ErrStaleDepartmentChange
	}
	if record == nil {
		record = &AuditLog{ActorID: &actor}
	}
	if req.Action == "move" {
		_, err = tx.ExecContext(ctx, "UPDATE departments SET parent_id=NULLIF($2::bigint,0) WHERE id=$1", source, req.TargetID)
	} else {
		if err = s.authorizeDepartmentHandover(ctx, tx, actor, req.ReviewerID, pre, authority); err != nil {
			return nil, err
		}
		err = handoverDepartment(ctx, tx, req, pre, *record)
	}
	if err != nil {
		return nil, err
	}
	var changeID int64
	err = tx.QueryRowContext(ctx, `INSERT INTO department_changes(source_id,target_id,reviewer_id,actor_id,action,snapshot) VALUES ($1,NULLIF($2::bigint,0),NULLIF($3::bigint,0),$4,$5,$6) RETURNING id`, source, req.TargetID, req.ReviewerID, actor, req.Action, body).Scan(&changeID)
	if err != nil {
		return nil, err
	}
	record.Action = "department." + req.Action
	record.Target = fmt.Sprintf("department:%d", source)
	record.Detail = map[string]any{"change_id": changeID, "source": pre.Source, "target": pre.Target, "reviewer_id": req.ReviewerID}
	if err = insertAuditRecord(ctx, tx, record); err != nil {
		return nil, err
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM department_change_previews WHERE token=$1", token); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.invalidateFeatureCache()
	return pre, nil
}

type DepartmentChangeHistory struct {
	ID       int64         `json:"id"`
	At       time.Time     `json:"at"`
	Actor    string        `json:"actor"`
	Snapshot ChangePreview `json:"snapshot"`
}

func (s *Store) DepartmentChangeHistory(ctx context.Context, department, before int64) ([]DepartmentChangeHistory, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT c.id,c.created_at,COALESCE(NULLIF(u.display_name,''),u.username,c.actor_id::text),c.snapshot FROM department_changes c LEFT JOIN users u ON u.id=c.actor_id
 WHERE ($1::bigint=0 OR c.source_id=$1 OR c.target_id=$1) AND ($2::bigint=0 OR c.id<$2) ORDER BY c.id DESC LIMIT 30`, department, before)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DepartmentChangeHistory{}
	for rows.Next() {
		var row DepartmentChangeHistory
		var b []byte
		if err = rows.Scan(&row.ID, &row.At, &row.Actor, &b); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(b, &row.Snapshot); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}
