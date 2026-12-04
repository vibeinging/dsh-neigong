package store

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

func newUserForRefresh(t *testing.T, st *Store, username string) *User {
	t.Helper()
	u := &User{Username: username, DisplayName: username, Department: "研发效能部", AccountType: AccountHuman}
	if err := st.CreateUser(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	return u
}

// seedRefresh 给一个新建的账号建一枚设备令牌（开着管理模式）和它的第一枚刷新令牌。
type refreshSeed struct {
	access  string
	refresh string
	row     *AccessToken
}

func seedRefresh(t *testing.T, st *Store, username string) refreshSeed {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	access, refresh := "ent_at_"+secret.Token(), "ent_rt_"+secret.Token()
	accessExpires, adminUntil, refreshExpires := now.Add(time.Hour), now.Add(4*time.Hour), now.Add(7*24*time.Hour)
	row := &AccessToken{
		UserID: 0, Name: username + "-device", Prefix: access[:12], Source: "device", ClientKind: ClientKindDSH,
		Scopes: []string{"models", "agent", "admin"}, ExpiresAt: &accessExpires, AdminUntil: &adminUntil, RefreshExpiresAt: &refreshExpires,
	}
	row.UserID = newUserForRefresh(t, st, username).ID
	if err := st.CreateAccessToken(ctx, row, secret.Hash(access)); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateRefreshToken(ctx, &RefreshToken{
		AccessTokenID: row.ID, UserID: row.UserID, SecretHash: secret.Hash(refresh),
		ExpiresAt: refreshExpires, FamilyExpiresAt: now.Add(180 * 24 * time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	return refreshSeed{access: access, refresh: refresh, row: row}
}

func (s refreshSeed) owner(t *testing.T, st *Store) *User {
	t.Helper()
	u, err := st.GetUser(context.Background(), s.row.UserID)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func refreshGrant(oldRefresh string, grace time.Duration, seal func(RefreshRotation) ([]byte, error)) RefreshGrant {
	newAccess, newRefresh := "ent_at_"+secret.Token(), "ent_rt_"+secret.Token()
	return RefreshGrant{
		OldHash: secret.Hash(oldRefresh), NewAccessHash: secret.Hash(newAccess), NewAccessPrefix: newAccess[:12],
		NewRefreshHash: secret.Hash(newRefresh), AccessTTL: time.Hour, RefreshTTL: 7 * 24 * time.Hour, Grace: grace,
		SealSuccessor: seal,
	}
}

func TestRotateRefreshToken(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()
	seal := func(RefreshRotation) ([]byte, error) { return []byte("sealed-response"), nil }

	t.Run("轮换原地换哈希并结束管理模式", func(t *testing.T) {
		s := seedRefresh(t, st, "rotate-ok")
		g := refreshGrant(s.refresh, 10*time.Second, seal)
		res, err := st.RotateRefreshToken(ctx, g)
		if err != nil {
			t.Fatal(err)
		}
		if res.Replayed || res.Reused || res.AccessTokenID != s.row.ID || res.ClientKind != ClientKindDSH || len(res.SuccessorSealed) == 0 {
			t.Fatalf("轮换结果不对：%+v", res)
		}
		// 还是同一行令牌：额度、用量、审计都还挂在它上面
		after, err := st.AccessTokenByID(ctx, s.row.ID)
		if err != nil {
			t.Fatal(err)
		}
		if after.TokenHash != g.NewAccessHash || after.Prefix != g.NewAccessPrefix || after.AdminUntil != nil || after.RefreshExpiresAt == nil {
			t.Fatalf("应原地换掉哈希和前缀、结束管理模式：%+v", after)
		}
		if left := after.ExpiresAt.Sub(time.Now()); left < 59*time.Minute || left > time.Hour {
			t.Fatalf("访问令牌应活一小时：%v", left)
		}
		old, err := st.RefreshTokenByHash(ctx, secret.Hash(s.refresh))
		if err != nil || old.RotatedAt == nil || string(old.SuccessorSealed) != "sealed-response" {
			t.Fatalf("旧刷新令牌应标记为已轮换并保存重放密文：%v %+v", err, old)
		}
		next, err := st.RefreshTokenByHash(ctx, g.NewRefreshHash)
		if err != nil || next.AccessTokenID != s.row.ID || next.RotatedAt != nil || !next.FamilyExpiresAt.Equal(old.FamilyExpiresAt) {
			t.Fatalf("新刷新令牌应指向同一行令牌、沿用令牌族上限：%v %+v", err, next)
		}
	})

	t.Run("宽限期内重试原样返回，宽限期外判为复用并吊销整族", func(t *testing.T) {
		s := seedRefresh(t, st, "rotate-reuse")
		first, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 10*time.Second, seal))
		if err != nil {
			t.Fatal(err)
		}
		firstBody := string(first.SuccessorSealed)
		replay, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 10*time.Second, seal))
		if err != nil || !replay.Replayed || string(replay.ReplaySealed) != firstBody {
			t.Fatalf("宽限期内重试应原样返回上次的响应：%v %+v", err, replay)
		}
		// 新一代令牌仍然有效（明文只在第一次响应里，这里用哈希核对它还在令牌行上）
		if cur, err := st.AccessTokenByID(ctx, s.row.ID); err != nil || cur.TokenHash == secret.Hash(s.access) || cur.RevokedAt != nil {
			t.Fatalf("重试不该动第一次换出来的令牌：%v %+v", err, cur)
		}
		// 把轮换时间拨到宽限期之外：同一枚旧令牌再出现就是复用
		if _, err := st.DB().ExecContext(ctx, "UPDATE token_refresh_tokens SET rotated_at = $1 WHERE secret_hash = $2",
			time.Now().UTC().Add(-11*time.Second), secret.Hash(s.refresh)); err != nil {
			t.Fatal(err)
		}
		reused, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 10*time.Second, nil))
		if err != nil || !reused.Reused || reused.AccessTokenID != s.row.ID {
			t.Fatalf("宽限期外的旧令牌应判为复用：%v %+v", err, reused)
		}
		cur, err := st.AccessTokenByID(ctx, s.row.ID)
		if err != nil || cur.RevokedAt == nil {
			t.Fatalf("复用后这次登录的访问令牌应作废：%v %+v", err, cur)
		}
		var live int
		if err := st.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM token_refresh_tokens WHERE access_token_id = $1 AND revoked_at IS NULL", s.row.ID).Scan(&live); err != nil || live != 0 {
			t.Fatalf("复用后整族的刷新令牌都应吊销：live=%d err=%v", live, err)
		}
	})

	t.Run("访问令牌被吊销后不能再刷新", func(t *testing.T) {
		s := seedRefresh(t, st, "rotate-revoked")
		if err := st.RevokeToken(ctx, s.row.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 0, nil)); !errors.Is(err, ErrRefreshInvalid) {
			t.Fatalf("吊销后不应能刷新：%v", err)
		}
	})

	t.Run("账号停用后立即失效", func(t *testing.T) {
		s := seedRefresh(t, st, "rotate-disabled")
		owner := s.owner(t, st)
		disabled := true
		if err := st.UpdateUser(ctx, owner.ID, UserPatch{Disabled: &disabled}); err != nil {
			t.Fatal(err)
		}
		// UpdateUser 停用时会连带吊销设备令牌；即便没有，刷新也要自己认出账号已停用
		if _, err := st.DB().ExecContext(ctx, "UPDATE access_tokens SET revoked_at = NULL WHERE id = $1", s.row.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 0, nil)); !errors.Is(err, ErrRefreshInvalid) {
			t.Fatalf("账号停用后不应能刷新：%v", err)
		}
	})

	t.Run("刷新令牌或令牌族过期后不能刷新", func(t *testing.T) {
		s := seedRefresh(t, st, "rotate-expired")
		if _, err := st.DB().ExecContext(ctx, "UPDATE token_refresh_tokens SET expires_at = $1 WHERE secret_hash = $2",
			time.Now().UTC().Add(-time.Minute), secret.Hash(s.refresh)); err != nil {
			t.Fatal(err)
		}
		if _, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 0, nil)); !errors.Is(err, ErrRefreshExpired) {
			t.Fatalf("过期后不应能刷新：%v", err)
		}
	})

	t.Run("不存在的刷新令牌", func(t *testing.T) {
		if _, err := st.RotateRefreshToken(ctx, refreshGrant("ent_rt_"+secret.Token(), 0, nil)); !errors.Is(err, ErrRefreshInvalid) {
			t.Fatalf("不存在的令牌应按无效处理：%v", err)
		}
	})
}

func TestRotateRefreshTokenConcurrent(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()
	s := seedRefresh(t, st, "rotate-concurrent")
	var rotated, replayed, failed atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := st.RotateRefreshToken(ctx, refreshGrant(s.refresh, 10*time.Second, func(RefreshRotation) ([]byte, error) {
				return []byte("body"), nil
			}))
			switch {
			case err != nil:
				failed.Add(1)
			case res.Replayed:
				replayed.Add(1)
			default:
				rotated.Add(1)
			}
		}()
	}
	wg.Wait()
	// 客户端重试了 8 次：只有一次真的换，其余都拿回同一份响应，谁也不该被当成泄漏
	if rotated.Load() != 1 || replayed.Load() != 7 || failed.Load() != 0 {
		t.Fatalf("并发的 8 次刷新应恰好一次轮换、其余原样返回：rotated=%d replayed=%d failed=%d", rotated.Load(), replayed.Load(), failed.Load())
	}
	if cur, err := st.AccessTokenByID(ctx, s.row.ID); err != nil || cur.RevokedAt != nil {
		t.Fatalf("并发刷新不该把令牌吊销：%v %+v", err, cur)
	}
}
