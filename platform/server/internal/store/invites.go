package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// 邀请码注册（dsh-neigong 自有功能）：管理员生成限时/限量的邀请码或邀请链接，
// 员工凭邀请在登录页自助注册。库里只存 code 的 sha256，明文只在生成时返回一次。

type Invite struct {
	ID                 int64      `json:"id"`
	Note               string     `json:"note"`
	MaxUses            int        `json:"max_uses"`
	UsedCount          int        `json:"used_count"`
	ExpiresAt          *time.Time `json:"expires_at"`
	PresetDepartment   string     `json:"preset_department"`
	PresetDepartmentID *int64     `json:"preset_department_id"`
	PresetRoleIDs      []int64    `json:"preset_role_ids"`
	CreatedBy          int64      `json:"created_by"`
	CreatedAt          time.Time  `json:"created_at"`
	LastUsedAt         *time.Time `json:"last_used_at"`
	RevokedAt          *time.Time `json:"revoked_at"`
}

var inviteColumns = "id, note, max_uses, used_count, expires_at, COALESCE((SELECT d.name FROM departments d WHERE d.id=invites.preset_department_id),preset_department), preset_role_ids, created_by, created_at, last_used_at, revoked_at, preset_department_id"

func scanInvite(row *sql.Row) (*Invite, error) {
	var iv Invite
	var expires, lastUsed, revoked sql.NullTime
	var roles sql.NullString
	if err := row.Scan(&iv.ID, &iv.Note, &iv.MaxUses, &iv.UsedCount, &expires, &iv.PresetDepartment,
		&roles, &iv.CreatedBy, &iv.CreatedAt, &lastUsed, &revoked, &iv.PresetDepartmentID); err != nil {
		return nil, err
	}
	if expires.Valid {
		iv.ExpiresAt = &expires.Time
	}
	if lastUsed.Valid {
		iv.LastUsedAt = &lastUsed.Time
	}
	if revoked.Valid {
		iv.RevokedAt = &revoked.Time
	}
	if roles.Valid && roles.String != "" {
		_ = json.Unmarshal([]byte(roles.String), &iv.PresetRoleIDs)
	}
	return &iv, nil
}

// CreateInvite 落一条邀请；codeHash 是明文邀请码的 sha256（hex）。
func (s *Store) CreateInvite(ctx context.Context, codeHash, note string, maxUses int, expiresAt *time.Time, department string, roleIDs []int64, createdBy int64) (int64, error) {
	return s.CreateInviteWithPreset(ctx, codeHash, Invite{Note: note, MaxUses: maxUses, ExpiresAt: expiresAt, PresetDepartment: department, PresetRoleIDs: roleIDs, CreatedBy: createdBy})
}

func (s *Store) CreateInviteWithPreset(ctx context.Context, codeHash string, invite Invite) (int64, error) {
	roles, _ := json.Marshal(invite.PresetRoleIDs)
	t := now()
	var id int64
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	department := strings.TrimSpace(invite.PresetDepartment)
	var departmentID int64
	if invite.PresetDepartmentID != nil {
		departmentID = *invite.PresetDepartmentID
		err = tx.QueryRowContext(ctx, "SELECT name FROM departments WHERE id=$1 AND archived_at IS NULL FOR SHARE", departmentID).Scan(&department)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, fmt.Errorf("%w：所选部门不存在", ErrOrganization)
		}
		if err != nil {
			return 0, err
		}
	} else if department != "" {
		if err := lockDepartmentTree(ctx, tx); err != nil {
			return 0, err
		}
		departmentID, err = legacyDepartmentID(ctx, tx, department)
		if err != nil {
			return 0, err
		}
		if departmentID == 0 {
			return 0, fmt.Errorf("%w：存在同名部门，请选择具体部门", ErrOrganization)
		}
	}
	err = tx.QueryRowContext(ctx,
		`INSERT INTO invites (code_hash, note, max_uses, expires_at, preset_department, preset_role_ids, created_by, created_at, preset_department_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF($9::bigint,0))
		 RETURNING id`,
		codeHash, invite.Note, invite.MaxUses, invite.ExpiresAt, department, string(roles), invite.CreatedBy, t, departmentID).Scan(&id)
	if err != nil {
		return 0, err
	}
	return id, tx.Commit()
}

