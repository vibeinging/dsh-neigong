package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"
)

// 能力中心的资产：技能、提示词、微应用、企业连接。插件仍在 npm 表里，另有 plugin_policies 记可用范围。

const (
	KindSkill      = "skill"
	KindPrompt     = "prompt"
	KindApp        = "app"
	KindConnection = "connection"

	AssetActive      = "active"
	AssetUnpublished = "unpublished"
	StatusDraft      = "draft"

	DeliveryAuto     = "auto"
	DeliveryOptional = "optional"
)

// Scope 是可用范围。All 为真时其余字段不看；否则命中任一部门、角色或用户即可。
type Scope struct {
	DepartmentRules []DepartmentRule `json:"department_rules,omitempty"`
	All             bool             `json:"all"`
	Departments     []string         `json:"departments"`
	Roles           []int64          `json:"roles"`
	Users           []int64          `json:"users"`
}

// Normalize 去重、去空，让存下来的 JSON 稳定。
func (s Scope) Normalize() Scope {
	if len(s.DepartmentRules) > 0 {
		users := []int64{}
		for _, u := range s.Users {
			if u > 0 && !slices.Contains(users, u) {
				users = append(users, u)
			}
		}
		return Scope{DepartmentRules: s.DepartmentRules, Departments: []string{}, Roles: []int64{}, Users: users}
	}
	out := Scope{All: s.All, Departments: []string{}, Roles: []int64{}, Users: []int64{}}
	if s.All {
		return out
	}
	for _, d := range s.Departments {
		if d = strings.TrimSpace(d); d != "" && !slices.Contains(out.Departments, d) {
			out.Departments = append(out.Departments, d)
		}
	}
	for _, r := range s.Roles {
		if r > 0 && !slices.Contains(out.Roles, r) {
			out.Roles = append(out.Roles, r)
		}
	}
	for _, u := range s.Users {
		if u > 0 && !slices.Contains(out.Users, u) {
			out.Users = append(out.Users, u)
		}
	}
	return out
}

// Allows 判断用户是否在范围内。
func (s Scope) Allows(userID int64, department string, roleIDs []int64) bool {
	if len(s.DepartmentRules) > 0 {
		return false
	}
	if s.All || slices.Contains(s.Users, userID) {
		return true
	}
	if department != "" && slices.Contains(s.Departments, department) {
		return true
	}
	for _, r := range roleIDs {
		if slices.Contains(s.Roles, r) {
			return true
		}
	}
	return false
}

// OnlyUser 判断范围是不是只有这一个人（「自己用」）。
func (s Scope) OnlyUser(userID int64) bool {
	n := s.Normalize()
	return !n.All && len(n.DepartmentRules) == 0 && len(n.Departments) == 0 && len(n.Roles) == 0 && len(n.Users) == 1 && n.Users[0] == userID
}

// Within 判断 s 是否没有超出 outer：收窄范围不用审核，扩大才要。
// 单独列出的人如果本来就在 outer 的部门或角色里，也算没超出（userIn 判断）。
func (s Scope) Within(outer Scope, userIn func(userID int64) bool) bool {
	if len(s.DepartmentRules) > 0 || len(outer.DepartmentRules) > 0 {
		return false
	}
	if outer.All {
		return true
	}
	if s.All {
		return false
	}
	for _, d := range s.Departments {
		if !slices.Contains(outer.Departments, strings.TrimSpace(d)) {
			return false
		}
	}
	for _, r := range s.Roles {
		if !slices.Contains(outer.Roles, r) {
			return false
		}
	}
	for _, u := range s.Users {
		if !slices.Contains(outer.Users, u) && (userIn == nil || !userIn(u)) {
			return false
		}
	}
	return true
}

func scopeText(s Scope) (string, error) {
	b, err := json.Marshal(s.Normalize())
	return string(b), err
}

func parseScope(raw string) Scope {
	var s Scope
	if json.Unmarshal([]byte(raw), &s) != nil {
		return Scope{}
	}
	return s.Normalize()
}

// parseIDs 解析 JSON 数组列（maintainers），坏值当空。
func parseIDs(raw string) []int64 {
	var ids []int64
	if json.Unmarshal([]byte(raw), &ids) != nil {
		return []int64{}
	}
	if ids == nil {
		return []int64{}
	}
	return ids
}

