package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 令牌自省：回答「这枚令牌现在还能不能用、属于谁、有哪些范围」。
//
//   - 带着令牌自己查自己（Authorization: Bearer，请求体不带 token）：任何令牌都可以；
//   - 替别人查（请求体里给 token）：要网页会话和令牌管理权限。不做任意令牌的探测口，
//     否则拿着一枚令牌就能反查别人的令牌是否有效。
//
// 只返回元数据，永远不返回令牌哈希或明文。查询不更新「最近使用」，也不续期——自省不是使用。

type introspectUser struct {
	ID          int64  `json:"id"`
	Username    string `json:"username"`
	Department  string `json:"department"`
	AccountType string `json:"account_type"`
}

type introspectResponse struct {
	// 令牌现在能不能用；不能用时 Reason 说明原因
	Active bool   `json:"active"`
	Reason string `json:"reason,omitempty"`
	// access（访问令牌）/ refresh（刷新令牌）
	Kind string `json:"kind"`
	// at:<id>；客户端短期令牌指向它的记账行
	TokenID string `json:"token_id,omitempty"`
	// dsh / third_party
	ClientKind string   `json:"client_kind,omitempty"`
	ClientName string   `json:"client_name,omitempty"`
	Prefix     string   `json:"prefix,omitempty"`
	Scopes     []string `json:"scopes,omitempty"`
	// 访问令牌本身到什么时候；会自动续期的令牌看 RefreshExpiresAt
	ExpiresAt        *time.Time `json:"expires_at"`
	RefreshExpiresAt *time.Time `json:"refresh_expires_at"`
	// 属于哪个 API 客户端
	APIClientID string          `json:"api_client_id,omitempty"`
	User        *introspectUser `json:"user,omitempty"`
}

func sortedScopes(set ScopeSet) []string {
	out := make([]string, 0, len(set))
	for scope := range set {
		out = append(out, scope)
	}
	slices.Sort(out)
	return out
}

func introspectUserOf(u *store.User) *introspectUser {
	if u == nil {
		return nil
	}
	return &introspectUser{ID: u.ID, Username: u.Username, Department: u.Department, AccountType: u.AccountType}
}

// POST /api/auth/introspect {token, token_type_hint?}
func (s *Server) handleIntrospect(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
		// RFC 7662 里可以带的提示；这里访问令牌和刷新令牌靠前缀就能分开，收下不用
		TokenTypeHint string `json:"token_type_hint"`
	}
	if r.ContentLength != 0 && !readOAuthBody(w, r, &req) {
		return
	}
	if raw := strings.TrimSpace(req.Token); raw != "" {
		s.requireUser(s.requirePerm(rbac.KeysManage)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			resp, err := s.introspectToken(r.Context(), raw)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			writeJSON(w, http.StatusOK, resp)
		}))).ServeHTTP(w, r)
		return
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || strings.TrimSpace(token) == "" {
		writeOAuthErr(w, http.StatusUnauthorized, "invalid_request", "带上 Authorization: Bearer 自己查自己；替别人查要在请求体里给 token，并且需要令牌管理权限")
		return
	}
	p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
	if err != nil {
		var be bearerError
		if !errors.As(err, &be) {
			s.internalErr(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, introspectResponse{Active: false, Reason: string(be)})
		return
	}
	writeJSON(w, http.StatusOK, s.introspectPrincipal(p))
}

// introspectPrincipal 是「令牌自己查自己」的结果，直接用 resolveBearer 已经解析好的主体。
func (s *Server) introspectPrincipal(p *Principal) introspectResponse {
	resp := introspectResponse{
		Active: true, ClientKind: p.ClientKind, ClientName: p.Client, Prefix: p.Prefix,
		Scopes: sortedScopes(p.Scopes), ExpiresAt: p.ExpiresAt, RefreshExpiresAt: p.RefreshExpiresAt,
		User: introspectUserOf(p.User),
	}
	switch {
	case p.TokenID > 0:
		resp.Kind, resp.TokenID = "access", "at:"+strconv.FormatInt(p.TokenID, 10)
	case p.Legacy == "npm":
		resp.Kind = "npm"
	case p.Legacy == "key":
		resp.Kind = "key"
		if p.LegacyID > 0 {
			resp.TokenID = "key:" + strconv.FormatInt(p.LegacyID, 10)
		}
	}
	if p.APIClientID > 0 {
		resp.APIClientID = "cl:" + strconv.FormatInt(p.APIClientID, 10)
	}
	return resp
}

