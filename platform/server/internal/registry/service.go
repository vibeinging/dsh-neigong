package registry

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 能力形态与分类：与前端、dshfind 同一套 id。
var (
	Kinds      = []string{"skill", "connector", "plugin"}
	Categories = []string{"skin", "ui", "agent", "memory", "client", "channel", "tools", "fun", "resource"}
)

var (
	ErrNotFound  = errors.New("not found")
	ErrForbidden = errors.New("forbidden")
)

// Error 是带 HTTP 状态码的业务错误，消息直接给 npm 客户端或前端显示。
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

func errf(status int, format string, args ...any) error {
	return &Error{Status: status, Msg: fmt.Sprintf(format, args...)}
}

// Service 实现 npm 源的业务规则。
type Service struct {
	store    *store.Store
	blobs    *Blobs
	up       *Upstream
	log      *slog.Logger
	settings func(context.Context) (*store.AppSettings, error)
	// 给就要上架的企业托管版本签名；没有设置时版本照常上架，只是不带签名
	signer VersionSigner
	// 单个 tarball 的大小上限
	MaxTarball int64
	// neigong-market（内功台严选）可选远端索引地址；为空或不可达时回退到服务端内嵌快照
	NeigongMarketURLs []string
	// 可选的 neigong-market 只读 npm 上游地址覆盖（环境变量 DSH_NEIGONG_MARKET_NPM_URL）
	NeigongMarketNPMURL string
	// 可选的独立市场绑定配置读取回调（返回 unbound / official / custom 及加密解码后的企业令牌）
	MarketBinding func(context.Context) (MarketBinding, error)
	// dshfind 插件目录（dsh-index.json 索引 format 1）的地址，上游预载从这里挑插件
	FeedURL string
	// dsh-market（dshmarket.com / dsh-plugin-catalog）主备索引地址
	DshMarketURLs []string
	// dsh.so 社区索引地址
	DshSoURL string
	feeds    feedPool
	// ownerID 标识当前服务端实例，用于同步任务租约与心跳，防止多实例互相误标中断。
	ownerID string
}

// VersionSigner 给企业托管、就要上架的版本签名。密钥放哪里、怎么轮换是企业这一侧的事，
// npm 源本身只关心「上架之前拿到签名」。
type VersionSigner interface {
	// SignVersion 返回 key_id（验签方按它挑公钥）与签名。
	SignVersion(ctx context.Context, name, version, integrity string) (keyID, signature string, err error)
}

// SetSigner 设置签名方。要在开始发布之前设置。
func (s *Service) SetSigner(v VersionSigner) { s.signer = v }

// OwnerID 返回当前实例用于标记同步任务归属的唯一标识。
func (s *Service) OwnerID() string { return s.ownerID }

func defaultOwnerID() string {
	host, _ := os.Hostname()
	if host == "" {
		host = "node"
	}
	var suffix [4]byte
	_, _ = rand.Read(suffix[:])
	id := fmt.Sprintf("%s-%d-%s", host, os.Getpid(), hex.EncodeToString(suffix[:]))
	if len(id) > 120 {
		id = id[len(id)-120:]
	}
	return id
}

const syncJobHeartbeatInterval = 15 * time.Second