// normalizeIDs 去重、去掉非正数，保持原顺序。
func normalizeIDs(ids []int64) []int64 {
	out := []int64{}
	for _, id := range ids {
		if id > 0 && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

type Asset struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	Slug        string `json:"slug"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Category    string `json:"category"`
	OwnerID     *int64 `json:"owner_id"`
	// owner_id 保留为创建人（历史记录）；归属看下面两个字段
	OwnerKind string `json:"owner_kind"` // user（个人，含存量空值）| dept（部门）
	// owner_kind='dept' 时的归属部门名，与 user.department / scope.departments 同一套字符串口径
	OwnerDept         string `json:"owner_dept"`
	OwnerDepartmentID int64  `json:"owner_department_id,omitempty"`
	// 维护人：能改内容、发新版本、提交分享申请的人；创建时默认 [创建人]
	Maintainers []int64   `json:"maintainers"`
	Scope       Scope     `json:"scope"`
	Delivery    string    `json:"delivery"`
	Status      string    `json:"status"`
	SecretHint  string    `json:"secret_hint,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	// 最高的已上架版本号，0 表示还没有上架过；列表查询时填充。
	LiveVersion int `json:"live_version"`
	// 待审核的版本数；列表查询时填充。
	Pending int `json:"pending"`
	// 负责人申请扩大到的范围，审核通过前不生效；nil 表示没有在审的范围变更
	PendingScope     *Scope     `json:"pending_scope"`
	ScopeRequestedAt *time.Time `json:"scope_requested_at"`
	// 上一次范围申请被驳回的原因（再次申请或通过时清空）
	ScopeNote string `json:"scope_note"`
}

const assetCols = "a.id, a.kind, a.slug, a.title, a.description, a.category, a.owner_id, a.owner_kind, COALESCE((SELECT d.name FROM departments d WHERE d.id = a.owner_department_id), a.owner_dept), a.maintainers, a.scope, a.delivery, a.status, a.secret_hint, a.created_at, a.updated_at, a.pending_scope, a.scope_requested_at, a.scope_note, COALESCE(a.owner_department_id,0)"

// 列表查询附带线上版本号与待审核数。
const assetListCols = assetCols + `,
	COALESCE((SELECT MAX(v.version) FROM asset_versions v WHERE v.asset_id = a.id AND v.status = 'published'), 0),
	(SELECT COUNT(*) FROM asset_versions v WHERE v.asset_id = a.id AND v.status = 'pending')`

func scanAsset(row interface{ Scan(...any) error }, extra ...any) (*Asset, error) {
	var a Asset
	var owner sql.NullInt64
	var maintainers string
	var scope string
	var pendingScope sql.NullString
	var requestedAt sql.NullTime
	dest := []any{&a.ID, &a.Kind, &a.Slug, &a.Title, &a.Description, &a.Category, &owner, &a.OwnerKind, &a.OwnerDept, &maintainers, &scope, &a.Delivery, &a.Status, &a.SecretHint, &a.CreatedAt, &a.UpdatedAt, &pendingScope, &requestedAt, &a.ScopeNote, &a.OwnerDepartmentID}
	err := row.Scan(append(dest, extra...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if owner.Valid {
		v := owner.Int64
		a.OwnerID = &v
	}
	a.Maintainers = parseIDs(maintainers)
	a.Scope = parseScope(scope)
	if pendingScope.Valid && pendingScope.String != "" {
		ps := parseScope(pendingScope.String)
		a.PendingScope = &ps
	}
	if requestedAt.Valid {
		t := requestedAt.Time
		a.ScopeRequestedAt = &t
	}
	return &a, nil
}

func scanAssetListed(row interface{ Scan(...any) error }) (*Asset, error) {
	var live, pending int
	a, err := scanAsset(row, &live, &pending)
	if err != nil {
		return nil, err
	}
	a.LiveVersion, a.Pending = live, pending
	return a, nil
}

// AssetVersion 是资产的一个版本。Spec 的内容按 kind 解释（见 api/hub.go）。
type AssetVersion struct {
	AssetID    int64           `json:"asset_id"`
	Version    int             `json:"version"`
	Spec       json.RawMessage `json:"spec"`
	Status     string          `json:"status"`
	ReviewNote string          `json:"review_note"`
	CreatedBy  *int64          `json:"created_by"`
	ReviewedBy *int64          `json:"reviewed_by"`
	ReviewedAt *time.Time      `json:"reviewed_at"`
	CreatedAt  time.Time       `json:"created_at"`
}

const assetVersionCols = "asset_id, version, spec, status, review_note, created_by, reviewed_by, reviewed_at, created_at"

func scanAssetVersion(row interface{ Scan(...any) error }) (*AssetVersion, error) {
	var v AssetVersion
	var spec string
	var by, rby sql.NullInt64
	var rat sql.NullTime
	err := row.Scan(&v.AssetID, &v.Version, &spec, &v.Status, &v.ReviewNote, &by, &rby, &rat, &v.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	v.Spec = json.RawMessage(spec)
	if by.Valid {
		x := by.Int64
		v.CreatedBy = &x
	}
	if rby.Valid {
		x := rby.Int64
		v.ReviewedBy = &x
	}
	if rat.Valid {
		x := rat.Time
		v.ReviewedAt = &x
	}
	return &v, nil
}

// CreateAsset 新建资产与第一个版本。slug 已存在时返回 ErrDuplicate。
func (s *Store) CreateAsset(ctx context.Context, a *Asset, spec json.RawMessage, status string, by int64) error {
	scope, err := scopeText(a.Scope)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t := now()
	if a.OwnerDepartmentID > 0 {
		if a.Kind != KindApp || status != StatusDraft {
			return ErrDepartmentState
		}
		if err := lockDepartmentMember(ctx, tx, by, a.OwnerDepartmentID, false); err != nil {
			return err
		}
		if err := tx.QueryRowContext(ctx, "SELECT name FROM departments WHERE id=$1", a.OwnerDepartmentID).Scan(&a.OwnerDept); err != nil {
			return err
		}
		a.OwnerKind = "dept"
	}
	if a.Status == "" {
		a.Status = AssetActive
	}
	if a.OwnerKind == "" {
		a.OwnerKind = "user"
	}
	// 维护人默认 [创建人]；存量调用方只给 OwnerID 时也能得到一致的起步状态
	if len(normalizeIDs(a.Maintainers)) == 0 && a.OwnerID != nil {
		a.Maintainers = []int64{*a.OwnerID}
	}
	a.Maintainers = normalizeIDs(a.Maintainers)
	maintainers, err := json.Marshal(a.Maintainers)
	if err != nil {
		return err
	}
	err = tx.QueryRowContext(ctx,
		`INSERT INTO assets (kind, slug, title, description, category, owner_id, owner_kind, owner_dept, maintainers, scope, delivery, status, created_at, updated_at, owner_department_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
		a.Kind, a.Slug, a.Title, a.Description, a.Category, a.OwnerID, a.OwnerKind, a.OwnerDept, string(maintainers), scope, a.Delivery, a.Status, t, t, nullID(a.OwnerDepartmentID)).Scan(&a.ID)
	if isDuplicate(err) {
		return ErrDuplicate
	}
	if err != nil {
		return err
	}
	if err := insertAssetVersion(ctx, tx, a.ID, 1, spec, status, by, t); err != nil {
		return err
	}
	a.CreatedAt, a.UpdatedAt = t, t
	if status == StatusPublished {
		a.LiveVersion = 1
	} else if status == StatusPending {
		a.Pending = 1
	}
	return tx.Commit()
}

func insertAssetVersion(ctx context.Context, e execer, assetID int64, version int, spec json.RawMessage, status string, by int64, t time.Time) error {
	var reviewed any
	var reviewer any
	if status == StatusPublished {
		reviewed, reviewer = t, by
	}
	_, err := e.ExecContext(ctx,
		`INSERT INTO asset_versions (asset_id, version, spec, status, created_by, reviewed_by, reviewed_at, created_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		assetID, version, string(spec), status, nullID(by), reviewer, reviewed, t)
	return err
}

func nullID(id int64) any {
	if id <= 0 {
		return nil
	}
	return id
}

// AddAssetVersion 追加一个版本，返回版本号。
func (s *Store) AddAssetVersion(ctx context.Context, assetID int64, spec json.RawMessage, status string, by int64) (int, error) {
	v, _, err := s.AddAssetVersionWith(ctx, assetID, spec, by, func(Scope, *Scope) (string, error) { return status, nil })
	return v, err
}

// AddAssetVersionWith 追加一个版本，版本状态由 decide 在资产行锁（FOR UPDATE）内决定，避免并发范围申请绕过审核。
func (s *Store) AddAssetVersionWith(ctx context.Context, assetID int64, spec json.RawMessage, by int64, decide func(scope Scope, pending *Scope) (string, error)) (int, string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, "", err
	}
	defer tx.Rollback()
	var max sql.NullInt64
	// 锁住资产行，避免两个人同时提交拿到同一个版本号，并在锁内读取最新 scope / pending_scope
	a, err := scanAsset(tx.QueryRowContext(ctx, "SELECT "+assetCols+" FROM assets a WHERE a.id=$1 FOR UPDATE OF a", assetID))
	if err != nil {
		return 0, "", err
	}
	status, err := decide(a.Scope, a.PendingScope)
	if err != nil {
		return 0, "", err
	}
	if a.OwnerDepartmentID > 0 {
		if status != StatusDraft {
			return 0, "", ErrDepartmentState
		}
		if err := lockDepartmentEditor(ctx, tx, a, by); err != nil {
			return 0, "", err
		}
	}
	if err := tx.QueryRowContext(ctx, "SELECT MAX(version) FROM asset_versions WHERE asset_id = $1", assetID).Scan(&max); err != nil {
		return 0, "", err
	}
	v := int(max.Int64) + 1
	t := now()
	if err := insertAssetVersion(ctx, tx, assetID, v, spec, status, by, t); err != nil {
		return 0, "", err
	}
	if a.OwnerDepartmentID > 0 {
		// 第一次上架前，草稿标题随编辑更新。已上架应用的标题须等此次审核通过。
		_, err = tx.ExecContext(ctx, `UPDATE assets SET updated_at=$1,
			title=CASE WHEN v.has_live THEN title ELSE $3::jsonb->>'title' END,
			description=CASE WHEN v.has_live THEN description ELSE COALESCE($3::jsonb->>'description','') END
			FROM (SELECT EXISTS(SELECT 1 FROM asset_versions WHERE asset_id=$2 AND status='published') AS has_live) v
			WHERE assets.id=$2`, t, assetID, string(spec))
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE assets SET updated_at = $1 WHERE id = $2", t, assetID)
	}
	if err != nil {
		return 0, "", err
	}
	return v, status, tx.Commit()
}

// UpsertDraftAssetVersion updates the latest version in-place if it is still an unsubmitted
// draft created by the same user; otherwise inserts a new draft version cleanly.
func (s *Store) UpsertDraftAssetVersion(ctx context.Context, assetID int64, spec json.RawMessage, by int64) (int, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, err
	}
	defer tx.Rollback()
	a, err := scanAsset(tx.QueryRowContext(ctx, "SELECT "+assetCols+" FROM assets a WHERE a.id=$1 FOR UPDATE OF a", assetID))
	if err != nil {
		return 0, false, err
	}
	if a.OwnerDepartmentID > 0 {
		if err := lockDepartmentEditor(ctx, tx, a, by); err != nil {
			return 0, false, err
		}
	}
	var latestVer int
	var latestStatus string
	var latestBy sql.NullInt64
	err = tx.QueryRowContext(ctx, "SELECT version, status, created_by FROM asset_versions WHERE asset_id=$1 ORDER BY version DESC LIMIT 1", assetID).Scan(&latestVer, &latestStatus, &latestBy)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, false, err
	}
	t := now()
	reused := false
	v := latestVer + 1
	if err == nil && latestStatus == StatusDraft && latestBy.Valid && latestBy.Int64 == by {
		reused = true
		v = latestVer
		if _, err := tx.ExecContext(ctx,
			"UPDATE asset_versions SET spec=$1, created_at=$2 WHERE asset_id=$3 AND version=$4",
			string(spec), t, assetID, v); err != nil {
			return 0, false, err
		}
	} else {
		if err := insertAssetVersion(ctx, tx, assetID, v, spec, StatusDraft, by, t); err != nil {
			return 0, false, err
		}
	}
	if a.OwnerDepartmentID > 0 {
		_, err = tx.ExecContext(ctx, `UPDATE assets SET updated_at=$1,
			title=CASE WHEN v.has_live THEN title ELSE $3::jsonb->>'title' END,
			description=CASE WHEN v.has_live THEN description ELSE COALESCE($3::jsonb->>'description','') END
			FROM (SELECT EXISTS(SELECT 1 FROM asset_versions WHERE asset_id=$2 AND status='published') AS has_live) v
			WHERE assets.id=$2`, t, assetID, string(spec))
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE assets SET updated_at=$1 WHERE id=$2", t, assetID)
	}
	if err != nil {
		return 0, false, err
	}
	return v, reused, tx.Commit()
}

// DeleteDraftAssetVersion deletes an unpublished draft version when at least one other version exists.
func (s *Store) DeleteDraftAssetVersion(ctx context.Context, assetID int64, version int, by int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	a, err := scanAsset(tx.QueryRowContext(ctx, "SELECT "+assetCols+" FROM assets a WHERE a.id=$1 FOR UPDATE OF a", assetID))
	if err != nil {
		return err
	}
	if a.OwnerDepartmentID > 0 {
		if err := lockDepartmentEditor(ctx, tx, a, by); err != nil {
			return err
		}
	}
	var count int
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM asset_versions WHERE asset_id=$1", assetID).Scan(&count); err != nil {
		return err
	}
	if count <= 1 {
		return ErrDepartmentState
	}
	res, err := tx.ExecContext(ctx, "DELETE FROM asset_versions WHERE asset_id=$1 AND version=$2 AND status='draft'", assetID, version)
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

// CreateDepartmentAppAsAdmin 由拥有应用管理权限的管理员导入部门应用到任意有效部门，
// 不要求管理员本人在目标部门挂个人任职。status 允许 StatusDraft 或 StatusPending（导入并直接提审）。
func (s *Store) CreateDepartmentAppAsAdmin(ctx context.Context, a *Asset, spec json.RawMessage, status string, by int64) error {
	if a.Kind != KindApp || a.OwnerDepartmentID <= 0 || (status != StatusDraft && status != StatusPending) {
		return ErrDepartmentState
	}
	scope, err := scopeText(a.Scope)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := tx.QueryRowContext(ctx, "SELECT name FROM departments WHERE id=$1 AND archived_at IS NULL FOR SHARE", a.OwnerDepartmentID).Scan(&a.OwnerDept); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDepartmentRule
		}
		return err
	}
	t := now()
	a.OwnerKind = "dept"
	if a.Status == "" {
		a.Status = AssetActive
	}
	if len(normalizeIDs(a.Maintainers)) == 0 && a.OwnerID != nil {
		a.Maintainers = []int64{*a.OwnerID}
	}
	a.Maintainers = normalizeIDs(a.Maintainers)
	maintainers, err := json.Marshal(a.Maintainers)
	if err != nil {
		return err
	}
	err = tx.QueryRowContext(ctx,
		`INSERT INTO assets (kind, slug, title, description, category, owner_id, owner_kind, owner_dept, maintainers, scope, delivery, status, created_at, updated_at, owner_department_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
		a.Kind, a.Slug, a.Title, a.Description, a.Category, a.OwnerID, a.OwnerKind, a.OwnerDept, string(maintainers), scope, a.Delivery, a.Status, t, t, nullID(a.OwnerDepartmentID)).Scan(&a.ID)
	if isDuplicate(err) {
		return ErrDuplicate
	}
	if err != nil {
		return err
	}
	if err := insertAssetVersion(ctx, tx, a.ID, 1, spec, status, by, t); err != nil {
		return err
	}
	a.CreatedAt, a.UpdatedAt = t, t
	if status == StatusPending {
		a.Pending = 1
	}
	return tx.Commit()
}

// AddDepartmentAppVersionAsAdmin 由应用管理员（或有权编辑者）在导入升级模式下为已有应用追加新版本。
// status 支持 StatusDraft 或 StatusPending（若已有待审版本且请求直接提审则返回 ErrDepartmentState）。
func (s *Store) AddDepartmentAppVersionAsAdmin(ctx context.Context, assetID int64, spec json.RawMessage, status string, by int64, adminBypass bool) (int, error) {
	if status != StatusDraft && status != StatusPending {
		return 0, ErrDepartmentState
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	a, err := scanAsset(tx.QueryRowContext(ctx, "SELECT "+assetCols+" FROM assets a WHERE a.id=$1 FOR UPDATE OF a", assetID))
	if err != nil {
		return 0, err
	}
	if a.Kind != KindApp {
		return 0, ErrDepartmentState
	}
	if a.OwnerDepartmentID > 0 && !adminBypass {
		if err := lockDepartmentEditor(ctx, tx, a, by); err != nil {
			return 0, err
		}
	}
	if status == StatusPending {
		var hasPending bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM asset_versions WHERE asset_id=$1 AND status='pending')", assetID).Scan(&hasPending); err != nil {
			return 0, err
		}
		if hasPending {
			return 0, ErrDepartmentState
		}
	}
	var max sql.NullInt64
	if err := tx.QueryRowContext(ctx, "SELECT MAX(version) FROM asset_versions WHERE asset_id = $1", assetID).Scan(&max); err != nil {
		return 0, err
	}
	v := int(max.Int64) + 1
	t := now()
	if err := insertAssetVersion(ctx, tx, assetID, v, spec, status, by, t); err != nil {
		return 0, err
	}
	if a.OwnerDepartmentID > 0 {
		_, err = tx.ExecContext(ctx, `UPDATE assets SET updated_at=$1,
			title=CASE WHEN v.has_live THEN title ELSE $3::jsonb->>'title' END,
			description=CASE WHEN v.has_live THEN description ELSE COALESCE($3::jsonb->>'description','') END
			FROM (SELECT EXISTS(SELECT 1 FROM asset_versions WHERE asset_id=$2 AND status='published') AS has_live) v
			WHERE assets.id=$2`, t, assetID, string(spec))
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE assets SET updated_at = $1 WHERE id = $2", t, assetID)
	}
	if err != nil {
		return 0, err
	}
	return v, tx.Commit()
}

func (s *Store) GetAsset(ctx context.Context, id int64) (*Asset, error) {
	return scanAssetListed(s.db.QueryRowContext(ctx, "SELECT "+assetListCols+" FROM assets a WHERE a.id = $1", id))
}

func (s *Store) GetAssetBySlug(ctx context.Context, slug string) (*Asset, error) {
	return scanAssetListed(s.db.QueryRowContext(ctx, "SELECT "+assetListCols+" FROM assets a WHERE a.slug = $1", slug))
}

// ListAssets 列出资产；kinds 为空表示全部类型。
func (s *Store) ListAssets(ctx context.Context, kinds ...string) ([]*Asset, error) {
	q := "SELECT " + assetListCols + " FROM assets a"
	var args []any
	if len(kinds) > 0 {
		q += " WHERE a.kind IN (" + placeholders(len(kinds), 1) + ")"
		for _, k := range kinds {
			args = append(args, k)
		}
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY a.id", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Asset{}
	for rows.Next() {
		a, err := scanAssetListed(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// AssetPatch 里为 nil 的字段不修改。
type AssetPatch struct {
	Title       *string
	Description *string
	Category    *string
	Scope       *Scope
	Delivery    *string
	Status      *string
}

func (s *Store) UpdateAsset(ctx context.Context, id int64, p AssetPatch) error {
	n := 1
	sets := []string{"updated_at = $" + strconv.Itoa(n)}
	n++
	args := []any{now()}
	add := func(col string, v any) {
		sets = append(sets, col+" = $"+strconv.Itoa(n))
		n++
		args = append(args, v)
	}
	if p.Title != nil {
		add("title", *p.Title)
	}
	if p.Description != nil {
		add("description", *p.Description)
	}
	if p.Category != nil {
		add("category", *p.Category)
	}
	if p.Scope != nil {
		text, err := scopeText(*p.Scope)
		if err != nil {
			return err
		}
		add("scope", text)
	}
	if p.Delivery != nil {
		add("delivery", *p.Delivery)
	}
	if p.Status != nil {
		add("status", *p.Status)
	}
	args = append(args, id)
	where := " WHERE id = $" + strconv.Itoa(n)
	if p.Scope != nil || p.Status != nil {
		where += " AND owner_department_id IS NULL"
	}
	res, err := s.db.ExecContext(ctx, "UPDATE assets SET "+strings.Join(sets, ", ")+where, args...)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var existing int64
		err := s.db.QueryRowContext(ctx, "SELECT id FROM assets WHERE id = $1", id).Scan(&existing)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err == nil {
			return ErrDepartmentState
		}
		return err
	}
	return nil
}

// GrantAssetUserAccess 在审批通过权限申请后，原子性地将单个员工加入能力的 scope.users（支持部门归属资产，保留原 DepartmentRules）。
func (s *Store) GrantAssetUserAccess(ctx context.Context, assetID, userID int64) error {
	if userID <= 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var raw string
	err = tx.QueryRowContext(ctx, "SELECT scope FROM assets WHERE id = $1 FOR UPDATE", assetID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	sc := parseScope(raw)
	if sc.All || slices.Contains(sc.Users, userID) {
		return tx.Commit()
	}
	sc.Users = append(append([]int64{}, sc.Users...), userID)
	text, err := scopeText(sc)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE assets SET scope = $1, updated_at = $2 WHERE id = $3", text, now(), assetID); err != nil {
		return err
	}
	return tx.Commit()
}

// UpdateOwnership 修改归属（owner_kind/owner_dept）与维护人；maintainers 去重、去非正数。
// 权限规则（谁能改、移交的限制）由 api 层判断，这里只管落库。
func (s *Store) UpdateOwnership(ctx context.Context, id int64, kind, dept string, maintainers []int64) error {
	ids := normalizeIDs(maintainers)
	b, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx,
		"UPDATE assets SET owner_kind = $1, owner_dept = $2, maintainers = $3, updated_at = $4 WHERE id = $5 AND owner_department_id IS NULL",
		kind, dept, string(b), now(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// StripMaintainer 把某个人从所有资产的维护人里移除（离职/禁用时调用）。
// 一条 UPDATE 完成（jsonb 聚合改写），避免读出-改-写的并发丢失。
func (s *Store) StripMaintainer(ctx context.Context, userID int64) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE assets SET maintainers = COALESCE(
			(SELECT jsonb_agg(e) FROM jsonb_array_elements(maintainers) e WHERE e <> to_jsonb($1::bigint)),
			'[]'::jsonb), updated_at = $2
		 WHERE maintainers @> to_jsonb($1::bigint)`, userID, now())
	return err
}

