package registry

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// SyncRoot 是一个要预载的包（通常是插件），连同它的依赖闭包一起镜像。
type SyncRoot struct {
	AuditSHA256 string `json:"audit_sha256,omitempty"`
	Name        string `json:"name"`
	// 为空时取上游的 latest
	Version string `json:"version,omitempty"`
	// 来自 dshfind 目录的展示信息（可选）
	Catalog *FeedPlugin `json:"catalog,omitempty"`
}

type CuratedPin struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// CuratedRoot 只接受内功台严选目录的版本与摘要；手工勾选时还要核对客户端看到的条目。
func (s *Service) CuratedRoot(ctx context.Context, name, version string, selected *CuratedPin) (SyncRoot, error) {
	if set, err := s.settings(ctx); err == nil {
		if len(s.AllReadOnlyUpstreams(ctx, set)) == 0 {
			items, _, embErr := EmbeddedNeigongPlugins()
			if embErr != nil {
				return SyncRoot{}, errf(502, "读取内嵌严选目录失败：%v", embErr)
			}
			return selectCuratedRoot(items, name, version, selected)
		}
	}
	items, _, _, err := s.FeedFrom(ctx, "neigong-market", "", false)
	if err != nil {
		return SyncRoot{}, errf(502, "读取严选目录失败：%v", err)
	}
	return selectCuratedRoot(items, name, version, selected)
}

func selectCuratedRoot(items []FeedPlugin, name, version string, selected *CuratedPin) (SyncRoot, error) {
	for _, item := range items {
		if item.Name != name {
			continue
		}
		digest, err := hex.DecodeString(item.AuditSHA256)
		if item.FeedSource == "neigong-market" && item.SourceType == "npm" && ValidVersion(item.Version) && err == nil && len(digest) == sha256.Size &&
			(version == "" || item.Version == version) &&
			(selected == nil || (selected.Version == item.Version && strings.EqualFold(selected.SHA256, item.AuditSHA256))) {
			return SyncRoot{Name: name, Version: item.Version, AuditSHA256: item.AuditSHA256, Catalog: &item}, nil
		}
		break
	}
	return SyncRoot{}, errf(409, "严选版本或摘要与目录不符，请刷新目录后重选")
}

type SyncParams struct {
	Roots []SyncRoot `json:"roots"`
	// 根包（插件）入库后的状态：pending 待审核 / published 直接上架
	RootStatus string `json:"root_status"`
	// 不是插件的根包也要审核（员工申请引入时）
	ForceReview bool `json:"force_review,omitempty"`
	// 申请理由（员工申请引入时）
	Reason string `json:"reason,omitempty"`
}

// 依赖闭包下载的并发数。
const mirrorWorkers = 6

// job 包装一个同步任务的进度与日志，定期写回数据库。
type job struct {
	mu    sync.Mutex
	st    *store.Store
	j     *store.SyncJob
	lines []string
	dirty time.Time
}

func (j *job) logf(format string, args ...any) {
	j.mu.Lock()
	defer j.mu.Unlock()
	line := time.Now().UTC().Format("15:04:05 ") + fmt.Sprintf(format, args...)
	j.lines = append(j.lines, line)
	// 日志只留最近 400 行
	if len(j.lines) > 400 {
		j.lines = j.lines[len(j.lines)-400:]
	}
}

func (j *job) add(done, failed int, bytes int64) {
	j.mu.Lock()
	j.j.Done += done
	j.j.Failed += failed
	j.j.Bytes += bytes
	j.mu.Unlock()
	j.flush(false)
}

func (j *job) flush(force bool) {
	j.mu.Lock()
	if !force && time.Since(j.dirty) < time.Second {
		j.mu.Unlock()
		return
	}
	j.dirty = time.Now()
	j.j.Log = strings.Join(j.lines, "\n")
	snapshot := *j.j
	j.mu.Unlock()
	_ = j.st.UpdateJob(context.Background(), &snapshot)
	j.mu.Lock()
	j.j.FinishedAt = snapshot.FinishedAt
	j.mu.Unlock()
}

func allEmbeddedOfficial(roots []SyncRoot) bool {
	if len(roots) == 0 {
		return false
	}
	for _, r := range roots {
		if _, _, ok := EmbeddedOfficialTarball(r.Name, r.Version); !ok {
			return false
		}
	}
	return true
}