func (s *Service) startJobHeartbeat(parent context.Context, jobID int64) func() {
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(syncJobHeartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				hbCtx, hbCancel := context.WithTimeout(context.Background(), 5*time.Second)
				_ = s.store.TouchJobHeartbeat(hbCtx, jobID, s.ownerID)
				hbCancel()
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

func NewService(st *store.Store, blobs *Blobs, up *Upstream, settings func(context.Context) (*store.AppSettings, error), log *slog.Logger) *Service {
	var neigongURLs []string
	if envURL := strings.TrimSpace(os.Getenv("DSH_NEIGONG_MARKET_URL")); envURL != "" {
		neigongURLs = []string{envURL}
	}
	return &Service{
		store: st, blobs: blobs, up: up, log: log, settings: settings,
		MaxTarball:          100 << 20,
		NeigongMarketURLs:   neigongURLs,
		NeigongMarketNPMURL: strings.TrimRight(strings.TrimSpace(os.Getenv("DSH_NEIGONG_MARKET_NPM_URL")), "/"),
		FeedURL:             "https://api.dshfind.com/market/dsh-index.json",
		DshMarketURLs: []string{
			"https://dshmarket.com/index.json",
			"https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json",
		},
		DshSoURL: "https://cdn.dsh.so/market/index.json",
		ownerID:  defaultOwnerID(),
	}
}

func (s *Service) Blobs() *Blobs { return s.blobs }

// UpstreamTarget 描述一个可回源的外部只读 npm 源（已解出有效地址与可选市场令牌）。
type UpstreamTarget struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Kind    string   `json:"kind"`              // "npm" | "neigong-market"
	Scopes  []string `json:"scopes,omitempty"`  // 限定作用域（如 @partner）；空表示默认通配
	Token   string   `json:"-"`                 // 仅内部请求使用，永不序列化返回前端
	Default bool     `json:"default,omitempty"` // 来自默认兜底源 settings.upstream.registry
}

func sameNormalizedURL(a, b string) bool {
	na := strings.ToLower(strings.TrimRight(strings.TrimSpace(a), "/"))
	nb := strings.ToLower(strings.TrimRight(strings.TrimSpace(b), "/"))
	return na != "" && na == nb
}

// UpstreamBase 返回默认上游 registry 地址；离线模式或没配好时返回空串。
func UpstreamBase(set *store.AppSettings) string {
	if set == nil || set.Upstream.Mode == "offline" || set.Upstream.Registry == "none" {
		return ""
	}
	if set.Upstream.Registry == "custom" {
		return strings.TrimRight(set.Upstream.CustomRegistry, "/")
	}
	return UpstreamRegistries[set.Upstream.Registry]
}

func (s *Service) resolveNeigongMarketNPM(ctx context.Context) (base, token string) {
	if s.MarketBinding != nil && ctx != nil {
		if b, err := s.MarketBinding(ctx); err == nil {
			if eff := b.EffectiveURL(); eff != "" {
				return strings.TrimRight(eff, "/") + "/npm", b.Token
			}
		}
	}
	if u := strings.TrimRight(strings.TrimSpace(s.NeigongMarketNPMURL), "/"); u != "" {
		return u, ""
	}
	return DefaultOfficialMarketNPMURL, ""
}

// AllReadOnlyUpstreams 返回当前启用的全部外部只读源列表（先是配置顺序的 ReadOnlySources，后是默认兜底源）。
func (s *Service) AllReadOnlyUpstreams(ctx context.Context, set *store.AppSettings) []UpstreamTarget {
	if set == nil || set.Upstream.Mode == "offline" {
		return nil
	}
	marketURL, marketToken := s.resolveNeigongMarketNPM(ctx)
	attachToken := func(u string) string {
		if marketToken != "" && sameNormalizedURL(u, marketURL) {
			return marketToken
		}
		return ""
	}

	var targets []UpstreamTarget
	for i, src := range set.Upstream.ReadOnlySources {
		if !src.Enabled {
			continue
		}
		kind := strings.TrimSpace(src.Kind)
		if kind == "" {
			kind = "npm"
		}
		targetURL := strings.TrimRight(strings.TrimSpace(src.URL), "/")
		if kind == "neigong-market" && targetURL == "" {
			targetURL = marketURL
		}
		if targetURL == "" {
			continue
		}
		id := strings.TrimSpace(src.ID)
		if id == "" {
			id = fmt.Sprintf("ro-%d", i+1)
		}
		name := strings.TrimSpace(src.Name)
		if name == "" {
			if kind == "neigong-market" {
				name = "内功台严选市场"
			} else {
				name = targetURL
			}
		}
		var scopes []string
		if len(src.Scopes) > 0 {
			scopes = append([]string{}, src.Scopes...)
		}
		targets = append(targets, UpstreamTarget{
			ID:     id,
			Name:   name,
			URL:    targetURL,
			Kind:   kind,
			Scopes: scopes,
			Token:  attachToken(targetURL),
		})
	}

	// 追加默认兜底源（settings.upstream.registry，设置为 none 时不追加）。
	var defURL, defName, defKind, defToken string
	switch set.Upstream.Registry {
	case "", "none":
	case "custom":
		defURL = strings.TrimRight(strings.TrimSpace(set.Upstream.CustomRegistry), "/")
		defName = "自定义默认源"
		defKind = "npm"
		defToken = attachToken(defURL)
	case "neigong-market":
		defURL = marketURL
		defName = "内功台严选市场"
		defKind = "neigong-market"
		defToken = marketToken
	default:
		if u := UpstreamRegistries[set.Upstream.Registry]; u != "" {
			defURL = u
			defName = set.Upstream.Registry
			defKind = "npm"
		}
	}
	if defURL != "" {
		dupWildcard := false
		for _, t := range targets {
			if len(t.Scopes) == 0 && sameNormalizedURL(t.URL, defURL) {
				dupWildcard = true
				break
			}
		}
		if !dupWildcard {
			defID := "default-" + set.Upstream.Registry
			targets = append(targets, UpstreamTarget{
				ID:      defID,
				Name:    defName,
				URL:     defURL,
				Kind:    defKind,
				Token:   defToken,
				Default: true,
			})
		}
	}
	return targets
}

// ResolveUpstreamsForPackage 按包名解析要按顺序尝试的外部只读源：
// 若命中任何限定作用域的只读源，则只尝试这些限定源，绝不穿透到通配/公网源，防依赖混淆。
func (s *Service) ResolveUpstreamsForPackage(ctx context.Context, set *store.AppSettings, pkgName string) []UpstreamTarget {
	all := s.AllReadOnlyUpstreams(ctx, set)
	if len(all) == 0 {
		return nil
	}
	var scoped, wildcard []UpstreamTarget
	for _, t := range all {
		if len(t.Scopes) > 0 {
			if pkgName != "" && InScopes(pkgName, t.Scopes) {
				scoped = append(scoped, t)
			}
		} else {
			wildcard = append(wildcard, t)
		}
	}
	if len(scoped) > 0 {
		return scoped
	}
	return wildcard
}

// ResolveUpstream 返回首选外部只读上游地址与可选企业市场 Bearer 令牌（兼容旧调用方）。
func (s *Service) ResolveUpstream(ctx context.Context, set *store.AppSettings) (base, token string) {
	all := s.AllReadOnlyUpstreams(ctx, set)
	if len(all) == 0 {
		return "", ""
	}
	return all[0].URL, all[0].Token
}

func (s *Service) proxyingEnabled(ctx context.Context, set *store.AppSettings) bool {
	return set != nil && set.Registry.ProxyMode == "cache" && len(s.AllReadOnlyUpstreams(ctx, set)) > 0
}

// fetchUpstreamPackument 按顺序从匹配 pkgName 的外部只读源获取 packument：
// 404 继续尝试下一个只读源；401/403（如安全吊销/黑名单拦截）立即停止并返回，绝不绕过。
func (s *Service) fetchUpstreamPackument(ctx context.Context, set *store.AppSettings, name string, maxAge time.Duration) (*UpstreamDoc, UpstreamTarget, error) {
	targets := s.ResolveUpstreamsForPackage(ctx, set, name)
	if len(targets) == 0 {
		return nil, UpstreamTarget{}, ErrUpstreamNotFound
	}
	allNotFound := true
	var lastErr error
	for _, t := range targets {
		doc, err := s.up.PackumentWithAuth(ctx, t.URL, t.Token, name, maxAge)
		if err == nil {
			return doc, t, nil
		}
		var re *Error
		if errors.As(err, &re) {
			return nil, t, re
		}
		if errors.Is(err, ErrUpstreamNotFound) {
			continue
		}
		allNotFound = false
		lastErr = err
		s.log.Warn("外部只读源读取失败，尝试下一个源", "source", t.Name, "url", t.URL, "pkg", name, "err", err)
	}
	if allNotFound || lastErr == nil {
		return nil, UpstreamTarget{}, ErrUpstreamNotFound
	}
	return nil, UpstreamTarget{}, lastErr
}

// pluginNeedsReview：白名单模式下，上游插件的版本要先在本地审核上架才对外可见。
func pluginNeedsReview(set *store.AppSettings) bool { return set.AdmissionMode != "open" }

// 企业作用域、托管包及严选包只提供本地已上架版本。
func localOnly(set *store.AppSettings, name string, pkg *store.NpmPackage) bool {
	return InScopes(name, set.CompanyScopes()) || (pkg != nil && (pkg.Origin == store.OriginHosted || pkg.CuratedVersion != ""))
}

func localVersion(v *store.NpmVersion) (Version, error) {
	var m map[string]any
	if err := json.Unmarshal(v.Manifest, &m); err != nil {
		return Version{}, fmt.Errorf("%s@%s 的清单损坏：%w", v.Name, v.Version, err)
	}
	out := Version{Version: v.Version, Manifest: m, Integrity: v.Integrity, Shasum: v.Shasum, Time: v.CreatedAt}
	if v.PublishedAt != nil {
		out.Time = *v.PublishedAt
	}
	if v.Deprecated != nil {
		out.Deprecated = *v.Deprecated
	}
	if v.SignKeyID != "" && v.Signature != "" {
		out.Signed = &Signature{KeyID: v.SignKeyID, Sig: v.Signature}
	}
	return out, nil
}

// Packument 返回对外可见的包文档。
func (s *Service) Packument(ctx context.Context, name string) (*Packument, error) {
	set, err := s.settings(ctx)
	if err != nil {
		return nil, err
	}
	pkg, err := s.store.GetPackage(ctx, name)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	local, err := s.store.ListVersions(ctx, name, store.StatusPublished)
	if err != nil {
		return nil, err
	}
	var versions []Version
	for _, v := range local {
		lv, err := localVersion(v)
		if err != nil {
			s.log.Warn("跳过损坏的版本", "err", err)
			continue
		}
		versions = append(versions, lv)
	}
	tags := map[string]string{}
	if pkg != nil {
		tags = pkg.DistTags
	}

	if !localOnly(set, name, pkg) && s.proxyingEnabled(ctx, set) {
		doc, _, err := s.fetchUpstreamPackument(ctx, set, name, 0)
		var re *Error
		switch {
		case errors.Is(err, ErrUpstreamNotFound):
		case errors.As(err, &re):
			return nil, re
		case err != nil:
			if len(versions) == 0 {
				return nil, errf(502, "上游不可用：%v", err)
			}
			s.log.Warn("上游不可用，只返回本地已有版本", "pkg", name, "err", err)
		default:
			statuses, err := s.store.VersionStatuses(ctx, name)
			if err != nil {
				return nil, err
			}
			var upstream []Version
			for _, v := range doc.VersionNames() {
				if st, known := statuses[v]; known && st != store.StatusPublished {
					continue
				}
				uv := doc.Version(v)
				if uv == nil || (uv.Parsed.IsPlugin && pluginNeedsReview(set) && statuses[v] != store.StatusPublished) {
					continue
				}
				upstream = append(upstream, Version{Version: v, Manifest: uv.Manifest, Integrity: uv.Integrity, Shasum: uv.Shasum, Time: uv.Time, Deprecated: uv.Parsed.Deprecated})
			}
			versions = MergeVersions(upstream, versions)
			tags = doc.DistTags
		}
	}
	if len(versions) == 0 {
		return nil, ErrNotFound
	}
	return &Packument{Name: name, Versions: versions, DistTags: tags}, nil
}

// VersionFromFile 从 tarball 文件名里取版本号：<去掉作用域的包名>-<版本>.tgz。
func VersionFromFile(name, file string) (string, bool) {
	base := name
	if i := strings.LastIndex(name, "/"); i >= 0 {
		base = name[i+1:]
	}
	v, ok := strings.CutPrefix(file, base+"-")
	if !ok {
		return "", false
	}
	v, ok = strings.CutSuffix(v, ".tgz")
	return v, ok && v != ""
}

// Tarball 打开某个版本的 tarball。企业作用域之外、本地还没有的版本在回源模式下现拉现存。
func (s *Service) Tarball(ctx context.Context, name, version string) (*os.File, *store.NpmVersion, error) {
	v, err := s.store.GetVersion(ctx, name, version)
	if err == nil {
		if v.Status != store.StatusPublished {
			return nil, nil, ErrNotFound
		}
		f, err := s.blobs.Open(v.BlobKey)
		if err != nil {
			return nil, nil, fmt.Errorf("%s@%s 的 tarball 丢失：%w", name, version, err)
		}
		return f, v, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return nil, nil, err
	}

	set, err := s.settings(ctx)
	if err != nil {
		return nil, nil, err
	}
	pkg, err := s.store.GetPackage(ctx, name)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return nil, nil, err
	}
	if localOnly(set, name, pkg) || !s.proxyingEnabled(ctx, set) {
		return nil, nil, ErrNotFound
	}
	doc, matched, err := s.fetchUpstreamPackument(ctx, set, name, 0)
	var re *Error
	if errors.Is(err, ErrUpstreamNotFound) {
		return nil, nil, ErrNotFound
	}
	if errors.As(err, &re) {
		return nil, nil, re
	}
	if err != nil {
		return nil, nil, errf(502, "上游不可用：%v", err)
	}
	uv := doc.Version(version)
	if uv == nil {
		// 可能是刚发布的新版本，缓存里还没有
		if refreshed, rerr := s.up.PackumentWithAuth(ctx, matched.URL, matched.Token, name, -1); rerr == nil {
			uv = refreshed.Version(version)
		}
	}
	if uv == nil || (uv.Parsed.IsPlugin && pluginNeedsReview(set)) {
		return nil, nil, ErrNotFound
	}
	nv, err := s.mirror(ctx, matched.URL, matched.Token, name, uv, store.StatusPublished, nil, false, "", "")
	if err != nil {
		if errors.As(err, &re) {
			return nil, nil, re
		}
		return nil, nil, errf(502, "%v", err)
	}
	if nv.Status != store.StatusPublished {
		return nil, nil, ErrNotFound
	}
	f, err := s.blobs.Open(nv.BlobKey)
	return f, nv, err
}

