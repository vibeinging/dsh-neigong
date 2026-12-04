package api

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 邀请码注册（dsh-neigong 自有功能）：员工凭管理员发的邀请码在登录页自助注册。
// 库里只存邀请码的 sha256；明文只在生成时返回一次，注册成功即建立网页会话。
// 审计动作常量 auditInviteCreate/Redeem/Revoke 统一定义在 audit.go。

const inviteCodeGroupLen = 5

type inviteRoleError string

func (e inviteRoleError) Error() string { return string(e) }

const inviteAdminApproval inviteRoleError = "管理角色需要双人批准，请由管理员创建账号后提交角色审批"

// newInviteCode 生成 4 组 5 位十六进制的邀请码，形如 a1b2c-3d4e5-f6a7b-8c9d0，方便口头念与复制。
func newInviteCode() (string, error) {
	b := make([]byte, 10)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	h := strings.ToUpper(hex.EncodeToString(b))
	groups := make([]string, 0, 4)
	for i := 0; i < len(h); i += inviteCodeGroupLen {
		groups = append(groups, h[i:i+inviteCodeGroupLen])
	}
	return strings.Join(groups, "-"), nil
}

type registerReq struct {
	InviteCode  string `json:"invite_code"`
	Username    string `json:"username"`
	Password    string `json:"password"`
	DisplayName string `json:"display_name"`
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if browserRequest(r) {
		writeErr(w, http.StatusForbidden, "请在 PC 客户端使用邀请码注册")
		return
	}
	var req registerReq
	if !readJSON(w, r, &req) {
		return
	}
	code := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(req.InviteCode), " ", ""))
	username := strings.ToLower(strings.TrimSpace(req.Username))
	// 防爆破：按 IP 限流，同一把锁也罩住「猜用户名」的重复注册
	limiterKey := "register:" + clientIP(r)
	if s.limiter.locked(limiterKey) {
		writeErr(w, http.StatusTooManyRequests, "尝试次数过多，请 15 分钟后再试")
		return
	}
	if !usernameRe.MatchString(username) {
		writeErr(w, http.StatusBadRequest, "用户名只能包含小写字母、数字和 . _ -，2 到 64 个字符")
		return
	}
	hash, err := HashPassword(req.Password)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	name := strings.TrimSpace(req.DisplayName)
	if name == "" {
		name = username
	}
	member, err := s.store.GetRoleByCode(r.Context(), rbac.RoleMember)
	if err != nil && !notFound(err) {
		s.internalErr(w, r, err)
		return
	}
	var roleIDs []int64
	if member != nil {
		roleIDs = []int64{member.ID}
	}
	limit := int64(0)
	u := &store.User{Username: username, DisplayName: name, PasswordHash: hash, AuthSource: store.AuthLocal, MonthlyTokenLimit: &limit}
	var policy adminPolicy
	iv, err := s.store.RedeemInvite(r.Context(), secret.Hash(code), u, roleIDs, &policy, func(roles []*store.Role) error {
		msg, grantsAdmin := roleAssignmentProblem(policy, nil, roles)
		if msg != "" {
			return inviteRoleError(msg)
		}
		if grantsAdmin && policy.dual(DualRolesAssign) {
			return inviteAdminApproval
		}
		return nil
	})
	var roleErr inviteRoleError
	switch {
	case errors.Is(err, store.ErrInviteInvalid), errors.Is(err, store.ErrInviteExpired), errors.Is(err, store.ErrInviteUsedUp):
		s.limiter.fail(limiterKey)
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	case errors.Is(err, store.ErrDuplicate):
		writeErr(w, http.StatusBadRequest, "用户名已被使用，请换一个")
		return
	case errors.As(err, &roleErr):
		writeErr(w, http.StatusForbidden, roleErr.Error())
		return
	case err != nil:
		s.internalErr(w, r, err)
		return
	}
	s.auditAs(r, nil, auditInviteRedeem, u.Username, map[string]any{"invite_id": iv.ID, "department": u.Department})
	s.startDeviceSession(w, r, u)
}