// StartSync 建一个任务并在后台执行，立即返回任务记录。
func (s *Service) StartSync(ctx context.Context, kind string, params SyncParams, by int64) (*store.SyncJob, error) {
	if len(params.Roots) == 0 {
		return nil, errf(400, "没有要同步的包")
	}
	set, err := s.settings(ctx)
	if err != nil {
		return nil, err
	}
	if len(s.AllReadOnlyUpstreams(ctx, set)) == 0 && !allEmbeddedOfficial(params.Roots) {
		return nil, errf(409, "当前是离线模式或没有配置外部只读 npm 源，不能在线预载；请用离线导入")
	}
	for _, r := range params.Roots {
		if !ValidName(r.Name) {
			return nil, errf(400, "包名 %q 不合法", r.Name)
		}
		if _, _, embedded := EmbeddedOfficialTarball(r.Name, r.Version); !embedded && InScopes(r.Name, set.CompanyScopes()) {
			return nil, errf(400, "%s 属于企业作用域，只能在企业内发布，不能从上游预载", r.Name)
		}
	}
	if params.RootStatus != store.StatusPublished {
		params.RootStatus = store.StatusPending
	}
	raw, _ := json.Marshal(params)
	j := &store.SyncJob{Kind: kind, Params: raw, Total: len(params.Roots), OwnerID: s.ownerID}
	if by != 0 {
		j.CreatedBy = &by
	}
	if err := s.store.CreateJob(ctx, j); err != nil {
		return nil, err
	}
	running := *j
	go s.runSync(&running, params, by)
	return j, nil
}

func (s *Service) runSync(j *store.SyncJob, params SyncParams, by int64) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()
	stopHeartbeat := s.startJobHeartbeat(ctx, j.ID)
	defer stopHeartbeat()
	jb := &job{st: s.store, j: j}
	defer func() {
		if r := recover(); r != nil {
			jb.logf("任务异常退出：%v", r)
			jb.j.Status = "failed"
			jb.flush(true)
		}
	}()
	for _, root := range params.Roots {
		if err := s.syncRoot(ctx, jb, root, params, by); err != nil {
			jb.logf("✘ %s：%v", root.Name, err)
			jb.add(1, 1, 0)
			continue
		}
		jb.add(1, 0, 0)
	}
	jb.mu.Lock()
	jb.j.Status = "succeeded"
	if jb.j.Failed > 0 {
		jb.j.Status = "failed"
		if jb.j.Failed < jb.j.Total {
			jb.j.Status = "partial"
		}
	}
	jb.mu.Unlock()
	jb.logf("完成：%d 个成功，%d 个失败", jb.j.Done-jb.j.Failed, jb.j.Failed)
	jb.flush(true)
}