func (s *Service) confirmCachedApproval(ctx context.Context, v *store.NpmVersion, previous, digest string) error {
	if err := s.blobs.checkAuditSHA256(v.BlobKey, digest); err != nil {
		return err
	}
	return s.store.RecordMirror(ctx, v, previous, true, true)
}

// mirror 下载并记录一个上游版本；已存在时直接返回本地记录。inspect 为 true 时解包做检查（插件与预载根）。
func (s *Service) mirror(ctx context.Context, baseOrigin, token, name string, uv *UpstreamVersion, status string, publisher *int64, inspect bool, auditSHA256, previous string) (*store.NpmVersion, error) {
	cached := func(v *store.NpmVersion) (*store.NpmVersion, error) {
		if auditSHA256 == "" {
			return v, nil
		}
		return v, s.confirmCachedApproval(ctx, v, previous, auditSHA256)
	}
	if v, err := s.store.GetVersion(ctx, name, uv.Version); err == nil {
		return cached(v)
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	d, err := s.up.FetchTarballWithAuth(ctx, s.blobs, uv.Tarball, baseOrigin, token, uv.Integrity, uv.Shasum, s.MaxTarball)
	if err != nil {
		return nil, err
	}
	if err := s.blobs.checkAuditSHA256(d.Key, auditSHA256); err != nil {
		return nil, err
	}
	var scan json.RawMessage
	if inspect || uv.Parsed.IsPlugin {
		f, err := s.blobs.Open(d.Key)
		if err != nil {
			return nil, err
		}
		info, err := InspectTarball(f)
		f.Close()
		if err != nil {
			return nil, fmt.Errorf("%s@%s：%w", name, uv.Version, err)
		}
		inner, err := ParseManifest(info.PackageJSON)
		if err != nil {
			return nil, fmt.Errorf("%s@%s 的 package.json 不是合法 JSON", name, uv.Version)
		}
		// 元数据与 tarball 里的清单对不上（manifest confusion）：拒收
		if inner.Name != name || inner.Version != uv.Version {
			return nil, fmt.Errorf("%s@%s 的 tarball 里写的是 %s@%s，与上游元数据不一致", name, uv.Version, inner.Name, inner.Version)
		}
		set, err := s.settings(ctx)
		if err != nil {
			return nil, err
		}
		scan, _ = json.Marshal(Check(inner, info, d.Size, set.CompanyScopes()))
	}

	manifest, err := json.Marshal(trimManifest(uv.Manifest))
	if err != nil {
		return nil, err
	}
	nv := &store.NpmVersion{
		Name: name, Version: uv.Version, Manifest: manifest,
		Integrity: d.Integrity, Shasum: d.Shasum, Size: d.Size, BlobKey: d.Key,
		IsPlugin: uv.Parsed.IsPlugin, HasInstallScript: len(uv.Parsed.InstallScripts()) > 0,
		Status: status, Scan: scan, PublisherID: publisher, CreatedAt: uv.Time,
	}
	if nv.CreatedAt.IsZero() {
		nv.CreatedAt = time.Now().UTC()
	}
	if status == store.StatusPublished {
		t := time.Now().UTC().Truncate(time.Millisecond)
		nv.PublishedAt = &t
	}
	if uv.Parsed.Deprecated != "" {
		nv.Deprecated = &uv.Parsed.Deprecated
	}
	pkg := &store.NpmPackage{Name: name, IsPlugin: uv.Parsed.IsPlugin, Title: uv.Parsed.Title(),
		Description: truncateRunes(plainText(uv.Parsed.Description), 1000), Author: truncateRunes(uv.Parsed.Author, 250),
		Homepage: httpURL(uv.Parsed.Homepage), Repository: httpURL(repoURL(uv.Parsed.RepoURL))}
	if err := s.store.EnsureUpstreamPackage(ctx, pkg); err != nil {
		return nil, err
	}
	if uv.Parsed.IsPlugin {
		yes := true
		_ = s.store.UpdatePackageCatalog(ctx, name, store.CatalogPatch{IsPlugin: &yes})
	}
	if err := s.store.RecordMirror(ctx, nv, previous, auditSHA256 != "", false); err != nil {
		if errors.Is(err, store.ErrExists) {
			existing, err := s.store.GetVersion(ctx, name, uv.Version)
			if err != nil {
				return nil, err
			}
			return cached(existing)
		}
		return nil, err
	}
	return nv, nil
}

// trimManifest 去掉不该存的大字段：readme 在版本文档里没有用，上游个别包会塞进去几 MB。
func trimManifest(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		switch k {
		case "readme", "readmeFilename", "_attachments":
			continue
		}
		out[k] = v
	}
	return out
}

