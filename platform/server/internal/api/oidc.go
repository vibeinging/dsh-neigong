package api

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/feishu"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/oidc"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// OIDC 登录：和 LDAP 并列，员工在登录页点「用企业统一登录」跳到 IdP，回来时按声明建号、同步资料与角色。
// 配置单独存一行设置（里面有 client secret），声明 → 角色映射沿用 LDAP 组映射的做法。

const (
	oidcSettingsKey = "oidc"
	oidcStateCookie = "dsh_ent_oidc"
	oidcCallback    = "/api/auth/oidc/callback"
	oidcStateTTL    = 10 * time.Minute
)

type oidcStored struct {
	oidc.Config
	ClientSecretEnc string `json:"clientSecretEnc,omitempty"`
	// 飞书回调的 Encrypt Key，同样加密保存
	FeishuEncryptKeyEnc string `json:"feishuEncryptKeyEnc,omitempty"`
	// 飞书回调的 Verification Token：只写 AES-GCM 密文
	FeishuVerificationTokenEnc string `json:"feishuVerificationTokenEnc,omitempty"`
	// 兼容旧版明文存法：仅在读路径生效，下次保存时迁移至上面的密文槽
	FeishuVerificationTokenLegacy string `json:"feishuVerificationToken,omitempty"`
}

func (s *Server) loadOIDC(ctx context.Context) (*oidc.Config, error) {
	st := oidcStored{Config: *oidc.Defaults()}
	if _, err := s.store.GetSettingJSON(ctx, oidcSettingsKey, &st); err != nil {
		return nil, err
	}
	if st.RoleMappings == nil {
		st.RoleMappings = []oidc.RoleMapping{}
	}
	cfg := st.Config
	if st.ClientSecretEnc != "" {
		raw, err := base64.StdEncoding.DecodeString(st.ClientSecretEnc)
		if err != nil {
			return nil, err
		}
		pw, err := s.box.Open(raw)
		if err != nil {
			return nil, fmt.Errorf("解密 OIDC client secret（主密钥是否换过？）: %w", err)
		}
		cfg.ClientSecret = string(pw)
	}
	if st.FeishuEncryptKeyEnc != "" {
		raw, err := base64.StdEncoding.DecodeString(st.FeishuEncryptKeyEnc)
		if err != nil {
			return nil, err
		}
		key, err := s.box.Open(raw)
		if err != nil {
			return nil, fmt.Errorf("解密飞书 Encrypt Key（主密钥是否换过？）: %w", err)
		}
		cfg.FeishuEncryptKey = string(key)
	}
	if st.FeishuVerificationTokenEnc != "" {
		raw, err := base64.StdEncoding.DecodeString(st.FeishuVerificationTokenEnc)
		if err != nil {
			return nil, err
		}
		token, err := s.box.Open(raw)
		if err != nil {
			return nil, fmt.Errorf("解密飞书 Verification Token（主密钥是否换过？）: %w", err)
		}
		cfg.FeishuVerificationToken = string(token)
	} else {
		cfg.FeishuVerificationToken = st.FeishuVerificationTokenLegacy
	}
	return &cfg, nil
}

func (s *Server) saveOIDC(ctx context.Context, cfg *oidc.Config, userID int64) error {
	st := oidcStored{Config: *cfg}
	if cfg.ClientSecret != "" {
		sealed, err := s.box.Seal([]byte(cfg.ClientSecret))
		if err != nil {
			return err
		}
		st.ClientSecretEnc = base64.StdEncoding.EncodeToString(sealed)
	}
	if cfg.FeishuEncryptKey != "" {
		sealed, err := s.box.Seal([]byte(cfg.FeishuEncryptKey))
		if err != nil {
			return err
		}
		st.FeishuEncryptKeyEnc = base64.StdEncoding.EncodeToString(sealed)
	}
	if cfg.FeishuVerificationToken != "" {
		sealed, err := s.box.Seal([]byte(cfg.FeishuVerificationToken))
		if err != nil {
			return err
		}
		st.FeishuVerificationTokenEnc = base64.StdEncoding.EncodeToString(sealed)
	}
	return s.store.PutSettingJSON(ctx, oidcSettingsKey, st, userID)
}