// syncRoot 镜像一个根包与它的依赖闭包，并记下闭包统计。
func (s *Service) syncRoot(ctx context.Context, jb *job, root SyncRoot, params SyncParams, by int64) error {
	set, err := s.settings(ctx)
	if err != nil {
		return err
	}
	if rawTgz, ver, ok := EmbeddedOfficialTarball(root.Name, root.Version); ok {
		return s.syncEmbeddedOfficial(ctx, jb, set, root, rawTgz, ver, params, by)
	}
	if len(s.AllReadOnlyUpstreams(ctx, set)) == 0 {
		return errors.New("上游不可用（离线模式或未配置外部只读源）")
	}
	previous := ""
	pkg, err := s.store.GetPackage(ctx, root.Name)
	if err == nil {
		if pkg.Origin == store.OriginHosted {
			return errors.New("本地已有同名的企业托管包")
		}
		previous = pkg.CuratedVersion
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	if previous != "" || root.AuditSHA256 != "" {
		var pin *CuratedPin
		if root.AuditSHA256 != "" {
			pin = &CuratedPin{Version: root.Version, SHA256: root.AuditSHA256}
		}
		root, err = s.CuratedRoot(ctx, root.Name, root.Version, pin)
		if err != nil {
			return err
		}
		if previous != "" && CompareVersions(root.Version, previous) < 0 {
			return errors.New("严选目录版本早于本地已审核版本")
		}
	}
	doc, matched, err := s.fetchUpstreamPackument(ctx, set, root.Name, -1)
	if err != nil {
		return err
	}
	version := root.Version
	if version == "" {
		version = doc.DistTags["latest"]
	}
	uv := doc.Version(version)
	if uv == nil {
		return fmt.Errorf("上游没有版本 %q", version)
	}
	status := store.StatusPublished
	if root.AuditSHA256 != "" || params.ForceReview || (uv.Parsed.IsPlugin && pluginNeedsReview(set)) {
		status = params.RootStatus
	}
	var publisher *int64
	if by != 0 {
		publisher = &by
	}
	nv, err := s.mirror(ctx, matched.URL, matched.Token, root.Name, uv, status, publisher, true, root.AuditSHA256, previous)
	if err != nil {
		return err
	}
	if root.AuditSHA256 == "" {
		_ = s.store.SetPackageDistTags(ctx, root.Name, doc.DistTags)
	}
	if root.Catalog != nil {
		_ = s.store.UpdatePackageCatalog(ctx, root.Name, root.Catalog.patch())
	}
	jb.logf("· %s@%s（%s）", root.Name, version, nv.Status)

	// 依赖里的插件和根包过同一道审核门：否则员工申请引入一个普通包，它依赖的社区插件会不经审核直接上架
	depPlugin := store.StatusPublished
	if pluginNeedsReview(set) {
		depPlugin = params.RootStatus
	}
	c := &closure{s: s, ctx: ctx, set: set, scopes: set.CompanyScopes(), jb: jb, pluginStatus: depPlugin, seen: map[string]bool{root.Name + "@" + version: true}}
	c.sem = make(chan struct{}, mirrorWorkers)
	c.walk(uv.Parsed)
	c.wg.Wait()

	offline := !c.scripts && len(c.unresolved) == 0 && !nv.HasInstallScript
	if err := s.store.SetClosureStats(ctx, root.Name, c.count, c.size+nv.Size, offline); err != nil {
		return err
	}
	if len(c.unresolved) > 0 {
		jb.logf("  %s 有 %d 个依赖没能镜像：%s", root.Name, len(c.unresolved), strings.Join(c.unresolved, "、"))
	}
	jb.logf("✔ %s@%s：依赖 %d 个，共 %.1f MB%s", root.Name, version, c.count, float64(c.size+nv.Size)/(1<<20),
		map[bool]string{true: "，可离线安装", false: "，含安装脚本或外部依赖，离线可能装不上"}[offline])
	jb.add(0, 0, c.size+nv.Size)
	return nil
}

// syncEmbeddedOfficial 将服务端随二进制内嵌的 L3 官方严选插件直接写入私服（支持 100% 纯离线环境）。
func (s *Service) syncEmbeddedOfficial(ctx context.Context, jb *job, set *store.AppSettings, root SyncRoot, rawTgz []byte, version string, params SyncParams, by int64) error {
	previous := ""
	pkg, err := s.store.GetPackage(ctx, root.Name)
	if err == nil {
		if pkg.Origin == store.OriginHosted {
			return errors.New("本地已有同名的企业托管包")
		}
		previous = pkg.CuratedVersion
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	if previous != "" || root.AuditSHA256 != "" {
		var pin *CuratedPin
		if root.AuditSHA256 != "" {
			pin = &CuratedPin{Version: version, SHA256: root.AuditSHA256}
		}
		root, err = s.CuratedRoot(ctx, root.Name, version, pin)
		if err != nil {
			return err
		}
		if previous != "" && CompareVersions(root.Version, previous) < 0 {
			return errors.New("严选目录版本早于本地已审核版本")
		}
		version = root.Version
	}
	if v, err := s.store.GetVersion(ctx, root.Name, version); err == nil {
		if root.AuditSHA256 != "" {
			if err := s.confirmCachedApproval(ctx, v, previous, root.AuditSHA256); err != nil {
				return err
			}
		}
		if root.Catalog != nil {
			_ = s.store.UpdatePackageCatalog(ctx, root.Name, root.Catalog.patch())
		}
		jb.logf("✔ %s@%s（已存在，L3 官方内嵌包）", root.Name, version)
		return nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}

	d, err := s.blobs.Put(bytes.NewReader(rawTgz), s.MaxTarball)
	if err != nil {
		return err
	}
	if err := s.blobs.checkAuditSHA256(d.Key, root.AuditSHA256); err != nil {
		return err
	}
	f, err := s.blobs.Open(d.Key)
	if err != nil {
		return err
	}
	info, err := InspectTarball(f)
	f.Close()
	if err != nil {
		return fmt.Errorf("%s@%s：%w", root.Name, version, err)
	}
	inner, err := ParseManifest(info.PackageJSON)
	if err != nil {
		return fmt.Errorf("%s@%s 的 package.json 不是合法 JSON", root.Name, version)
	}
	if inner.Name != root.Name || inner.Version != version {
		return fmt.Errorf("%s@%s 的 tarball 清单为 %s@%s，与期望不一致", root.Name, version, inner.Name, inner.Version)
	}
	scan, _ := json.Marshal(Check(inner, info, d.Size, set.CompanyScopes()))

	var rawMap map[string]any
	if err := json.Unmarshal(info.PackageJSON, &rawMap); err != nil {
		return err
	}
	manifest, err := json.Marshal(trimManifest(rawMap))
	if err != nil {
		return err
	}

	status := store.StatusPublished
	if root.AuditSHA256 != "" || params.ForceReview || (inner.IsPlugin && pluginNeedsReview(set)) {
		status = params.RootStatus
	}
	var publisher *int64
	if by != 0 {
		publisher = &by
	}
	nowTime := time.Now().UTC().Truncate(time.Millisecond)
	nv := &store.NpmVersion{
		Name: root.Name, Version: version, Manifest: manifest,
		Integrity: d.Integrity, Shasum: d.Shasum, Size: d.Size, BlobKey: d.Key,
		IsPlugin: inner.IsPlugin, HasInstallScript: len(inner.InstallScripts()) > 0,
		Status: status, Scan: scan, PublisherID: publisher, CreatedAt: nowTime,
	}
	if status == store.StatusPublished {
		nv.PublishedAt = &nowTime
	}
	np := &store.NpmPackage{
		Name: root.Name, IsPlugin: inner.IsPlugin, Title: inner.Title(),
		Description: truncateRunes(plainText(inner.Description), 1000),
		Author:      truncateRunes(inner.Author, 250),
		Homepage:    httpURL(inner.Homepage),
		Repository:  httpURL(repoURL(inner.RepoURL)),
	}
	if err := s.store.EnsureUpstreamPackage(ctx, np); err != nil {
		return err
	}
	if inner.IsPlugin {
		yes := true
		_ = s.store.UpdatePackageCatalog(ctx, root.Name, store.CatalogPatch{IsPlugin: &yes})
	}
	if err := s.store.RecordMirror(ctx, nv, previous, root.AuditSHA256 != "", false); err != nil {
		return err
	}
	if root.AuditSHA256 == "" || status == store.StatusPublished {
		_ = s.store.SetPackageDistTags(ctx, root.Name, map[string]string{"latest": version})
	}
	if root.Catalog != nil {
		_ = s.store.UpdatePackageCatalog(ctx, root.Name, root.Catalog.patch())
	}
	hasDeps := len(inner.Dependencies) > 0 || len(inner.OptionalDependencies) > 0 || len(inner.RequiredPeers()) > 0
	depCount := 0
	var depSize int64
	offline := !nv.HasInstallScript
	var unresolved []string
	if hasDeps && len(s.AllReadOnlyUpstreams(ctx, set)) > 0 {
		depPlugin := store.StatusPublished
		if pluginNeedsReview(set) {
			depPlugin = params.RootStatus
		}
		c := &closure{s: s, ctx: ctx, set: set, scopes: set.CompanyScopes(), jb: jb, pluginStatus: depPlugin, seen: map[string]bool{root.Name + "@" + version: true}}
		c.sem = make(chan struct{}, mirrorWorkers)
		c.walk(inner)
		c.wg.Wait()
		depCount, depSize = c.count, c.size
		unresolved = c.unresolved
		offline = offline && !c.scripts && len(c.unresolved) == 0
	} else if hasDeps {
		scopes := set.CompanyScopes()
		for _, deps := range []map[string]string{inner.Dependencies, inner.RequiredPeers()} {
			for depName := range deps {
				if InScopes(depName, scopes) {
					continue
				}
				pkg, perr := s.store.GetPackage(ctx, depName)
				if perr != nil || pkg == nil {
					offline = false
					unresolved = append(unresolved, depName)
				}
			}
		}
	}
	if err := s.store.SetClosureStats(ctx, root.Name, depCount, d.Size+depSize, offline); err != nil {
		return err
	}
	if len(unresolved) > 0 {
		jb.logf("  %s 有 %d 个依赖尚未在本地私服就绪：%s", root.Name, len(unresolved), strings.Join(unresolved, "、"))
	}
	if depCount > 0 {
		jb.logf("✔ %s@%s（%s，L3 官方内嵌包，依赖 %d 个，共 %.1f MB%s）", root.Name, version, nv.Status, depCount, float64(d.Size+depSize)/(1<<20),
			map[bool]string{true: "，可纯离线安装", false: "，部分依赖尚未完整镜像，离线可能装不上"}[offline])
	} else {
		jb.logf("✔ %s@%s（%s，L3 官方内嵌包，%.1f KB%s）", root.Name, version, nv.Status, float64(d.Size)/1024,
			map[bool]string{true: "，可纯离线安装", false: "，含安装脚本或外部依赖需补齐后才能离线安装"}[offline])
	}
	jb.add(0, 0, d.Size+depSize)
	return nil
}

// closure 并发遍历依赖树：dependencies、optionalDependencies 与非可选的 peerDependencies。
type closure struct {
	s      *Service
	ctx    context.Context
	set    *store.AppSettings
	scopes []string
	jb     *job
	// 依赖里遇到插件时入库的状态（普通依赖总是直接可用）
	pluginStatus string
	sem          chan struct{}
	wg           sync.WaitGroup

	mu         sync.Mutex
	seen       map[string]bool
	count      int
	size       int64
	scripts    bool
	unresolved []string
}

func (c *closure) walk(m *Manifest) {
	for _, deps := range []map[string]string{m.Dependencies, m.OptionalDependencies, m.RequiredPeers()} {
		for name, spec := range deps {
			c.wg.Add(1)
			go func() {
				defer c.wg.Done()
				c.sem <- struct{}{}
				next := c.visit(name, spec)
				<-c.sem
				if next != nil {
					c.walk(next)
				}
			}()
		}
	}
}

// visit 解析并镜像一个依赖，返回需要继续展开的清单（已经见过时返回 nil）。
func (c *closure) visit(name, spec string) *Manifest {
	if alias, ok := strings.CutPrefix(spec, "npm:"); ok {
		// npm:real-name@range
		i := strings.LastIndex(alias, "@")
		if i <= 0 {
			name, spec = alias, "*"
		} else {
			name, spec = alias[:i], alias[i+1:]
		}
	}
	if !ValidName(name) || nonRegistrySpec(spec) {
		c.fail(name + "@" + spec)
		return nil
	}
	// 企业作用域的依赖在本地托管，不去上游找
	if InScopes(name, c.scopes) {
		return nil
	}
	doc, matched, err := c.s.fetchUpstreamPackument(c.ctx, c.set, name, 0)
	if err != nil {
		c.fail(name)
		c.jb.logf("  ✘ %s：%v", name, err)
		return nil
	}
	version := ResolveRange(spec, doc.VersionNames(), doc.DistTags)
	if version == "" {
		c.fail(name + "@" + spec)
		return nil
	}
	key := name + "@" + version
	c.mu.Lock()
	if c.seen[key] {
		c.mu.Unlock()
		return nil
	}
	c.seen[key] = true
	c.mu.Unlock()

	uv := doc.Version(version)
	if uv == nil {
		c.fail(key)
		return nil
	}
	status := store.StatusPublished
	if uv.Parsed.IsPlugin {
		status = c.pluginStatus
	}
	nv, err := c.s.mirror(c.ctx, matched.URL, matched.Token, name, uv, status, nil, false, "", "")
	if err != nil {
		c.fail(key)
		c.jb.logf("  ✘ %s：%v", key, err)
		return nil
	}
	if nv.IsPlugin && nv.Status != store.StatusPublished {
		c.jb.logf("  · 依赖 %s 是插件（%s），审核通过后才能安装", key, nv.Status)
	}
	if len(doc.DistTags) > 0 {
		if pkg, err := c.s.store.GetPackage(c.ctx, name); err == nil && pkg.Origin == store.OriginUpstream {
			_ = c.s.store.SetPackageDistTags(c.ctx, name, doc.DistTags)
		}
	}
	c.mu.Lock()
	c.count++
	c.size += nv.Size
	if nv.HasInstallScript {
		c.scripts = true
	}
	c.mu.Unlock()
	return uv.Parsed
}

func (c *closure) fail(what string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.unresolved) < 50 {
		c.unresolved = append(c.unresolved, what)
	}
}

// nonRegistrySpec 判断依赖是不是 git / URL / 本地路径这类不走 registry 的写法。
func nonRegistrySpec(spec string) bool {
	spec = strings.TrimSpace(spec)
	for _, p := range []string{"git", "github:", "gitlab:", "bitbucket:", "gist:", "file:", "link:", "workspace:", "http:", "https:"} {
		if strings.HasPrefix(spec, p) {
			return true
		}
	}
	// owner/repo 简写
	return strings.Contains(spec, "/") && !strings.HasPrefix(spec, "@")
}

// ---- 已预载插件的新版本 ----

// UpstreamLatest 并发查上游 registry 的 dist-tags.latest（走包信息缓存）；查不到的包不出现在结果里。
// dshfind 目录里的版本常常落后 npm 好几个版本，判断「上游有新版」要以这里为准。
func (s *Service) UpstreamLatest(ctx context.Context, names []string) map[string]string {
	out := map[string]string{}
	var remoteNames []string
	for _, name := range names {
		if _, ver, ok := EmbeddedOfficialTarball(name, ""); ok {
			out[name] = ver
		} else {
			remoteNames = append(remoteNames, name)
		}
	}
	set, err := s.settings(ctx)
	if err != nil {
		return out
	}
	if len(s.AllReadOnlyUpstreams(ctx, set)) == 0 || len(remoteNames) == 0 {
		return out
	}
	var (
		mu  sync.Mutex
		wg  sync.WaitGroup
		sem = make(chan struct{}, mirrorWorkers)
	)
	for _, name := range remoteNames {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			doc, _, err := s.fetchUpstreamPackument(ctx, set, name, 0)
			if err != nil || doc.DistTags["latest"] == "" {
				return
			}
			mu.Lock()
			out[name] = doc.DistTags["latest"]
			mu.Unlock()
		}()
	}
	wg.Wait()
	return out
}