// ---- 发布 ----

// PublishDoc 是 npm publish 发来的请求体。
type PublishDoc struct {
	ID          string                     `json:"_id"`
	Name        string                     `json:"name"`
	DistTags    map[string]string          `json:"dist-tags"`
	Versions    map[string]json.RawMessage `json:"versions"`
	Attachments map[string]struct {
		ContentType string `json:"content_type"`
		Data        string `json:"data"`
		Length      int64  `json:"length"`
	} `json:"_attachments"`
	Readme string `json:"readme"`
}

// Publisher 是发布者的身份与权限。
// ConnectName 是 dsh-neigong 生成的 Agent 接入插件在企业作用域下的包名。
const ConnectName = "dsh-enterprise-connect"

type Publisher struct {
	UserID   int64
	Username string
	// 有能力管理权限（可以替别人发新版本、发布后直接上架以外的事交给审核）
	Manager bool
	// 允许管理员导入非企业作用域的外部 / DSH 官方 .tgz 包（不含核心底座包）
	AllowExternal bool
	// 跳过审核直接上架：给 dsh-neigong 自己生成的包（UserID==0）或管理员显式勾选直接上架且无 fail 扫描项时用。
	AutoPublish bool
}

type PublishResult struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Status  string `json:"status"`
	Created bool   `json:"created"`
}