func (s *Server) oidcEnabled(ctx context.Context) (*oidc.Config, bool) {
	cfg, err := s.loadOIDC(ctx)
	if err != nil || !cfg.Enabled || cfg.Issuer == "" || cfg.ClientID == "" {
		return nil, false
	}
	return cfg, true
}

func (s *Server) oidcHTTP() *oidc.Client {
	s.oidcOnce.Do(func() {
		hc := s.opts.OIDCClient
		if hc == nil {
			hc = &http.Client{Timeout: 15 * time.Second, Transport: s.opts.DemoSite.guard(&http.Transport{Proxy: http.ProxyFromEnvironment})}
		}
		s.oidcClient = oidc.NewClient(hc)
	})
	return s.oidcClient
}

func (s *Server) oidcRedirect(r *http.Request) string { return s.publicBase(r) + oidcCallback }

// ---- 管理接口 ----

type oidcView struct {
	oidc.Config
	ClientSecretSet bool `json:"clientSecretSet"`
	// 飞书 Encrypt Key / Verification Token 只告诉页面填没填，不回显
	FeishuEncryptKeySet        bool   `json:"feishuEncryptKeySet"`
	FeishuVerificationTokenSet bool   `json:"feishuVerificationTokenSet"`
	RedirectURI                string `json:"redirectUri"`
}

// GET /api/admin/auth/oidc
func (s *Server) handleGetOIDC(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.loadOIDC(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, oidcView{
		Config:                     *cfg,
		ClientSecretSet:            cfg.ClientSecret != "",
		FeishuEncryptKeySet:        cfg.FeishuEncryptKey != "",
		FeishuVerificationTokenSet: cfg.FeishuVerificationToken != "",
		RedirectURI:                s.oidcRedirect(r),
	})
}

// oidcInput：clientSecret / 飞书密钥字段不传表示沿用已存的，传空串表示清除。
type oidcInput struct {
	oidc.Config
	ClientSecret               *string `json:"clientSecret"`
	FeishuEncryptKey           *string `json:"feishuEncryptKey"`
	FeishuEncryptKeySet        *bool   `json:"feishuEncryptKeySet"`
	FeishuVerificationToken    *string `json:"feishuVerificationToken"`
	FeishuVerificationTokenSet *bool   `json:"feishuVerificationTokenSet"`
	// 只读字段，页面会原样带回来
	ClientSecretSet *bool   `json:"clientSecretSet"`
	RedirectURI     *string `json:"redirectUri"`
}

func (s *Server) resolveOIDCInput(ctx context.Context, in *oidcInput) (*oidc.Config, string, error) {
	cfg := in.Config
	var cur *oidc.Config
	loadCur := func() (*oidc.Config, error) {
		if cur != nil {
			return cur, nil
		}
		c, err := s.loadOIDC(ctx)
		if err != nil {
			return nil, err
		}
		cur = c
		return cur, nil
	}
	if in.ClientSecret != nil {
		cfg.ClientSecret = strings.TrimSpace(*in.ClientSecret)
	} else {
		c, err := loadCur()
		if err != nil {
			return nil, "", err
		}
		cfg.ClientSecret = c.ClientSecret
	}
	if in.FeishuEncryptKey != nil {
		cfg.FeishuEncryptKey = strings.TrimSpace(*in.FeishuEncryptKey)
	} else {
		c, err := loadCur()
		if err != nil {
			return nil, "", err
		}
		cfg.FeishuEncryptKey = c.FeishuEncryptKey
	}
	if in.FeishuVerificationToken != nil {
		cfg.FeishuVerificationToken = strings.TrimSpace(*in.FeishuVerificationToken)
	} else {
		c, err := loadCur()
		if err != nil {
			return nil, "", err
		}
		cfg.FeishuVerificationToken = c.FeishuVerificationToken
	}
	if msg := cfg.Validate(); msg != "" {
		return nil, msg, nil
	}
	return &cfg, "", nil
}