// CheckUpdates 检查已镜像的上游插件有没有新版本，按 upstream.autoSync 设置同步。
func (s *Service) CheckUpdates(ctx context.Context, by int64) (*store.SyncJob, error) {
	set, err := s.settings(ctx)
	if err != nil {
		return nil, err
	}
	if set.Upstream.AutoSync == "off" || len(s.AllReadOnlyUpstreams(ctx, set)) == 0 {
		return nil, nil
	}
	pkgs, err := s.store.ListPackages(ctx, store.PackageFilter{CatalogOnly: true})
	if err != nil {
		return nil, err
	}
	var roots []SyncRoot
	for _, p := range pkgs {
		if p.Origin != store.OriginUpstream || !p.IsPlugin {
			continue
		}
		if p.CuratedVersion != "" {
			root, err := s.CuratedRoot(ctx, p.Name, "", nil)
			if err == nil && CompareVersions(root.Version, p.CuratedVersion) > 0 {
				roots = append(roots, root)
			}
			continue
		}
		doc, _, err := s.fetchUpstreamPackument(ctx, set, p.Name, -1)
		if err != nil {
			continue
		}
		latest := doc.DistTags["latest"]
		if latest == "" {
			continue
		}
		if _, err := s.store.GetVersion(ctx, p.Name, latest); errors.Is(err, store.ErrNotFound) {
			roots = append(roots, SyncRoot{Name: p.Name, Version: latest})
		}
	}
	if len(roots) == 0 {
		return nil, nil
	}
	status := store.StatusPending
	if set.Upstream.AutoSync == "auto" {
		status = store.StatusPublished
	}
	return s.StartSync(ctx, "update", SyncParams{Roots: roots, RootStatus: status}, by)
}