// Publish 发布企业作用域里的一个版本：校验 → 存 tarball → 解包检查 → 入库（待审核或直接上架）。
func (s *Service) Publish(ctx context.Context, p Publisher, doc *PublishDoc) (*PublishResult, error) {
	set, err := s.settings(ctx)
	if err != nil {
		return nil, err
	}
	name := doc.Name
	scopes := set.CompanyScopes()
	if !ValidPublishName(name) {
		return nil, errf(400, "包名 %q 不合法（小写字母、数字与 - . _ ~）", name)
	}
	if !InScopes(name, scopes) {
		if !p.AllowExternal {
			return nil, errf(403, "只能发布到企业作用域（%s），包名要写成 %s/<名字>", strings.Join(scopes, "、"), set.Scope)
		}
		if IsBuiltinDSHCoreBundle(name) {
			return nil, errf(403, "%s 是 DSH 客户端内置核心包，不能作为插件上传覆盖", name)
		}
	}
	// 接入插件由 dsh-neigong 自己生成并直接上架，每台电脑都装。员工抢先发一个同名的包就成了它的维护人，
	// 之后还能改它的标签。
	if strings.HasSuffix(name, "/"+ConnectName) && !p.AutoPublish {
		return nil, errf(403, "%s 这个包名留给 dsh-neigong 生成的 Agent 接入插件，请换一个名字", name)
	}
	if len(doc.Versions) != 1 || len(doc.Attachments) != 1 {
		return nil, errf(400, "一次只能发布一个版本（versions 与 _attachments 各一个）")
	}
	var version string
	var meta json.RawMessage
	for v, m := range doc.Versions {
		version, meta = v, m
	}
	if !ValidVersion(version) {
		return nil, errf(400, "版本号 %q 不是合法的 semver", version)
	}

	pkg, err := s.store.GetPackage(ctx, name)
	switch {
	case errors.Is(err, store.ErrNotFound):
		pkg = nil
	case err != nil:
		return nil, err
	case pkg.Origin != store.OriginHosted:
		return nil, errf(409, "%s 已经作为上游包镜像在本地，不能在企业作用域里发布同名包", name)
	case !ownedBy(pkg, p) && !p.Manager && !p.AutoPublish:
		return nil, errf(403, "%s 由其他人维护，你不能发布新版本", name)
	}
	if _, err := s.store.GetVersion(ctx, name, version); err == nil {
		return nil, errf(409, "%s@%s 已经存在（被驳回或下架的版本号也不能重复使用），请升级版本号后再发布", name, version)
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}

	var att string
	for _, a := range doc.Attachments {
		att = a.Data
	}
	raw, err := base64.StdEncoding.DecodeString(att)
	if err != nil {
		return nil, errf(400, "tarball 不是合法的 base64")
	}
	if int64(len(raw)) > s.MaxTarball {
		return nil, errf(413, "tarball 超过 %d MB", s.MaxTarball>>20)
	}
	d, err := s.blobs.Put(bytes.NewReader(raw), s.MaxTarball)
	if err != nil {
		return nil, err
	}
	var declared struct {
		Dist struct {
			Integrity string `json:"integrity"`
			Shasum    string `json:"shasum"`
		} `json:"dist"`
		GitHead     string `json:"gitHead"`
		NodeVersion string `json:"_nodeVersion"`
		NpmVersion  string `json:"_npmVersion"`
	}
	_ = json.Unmarshal(meta, &declared)
	if declared.Dist.Integrity != "" || declared.Dist.Shasum != "" {
		if err := CheckIntegrity(d, declared.Dist.Integrity, declared.Dist.Shasum); err != nil {
			return nil, errf(400, "tarball 与声明的摘要不一致：%v", err)
		}
	}
	info, err := InspectTarball(bytes.NewReader(raw))
	if err != nil {
		return nil, errf(400, "tarball 无法解包：%v", err)
	}
	var inner map[string]any
	if err := json.Unmarshal(info.PackageJSON, &inner); err != nil {
		return nil, errf(400, "tarball 里的 package.json 不是合法 JSON")
	}
	m := manifestFromMap(inner)
	if m.Name != name || m.Version != version {
		return nil, errf(400, "tarball 里的 package.json 是 %s@%s，与发布信息 %s@%s 不一致", m.Name, m.Version, name, version)
	}

	// 对外的清单以 tarball 里的 package.json 为准（防止发布元数据与实际内容不一致），
	// 只补上 npm 客户端附带的几个说明字段
	stored := trimManifest(inner)
	for k, v := range map[string]string{"gitHead": declared.GitHead, "_nodeVersion": declared.NodeVersion, "_npmVersion": declared.NpmVersion} {
		if v != "" {
			stored[k] = v
		}
	}
	stored["_npmUser"] = map[string]string{"name": p.Username}
	if r := doc.Readme; r != "" && len(r) <= 256<<10 {
		stored["readme"] = r
	}
	manifest, err := json.Marshal(stored)
	if err != nil {
		return nil, err
	}

	items := Check(m, info, d.Size, scopes)
	scan, _ := json.Marshal(items)
	hasFail := slices.ContainsFunc(items, func(i ScanItem) bool { return i.Level == LevelFail })
	hasInstallScripts := len(m.InstallScripts()) > 0
	status := store.StatusPending
	if (p.AutoPublish && (p.UserID == 0 || (!hasFail && !hasInstallScripts))) || (set.AdmissionMode == "open" && !hasFail && !hasInstallScripts) {
		status = store.StatusPublished
	}
	var uid *int64
	if p.UserID > 0 {
		id := p.UserID
		uid = &id
	}
	nv := &store.NpmVersion{
		Name: name, Version: version, Manifest: manifest,
		Integrity: d.Integrity, Shasum: d.Shasum, Size: d.Size, BlobKey: d.Key,
		IsPlugin: m.IsPlugin, HasInstallScript: len(m.InstallScripts()) > 0,
		Status: status, Scan: scan, PublisherID: uid,
	}
	if status == store.StatusPublished {
		// 对外可见之前先签好企业的签名
		if err := s.sign(ctx, nv); err != nil {
			return nil, err
		}
		t := time.Now().UTC().Truncate(time.Millisecond)
		nv.PublishedAt = &t
	}
	tags := map[string]string{}
	for tag, v := range doc.DistTags {
		if v == version && validTag(tag) {
			tags[tag] = v
		}
	}
	if len(tags) == 0 {
		tags["latest"] = version
	}
	catalog := catalogFromManifest(m)
	if pkg != nil && pkg.IsPlugin {
		yes := true
		catalog.IsPlugin = &yes
	}
	created, err := s.store.PublishHosted(ctx, &store.NpmPackage{Name: name, Origin: store.OriginHosted, OwnerID: uid}, nv, tags, catalog)
	if errors.Is(err, store.ErrExists) {
		return nil, errf(409, "%s@%s 正在被同时发布，请稍后重试", name, version)
	}
	if err != nil {
		return nil, err
	}
	return &PublishResult{Name: name, Version: version, Status: status, Created: created}, nil
}