// PUT /api/admin/auth/oidc
func (s *Server) handlePutOIDC(w http.ResponseWriter, r *http.Request) {
	var in oidcInput
	if !readJSON(w, r, &in) {
		return
	}
	cfg, msg, err := s.resolveOIDCInput(r.Context(), &in)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	cur, err := s.loadOIDC(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 和 LDAP 一样：声明 → 角色映射等于给一批人授权，要有「管理角色」权限且只能映射自己能授予的角色
	if !slices.Equal(cur.RoleMappings, cfg.RoleMappings) {
		if !currentAccess(r).Has(rbac.RolesManage) {
			writeErr(w, http.StatusForbidden, "修改组与角色的映射需要「管理角色与权限」权限")
			return
		}
		if msg, ok := s.checkGrantable(r, cfg.ManagedRoles()); !ok {
			writeErr(w, http.StatusForbidden, msg)
			return
		}
		toMap := func(ms []oidc.RoleMapping) []roleMapping {
			out := make([]roleMapping, 0, len(ms))
			for _, m := range ms {
				out = append(out, roleMapping{Group: m.Group, RoleID: m.RoleID})
			}
			return out
		}
		if msg, status, err := s.roleMappingProblem(r.Context(), toMap(cur.RoleMappings), toMap(cfg.RoleMappings)); err != nil {
			s.internalErr(w, r, err)
			return
		} else if msg != "" {
			writeErr(w, status, msg)
			return
		}
	}
	if err := s.saveOIDC(r.Context(), cfg, currentUser(r).ID); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditOIDCUpdate, cfg.Issuer, map[string]any{"enabled": cfg.Enabled, "mappings": len(cfg.RoleMappings), "secret_changed": in.ClientSecret != nil})
	s.handleGetOIDC(w, r)
}

// POST /api/admin/auth/oidc/test：用页面上还没保存的配置读一次发现配置与公钥。
func (s *Server) handleTestOIDC(w http.ResponseWriter, r *http.Request) {
	var in oidcInput
	if !readJSON(w, r, &in) {
		return
	}
	cfg, msg, err := s.resolveOIDCInput(r.Context(), &in)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	if cfg.Issuer == "" {
		writeErr(w, http.StatusBadRequest, "请先填 Issuer")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	p, err := s.oidcHTTP().Discover(ctx, cfg.Issuer)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "provider": p, "redirectUri": s.oidcRedirect(r)})
}

// ---- 登录流程 ----

type oidcPending struct {
	State    string    `json:"s"`
	Nonce    string    `json:"n"`
	Verifier string    `json:"v"`
	Next     string    `json:"x"`
	Exp      time.Time `json:"e"`
}

// oidcStates 记录已消费的 state，防止同一实例内被重放；实际状态同时加密封存在 HttpOnly Cookie 里，
// 多副本部署或滚动重启时仍能无缝完成正在进行中的 OIDC 回调。
type oidcStates struct {
	mu   sync.Mutex
	used map[string]time.Time
}

func (o *oidcStates) consumeOnce(state string, exp time.Time) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.used == nil {
		o.used = map[string]time.Time{}
	}
	now := time.Now()
	if len(o.used) > 4096 {
		for k, until := range o.used {
			if now.After(until) {
				delete(o.used, k)
			}
		}
	}
	if until, exists := o.used[state]; exists && now.Before(until) {
		return false
	}
	o.used[state] = exp
	return true
}

