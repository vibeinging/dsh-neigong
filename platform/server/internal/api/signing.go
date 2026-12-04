package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/pkgsign"
)

// ---- 发布签名的密钥 ----
//
// 企业托管的版本上架时签名，Agent 端安装企业插件之前用这里的公钥验签。
// 密钥环存在 settings 里一行（私钥种子用主密钥封存，几个副本共用），内存里留一份、定期重读。
// 一共只有三种状态：最后一把正在用（active），它前面的换下来了（retired，公钥继续公开，旧签名照样能验），
// 吊销的钥匙直接从密钥环里去掉，它签过的版本马上换成现在的钥匙重签。

const (
	pkgKeysSetting = "package_signing_keys"
	// 内存里的密钥环多久重新读一次库：几个副本靠这个在换钥匙之后对齐
	pkgKeysTTL = time.Minute

	auditSigningRotate = "signing.rotate"
	auditSigningRevoke = "signing.revoke"
	auditSigningResign = "signing.resign"
)

// pkgStoredKey 是存在 settings 里的一把钥匙。
type pkgStoredKey struct {
	KID string `json:"kid"`
	// 私钥种子用主密钥加密后的 base64
	Private   string    `json:"private"`
	Public    string    `json:"public"`
	CreatedAt time.Time `json:"created_at"`
}

type pkgStoredKeys struct {
	Keys []pkgStoredKey `json:"keys"`
}

// PkgKeyInfo 是一把钥匙对外的样子：给管理员看的是状态，给 Agent 验签的是公钥。
type PkgKeyInfo struct {
	KeyID     string    `json:"key_id"`
	PublicKey string    `json:"public_key"`
	CreatedAt time.Time `json:"created_at"`
	// active 正在用它签；retired 换下来了，但公钥继续公开
	State string `json:"state"`
}

type pkgLoadedKey struct {
	key       *pkgsign.Key
	createdAt time.Time
}

// pkgKeyring 是内存里的密钥环，按创建先后排，最后一把用来签名。读不出来时不缓存，每次都重试。
type pkgKeyring struct {
	mu   sync.Mutex
	at   time.Time
	keys []pkgLoadedKey
}

// pkgKeys 返回此刻的密钥环（全部没吊销的钥匙，新的在后）。第一次用到时生成一把。
func (s *Server) pkgKeys(ctx context.Context) ([]pkgLoadedKey, error) {
	k := &s.pkgKeyring
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.keys) > 0 && time.Since(k.at) < pkgKeysTTL {
		return k.keys, nil
	}
	loaded, err := s.loadPkgKeys(ctx)
	if err != nil {
		return nil, err
	}
	k.keys, k.at = loaded, time.Now()
	return k.keys, nil
}

// loadPkgKeys 从库里读出全部钥匙并解开；一把都没有时生成第一把。
func (s *Server) loadPkgKeys(ctx context.Context) ([]pkgLoadedKey, error) {
	var stored pkgStoredKeys
	if _, err := s.store.GetSettingJSON(ctx, pkgKeysSetting, &stored); err != nil {
		return nil, err
	}
	if len(stored.Keys) == 0 {
		// 几个副本可能同时走到这里，放进事务里：后到的会看到先到的那一把，不再另生成
		if err := s.store.UpdateSettingJSON(ctx, pkgKeysSetting, 0, func(old []byte) ([]byte, error) {
			again := pkgStoredKeys{}
			if len(old) > 0 {
				if err := json.Unmarshal(old, &again); err != nil {
					return nil, err
				}
			}
			if len(again.Keys) > 0 {
				return nil, nil
			}
			nk, err := s.newPkgKey()
			if err != nil {
				return nil, err
			}
			return json.Marshal(pkgStoredKeys{Keys: []pkgStoredKey{*nk}})
		}); err != nil {
			return nil, fmt.Errorf("生成发布签名密钥：%w", err)
		}
		stored = pkgStoredKeys{}
		if _, err := s.store.GetSettingJSON(ctx, pkgKeysSetting, &stored); err != nil {
			return nil, err
		}
	}
	out := make([]pkgLoadedKey, 0, len(stored.Keys))
	for _, sk := range stored.Keys {
		sealed, err := base64.StdEncoding.DecodeString(sk.Private)
		if err != nil {
			return nil, fmt.Errorf("发布签名密钥 %s 损坏：%w", sk.KID, err)
		}
		seed, err := s.box.Open(sealed)
		if err != nil {
			return nil, fmt.Errorf("解密发布签名密钥 %s（主密钥是否换过？）：%w", sk.KID, err)
		}
		key, err := pkgsign.FromSeed(seed)
		if err != nil {
			return nil, fmt.Errorf("发布签名密钥 %s 损坏：%w", sk.KID, err)
		}
		out = append(out, pkgLoadedKey{key: key, createdAt: sk.CreatedAt})
	}
	slices.SortStableFunc(out, func(a, b pkgLoadedKey) int { return a.createdAt.Compare(b.createdAt) })
	return out, nil
}