// sign 给就要上架的版本签上企业的签名；没有设置签名方时什么都不做。
func (s *Service) sign(ctx context.Context, v *store.NpmVersion) error {
	if s.signer == nil {
		return nil
	}
	keyID, signature, err := s.signer.SignVersion(ctx, v.Name, v.Version, v.Integrity)
	if err != nil {
		return fmt.Errorf("给 %s@%s 签名：%w", v.Name, v.Version, err)
	}
	v.SignKeyID, v.Signature = keyID, signature
	if v.SignedAt == nil {
		t := time.Now().UTC().Truncate(time.Millisecond)
		v.SignedAt = &t
	}
	return nil
}

// signGoingLive 给即将上架的版本签名：先签、后上架，对外可见的版本不会有一刻是没签名的。
// 已经是现在这把钥匙签的不再重签；别的钥匙签的（已吊销的、或者这个部署换了密钥）换成现在的。
func (s *Service) signGoingLive(ctx context.Context, name, version string, from []string) error {
	if s.signer == nil {
		return nil
	}
	versions, err := s.store.ListVersions(ctx, name, from...)
	if err != nil {
		return err
	}
	for _, v := range versions {
		if version != "" && v.Version != version {
			continue
		}
		keyID, signature, err := s.signer.SignVersion(ctx, v.Name, v.Version, v.Integrity)
		if err != nil {
			return fmt.Errorf("给 %s@%s 签名：%w", v.Name, v.Version, err)
		}
		// 签名方给不出签名：原来签过的保持原样，没签过的就这样上架
		if signature == "" || (v.SignKeyID == keyID && v.Signature != "") {
			continue
		}
		if err := s.store.SetVersionSignature(ctx, v.Name, v.Version, keyID, signature); err != nil {
			return err
		}
	}
	return nil
}

