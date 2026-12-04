package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	tokenRevoked = "token_revoked"
	tokenExpired = "token_expired"
	tokenInvalid = "token_invalid"
)

type bearerError string

func (e bearerError) Error() string { return string(e) }

type ScopeSet map[string]bool

func (s ScopeSet) Has(scope string) bool { return s[scope] }

type Principal struct {
	User      *store.User
	Access    *rbac.Access
	Scopes    ScopeSet
	TokenID   int64
	Legacy    string
	LegacyID  int64
	Limit     *int64
	Models    []string
	AdminLive bool
	// 账号本身有管理权限（与令牌当前有没有开管理模式无关）
	CanAdmin bool
	// 账号本身的权限（不按令牌范围收窄）；只用来决定给哪些说明性的东西（系统技能），不用来放行操作
	Account *rbac.Access
	// 管理模式到期时间；AdminLive 为 false 时无意义
	AdminUntil *time.Time
	Client     string
	Prefix     string
	ExpiresAt  *time.Time
	// 签发给哪类客户端（store.ClientKind*）：写操作确认只放行 Agent 终端
	ClientKind string
	// 这枚令牌属于哪个 API 客户端；0 表示不属于
	APIClientID int64
	// 最晚能续到什么时候（会自动续期的令牌）
	RefreshExpiresAt *time.Time
	slidingDays      *int
}

// tokenAlive 判断一枚令牌现在还能不能用。会自动续期的令牌看它最晚能续到什么时候：
// 访问令牌本身过期只是该刷新了，不算失效。
func tokenAlive(t *store.AccessToken) bool {
	if t.RevokedAt != nil {
		return false
	}
	if t.RefreshExpiresAt != nil {
		return t.RefreshExpiresAt.After(time.Now())
	}
	return t.ExpiresAt == nil || t.ExpiresAt.After(time.Now())
}

func (p *Principal) quota() *store.UserQuota {
	return &store.UserQuota{
		MonthlyTokenLimit:   p.User.MonthlyTokenLimit,
		MonthlyCostLimitFen: p.User.MonthlyCostLimitFen,
		AllowedModels:       p.User.AllowedModels,
		QuotaExpiresAt:      p.User.QuotaExpiresAt,
	}
}

func tokenError(code string) error { return bearerError(code) }

// 实际使用企业能力才续期。登录检查和目录轮询可以更新设备在线信息。
func (s *Server) recordTokenUse(r *http.Request, p *Principal) {
	if p == nil || p.TokenID == 0 || p.slidingDays == nil {
		return
	}
	if p.ExpiresAt != nil && !p.ExpiresAt.Before(time.Now().UTC().AddDate(0, 0, *p.slidingDays).Add(-time.Minute)) {
		return
	}
	if err := s.store.RenewAccessToken(r.Context(), p.TokenID); err != nil {
		s.log.Warn("续期设备令牌失败", "token_id", p.TokenID, "err", err)
	}
}