// RequestAssetScope 记下负责人申请的新范围，等审核；已有的申请被替换。
func (s *Store) RequestAssetScope(ctx context.Context, id int64, sc Scope) error {
	text, err := scopeText(sc)
	if err != nil {
		return err
	}
	t := now()
	_, err = s.db.ExecContext(ctx, "UPDATE assets SET pending_scope = $1, scope_requested_at = $2, scope_note = '', updated_at = $3 WHERE id = $4", text, t, t, id)
	return err
}

// ClearAssetScopeRequest 撤销在审的范围申请（负责人把范围改回不需要审核的样子时）。
func (s *Store) ClearAssetScopeRequest(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "UPDATE assets SET pending_scope = NULL, scope_requested_at = NULL WHERE id = $1", id)
	return err
}

// ResolveAssetScope 审核范围申请：通过时新范围生效，驳回时记下原因。返回是否有在审的申请。
func (s *Store) ResolveAssetScope(ctx context.Context, id int64, approve bool, note string) (bool, error) {
	q := "UPDATE assets SET scope = pending_scope, pending_scope = NULL, scope_requested_at = NULL, scope_note = '', updated_at = $1 WHERE id = $2 AND pending_scope IS NOT NULL"
	args := []any{now(), id}
	if !approve {
		q = "UPDATE assets SET pending_scope = NULL, scope_requested_at = NULL, scope_note = $1, updated_at = $2 WHERE id = $3 AND pending_scope IS NOT NULL"
		args = []any{note, now(), id}
	}
	res, err := s.db.ExecContext(ctx, q+" AND owner_department_id IS NULL", args...)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) DeleteAsset(ctx context.Context, id int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		"DELETE FROM asset_versions WHERE asset_id = $1",
		"DELETE FROM asset_subscriptions WHERE asset_id = $1",
		"DELETE FROM connection_tools WHERE asset_id = $1",
		"DELETE FROM connection_shared_credentials WHERE asset_id = $1",
		"DELETE FROM user_credentials WHERE asset_id = $1",
		// 还没处理的权限申请没有对象了，一起删；处理过的留着当记录
		"DELETE FROM connection_requests WHERE asset_id = $1 AND status = 'pending'",
		"DELETE FROM assets WHERE id = $1",
	} {
		if _, err := tx.ExecContext(ctx, q, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// SetAssetSecret 保存连接的上游凭据（已加密）；enc 为 nil 表示清除。
func (s *Store) SetAssetSecret(ctx context.Context, id int64, enc []byte, hint string) error {
	_, err := s.db.ExecContext(ctx, "UPDATE assets SET secret_enc = $1, secret_hint = $2, updated_at = $3 WHERE id = $4", enc, hint, now(), id)
	return err
}

func (s *Store) AssetSecret(ctx context.Context, id int64) ([]byte, error) {
	var enc []byte
	err := s.db.QueryRowContext(ctx, "SELECT secret_enc FROM assets WHERE id = $1", id).Scan(&enc)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return enc, err
}

func (s *Store) ListAssetVersions(ctx context.Context, assetID int64) ([]*AssetVersion, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+assetVersionCols+" FROM asset_versions WHERE asset_id = $1 ORDER BY version DESC", assetID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*AssetVersion{}
	for rows.Next() {
		v, err := scanAssetVersion(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) GetAssetVersion(ctx context.Context, assetID int64, version int) (*AssetVersion, error) {
	return scanAssetVersion(s.db.QueryRowContext(ctx, "SELECT "+assetVersionCols+" FROM asset_versions WHERE asset_id = $1 AND version = $2", assetID, version))
}

// LiveAssetVersion 是最高的已上架版本。
func (s *Store) LiveAssetVersion(ctx context.Context, assetID int64) (*AssetVersion, error) {
	return scanAssetVersion(s.db.QueryRowContext(ctx,
		"SELECT "+assetVersionCols+" FROM asset_versions WHERE asset_id = $1 AND status = 'published' ORDER BY version DESC LIMIT 1", assetID))
}

// LiveAssetVersions 一次取多个资产的线上版本。
func (s *Store) LiveAssetVersions(ctx context.Context, ids []int64) (map[int64]*AssetVersion, error) {
	out := map[int64]*AssetVersion{}
	if len(ids) == 0 {
		return out, nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+assetVersionCols+` FROM asset_versions v
		WHERE v.asset_id IN (`+placeholders(len(ids), 1)+`) AND v.status = 'published'
		  AND v.version = (SELECT MAX(x.version) FROM asset_versions x WHERE x.asset_id = v.asset_id AND x.status = 'published')`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		v, err := scanAssetVersion(rows)
		if err != nil {
			return nil, err
		}
		out[v.AssetID] = v
	}
	return out, rows.Err()
}

// PendingAssetVersions 是审核队列里的资产版本，按提交时间排序。
func (s *Store) PendingAssetVersions(ctx context.Context) ([]*AssetVersion, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+assetVersionCols+" FROM asset_versions WHERE status = 'pending' AND asset_id IN (SELECT id FROM assets WHERE owner_department_id IS NULL) ORDER BY created_at")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*AssetVersion{}
	for rows.Next() {
		v, err := scanAssetVersion(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// SetAssetVersionStatus 把处于 from 状态之一的版本改成 to；返回是否改到了。
func (s *Store) SetAssetVersionStatus(ctx context.Context, assetID int64, version int, from []string, to string, reviewer int64, note string) (bool, error) {
	args := []any{to, nullID(reviewer), now(), note, assetID, version}
	for _, f := range from {
		args = append(args, f)
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE asset_versions SET status = $1, reviewed_by = $2, reviewed_at = $3, review_note = $4
		 WHERE asset_id = $5 AND version = $6 AND asset_id IN (SELECT id FROM assets WHERE owner_department_id IS NULL) AND status IN (`+placeholders(len(from), 7)+`)`, args...)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	if n > 0 {
		_, _ = s.db.ExecContext(ctx, "UPDATE assets SET updated_at = $1 WHERE id = $2", now(), assetID)
	}
	return n > 0, nil
}

// ---- 订阅与使用 ----

func (s *Store) Subscribe(ctx context.Context, userID, assetID int64) error {
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO asset_subscriptions (user_id, asset_id, created_at) VALUES ($1, $2, $3) ON CONFLICT (user_id, asset_id) DO NOTHING",
		userID, assetID, now())
	return err
}

func (s *Store) Unsubscribe(ctx context.Context, userID, assetID int64) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM asset_subscriptions WHERE user_id = $1 AND asset_id = $2", userID, assetID)
	return err
}

// Subscriptions 是用户启用了的资产 id。
func (s *Store) Subscriptions(ctx context.Context, userID int64) (map[int64]bool, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT asset_id FROM asset_subscriptions WHERE user_id = $1", userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]bool{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

func (s *Store) RecordAssetUsage(ctx context.Context, assetID, userID int64) error {
	_, err := s.db.ExecContext(ctx, "INSERT INTO asset_usage (asset_id, user_id, created_at) VALUES ($1, $2, $3)", assetID, userID, now())
	return err
}

// AssetUsage 是窗口内每个资产的使用次数与人数：技能类按加载次数，连接按工具调用次数。
type AssetUse struct {
	Uses  int `json:"uses"`
	Users int `json:"users"`
}

func (s *Store) AssetUsage(ctx context.Context, from time.Time) (map[int64]AssetUse, error) {
	out := map[int64]AssetUse{}
	for _, q := range []string{
		"SELECT asset_id, COUNT(*), COUNT(DISTINCT user_id) FROM asset_usage WHERE created_at >= $1 GROUP BY asset_id",
		"SELECT asset_id, COUNT(*), COUNT(DISTINCT user_id) FROM connection_calls WHERE created_at >= $1 GROUP BY asset_id",
	} {
		rows, err := s.db.QueryContext(ctx, q, from)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id int64
			var u AssetUse
			if err := rows.Scan(&id, &u.Uses, &u.Users); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = u
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ---- 插件的可用范围 ----

type PluginPolicy struct {
	Name     string `json:"name"`
	Scope    Scope  `json:"scope"`
	Delivery string `json:"delivery"`
}

func (s *Store) PluginPolicies(ctx context.Context) (map[string]PluginPolicy, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT name, scope, delivery FROM plugin_policies")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]PluginPolicy{}
	for rows.Next() {
		var p PluginPolicy
		var scope string
		if err := rows.Scan(&p.Name, &scope, &p.Delivery); err != nil {
			return nil, err
		}
		p.Scope = parseScope(scope)
		out[p.Name] = p
	}
	return out, rows.Err()
}

func (s *Store) SetPluginPolicy(ctx context.Context, p PluginPolicy, by int64) error {
	scope, err := scopeText(p.Scope)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO plugin_policies (name, scope, delivery, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (name) DO UPDATE SET scope = EXCLUDED.scope, delivery = EXCLUDED.delivery, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
		p.Name, scope, p.Delivery, nullID(by), now())
	return err
}

// DefaultPluginPolicy 是没有记录时的策略：全公司可见、自选安装。
func DefaultPluginPolicy(name string) PluginPolicy {
	return PluginPolicy{Name: name, Scope: Scope{All: true}.Normalize(), Delivery: DeliveryOptional}
}
