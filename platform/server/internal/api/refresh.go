package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 刷新令牌：设备登录签一对短的访问令牌 + 刷新令牌，访问令牌到期后用它换一对新的。
//
//   - 默认关闭（接入设置里的「令牌刷新」）；关闭时这个端点返回 404；
//   - 只对声明了自己会刷新的接入应用签发，所以旧版本的接入应用不受影响；
//   - 一次轮换：旧刷新令牌标记为已用，返回新的访问令牌和刷新令牌；访问令牌原地换哈希，
//     令牌行不变，额度、用量、审计都还挂在同一行上；
//   - 旧刷新令牌再次出现 = 复用（多半是泄漏）：作废这次登录名下的全部令牌，记审计 token.refresh_reuse；
//   - 失败一律 401 invalid_grant，不区分「不存在 / 过期 / 已吊销 / 已轮换」，不泄漏令牌是否存在；
//   - 响应里只有明文令牌本身，永远不返回哈希。
const (
	// refreshFamilyTTL 是一次登录最长能续多久。到了就得重新在浏览器里确认一次。
	refreshFamilyTTL = 180 * 24 * time.Hour
	// refreshGrace 是轮换宽限：客户端丢了响应时，在这段时间里用旧令牌重试会原样拿回同一份，
	// 不至于把一次网络抖动判成泄漏。再晚出现的旧令牌一律按复用处理。
	refreshGrace = 10 * time.Second
	// 每个 IP 每分钟最多刷新这么多次。正常客户端一小时才刷新一次。
	refreshPerMinute = 60
	// 每个 IP 每分钟最多做这么多次凭据交换。一个实例一小时换一次，同一个出口后面有几十个实例也够。
	clientTokenPerMinute = 60
)

type refreshRequest struct {
	RefreshToken string `json:"refresh_token"`
	// 客户端可以按 OAuth 的写法带上 scope。只能是这枚令牌已有范围的子集；续出来的令牌范围不变
	Scope string `json:"scope"`
}

// readOAuthBody 读 OAuth 风格端点（刷新、凭据交换、自省）的请求体：JSON 和表单编码都收，
// 多出来的字段忽略。这类端点面对的是别人写的客户端库，按规范多带 scope、token_type_hint 是常态，
// 不能像网页接口那样严格到多一个字段就拒。
func readOAuthBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	var source io.Reader
	switch mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt {
	case "application/json", "":
		source = io.LimitReader(r.Body, 1<<20)
	case "application/x-www-form-urlencoded":
		if err := r.ParseForm(); err != nil {
			writeOAuthErr(w, http.StatusBadRequest, "invalid_request", "请求体无法解析")
			return false
		}
		values := map[string]string{}
		for k, v := range r.PostForm {
			if len(v) > 0 {
				values[k] = v[0]
			}
		}
		b, err := json.Marshal(values)
		if err != nil {
			writeOAuthErr(w, http.StatusBadRequest, "invalid_request", "请求体无法解析")
			return false
		}
		source = bytes.NewReader(b)
	default:
		writeOAuthErr(w, http.StatusUnsupportedMediaType, "invalid_request", "请求体必须是 JSON 或表单编码")
		return false
	}
	if err := json.NewDecoder(source).Decode(dst); err != nil {
		writeOAuthErr(w, http.StatusBadRequest, "invalid_request", "请求体无法解析")
		return false
	}
	return true
}

// refreshResponse 是刷新成功的响应，字段名沿用 OAuth 的约定。
type refreshResponse struct {
	AccessToken      string   `json:"access_token"`
	TokenType        string   `json:"token_type"`
	ExpiresIn        int64    `json:"expires_in"`
	RefreshToken     string   `json:"refresh_token"`
	RefreshExpiresIn int64    `json:"refresh_expires_in"`
	Scopes           []string `json:"scopes"`
	ClientKind       string   `json:"client_kind"`
}

// secondsUntil 把到期时间换算成剩余秒数；至少返回 1，免得客户端按 0 当成立刻过期。
func secondsUntil(t time.Time) int64 {
	if sec := int64(time.Until(t).Seconds()); sec > 1 {
		return sec
	}
	return 1
}