func (s *Server) newPkgKey() (*pkgStoredKey, error) {
	key, err := pkgsign.Generate()
	if err != nil {
		return nil, err
	}
	sealed, err := s.box.Seal(key.Seed())
	if err != nil {
		return nil, err
	}
	return &pkgStoredKey{
		KID: key.ID, Private: base64.StdEncoding.EncodeToString(sealed), Public: key.Public(),
		CreatedAt: time.Now().UTC().Truncate(time.Second),
	}, nil
}

// SignVersion 给一个版本签名，用的是此刻正在用的那把钥匙。实现 registry.VersionSigner。
//
// 签不出来时不报错、交回空的签名：发布照常进行，版本以未签名上架，管理员在「发布签名」里能看到原因。
// 挡住发布比少一个签名更糟——没签名的版本装不进「只装已签名插件」的 Agent，问题看得见。
func (s *Server) SignVersion(ctx context.Context, name, version, integrity string) (string, string, error) {
	keys, err := s.pkgKeys(ctx)
	if err != nil {
		s.log.Error("发布签名不可用，版本将以未签名上架", "pkg", name, "version", version, "err", err)
		return "", "", nil
	}
	if len(keys) == 0 {
		return "", "", nil
	}
	active := keys[len(keys)-1].key
	return active.ID, active.Sign(name, version, integrity), nil
}

// pkgPublicKeys 是下发给 Agent 验签的公钥：正在用的在前。
func (s *Server) pkgPublicKeys(ctx context.Context) ([]entSigningKey, error) {
	keys, err := s.pkgKeys(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]entSigningKey, 0, len(keys))
	for i := len(keys) - 1; i >= 0; i-- {
		out = append(out, entSigningKey{KeyID: keys[i].key.ID, PublicKey: keys[i].key.Public()})
	}
	return out, nil
}

// resignUnsigned 给签名不可用的已上架版本补签，返回补签的个数。
func (s *Server) resignUnsigned(ctx context.Context) (int, error) {
	if s.registry == nil {
		return 0, nil
	}
	keys, err := s.pkgKeys(ctx)
	if err != nil {
		return 0, err
	}
	trusted := make([]string, 0, len(keys))
	for _, k := range keys {
		trusted = append(trusted, k.key.ID)
	}
	return s.registry.SignUnsigned(ctx, trusted)
}

// signingOverview 是「发布签名」这一块要的东西：钥匙、签名不可用的已上架版本数、密钥读不出来的原因。
type signingOverview struct {
	Keys     []PkgKeyInfo `json:"keys"`
	Unsigned int          `json:"unsigned"`
	Error    string       `json:"error,omitempty"`
}

func (s *Server) signingStatus(ctx context.Context) (*signingOverview, error) {
	out := &signingOverview{Keys: []PkgKeyInfo{}}
	keys, err := s.pkgKeys(ctx)
	if err != nil {
		// 密钥环读不出来（主密钥换了、密钥损坏）：如实报原因，钥匙列表为空。这时补签也做不了
		out.Error = err.Error()
		return out, nil
	}
	for i, k := range keys {
		state := "retired"
		if i == len(keys)-1 {
			state = "active"
		}
		out.Keys = append(out.Keys, PkgKeyInfo{KeyID: k.key.ID, PublicKey: k.key.Public(), CreatedAt: k.createdAt, State: state})
	}
	// 签名不可用的已上架版本：没签过的，或者不是这几把钥匙签的
	trusted := make([]string, 0, len(keys))
	for _, k := range keys {
		trusted = append(trusted, k.key.ID)
	}
	versions, err := s.store.UnsignedPublished(ctx, trusted)
	if err != nil {
		return nil, err
	}
	out.Unsigned = len(versions)
	return out, nil
}