func (s *Server) resolveBearer(ctx context.Context, token, ip string, clientHost ...string) (*Principal, error) {
	token = strings.TrimSpace(token)
	hash := secret.Hash(token)
	switch {
	case strings.HasPrefix(token, accessTokenPrefix):
		t, err := s.store.ActiveAccessToken(ctx, hash)
		if errors.Is(err, store.ErrNotFound) {
			// 令牌表里没有：可能是 API 客户端用凭据换出来的短期令牌
			if p, err := s.resolveClientSecret(ctx, token, hash, ip, clientHost); p != nil || err != nil {
				return p, err
			}
			inactive, lookupErr := s.store.AccessTokenByHash(ctx, hash)
			if lookupErr == nil {
				switch {
				case inactive.RevokedAt != nil:
					return nil, tokenError(tokenRevoked)
				case inactive.ExpiresAt != nil && !inactive.ExpiresAt.After(time.Now()):
					return nil, tokenError(tokenExpired)
				}
			}
			return nil, tokenError(tokenInvalid)
		}
		if err != nil {
			return nil, err
		}
		u, err := s.store.GetUser(ctx, t.UserID)
		if err != nil {
			return nil, err
		}
		account, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		// admin 范围只在管理模式有效期内生效：到期（或提前结束）后令牌立刻退回员工权限，
		// 不依赖任何定时任务；账号本身没有管理权限时也不放行。
		live := slices.Contains(t.Scopes, rbac.ScopeAdmin) && t.AdminUntil != nil && t.AdminUntil.After(time.Now()) && rbac.HasAdminPerms(account)
		effective := make([]string, 0, len(t.Scopes))
		scopes := ScopeSet{}
		for _, scope := range t.Scopes {
			if scope == rbac.ScopeAdmin && !live {
				continue
			}
			effective = append(effective, scope)
			scopes[scope] = true
		}
		if t.LastUsedAt == nil || t.LastUsedAt.Before(time.Now().Add(-time.Minute)) {
			_ = s.store.TouchAccessToken(ctx, t.ID, ip, clientHost...)
		}
		return &Principal{
			User: u, Access: rbac.ScopeFilter(account, effective), Scopes: scopes, TokenID: t.ID,
			Limit: t.MonthlyTokenLimit, Models: t.AllowedModels, Client: t.ClientName,
			Prefix: t.Prefix, ExpiresAt: t.ExpiresAt, AdminLive: live, AdminUntil: t.AdminUntil, CanAdmin: rbac.HasAdminPerms(account), Account: account,
			ClientKind: t.ClientKind, RefreshExpiresAt: t.RefreshExpiresAt, slidingDays: t.SlidingDays,
		}, nil
	case strings.HasPrefix(token, npmTokenPrefix):
		t, u, err := s.store.ActiveNpmToken(ctx, hash)
		if errors.Is(err, store.ErrNotFound) {
			return nil, tokenError(tokenInvalid)
		}
		if err != nil {
			return nil, err
		}
		_ = s.store.TouchNpmToken(ctx, t.ID)
		scopes := []string{rbac.ScopeModels, rbac.ScopeRegistryRead, rbac.ScopeHub, rbac.ScopeConnections}
		if t.Access == "publish" {
			scopes = append(scopes, rbac.ScopeRegistryPublish)
		}
		account, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		set := ScopeSet{}
		for _, scope := range scopes {
			set[scope] = true
		}
		// 旧版接入令牌本来就是给 Agent 终端用的（接入指南里生成、贴进接入应用），按 dsh 对待，行为与以前一致。
		// 新的统一令牌不再这样：网页上手工生成的属于第三方，写操作确认只认设备码登录签出来的
		return &Principal{User: u, Access: rbac.ScopeFilter(account, scopes), Scopes: set, Legacy: "npm", Prefix: t.Prefix, ClientKind: store.ClientKindDSH}, nil
	case strings.HasPrefix(token, keyPrefix):
		k, _, err := s.store.ActiveKeyByHash(ctx, hash)
		if errors.Is(err, store.ErrNotFound) {
			return nil, tokenError(tokenInvalid)
		}
		if err != nil {
			return nil, err
		}
		u, err := s.store.GetUser(ctx, k.UserID)
		if err != nil {
			return nil, err
		}
		account, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		scopes := []string{rbac.ScopeModels, rbac.ScopeHub, rbac.ScopeConnections}
		set := ScopeSet{}
		for _, scope := range scopes {
			set[scope] = true
		}
		return &Principal{
			User: u, Access: rbac.ScopeFilter(account, scopes), Scopes: set, Legacy: "key", LegacyID: k.ID,
			Models: k.AllowedModels, Prefix: k.Prefix, ExpiresAt: k.ExpiresAt, ClientKind: store.ClientKindDSH,
		}, nil
	default:
		return nil, tokenError(tokenInvalid)
	}
}