func (s *Server) sealOIDCState(p oidcPending) (string, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	sealed, err := s.box.Seal(raw)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (s *Server) openOIDCState(cookieVal string) (oidcPending, bool) {
	var p oidcPending
	raw, err := base64.RawURLEncoding.DecodeString(cookieVal)
	if err != nil {
		return p, false
	}
	plain, err := s.box.Open(raw)
	if err != nil {
		return p, false
	}
	if err := json.Unmarshal(plain, &p); err != nil {
		return p, false
	}
	if p.State == "" || !time.Now().Before(p.Exp) {
		return p, false
	}
	return p, true
}

func randString(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// safeNext 只允许站内相对路径，防止被拿来做开放重定向。
func safeNext(raw string) string {
	if strings.HasPrefix(raw, "/") && !strings.HasPrefix(raw, "//") && !strings.ContainsAny(raw, "\\\r\n\t") {
		return raw
	}
	return "/go"
}

// loginError 回到登录页并带上原因（登录页显示）。
func loginError(w http.ResponseWriter, r *http.Request, msg, next string) {
	query := "oidc_error=" + url.QueryEscape(msg)
	if next != "" && next != "/go" {
		query += "&next=" + url.QueryEscape(next)
	}
	http.Redirect(w, r, "/login?"+query, http.StatusFound)
}

// GET /api/auth/oidc/start?next=…：跳到 IdP 登录。
func (s *Server) handleOIDCStart(w http.ResponseWriter, r *http.Request) {
	next := safeNext(r.URL.Query().Get("next"))
	cfg, ok := s.oidcEnabled(r.Context())
	if !ok {
		loginError(w, r, "没有开启企业统一登录", next)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	p, err := s.oidcHTTP().Discover(ctx, cfg.Issuer)
	if err != nil {
		s.log.Warn("OIDC 发现配置读取失败", "err", err)
		loginError(w, r, "企业统一登录暂时不可用，请稍后再试或联系管理员", next)
		return
	}
	state, nonce, verifier := randString(24), randString(24), randString(48)
	sealed, err := s.sealOIDCState(oidcPending{State: state, Nonce: nonce, Verifier: verifier, Next: next, Exp: time.Now().Add(oidcStateTTL)})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 状态加密后放进 HttpOnly Cookie：回调时解封并比对 state，兼顾防 CSRF 与多副本/重启容错
	http.SetCookie(w, &http.Cookie{Name: oidcStateCookie, Value: sealed, Path: "/api/auth/oidc", MaxAge: int(oidcStateTTL.Seconds()), HttpOnly: true, Secure: s.opts.CookieSecure, SameSite: http.SameSiteLaxMode})
	http.Redirect(w, r, oidc.AuthCodeURL(p, cfg, s.oidcRedirect(r), state, nonce, verifier), http.StatusFound)
}

// GET /api/auth/oidc/callback?code=…&state=…
func (s *Server) handleOIDCCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	http.SetCookie(w, &http.Cookie{Name: oidcStateCookie, Value: "", Path: "/api/auth/oidc", MaxAge: -1, HttpOnly: true, Secure: s.opts.CookieSecure, SameSite: http.SameSiteLaxMode})
	state := q.Get("state")
	c, err := r.Cookie(oidcStateCookie)
	if state == "" || err != nil {
		loginError(w, r, "登录请求已失效，请重新登录", "")
		return
	}
	pending, ok := s.openOIDCState(c.Value)
	if !ok || pending.State != state || !s.oidcStates.consumeOnce(state, pending.Exp) {
		loginError(w, r, "登录请求已失效，请重新登录", "")
		return
	}
	if e := q.Get("error"); e != "" {
		loginError(w, r, "企业统一登录没有完成："+truncate(strings.TrimSpace(e+" "+q.Get("error_description")), 200), pending.Next)
		return
	}
	cfg, ok := s.oidcEnabled(r.Context())
	if !ok {
		loginError(w, r, "没有开启企业统一登录", pending.Next)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	cl := s.oidcHTTP()
	p, err := cl.Discover(ctx, cfg.Issuer)
	if err == nil {
		var claims oidc.Claims
		claims, err = cl.Exchange(ctx, p, cfg, s.oidcRedirect(r), q.Get("code"), pending.Verifier, pending.Nonce)
		if err == nil {
			s.finishOIDCLogin(w, r, cfg, cfg.Identity(claims), pending.Next)
			return
		}
	}
	s.log.Warn("OIDC 登录失败", "err", err)
	s.auditAs(r, nil, auditLoginFailed, "", map[string]any{"via": "oidc", "reason": truncate(err.Error(), 200)})
	loginError(w, r, "企业统一登录失败："+truncate(err.Error(), 200), pending.Next)
}

func (s *Server) finishOIDCLogin(w http.ResponseWriter, r *http.Request, cfg *oidc.Config, id oidc.Identity, next string) {
	// 飞书本体和其它 OIDC 身份源共用登录流程；给 open_id 加来源前缀，后续组织同步不会误伤其它 IdP 的 sub。
	if cfg.Preset == "feishu" && id.Subject != "" && !strings.HasPrefix(id.Subject, "feishu:") {
		id.Subject = feishu.ExternalSubject(id.Subject)
	}
	u, err := s.provisionOIDC(r.Context(), cfg, id)
	switch {
	case errors.Is(err, errNotProvisioned), errors.Is(err, errBadCredentials), errors.Is(err, errOIDCConflict), errors.Is(err, errOIDCIdentity), errors.Is(err, errOIDCNoSubject):
		s.auditAs(r, nil, auditLoginFailed, id.Username, map[string]any{"via": "oidc", "reason": err.Error()})
		loginError(w, r, err.Error(), next)
		return
	case err != nil:
		s.log.Error("OIDC 建号失败", "err", err)
		loginError(w, r, "登录失败，请联系管理员", next)
		return
	}
	a, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	empAuth := !consoleAdmin(a)
	if empAuth && !isEmployeeAuthNext(next) {
		loginError(w, r, consoleDenied, next)
		return
	}
	if err := s.store.TouchLogin(r.Context(), u.ID); err != nil {
		s.log.Warn("记录登录时间失败", "err", err)
	}
	s.auditAs(r, u, auditLogin, u.Username, map[string]any{"via": "oidc", "source": u.AuthSource})
	token := secret.Token()
	ttl := s.opts.SessionTTL
	if empAuth {
		token = employeeAuthSessionPrefix + token
		ttl = employeeAuthSessionTTL
	}
	if err := s.store.CreateSession(r.Context(), secret.Hash(token), u.ID, ttl); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.setSessionCookie(w, token, ttl, http.SameSiteLaxMode)
	http.Redirect(w, r, next, http.StatusFound)
}

func oidcIdentityIssuer(cfg *oidc.Config) string {
	issuer := strings.TrimRight(cfg.Issuer, "/")
	if cfg.Preset == "feishu" {
		// 飞书 open_id 的作用域是应用。同一签发地址的另一应用不能沿用绑定。
		return "feishu:" + cfg.ClientID + ":" + issuer
	}
	return issuer
}

var (
	errOIDCConflict  = errors.New("dsh-neigong 里已有同名的本地或 LDAP 账号，不能用企业统一登录；请联系管理员")
	errOIDCIdentity  = errors.New("这个账号在 dsh-neigong 里已绑定另一个企业身份，或旧绑定缺少签发方；请联系管理员核对后解除绑定")
	errOIDCNoSubject = errors.New("企业统一登录没有返回用户标识（sub），不能登录；请联系管理员")
)

// oidcUsername 把声明里的用户名变成 dsh-neigong 的用户名；邮箱形式的取 @ 前面一段。
func oidcUsername(raw string) string {
	name := strings.ToLower(strings.TrimSpace(raw))
	if !usernameRe.MatchString(name) {
		if i := strings.Index(name, "@"); i > 0 {
			name = name[:i]
		}
	}
	if !usernameRe.MatchString(name) {
		return ""
	}
	return name
}

// provisionOIDC 找到或建好账号，同步资料与映射的角色。规则与 LDAP 一致：
// 本地账号、LDAP 账号与机器人不能借 OIDC 登录；没开自动建号时只有预先建好的 OIDC 账号能登录。
func (s *Server) provisionOIDC(ctx context.Context, cfg *oidc.Config, id oidc.Identity) (*store.User, error) {
	if id.Subject == "" {
		return nil, errOIDCNoSubject
	}
	name := oidcUsername(id.Username)
	if name == "" {
		s.log.Warn("OIDC 声明里没有可用的用户名", "claim", cfg.UsernameClaim, "value", id.Username)
		return nil, errNotProvisioned
	}
	// 用户名声明会变，签发方和 sub 一起标识同一个身份；同时支持通过 user_identities 多身份源绑定将本地/LDAP 账号平滑接入 OIDC。
	issuer := oidcIdentityIssuer(cfg)
	var u *store.User
	linkedViaMultiSource := false
	if bySub, err := s.store.GetUserByOIDCIdentity(ctx, issuer, id.Subject); err != nil {
		if !notFound(err) {
			return nil, err
		}
	} else if bySub != nil {
		u = bySub
		if u.Username != name {
			s.log.Info("OIDC 用户名声明已变化，沿用已绑定 sub 的账号", "user", u.Username, "claim", name)
		}
	}
	if u == nil {
		acceptLinked := func(cand *store.User) bool {
			if cand == nil {
				return false
			}
			// OIDC 原生账号以 users.external_dn 为唯一权威，防止解绑重建后旧 sub 借多源表复活
			if cand.AuthSource == store.AuthOIDC {
				return cand.ExternalDN == id.Subject && cand.ExternalIssuer == issuer
			}
			return true
		}
		if byIdent, err := s.store.FindUserByExternalIdentity(ctx, "oidc", issuer, id.Subject); err == nil && acceptLinked(byIdent) {
			u = byIdent
			linkedViaMultiSource = true
		} else if err != nil && !notFound(err) {
			return nil, err
		} else if cfg.Preset == "feishu" {
			if byFeishu, err := s.store.FindUserByExternalIdentity(ctx, "feishu", issuer, id.Subject); err == nil && acceptLinked(byFeishu) {
				u = byFeishu
				linkedViaMultiSource = true
			} else if byFeishu2, err := s.store.FindUserByExternalIdentity(ctx, "feishu", "", id.Subject); err == nil && acceptLinked(byFeishu2) {
				u = byFeishu2
				linkedViaMultiSource = true
			}
		}
	}
	if u == nil {
		var err error
		u, err = s.store.GetUserByUsername(ctx, name)
		if err != nil && !notFound(err) {
			return nil, err
		}
	}
	if u != nil && (u.AccountType != store.AccountHuman || (!linkedViaMultiSource && u.AuthSource != store.AuthOIDC)) {
		return nil, errOIDCConflict
	}
	if u == nil {
		if !cfg.AutoCreate {
			return nil, errNotProvisioned
		}
		zero := int64(0)
		u = &store.User{Username: name, DisplayName: id.DisplayName, Department: id.Department, Email: id.Email,
			AuthSource: store.AuthOIDC, ExternalDN: id.Subject, ExternalIssuer: issuer, MonthlyTokenLimit: &zero}
		if err := s.store.CreateUser(ctx, u); err != nil {
			if !errors.Is(err, store.ErrDuplicate) {
				return nil, err
			}
			u, err = s.store.GetUserByOIDCIdentity(ctx, issuer, id.Subject)
			if notFound(err) {
				u, err = s.store.GetUserByUsername(ctx, name)
			}
			if err != nil {
				return nil, err
			}
		} else {
			roles := s.mappedRoles(ctx, cfg.ManagedRoles(), cfg.MatchRoles(id.Groups), nil)
			if member, err := s.store.GetRoleByCode(ctx, rbac.RoleMember); err == nil && !slices.Contains(cfg.ManagedRoles(), member.ID) {
				roles = dedupe(append(roles, member.ID))
			}
			if cfg.Preset == "feishu" {
				err = s.seedDirectoryRoles(ctx, u.ID, "feishu:"+cfg.ClientID, cfg.ManagedRoles(), cfg.MatchRoles(id.Groups))
			} else {
				err = s.store.SetUserRoles(ctx, u.ID, roles)
			}
			if err != nil {
				return nil, err
			}
			_ = s.store.UpsertUserIdentity(ctx, &store.UserIdentity{
				UserID:     u.ID,
				Provider:   "oidc",
				Issuer:     issuer,
				ExternalID: id.Subject,
				Username:   u.Username,
				Email:      u.Email,
			})
			s.log.Info("OIDC 用户首次登录，已创建账号", "user", name, "roles", roles)
			return s.store.GetUser(ctx, u.ID)
		}
	}
	// 账号按用户名找，认的却是 sub：用户名声明会变也会重名（邮箱前缀在另一个域重名、工号回收再分配），
	// 只按用户名认，后来的人会直接登进前一个人的账号。预先建好的账号还没有 sub，第一次登录时绑定。
	if u.AccountType != store.AccountHuman || (!linkedViaMultiSource && u.AuthSource != store.AuthOIDC) {
		return nil, errOIDCConflict
	}
	if !linkedViaMultiSource && u.ExternalDN != "" && (u.ExternalDN != id.Subject || u.ExternalIssuer != issuer) {
		s.log.Warn("OIDC 账号身份绑定不匹配，拒绝登录", "user", name)
		return nil, errOIDCIdentity
	}
	if u.Disabled {
		return nil, errBadCredentials
	}
	if !linkedViaMultiSource {
		if err := s.store.BindOIDCIdentity(ctx, u.ID, issuer, id.Subject); err != nil {
			if notFound(err) || errors.Is(err, store.ErrDuplicate) {
				return nil, errOIDCIdentity
			}
			return nil, err
		}
		_ = s.store.UpsertUserIdentity(ctx, &store.UserIdentity{
			UserID:     u.ID,
			Provider:   "oidc",
			Issuer:     issuer,
			ExternalID: id.Subject,
			Username:   u.Username,
			Email:      u.Email,
		})
	}
	var p store.UserPatch
	changed := false
	set := func(dst **string, cur, next string) {
		if next != "" && next != cur {
			*dst = &next
			changed = true
		}
	}
	set(&p.DisplayName, u.DisplayName, id.DisplayName)
	set(&p.Department, u.Department, id.Department)
	set(&p.Email, u.Email, id.Email)
	if changed {
		if err := s.store.UpdateUser(ctx, u.ID, p); err != nil {
			return nil, err
		}
	}
	if cfg.Preset == "feishu" {
		if id.Groups != nil {
			if err := s.store.SetDirectoryRoles(ctx, u.ID, "feishu:"+cfg.ClientID, cfg.MatchRoles(id.Groups)); err != nil {
				return nil, err
			}
		}
	} else if len(cfg.RoleMappings) > 0 {
		a, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		next := s.mappedRoles(ctx, cfg.ManagedRoles(), cfg.MatchRoles(id.Groups), a.RoleIDs)
		cur := dedupe(append([]int64{}, a.RoleIDs...))
		slices.Sort(cur)
		slices.Sort(next)
		if !slices.Equal(cur, next) {
			if err := s.store.SetUserRoles(ctx, u.ID, next); err != nil {
				return nil, err
			}
		}
	}
	return s.store.GetUser(ctx, u.ID)
}

// mappedRoles：保留不由映射管理的角色，映射管理的按这次的组重新决定；已删除的角色跳过。
func (s *Server) mappedRoles(ctx context.Context, managed, matched, current []int64) []int64 {
	exists := map[int64]bool{}
	if roles, err := s.store.ListRoles(ctx); err == nil {
		for _, r := range roles {
			exists[r.ID] = true
		}
	}
	out := []int64{}
	for _, id := range current {
		if !slices.Contains(managed, id) {
			out = append(out, id)
		}
	}
	for _, id := range matched {
		if exists[id] {
			out = append(out, id)
		}
	}
	return dedupe(out)
}