// GET /api/admin/signing
func (s *Server) handleSigningKeys(w http.ResponseWriter, r *http.Request) {
	out, err := s.signingStatus(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// POST /api/admin/signing/rotate：换一把新的。新钥匙马上用来签名；旧钥匙的公钥继续公开，旧签名照样能验。
func (s *Server) handleSigningRotate(w http.ResponseWriter, r *http.Request) {
	var kid string
	err := s.store.UpdateSettingJSON(r.Context(), pkgKeysSetting, currentUser(r).ID, func(old []byte) ([]byte, error) {
		var stored pkgStoredKeys
		if len(old) > 0 {
			if err := json.Unmarshal(old, &stored); err != nil {
				return nil, err
			}
		}
		nk, err := s.newPkgKey()
		if err != nil {
			return nil, err
		}
		kid = nk.KID
		return json.Marshal(pkgStoredKeys{Keys: append(stored.Keys, *nk)})
	})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.resetPkgKeyring()
	s.audit(r, auditSigningRotate, kid, nil)
	out, err := s.signingStatus(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// DELETE /api/admin/signing/keys/{kid}：吊销一把钥匙。它签过的版本马上换成现在的钥匙重签，
// 所以吊销之后已上架的版本不会变成「验不过」。正在用的那把也可以吊销：前面那把顶上，一把都不剩就新生成。
func (s *Server) handleSigningRevoke(w http.ResponseWriter, r *http.Request) {
	kid := strings.TrimSpace(r.PathValue("kid"))
	if kid == "" {
		writeErr(w, http.StatusBadRequest, "缺少 key_id")
		return
	}
	found, resigned := false, 0
	err := s.store.UpdateSettingJSON(r.Context(), pkgKeysSetting, currentUser(r).ID, func(old []byte) ([]byte, error) {
		var stored pkgStoredKeys
		if len(old) > 0 {
			if err := json.Unmarshal(old, &stored); err != nil {
				return nil, err
			}
		}
		kept := slices.DeleteFunc(slices.Clone(stored.Keys), func(k pkgStoredKey) bool { return k.KID == kid })
		if len(kept) == len(stored.Keys) {
			return nil, nil
		}
		found = true
		if len(kept) == 0 {
			nk, err := s.newPkgKey()
			if err != nil {
				return nil, err
			}
			kept = append(kept, *nk)
		}
		return json.Marshal(pkgStoredKeys{Keys: kept})
	})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !found {
		writeErr(w, http.StatusNotFound, "没有这把钥匙")
		return
	}
	s.resetPkgKeyring()
	if n, err := s.resignUnsigned(r.Context()); err != nil {
		s.log.Warn("吊销发布签名密钥后补签失败，下次启动时会再补", "kid", kid, "err", err)
	} else {
		resigned = n
	}
	s.audit(r, auditSigningRevoke, kid, map[string]any{"resigned": resigned})
	out, err := s.signingStatus(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// POST /api/admin/signing/resign：给签名不可用的已上架版本补签。
func (s *Server) handleSigningResign(w http.ResponseWriter, r *http.Request) {
	n, err := s.resignUnsigned(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditSigningResign, "", map[string]any{"count": n})
	out, err := s.signingStatus(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// backfillSignatures 在启动时给签名不可用的已上架版本补签：这个功能上线前上架的，或者上次没签成的。
func (s *Server) backfillSignatures(ctx context.Context) {
	n, err := s.resignUnsigned(ctx)
	if err != nil {
		s.log.Warn("给已上架的版本补签失败", "err", err)
		return
	}
	if n > 0 {
		s.log.Info("已给已上架的版本补上发布签名", "count", n)
	}
}

func (s *Server) resetPkgKeyring() {
	s.pkgKeyring.mu.Lock()
	s.pkgKeyring.keys = nil
	s.pkgKeyring.mu.Unlock()
}