// POST /api/auth/refresh {refresh_token}。关闭刷新时 404；刷新令牌无效、过期、已吊销时统一 401 invalid_grant。
func (s *Server) handleRefreshToken(w http.ResponseWriter, r *http.Request) {
	settings, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !settings.Connect.RefreshTokens {
		writeOAuthErr(w, http.StatusNotFound, "unsupported_grant_type", "刷新令牌未启用")
		return
	}
	if !s.refreshRate.allow(clientIP(r)) {
		w.Header().Set("Retry-After", "60")
		writeOAuthErr(w, http.StatusTooManyRequests, "rate_limited", "请求过于频繁，请稍后再试")
		return
	}
	var req refreshRequest
	if !readOAuthBody(w, r, &req) {
		return
	}
	req.RefreshToken = strings.TrimSpace(req.RefreshToken)
	if req.RefreshToken == "" {
		writeOAuthErr(w, http.StatusBadRequest, "invalid_request", "refresh_token 必填")
		return
	}
	invalid := func(msg string) { writeOAuthErr(w, http.StatusUnauthorized, "invalid_grant", msg) }
	// 前缀不对的显然不是本服务签的令牌，直接按无效处理，不查库
	if !strings.HasPrefix(req.RefreshToken, refreshTokenPrefix) {
		invalid("刷新令牌无效，请重新登录")
		return
	}
	newAccess := accessTokenPrefix + secret.Token()
	newRefresh := refreshTokenPrefix + secret.Token()
	grant := store.RefreshGrant{
		OldHash: secret.Hash(req.RefreshToken), IP: clientIP(r),
		NewAccessHash: secret.Hash(newAccess), NewAccessPrefix: newAccess[:12],
		NewRefreshHash:  secret.Hash(newRefresh),
		AccessTTL:       time.Duration(settings.Connect.RefreshAccessMinutes) * time.Minute,
		RefreshTTL:      time.Duration(settings.Connect.DeviceTokenDays) * 24 * time.Hour,
		Grace:           refreshGrace,
		RequestedScopes: strings.Fields(req.Scope),
	}
	// 宽限期内的重试要原样返回上次的响应：把这次的响应加密后存在旧行上。
	// 换出来的令牌明文只在内存和这条密文里出现，不写日志、不进审计。
	grant.SealSuccessor = func(rot store.RefreshRotation) ([]byte, error) {
		payload, err := json.Marshal(refreshResponse{
			AccessToken: newAccess, TokenType: "Bearer", ExpiresIn: secondsUntil(rot.AccessExpires),
			RefreshToken: newRefresh, RefreshExpiresIn: secondsUntil(rot.RefreshExpires),
			Scopes: withoutAdmin(rot.Scopes), ClientKind: rot.ClientKind,
		})
		if err != nil {
			return nil, err
		}
		return s.box.Seal(payload)
	}
	result, err := s.store.RotateRefreshToken(r.Context(), grant)
	switch {
	case errors.Is(err, store.ErrRefreshScope):
		writeOAuthErr(w, http.StatusBadRequest, "invalid_scope", "请求的范围超出了这枚令牌已有的范围")
		return
	case errors.Is(err, store.ErrRefreshInvalid), errors.Is(err, store.ErrRefreshExpired), errors.Is(err, store.ErrNotFound):
		invalid("刷新令牌无效或已过期，请重新登录")
		return
	case err != nil:
		s.internalErr(w, r, err)
		return
	}
	// 刷新请求没有 Bearer 头（凭据在请求体里），审计的操作人记令牌的主人
	var username string
	if u, err := s.store.GetUser(r.Context(), result.UserID); err == nil {
		username = u.Username
	}
	audit := func(action string, detail map[string]any) {
		id, tokenID := result.UserID, result.AccessTokenID
		s.insertAudit(r, &store.AuditLog{
			Action: action, Target: "at:" + strconv.FormatInt(result.AccessTokenID, 10), Via: "refresh", IP: clientIP(r), Client: result.ClientName,
			ActorID: &id, ActorName: username, TokenID: &tokenID, Detail: detail,
		})
	}
	if result.Reused {
		// 审计明细里只放元数据与计数：不写刷新令牌的明文或哈希
		audit(auditTokenRefreshReuse, map[string]any{"refresh_token_id": result.OldRefreshID, "client_kind": result.ClientKind})
		invalid("这枚刷新令牌已经被用过，本次登录已作废，请重新登录")
		return
	}
	if result.Replayed {
		// 宽限期重试：原样返回上次响应，不写新记录、不再记一条轮换审计
		body, err := s.box.Open(result.ReplaySealed)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		return
	}
	audit(auditTokenRefresh, map[string]any{"refresh_token_id": result.OldRefreshID, "client_kind": result.ClientKind, "expires_in": secondsUntil(result.AccessExpires)})
	// 开了宽限时，首次成功的响应也用加密时保存的那份，保证与重试逐字节一致
	if len(result.SuccessorSealed) > 0 {
		body, err := s.box.Open(result.SuccessorSealed)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		return
	}
	writeJSON(w, http.StatusOK, refreshResponse{
		AccessToken: newAccess, TokenType: "Bearer", ExpiresIn: secondsUntil(result.AccessExpires),
		RefreshToken: newRefresh, RefreshExpiresIn: secondsUntil(result.RefreshExpires),
		Scopes: withoutAdmin(result.Scopes), ClientKind: result.ClientKind,
	})
}

// withoutAdmin 去掉 admin 范围：轮换会结束管理模式，回给客户端的范围里不该还有它。
func withoutAdmin(scopes []string) []string {
	return nonNil(slices.DeleteFunc(slices.Clone(scopes), func(s string) bool { return s == "admin" }))
}

// runTokenJanitor 定期清掉不会再用的短期数据：宽限期已过的重放密文（里面是令牌明文，不该久留）、
// 过期的刷新令牌、过期的客户端短期令牌。
func (s *Server) runTokenJanitor(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		now := time.Now()
		if _, err := s.store.ClearRefreshSuccessors(ctx, now.Add(-refreshGrace-time.Minute)); err != nil {
			s.log.Warn("清理刷新令牌的重放密文失败", "err", err)
		}
		if _, err := s.store.DeleteExpiredRefreshTokens(ctx, now); err != nil {
			s.log.Warn("清理过期的刷新令牌失败", "err", err)
		}
		if _, err := s.store.DeleteExpiredClientSecrets(ctx, now); err != nil {
			s.log.Warn("清理过期的客户端令牌失败", "err", err)
		}
	}
}