func (s *Store) ListInvites(ctx context.Context) ([]*Invite, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+inviteColumns+" FROM invites ORDER BY id DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Invite
	for rows.Next() {
		iv := &Invite{}
		var expires, lastUsed, revoked sql.NullTime
		var roles sql.NullString
		if err := rows.Scan(&iv.ID, &iv.Note, &iv.MaxUses, &iv.UsedCount, &expires, &iv.PresetDepartment,
			&roles, &iv.CreatedBy, &iv.CreatedAt, &lastUsed, &revoked, &iv.PresetDepartmentID); err != nil {
			return nil, err
		}
		if expires.Valid {
			iv.ExpiresAt = &expires.Time
		}
		if lastUsed.Valid {
			iv.LastUsedAt = &lastUsed.Time
		}
		if revoked.Valid {
			iv.RevokedAt = &revoked.Time
		}
		if roles.Valid && roles.String != "" {
			_ = json.Unmarshal([]byte(roles.String), &iv.PresetRoleIDs)
		}
		out = append(out, iv)
	}
	return out, rows.Err()
}

// RevokeInvite 作废一条邀请；已兑换的不受影响。
func (s *Store) RevokeInvite(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "UPDATE invites SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", now(), id)
	return err
}

var (
	ErrInviteInvalid = errors.New("邀请码无效或已作废")
	ErrInviteExpired = errors.New("邀请码已过期")
	ErrInviteUsedUp  = errors.New("邀请码的使用次数已用完")
)

// RedeemInvite 在一个事务里校验并消耗邀请码、创建用户、分配角色。
// 校验与计数用 SELECT ... FOR UPDATE 防并发超用；用户名冲突返回 ErrDuplicate。
// 邀请预设的角色为空时用 roleIDs 参数（调用方给默认 member）。
func (s *Store) RedeemInvite(ctx context.Context, codeHash string, u *User, roleIDs []int64, policy any, checkRoles func([]*Role) error) (*Invite, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var iv Invite
	var expires, lastUsed, revoked sql.NullTime
	var roles sql.NullString
	err = tx.QueryRowContext(ctx, "SELECT "+inviteColumns+" FROM invites WHERE code_hash = $1 FOR UPDATE", codeHash).
		Scan(&iv.ID, &iv.Note, &iv.MaxUses, &iv.UsedCount, &expires, &iv.PresetDepartment,
			&roles, &iv.CreatedBy, &iv.CreatedAt, &lastUsed, &revoked, &iv.PresetDepartmentID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrInviteInvalid
	}
	if err != nil {
		return nil, err
	}
	if revoked.Valid {
		return nil, ErrInviteInvalid
	}
	if expires.Valid && now().After(expires.Time) {
		return nil, ErrInviteExpired
	}
	if iv.MaxUses > 0 && iv.UsedCount >= iv.MaxUses {
		return nil, ErrInviteUsedUp
	}
	if roles.Valid && roles.String != "" {
		if err := json.Unmarshal([]byte(roles.String), &iv.PresetRoleIDs); err != nil {
			return nil, err
		}
	}
	if len(iv.PresetRoleIDs) > 0 {
		roleIDs = iv.PresetRoleIDs
	}
	roleIDs = slices.Clone(roleIDs)
	slices.Sort(roleIDs)
	roleIDs = slices.Compact(roleIDs)
	if _, err := getSettingJSON(ctx, tx, AdminPolicySetting, policy); err != nil {
		return nil, err
	}
	var assigned []*Role
	for _, id := range roleIDs {
		role, err := s.getRole(ctx, tx, id)
		if errors.Is(err, ErrNotFound) {
			return nil, ErrInviteInvalid
		}
		if err != nil {
			return nil, err
		}
		assigned = append(assigned, role)
	}
	if err := checkRoles(assigned); err != nil {
		return nil, err
	}

	t := now()
	if err := createInvitedUser(ctx, tx, u, &iv); err != nil {
		return nil, err
	}
	if err := insertUserRoles(ctx, tx, u.ID, roleIDs); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE invites SET used_count = used_count + 1, last_used_at = $1 WHERE id = $2", t, iv.ID); err != nil {
		return nil, err
	}
	iv.UsedCount++
	used := t
	iv.LastUsedAt = &used
	return &iv, tx.Commit()
}