// SignUnsigned 给所有企业托管、已经上架、但签名不可用的版本补签（没签过的，或者 trusted 之外不再信任的钥匙签的）。
// 返回补签的个数。启动时、换钥匙、吊销钥匙之后调用；重复调用不会改已经签好的。
// 签名方给不出签名时（密钥坏了）一个都不改，交给调用方去报。
func (s *Service) SignUnsigned(ctx context.Context, trusted []string) (int, error) {
	if s.signer == nil {
		return 0, nil
	}
	versions, err := s.store.UnsignedPublished(ctx, trusted)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, v := range versions {
		keyID, signature, err := s.signer.SignVersion(ctx, v.Name, v.Version, v.Integrity)
		if err != nil {
			return n, fmt.Errorf("给 %s@%s 签名：%w", v.Name, v.Version, err)
		}
		if signature == "" {
			continue
		}
		if err := s.store.SetVersionSignature(ctx, v.Name, v.Version, keyID, signature); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// catalogFromManifest 从清单派生能力市场的展示信息。
func catalogFromManifest(m *Manifest) store.CatalogPatch {
	title := truncateRunes(m.Title(), 250)
	desc := truncateRunes(plainText(m.Description), 1000)
	author := truncateRunes(m.Author, 250)
	home := httpURL(m.Homepage)
	repo := httpURL(repoURL(m.RepoURL))
	p := store.CatalogPatch{Title: &title, Description: &desc, Author: &author, Homepage: &home, Repository: &repo}
	if slices.Contains(Categories, m.EE.Category) {
		p.Category = &m.EE.Category
	}
	if slices.Contains(Kinds, m.EE.Kind) {
		p.Kind = &m.EE.Kind
	}
	if icon := iconURL(m.EE.Icon); icon != "" {
		p.Icon = &icon
	}
	if m.IsPlugin {
		yes := true
		p.IsPlugin = &yes
	}
	return p
}

// httpURL 只保留 http(s) 地址（与 dsh-index.json 读端的仓库地址同一口径：无凭据、无 query / fragment）。
func httpURL(raw string) string {
	u := webURL(raw)
	if u == nil || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	return u.String()
}

// iconURL 是图标地址：允许 query（GitHub 头像是 …?s=96），不允许凭据与 fragment。
func iconURL(raw string) string { return iconURLFor(raw, "") }

// iconURLFor 按 dsh-index.json 插件市场索引读端的规则保留图标：
// 只允许 https，或与索引同源的 http；否则整个索引会被读端拒收。
func iconURLFor(raw, base string) string {
	u := webURL(raw)
	if u == nil || u.Fragment != "" {
		return ""
	}
	if u.Scheme == "https" {
		return u.String()
	}
	if u.Scheme == "http" {
		b, err := url.Parse(base)
		if err == nil && b.Scheme == "http" && b.Host == u.Host {
			return u.String()
		}
	}
	return ""
}

func webURL(raw string) *url.URL {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || len(u.String()) > 500 {
		return nil
	}
	return u
}

// repoURL 把 git+https://…/x.git、github:owner/repo 之类的写法转成网页地址。
func repoURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if rest, ok := strings.CutPrefix(raw, "github:"); ok {
		raw = "https://github.com/" + rest
	} else if !strings.Contains(raw, ":") && strings.Count(raw, "/") == 1 {
		raw = "https://github.com/" + raw
	}
	raw = strings.TrimPrefix(raw, "git+")
	if rest, ok := strings.CutPrefix(raw, "git://"); ok {
		raw = "https://" + rest
	}
	if rest, ok := strings.CutPrefix(raw, "ssh://git@"); ok {
		raw = "https://" + rest
	}
	return strings.TrimSuffix(raw, ".git")
}

var tagChars = func(r rune) bool {
	return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
}

// validTag：dist-tag 不能是合法的版本范围（npm 的规则），这里再限制成简单字符。
func validTag(tag string) bool {
	if tag == "" || len(tag) > 64 || strings.IndexFunc(tag, tagChars) >= 0 {
		return false
	}
	return ResolveRange(tag, []string{"0.0.0"}, nil) == "" && !ValidVersion(tag)
}

// ---- 已托管包的维护：dist-tag 与弃用 ----

// hostedForWrite 取一个可以由 p 修改的托管包。
func (s *Service) hostedForWrite(ctx context.Context, p Publisher, name string) (*store.NpmPackage, error) {
	pkg, err := s.store.GetPackage(ctx, name)
	if errors.Is(err, store.ErrNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if pkg.Origin != store.OriginHosted {
		return nil, errf(403, "%s 不是企业托管的包", name)
	}
	if !ownedBy(pkg, p) && !p.Manager {
		return nil, errf(403, "%s 由其他人维护", name)
	}
	return pkg, nil
}

// ownedBy 报告包是不是 p 维护的。没有维护人的包（后台任务发布的接入插件）不属于任何员工，
// 只有管理员能动：按「没人维护就谁都能发」处理的话，每台电脑都装的接入插件人人可改。
func ownedBy(pkg *store.NpmPackage, p Publisher) bool {
	return pkg.OwnerID != nil && *pkg.OwnerID == p.UserID
}

// SetDistTag 设置或删除（version 为空）一个 dist-tag。
func (s *Service) SetDistTag(ctx context.Context, p Publisher, name, tag, version string) (map[string]string, error) {
	pkg, err := s.hostedForWrite(ctx, p, name)
	if err != nil {
		return nil, err
	}
	if !validTag(tag) {
		return nil, errf(400, "标签 %q 不合法", tag)
	}
	if version == "" {
		if tag == "latest" {
			return nil, errf(400, "不能删除 latest 标签")
		}
		delete(pkg.DistTags, tag)
	} else {
		if _, err := s.store.GetVersion(ctx, name, version); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil, errf(404, "%s@%s 不存在", name, version)
			}
			return nil, err
		}
		pkg.DistTags[tag] = version
	}
	if err := s.store.SetPackageDistTags(ctx, name, pkg.DistTags); err != nil {
		return nil, err
	}
	return pkg.DistTags, nil
}

