package api

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// API 客户端（client_credentials）：企业系统、CI、自研 Agent 各一对 client_id / client_secret，
// 用凭据换一枚 1 小时的访问令牌，不用把某个人的长期令牌放进配置里。
//
//   - 以归属账号的身份调用；范围是「客户端登记的」∩「归属账号此刻有的」，权限收回去后下一枚令牌立即变窄；
//   - 换出来的令牌属于第三方（client_kind = third_party）：写操作始终要员工在网页上确认；
//   - 用量与审计记在客户端的记账行上，看得出是哪个系统在调。
//
// 失败一律 401 invalid_client，不说明是 client_id 不存在、secret 不对、客户端停用还是归属账号停用，
// 免得被用来探测登记信息。

// 客户端换出来的访问令牌活多久。client_credentials 不发刷新令牌：到期再换一枚就是了。
const clientTokenAccessTTL = time.Hour

type clientInput struct {
	Name              string   `json:"name"`
	OwnerUserID       int64    `json:"owner_user_id"`
	Scopes            []string `json:"scopes"`
	MonthlyTokenLimit *int64   `json:"monthly_token_limit"`
	AllowedModels     []string `json:"allowed_models"`
}

type clientView struct {
	ID                string     `json:"id"`
	ClientID          string     `json:"client_id"`
	Name              string     `json:"name"`
	OwnerID           int64      `json:"owner_user_id"`
	Username          string     `json:"username"`
	Department        string     `json:"department"`
	AccountType       string     `json:"account_type"`
	Scopes            []string   `json:"scopes"`
	MonthlyTokenLimit *int64     `json:"monthly_token_limit"`
	MonthUsed         int64      `json:"month_used"`
	AllowedModels     []string   `json:"allowed_models"`
	Disabled          bool       `json:"disabled"`
	LastUsedAt        *time.Time `json:"last_used_at"`
	LastIP            string     `json:"last_ip"`
	CreatedAt         time.Time  `json:"created_at"`
}

func clientViewOf(c *store.APIClient, used int64) clientView {
	return clientView{
		ID: "cl:" + strconv.FormatInt(c.ID, 10), ClientID: c.ClientID, Name: c.Name, OwnerID: c.OwnerID,
		Username: c.Username, Department: c.Department, AccountType: c.Account,
		Scopes: nonNil(c.Scopes), MonthlyTokenLimit: c.MonthlyTokenLimit, MonthUsed: used, AllowedModels: nonNil(c.AllowedModels),
		Disabled: c.DisabledAt != nil, LastUsedAt: c.LastUsedAt, LastIP: c.LastIP, CreatedAt: c.CreatedAt,
	}
}

func clientIDOf(id string) (int64, bool) {
	kind, raw, ok := strings.Cut(id, ":")
	n, err := strconv.ParseInt(raw, 10, 64)
	return n, ok && kind == "cl" && err == nil && n > 0
}

// accountingHash 是客户端记账行的 token_hash：不是任何令牌的哈希，所以记账行本身不能用来认证。
func accountingHash(clientID string) string { return secret.Hash("ent_ci_accounting:" + clientID) }