// ---- 管理端：生成 / 列表 / 作废 ----

type createInviteReq struct {
	Note               string  `json:"note"`
	MaxUses            int     `json:"max_uses"`
	ExpiresHours       int     `json:"expires_hours"`
	PresetDepartment   string  `json:"preset_department"`
	PresetDepartmentID *int64  `json:"preset_department_id"`
	PresetRoleIDs      []int64 `json:"preset_role_ids"`
}

func (s *Server) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	var req createInviteReq
	if !readJSON(w, r, &req) {
		return
	}
	if req.MaxUses <= 0 {
		req.MaxUses = 1
	}
	if req.MaxUses > 1000 {
		writeErr(w, http.StatusBadRequest, "max_uses 最大 1000")
		return
	}
	var expiresAt *time.Time
	if req.ExpiresHours > 0 {
		t := time.Now().UTC().Add(time.Duration(req.ExpiresHours) * time.Hour)
		expiresAt = &t
	}
	req.PresetRoleIDs = dedupe(req.PresetRoleIDs)
	// 预设角色与直接分配角色是同一件事，走同样的防提权检查
	if len(req.PresetRoleIDs) > 0 && !currentAccess(r).Has(rbac.RolesManage) {
		writeErr(w, http.StatusForbidden, "预设角色需要「管理角色与权限」权限")
		return
	}
	if len(req.PresetRoleIDs) > 0 {
		if msg, ok := s.checkGrantable(r, req.PresetRoleIDs); !ok {
			writeErr(w, http.StatusForbidden, msg)
			return
		}
	}
	roleIDs := req.PresetRoleIDs
	if len(roleIDs) == 0 {
		member, err := s.store.GetRoleByCode(r.Context(), rbac.RoleMember)
		if err != nil && !notFound(err) {
			s.internalErr(w, r, err)
			return
		}
		if member != nil {
			roleIDs = []int64{member.ID}
		}
	}
	policy := s.adminPolicy(r.Context())
	msg, grantsAdmin, err := s.roleChangeProblem(r.Context(), policy, currentUser(r).ID, 0, &rbac.Access{}, roleIDs)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if msg != "" {
		writeErr(w, http.StatusForbidden, msg)
		return
	}
	if grantsAdmin && policy.dual(DualRolesAssign) {
		writeErr(w, http.StatusForbidden, inviteAdminApproval.Error())
		return
	}
	code, err := newInviteCode()
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	viewer := currentUser(r)
	id, err := s.store.CreateInviteWithPreset(r.Context(), secret.Hash(code), store.Invite{
		Note: strings.TrimSpace(req.Note), MaxUses: req.MaxUses, ExpiresAt: expiresAt, PresetDepartment: req.PresetDepartment,
		PresetDepartmentID: req.PresetDepartmentID, PresetRoleIDs: req.PresetRoleIDs, CreatedBy: viewer.ID,
	})
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, auditInviteCreate, code[:inviteCodeGroupLen]+"…", map[string]any{
		"id": id, "max_uses": req.MaxUses, "expires_hours": req.ExpiresHours,
		"preset_department": req.PresetDepartment, "preset_department_id": req.PresetDepartmentID, "preset_role_ids": req.PresetRoleIDs,
	})
	invites, err := s.store.ListInvites(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var iv *store.Invite
	for _, v := range invites {
		if v.ID == id {
			iv = v
			break
		}
	}
	// 明文邀请码只在这里返回一次
	writeJSON(w, http.StatusCreated, map[string]any{"code": code, "invite": iv})
}

func (s *Server) handleListInvites(w http.ResponseWriter, r *http.Request) {
	invites, err := s.store.ListInvites(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"invites": invites})
}

func (s *Server) handleRevokeInvite(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.store.RevokeInvite(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditInviteRevoke, "", map[string]any{"id": id})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