// introspectToken 按明文令牌查状态（管理员用）。认访问令牌、客户端短期令牌和刷新令牌；别的按不存在处理。
func (s *Server) introspectToken(ctx context.Context, raw string) (*introspectResponse, error) {
	raw = strings.TrimSpace(raw)
	switch {
	case strings.HasPrefix(raw, accessTokenPrefix):
		return s.introspectAccess(ctx, secret.Hash(raw))
	case strings.HasPrefix(raw, refreshTokenPrefix):
		return s.introspectRefresh(ctx, secret.Hash(raw))
	}
	return &introspectResponse{Active: false, Reason: "not_found"}, nil
}

func (s *Server) introspectAccess(ctx context.Context, hash string) (*introspectResponse, error) {
	t, err := s.store.AccessTokenByHash(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return s.introspectClientSecret(ctx, hash)
	}
	if err != nil {
		return nil, err
	}
	if t.Source == store.SourceClient {
		// 记账行不是令牌：别把它的哈希对应的「令牌」说成有效
		return &introspectResponse{Active: false, Reason: "not_found"}, nil
	}
	u, err := s.store.GetUser(ctx, t.UserID)
	if err != nil {
		return nil, err
	}
	resp := &introspectResponse{
		Active: tokenAlive(t), Kind: "access", TokenID: "at:" + strconv.FormatInt(t.ID, 10),
		ClientKind: t.ClientKind, ClientName: t.ClientName, Prefix: t.Prefix, Scopes: nonNil(t.Scopes),
		ExpiresAt: t.ExpiresAt, RefreshExpiresAt: t.RefreshExpiresAt, User: introspectUserOf(u),
	}
	if !resp.Active {
		switch {
		case t.RevokedAt != nil:
			resp.Reason = "revoked"
		case u.Disabled:
			resp.Reason = "user_disabled"
		default:
			resp.Reason = "expired"
		}
	}
	return resp, nil
}

func (s *Server) introspectClientSecret(ctx context.Context, hash string) (*introspectResponse, error) {
	cs, err := s.store.ClientSecretByHash(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return &introspectResponse{Active: false, Reason: "not_found"}, nil
	}
	if err != nil {
		return nil, err
	}
	c, t := cs.APIClient, cs.Token
	u, err := s.store.GetUser(ctx, t.UserID)
	if err != nil {
		return nil, err
	}
	resp := &introspectResponse{
		Kind: "access", TokenID: "at:" + strconv.FormatInt(t.ID, 10), APIClientID: "cl:" + strconv.FormatInt(c.ID, 10),
		ClientKind: store.ClientKindThirdParty, ClientName: c.Name, Scopes: nonNil(t.Scopes),
		ExpiresAt: &cs.ExpiresAt, User: introspectUserOf(u),
	}
	switch {
	case c.DisabledAt != nil || t.RevokedAt != nil:
		resp.Reason = "revoked"
	case !cs.ExpiresAt.After(time.Now()):
		resp.Reason = "expired"
	case u.Disabled:
		resp.Reason = "user_disabled"
	default:
		resp.Active = true
	}
	return resp, nil
}

func (s *Server) introspectRefresh(ctx context.Context, hash string) (*introspectResponse, error) {
	rt, err := s.store.RefreshTokenByHash(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return &introspectResponse{Active: false, Reason: "not_found"}, nil
	}
	if err != nil {
		return nil, err
	}
	resp := &introspectResponse{Kind: "refresh", TokenID: "at:" + strconv.FormatInt(rt.AccessTokenID, 10)}
	switch {
	case rt.ReuseDetectedAt != nil:
		resp.Reason = "reuse_detected"
	case rt.RevokedAt != nil:
		resp.Reason = "revoked"
	case rt.RotatedAt != nil:
		resp.Reason = "rotated"
	case !rt.ExpiresAt.After(time.Now()):
		resp.Reason = "expired"
	default:
		resp.Active = true
	}
	return resp, nil
}