// GET /api/admin/clients
func (s *Server) handleListClients(w http.ResponseWriter, r *http.Request) {
	clients, err := s.store.ListAPIClients(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	used, err := s.store.ClientMonthUsage(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	out := []clientView{}
	for _, c := range clients {
		out = append(out, clientViewOf(c, used[c.ID]))
	}
	writeJSON(w, http.StatusOK, map[string]any{"clients": out})
}

// clientCreated 是登记客户端的响应。Secret 只在这一次响应里出现，之后谁也读不到。
type clientCreated struct {
	ClientID     string     `json:"client_id"`
	ClientSecret string     `json:"client_secret"`
	Info         clientView `json:"info"`
}

// clientSecretRotated 是更换 secret 的响应。
type clientSecretRotated struct {
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

// POST /api/admin/clients {name, owner_user_id, scopes, monthly_token_limit?, allowed_models?}
func (s *Server) handleCreateClient(w http.ResponseWriter, r *http.Request) {
	var req clientInput
	if !readJSON(w, r, &req) {
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || len([]rune(req.Name)) > 128 {
		writeErr(w, http.StatusBadRequest, "客户端名称必填，且不能超过 128 个字符")
		return
	}
	if req.OwnerUserID <= 0 {
		writeErr(w, http.StatusBadRequest, "请选择这个客户端以谁的账号调用")
		return
	}
	if req.MonthlyTokenLimit != nil && *req.MonthlyTokenLimit < 0 {
		writeErr(w, http.StatusBadRequest, "monthly_token_limit 不能为负数")
		return
	}
	owner, err := s.store.GetUser(r.Context(), req.OwnerUserID)
	if notFound(err) {
		writeErr(w, http.StatusBadRequest, "归属账号不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if owner.Disabled {
		writeErr(w, http.StatusBadRequest, "归属账号已停用")
		return
	}
	ownerAccess, err := s.store.UserAccess(r.Context(), owner.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if len(req.Scopes) == 0 {
		req.Scopes = []string{rbac.ScopeModels, rbac.ScopeRegistryRead, rbac.ScopeHub, rbac.ScopeConnections}
	}
	scopes, ok := validTokenScopes(ownerAccess, req.Scopes)
	if !ok {
		writeErr(w, http.StatusBadRequest, "scope 超出归属账号的权限，或包含暂不支持的 admin")
		return
	}
	secretPlain := apiClientSecretPrefix + secret.Token()
	c := &store.APIClient{
		ClientID: apiClientIDPrefix + secret.Token(), SecretHash: secret.Hash(secretPlain), Name: req.Name,
		OwnerID: owner.ID, Scopes: scopes, MonthlyTokenLimit: req.MonthlyTokenLimit, AllowedModels: req.AllowedModels,
		CreatedBy: currentUser(r).ID,
	}
	t := &store.AccessToken{
		UserID: owner.ID, Name: req.Name, Prefix: c.ClientID[:12], Scopes: scopes, ClientName: req.Name, ClientOS: "api-client",
		MonthlyTokenLimit: req.MonthlyTokenLimit, AllowedModels: req.AllowedModels, CreatedBy: currentUser(r).ID,
	}
	if err := s.store.CreateAPIClient(r.Context(), c, t, accountingHash(c.ClientID)); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditClientCreate, c.ClientID[:12], map[string]any{
		"id": c.ID, "owner_user_id": owner.ID, "scopes": scopes, "monthly_token_limit": req.MonthlyTokenLimit,
	})
	writeJSON(w, http.StatusCreated, clientCreated{ClientID: c.ClientID, ClientSecret: secretPlain, Info: clientViewOf(c, 0)})
}

// DELETE /api/admin/clients/{id}：停用。换出去的访问令牌随之全部失效。
func (s *Server) handleRevokeClient(w http.ResponseWriter, r *http.Request) {
	id, ok := clientIDOf(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusBadRequest, "客户端 id 格式不正确")
		return
	}
	c, err := s.store.APIClientByID(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "客户端不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if err := s.store.DisableAPIClient(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditClientRevoke, c.ClientID[:12], map[string]any{"id": c.ID, "owner_user_id": c.OwnerID})
	w.WriteHeader(http.StatusNoContent)
}

// POST /api/admin/clients/{id}/rotate：换一个 secret。旧的立刻失效，已经换出去的访问令牌不受影响。
func (s *Server) handleRotateClient(w http.ResponseWriter, r *http.Request) {
	id, ok := clientIDOf(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusBadRequest, "客户端 id 格式不正确")
		return
	}
	c, err := s.store.APIClientByID(r.Context(), id)
	if notFound(err) || (err == nil && c.DisabledAt != nil) {
		writeErr(w, http.StatusNotFound, "客户端不存在或已停用")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	secretPlain := apiClientSecretPrefix + secret.Token()
	if err := s.store.RotateAPIClientSecret(r.Context(), id, secret.Hash(secretPlain)); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditClientRotate, c.ClientID[:12], map[string]any{"id": c.ID})
	writeJSON(w, http.StatusOK, clientSecretRotated{ClientID: c.ClientID, ClientSecret: secretPlain})
}

// clientCredentials 是一次 client_credentials 请求里交上来的凭据。
type clientCredentials struct {
	GrantType    string `json:"grant_type"`
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

// readClientCredentials 接受三种交法：JSON、表单编码、HTTP Basic（client_id 作用户名、client_secret 作密码）。
// 按 OAuth 的写法用 Basic 时，凭据放在请求头里，请求体只剩 grant_type。
func readClientCredentials(w http.ResponseWriter, r *http.Request) (clientCredentials, bool) {
	var req clientCredentials
	if r.ContentLength != 0 && !readOAuthBody(w, r, &req) {
		return req, false
	}
	if user, pass, ok := r.BasicAuth(); ok {
		req.ClientID, req.ClientSecret = user, pass
	}
	return req, true
}

// clientTokenResponse 是凭据交换的响应，字段名沿用 OAuth 的约定。
type clientTokenResponse struct {
	AccessToken string   `json:"access_token"`
	TokenType   string   `json:"token_type"`
	ExpiresIn   int64    `json:"expires_in"`
	Scope       string   `json:"scope"`
	Scopes      []string `json:"scopes"`
	ClientID    string   `json:"client_id"`
	ClientName  string   `json:"client_name"`
	ClientKind  string   `json:"client_kind"`
	TokenID     string   `json:"token_id"`
}

// POST /api/auth/token：用 client_id 和 client_secret 换一枚访问令牌，grant_type 必须是 client_credentials。
func (s *Server) handleClientToken(w http.ResponseWriter, r *http.Request) {
	if !s.clientTokenRate.allow(clientIP(r)) {
		w.Header().Set("Retry-After", "60")
		writeOAuthErr(w, http.StatusTooManyRequests, "rate_limited", "请求过于频繁，请稍后再试")
		return
	}
	req, ok := readClientCredentials(w, r)
	if !ok {
		return
	}
	if req.GrantType != "client_credentials" {
		writeOAuthErr(w, http.StatusBadRequest, "unsupported_grant_type", "只支持 grant_type=client_credentials")
		return
	}
	invalid := func() { writeOAuthErr(w, http.StatusUnauthorized, "invalid_client", "客户端凭据无效") }
	c, err := s.store.APIClientByClientID(r.Context(), strings.TrimSpace(req.ClientID))
	if errors.Is(err, store.ErrNotFound) {
		invalid()
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// secret 不对也会走到哈希比较，耗时与对的时候一样
	if subtle.ConstantTimeCompare([]byte(secret.Hash(req.ClientSecret)), []byte(c.SecretHash)) != 1 || c.DisabledAt != nil {
		invalid()
		return
	}
	owner, err := s.store.GetUser(r.Context(), c.OwnerID)
	if notFound(err) || (err == nil && owner.Disabled) {
		invalid()
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 记账行被吊销（比如在令牌管理里被批量吊销）后不再签发
	accounting, err := s.store.AccessTokenByID(r.Context(), c.AccessTokenID)
	if notFound(err) || (err == nil && accounting.RevokedAt != nil) {
		invalid()
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	ownerAccess, err := s.store.UserAccess(r.Context(), owner.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	// 范围 = 客户端登记的 ∩ 归属账号此刻有的：管理员收回权限后，下一枚令牌立即变窄
	scopes, ok := validTokenScopes(ownerAccess, c.Scopes)
	if !ok || len(scopes) == 0 {
		writeOAuthErr(w, http.StatusForbidden, "insufficient_scope", "客户端登记的范围已超出归属账号当前的权限")
		return
	}
	plain := accessTokenPrefix + secret.Token()
	expires := time.Now().UTC().Add(clientTokenAccessTTL).Truncate(time.Millisecond)
	if err := s.store.InsertClientSecret(r.Context(), c.ID, secret.Hash(plain), expires, clientIP(r)); err != nil {
		s.internalErr(w, r, err)
		return
	}
	_ = s.store.TouchAPIClient(r.Context(), c.ID, clientIP(r))
	s.auditClientToken(r, owner, c, scopes, expires)
	writeJSON(w, http.StatusOK, clientTokenResponse{
		AccessToken: plain, TokenType: "Bearer", ExpiresIn: int64(clientTokenAccessTTL.Seconds()),
		Scope: strings.Join(scopes, " "), Scopes: scopes, ClientID: c.ClientID, ClientName: c.Name,
		ClientKind: store.ClientKindThirdParty, TokenID: "at:" + strconv.FormatInt(c.AccessTokenID, 10),
	})
}

// auditClientToken 记一次凭据交换。请求里没有网页会话，操作人记归属账号；明细里不放明文和哈希。
func (s *Server) auditClientToken(r *http.Request, owner *store.User, c *store.APIClient, scopes []string, expires time.Time) {
	id := owner.ID
	s.insertAudit(r, &store.AuditLog{
		Action: auditClientToken, Target: c.ClientID[:12], Via: "client", Client: c.Name, IP: clientIP(r),
		ActorID: &id, ActorName: owner.Username,
		Detail: map[string]any{"client_id": c.ID, "owner_user_id": owner.ID, "scopes": scopes, "expires_at": expires},
	})
}

// resolveClientSecret 识别 API 客户端换出来的短期令牌。只在令牌表里查不到时才被调用，热路径不受影响。
// 返回 (nil, nil) 表示这不是客户端令牌，调用方按原来的流程判断它为什么无效。
func (s *Server) resolveClientSecret(ctx context.Context, token, hash, ip string, clientHost []string) (*Principal, error) {
	cs, err := s.store.ClientSecretByHash(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	c, t := cs.APIClient, cs.Token
	switch {
	case !cs.ExpiresAt.After(time.Now()):
		return nil, tokenError(tokenExpired)
	case c.DisabledAt != nil || t.RevokedAt != nil:
		return nil, tokenError(tokenRevoked)
	}
	u, err := s.store.GetUser(ctx, t.UserID)
	if notFound(err) {
		return nil, tokenError(tokenInvalid)
	}
	if err != nil {
		return nil, err
	}
	if u.Disabled {
		return nil, tokenError(tokenInvalid)
	}
	account, err := s.store.UserAccess(ctx, u.ID)
	if err != nil {
		return nil, err
	}
	scopes := ScopeSet{}
	for _, scope := range t.Scopes {
		scopes[scope] = true
	}
	if cs.LastUsedAt == nil || cs.LastUsedAt.Before(time.Now().Add(-time.Minute)) {
		_ = s.store.TouchClientSecret(ctx, cs.ID)
		_ = s.store.TouchAPIClient(ctx, c.ID, ip)
		_ = s.store.TouchAccessToken(ctx, t.ID, ip, clientHost...)
	}
	expires := cs.ExpiresAt
	return &Principal{
		User: u, Access: rbac.ScopeFilter(account, t.Scopes), Scopes: scopes, TokenID: t.ID,
		Limit: t.MonthlyTokenLimit, Models: t.AllowedModels, Client: c.Name, Prefix: token[:min(12, len(token))],
		ExpiresAt: &expires, CanAdmin: rbac.HasAdminPerms(account), Account: account,
		ClientKind: store.ClientKindThirdParty, APIClientID: c.ID,
	}, nil
}

// writeOAuthErr 按 OAuth 的错误形状回包：error 与 error_description。
func writeOAuthErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]string{"error": code, "error_description": msg})
}
