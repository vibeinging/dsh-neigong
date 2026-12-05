package api

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	defaultTrialBudgetFen = int64(500) // 每人默认 ¥5.00
	trialCodeAlphabet     = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
)

var trialCodeUserSafeRe = regexp.MustCompile(`[^a-z0-9]`)

func generateTrialCode() (string, error) {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	chars := make([]byte, 8)
	for i, b := range buf {
		chars[i] = trialCodeAlphabet[int(b)%len(trialCodeAlphabet)]
	}
	return fmt.Sprintf("XH-%s-%s", string(chars[:4]), string(chars[4:])), nil
}

func (s *Server) requireTrialAdmin(w http.ResponseWriter, r *http.Request) bool {
	if s.opts.DemoSite == nil || s.opts.DemoSite.TrialAdminToken == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return false
	}
	got := strings.TrimSpace(r.Header.Get("X-Demo-Trial-Admin-Token"))
	if got == "" {
		if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(auth, "Bearer ") {
			got = strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		}
	}
	if subtle.ConstantTimeCompare([]byte(got), []byte(s.opts.DemoSite.TrialAdminToken)) != 1 {
		writeErr(w, http.StatusForbidden, "无效的体验码管理令牌")
		return false
	}
	return true
}

// GET /demo/wechat-qr.png：提供体验站加群领体验码的微信二维码图片。
func (s *Server) handleDemoWechatQR(w http.ResponseWriter, r *http.Request) {
	if s.opts.DemoSite == nil || s.opts.DemoSite.WechatQRPath == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	data, err := os.ReadFile(s.opts.DemoSite.WechatQRPath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// POST /api/auth/trial-login：桌面端输入专属体验码登录。
// 一码一号：首次核销自动创建独立普通员工账号（绑定该体验码的 budget_fen，默认 ¥5.00）并分配星河科技主部门（自动获得 6 大应用）；
// 重复输入同一体验码始终复用同一个账号与累计消费余额，绝不重复发预算。
func (s *Server) handleTrialLogin(w http.ResponseWriter, r *http.Request) {
	if s.opts.DemoSite == nil || !s.opts.DemoSite.TrialCodeRequired {
		writeErr(w, http.StatusNotFound, "当前站点未开启体验码准入模式")
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	code := store.NormalizeTrialCode(req.Code)
	ip := clientIP(r)
	if s.limiter.lockedLogin(ip, "trial:"+code) {
		writeErr(w, http.StatusTooManyRequests, "尝试次数过多，请 15 分钟后再试")
		return
	}
	if len(code) < 4 || len(code) > 40 {
		s.limiter.failLogin(ip, "trial:"+code)
		writeErr(w, http.StatusUnauthorized, "请输入有效的专属体验码（微信扫码加群获取）")
		return
	}
	tc, err := s.store.GetDemoTrialCode(r.Context(), code)
	if errors.Is(err, store.ErrNotFound) {
		s.limiter.failLogin(ip, "trial:"+code)
		writeErr(w, http.StatusUnauthorized, "体验码不存在或输入有误，请核对或微信扫码加群领取")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if tc.Revoked {
		writeErr(w, http.StatusForbidden, "该体验码已停用，请联系群内顾问")
		return
	}
	if tc.ExpiresAt != nil && tc.ExpiresAt.Before(time.Now()) {
		writeErr(w, http.StatusForbidden, "该体验码已过期，请联系群内顾问重新获取")
		return
	}

	var u *store.User
	if tc.UserID != nil {
		u, err = s.store.GetUser(r.Context(), *tc.UserID)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if u.Disabled {
			writeErr(w, http.StatusForbidden, "该体验账号已停用，请联系群内顾问")
			return
		}
	} else {
		u, err = s.provisionTrialUser(r, tc)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
	}

	s.limiter.resetLogin(ip, "trial:"+code)
	if err := s.store.TouchLogin(r.Context(), u.ID); err != nil {
		s.log.Warn("记录登录时间失败", "err", err)
	}
	s.auditAs(r, u, auditLogin, u.Username, map[string]any{"via": "trial_code", "code": tc.Code, "label": tc.Label})
	s.demoStat("trial_login", tc.Code)
	s.startPasswordSession(w, r, u, true)
}

func (s *Server) provisionTrialUser(r *http.Request, tc *store.DemoTrialCode) (*store.User, error) {
	ctx := r.Context()
	member, err := s.store.GetRoleByCode(ctx, rbac.RoleMember)
	if err != nil && !notFound(err) {
		return nil, err
	}
	var roleIDs []int64
	if member != nil {
		roleIDs = []int64{member.ID}
	}

	clean := trialCodeUserSafeRe.ReplaceAllString(strings.ToLower(tc.Code), "")
	if len(clean) > 12 {
		clean = clean[len(clean)-12:]
	}
	if clean == "" {
		clean = strings.ToLower(secret.Token()[:8])
	}
	username := "trial_" + clean
	if _, err := s.store.GetUserByUsername(ctx, username); err == nil {
		username = fmt.Sprintf("trial_%s_%s", clean, strings.ToLower(secret.Token()[:4]))
	}
	displayName := strings.TrimSpace(tc.Label)
	if displayName == "" {
		suffix := clean
		if len(suffix) > 4 {
			suffix = suffix[len(suffix)-4:]
		}
		displayName = "体验客户 " + strings.ToUpper(suffix)
	}
	hash, err := HashPassword(secret.Token() + "Aa1!")
	if err != nil {
		return nil, err
	}

	deptName := "体验客户"
	var primaryDeptID int64
	if depts, err := s.store.OrganizationDepartments(ctx); err == nil && len(depts) > 0 {
		chosen := depts[0]
		for _, d := range depts {
			if strings.Contains(d.Name, "IT") || strings.Contains(d.Name, "研发") {
				chosen = d
				break
			}
		}
		deptName = chosen.Name
		primaryDeptID = chosen.ID
	}

	budget := tc.BudgetFen
	u := &store.User{
		Username:            username,
		DisplayName:         displayName,
		Department:          deptName,
		AccountType:         store.AccountHuman,
		AuthSource:          store.AuthLocal,
		PasswordHash:        hash,
		MonthlyTokenLimit:   nil, // 按客户实际费用预算（默认 ¥5.00）精准封顶
		MonthlyCostLimitFen: &budget,
		QuotaExpiresAt:      tc.ExpiresAt,
	}
	if err := s.store.CreateUserWithRoles(ctx, u, roleIDs, nil); err != nil {
		return nil, err
	}
	if primaryDeptID > 0 {
		_ = s.store.SetAppointments(ctx, u.ID, []rbac.Appointment{{
			DepartmentID: primaryDeptID,
			IsPrimary:    true,
			IsLead:       false,
			CanReview:    false,
			Title:        "体验客户",
		}})
	}

	boundUID, won, err := s.store.BindDemoTrialCodeUser(ctx, tc.Code, u.ID)
	if err != nil {
		return nil, err
	}
	if !won && boundUID != u.ID {
		// 并发核销：停用刚建的重复账号并复用胜出者
		disabled := true
		_ = s.store.UpdateUser(ctx, u.ID, store.UserPatch{Disabled: &disabled})
		return s.store.GetUser(ctx, boundUID)
	}
	return u, nil
}

// GET /api/demo/trial-codes（私密运维令牌鉴权）
func (s *Server) handleListDemoTrialCodes(w http.ResponseWriter, r *http.Request) {
	if !s.requireTrialAdmin(w, r) {
		return
	}
	items, err := s.store.ListDemoTrialCodes(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"codes": items})
}

// POST /api/demo/trial-codes（私密运维令牌鉴权：单个或批量签发体验码）
func (s *Server) handleCreateDemoTrialCodes(w http.ResponseWriter, r *http.Request) {
	if !s.requireTrialAdmin(w, r) {
		return
	}
	var req struct {
		Code        string `json:"code"`
		Label       string `json:"label"`
		BudgetFen   *int64 `json:"budget_fen"`
		Count       int    `json:"count"`
		ExpiresDays int    `json:"expires_days"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	budgetFen := defaultTrialBudgetFen
	if req.BudgetFen != nil {
		if *req.BudgetFen < 0 {
			writeErr(w, http.StatusBadRequest, "budget_fen 不能为负数")
			return
		}
		budgetFen = *req.BudgetFen
	}
	count := req.Count
	if count <= 0 {
		count = 1
	}
	if count > 50 {
		writeErr(w, http.StatusBadRequest, "单次最多生成 50 个体验码")
		return
	}
	var expiresAt *time.Time
	if req.ExpiresDays > 0 {
		t := time.Now().UTC().AddDate(0, 0, req.ExpiresDays)
		expiresAt = &t
	}

	created := make([]*store.DemoTrialCode, 0, count)
	for i := 0; i < count; i++ {
		code := store.NormalizeTrialCode(req.Code)
		if code == "" || count > 1 {
			var err error
			code, err = generateTrialCode()
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
		}
		label := strings.TrimSpace(req.Label)
		if count > 1 && label != "" {
			label = fmt.Sprintf("%s #%d", label, i+1)
		}
		item, err := s.store.CreateDemoTrialCode(r.Context(), code, label, budgetFen, expiresAt)
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "体验码已存在，请换一个或留空自动生成")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		created = append(created, item)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"codes": created})
}

// PATCH /api/demo/trial-codes/{code}（私密运维令牌鉴权：给客户扩容预算、改备注或吊销）
func (s *Server) handleUpdateDemoTrialCode(w http.ResponseWriter, r *http.Request) {
	if !s.requireTrialAdmin(w, r) {
		return
	}
	code := r.PathValue("code")
	var req struct {
		BudgetFen *int64  `json:"budget_fen"`
		Revoked   *bool   `json:"revoked"`
		Label     *string `json:"label"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.BudgetFen != nil && *req.BudgetFen < 0 {
		writeErr(w, http.StatusBadRequest, "budget_fen 不能为负数")
		return
	}
	updated, err := s.store.UpdateDemoTrialCode(r.Context(), code, req.BudgetFen, req.Revoked, req.Label)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "体验码不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}