// Deprecate 按 npm deprecate 发来的文档更新各版本的弃用说明。
func (s *Service) Deprecate(ctx context.Context, p Publisher, name string, versions map[string]json.RawMessage) (int, error) {
	if _, err := s.hostedForWrite(ctx, p, name); err != nil {
		return 0, err
	}
	existing, err := s.store.ListVersions(ctx, name)
	if err != nil {
		return 0, err
	}
	changed := 0
	for _, v := range existing {
		raw, ok := versions[v.Version]
		if !ok {
			continue
		}
		var body struct {
			Deprecated *string `json:"deprecated"`
		}
		if json.Unmarshal(raw, &body) != nil {
			continue
		}
		var want *string
		if body.Deprecated != nil && *body.Deprecated != "" {
			msg := truncateRunes(*body.Deprecated, 1000)
			want = &msg
		}
		if (want == nil) == (v.Deprecated == nil) && (want == nil || *want == *v.Deprecated) {
			continue
		}
		if err := s.store.SetVersionDeprecated(ctx, name, v.Version, want); err != nil {
			return changed, err
		}
		changed++
	}
	return changed, nil
}

// ---- 审核 ----

// Review 处理审核动作。version 为空时作用于整个包（下架 / 恢复）。
func (s *Service) Review(ctx context.Context, reviewer int64, name, version, action, note string) (int64, error) {
	var from []string
	var to string
	switch action {
	case "approve":
		from, to = []string{store.StatusPending}, store.StatusPublished
	case "reject":
		from, to = []string{store.StatusPending}, store.StatusRejected
	case "unpublish":
		from, to = []string{store.StatusPublished, store.StatusPending}, store.StatusUnpublished
	case "restore":
		from, to = []string{store.StatusUnpublished, store.StatusRejected}, store.StatusPublished
	default:
		return 0, errf(400, "未知的审核动作 %q", action)
	}
	if (action == "reject" || action == "unpublish") && strings.TrimSpace(note) == "" {
		return 0, errf(400, "驳回与下架需要填写原因")
	}
	if version == "" && (action == "approve" || action == "reject") {
		return 0, errf(400, "审核要指定版本")
	}
	// 上架之前先签好：审核通过与恢复都要走到对外可见
	if to == store.StatusPublished {
		if err := s.signGoingLive(ctx, name, version, from); err != nil {
			return 0, err
		}
	}
	// 整包恢复只恢复上过架的版本。否则被驳回的、还没审就随整包下架的版本会跟着一起上架，
	// latest 也会指到没人审过的版本上；这些版本要逐个恢复，那是对这一个版本的决定。
	wasLive := action == "restore" && version == ""
	n, err := s.store.SetVersionStatus(ctx, name, version, from, to, reviewer, truncateRunes(note, 1000), wasLive)
	if err != nil {
		return 0, err
	}
	if n == 0 && wasLive {
		return 0, errf(409, "这个包没有上过架的版本可以恢复；被驳回或没审过的版本请逐个恢复")
	}
	if n == 0 {
		return 0, errf(409, "没有处于可%s状态的版本", map[string]string{"approve": "通过", "reject": "驳回", "unpublish": "下架", "restore": "恢复"}[action])
	}
	return n, nil
}

// Open 打开任意状态版本的 tarball（审核时下载查看用，调用方负责权限）。
func (s *Service) Open(v *store.NpmVersion) (io.ReadCloser, error) { return s.blobs.Open(v.BlobKey) }
