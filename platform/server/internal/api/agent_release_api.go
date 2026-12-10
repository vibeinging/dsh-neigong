package api

import (
	"bytes"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const maxImportedAgentReleaseBytes = 1 << 30 // 1 GiB

var agentReleaseVersionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`)

// Downloads accept an enterprise admin session or an authenticated desktop employee.
func (s *Server) requireReleaseReader(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			p, ok := s.entPrincipal(w, r)
			if !ok {
				return
			}
			if p.ClientKind != store.ClientKindDSH {
				writeErr(w, http.StatusForbidden, "请通过企业客户端下载安装包")
				return
			}
			s.recordTokenUse(r, p)
			next.ServeHTTP(w, r.WithContext(withUser(r.Context(), p.User, p.Access)))
			return
		}
		s.requireSessionScope(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			a := currentAccess(r)
			if !enterpriseAdmin(a) && !a.Has(rbac.PortalView) {
				writeErr(w, http.StatusForbidden, "没有下载安装包的权限")
				return
			}
			next.ServeHTTP(w, r)
		}), sessionAdmin).ServeHTTP(w, r)
	})
}

func publicAgentRelease(r *store.AgentRelease, base string) map[string]any {
	source := "official"
	if r.UpstreamURL == "" {
		source = "import"
	}
	return map[string]any{
		"id": r.ID, "target": r.Target, "kind": r.Kind, "version": r.Version, "released_at": r.ReleasedAt,
		"size": r.Size, "sha512": r.SHA512, "recommended": r.Recommended, "verified": r.Kind != "dmg" || r.SHA512 != "",
		"source": source, "download_url": base + "/dl/" + r.Target + "/" + url.PathEscape(r.File),
	}
}

func (s *Server) handleAgentReleases(w http.ResponseWriter, r *http.Request) {
	set, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var out []map[string]any
	if set.Distribution.Enabled {
		targets := make([]string, 0, len(s.releaseFeeds))
		for target := range s.releaseFeeds {
			targets = append(targets, target)
		}
		sort.Strings(targets)
		for _, target := range targets {
			items, err := s.store.ListAgentReleases(r.Context(), target)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			for _, item := range items {
				if item.State == store.ReleaseMirrored {
					out = append(out, publicAgentRelease(item, s.publicBase(r)))
				}
			}
		}
	}
	if out == nil {
		out = []map[string]any{}
	}
	pushMode := set.Distribution.PushMode
	if pushMode == "" {
		pushMode = "notify"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":   set.Distribution.Enabled,
		"push_mode": pushMode,
		"push_note": set.Distribution.PushNote,
		"releases":  out,
	})
}

func (s *Server) handleAdminAgentReleases(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListAgentReleases(r.Context(), "")
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		source := "official"
		if item.UpstreamURL == "" {
			source = "import"
		}
		v := map[string]any{
			"id": item.ID, "target": item.Target, "kind": item.Kind, "version": item.Version, "released_at": item.ReleasedAt,
			"file": item.File, "size": item.Size, "sha512": item.SHA512, "upstream_url": item.UpstreamURL,
			"state": item.State, "recommended": item.Recommended, "error": item.Error, "mirrored_at": item.MirroredAt,
			"created_at": item.CreatedAt, "verified": item.Kind != "dmg" || item.SHA512 != "", "source": source,
		}
		if item.State == store.ReleaseDownloading {
			var downloaded int64
			if part, err := s.releasePartPath(item); err == nil {
				if info, err := os.Stat(part); err == nil {
					downloaded = info.Size()
				}
			}
			v["downloaded"] = downloaded
		}
		out = append(out, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"releases": out, "upstream_feed": s.hasUpstreamReleaseFeed()})
}

func (s *Server) handleCheckAgentReleases(w http.ResponseWriter, r *http.Request) {
	s.kickAgentReleases()
	s.audit(r, auditAgentReleaseCheck, "", nil)
	writeJSON(w, http.StatusAccepted, map[string]bool{"ok": true})
}

func (s *Server) handleMirrorAgentRelease(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	item, err := s.store.AgentReleaseByID(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "版本不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if item.State == store.ReleaseMirrored {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if strings.TrimSpace(item.UpstreamURL) == "" {
		writeErr(w, http.StatusBadRequest, "离线导入的安装包没有官方上游地址，请使用 dsh-neigong agent push 重新上传")
		return
	}
	go func() {
		if err := s.downloadAgentRelease(context.WithoutCancel(r.Context()), id); err != nil {
			s.log.Warn("下载 Desktop 安装包失败", "id", id, "err", err)
		}
	}()
	s.audit(r, auditAgentReleaseMirror, item.Target+"/"+item.File, map[string]any{"version": item.Version})
	writeJSON(w, http.StatusAccepted, map[string]bool{"ok": true})
}

func (s *Server) handleRecommendAgentRelease(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.store.SetAgentReleaseRecommended(r.Context(), id); err != nil {
		switch {
		case notFound(err):
			writeErr(w, http.StatusNotFound, "版本不存在")
		case errors.Is(err, store.ErrReleaseNotMirrored):
			writeErr(w, http.StatusBadRequest, err.Error())
		default:
			s.internalErr(w, r, err)
		}
		return
	}
	s.hub.notify()
	s.audit(r, auditAgentReleaseRecommend, "agent-release:"+r.PathValue("id"), nil)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type entDesktopRelease struct {
	ID          int64     `json:"id"`
	Target      string    `json:"target"`
	Kind        string    `json:"kind"`
	Version     string    `json:"version"`
	File        string    `json:"file"`
	Size        int64     `json:"size"`
	SHA512      string    `json:"sha512"`
	Verified    bool      `json:"verified"`
	Source      string    `json:"source"`
	ReleasedAt  time.Time `json:"released_at"`
	DownloadURL string    `json:"download_url"`
}

type entDesktopUpdate struct {
	Mode     string                       `json:"mode"`
	Note     string                       `json:"note,omitempty"`
	Releases map[string]entDesktopRelease `json:"releases"`
}

func (s *Server) desktopUpdateCatalog(ctx context.Context, set *store.AppSettings, base string) (*entDesktopUpdate, error) {
	mode := set.Distribution.PushMode
	if mode == "" {
		mode = "notify"
	}
	out := &entDesktopUpdate{
		Mode:     mode,
		Note:     set.Distribution.PushNote,
		Releases: map[string]entDesktopRelease{},
	}
	if !set.Distribution.Enabled || mode == "off" {
		out.Mode = "off"
		out.Note = ""
		return out, nil
	}
	items, err := s.store.ListAgentReleases(ctx, "")
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if !item.Recommended || item.State != store.ReleaseMirrored {
			continue
		}
		if _, exists := out.Releases[item.Target]; exists {
			continue
		}
		source := "official"
		if item.UpstreamURL == "" {
			source = "import"
		}
		dl := "/dl/" + item.Target + "/" + url.PathEscape(item.File)
		if base != "" {
			dl = base + dl
		}
		out.Releases[item.Target] = entDesktopRelease{
			ID:          item.ID,
			Target:      item.Target,
			Kind:        item.Kind,
			Version:     item.Version,
			File:        item.File,
			Size:        item.Size,
			SHA512:      item.SHA512,
			Verified:    item.Kind != "dmg" || item.SHA512 != "",
			Source:      source,
			ReleasedAt:  item.ReleasedAt,
			DownloadURL: dl,
		}
	}
	return out, nil
}

func (s *Server) handleUpdateAgentReleasePush(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled  *bool  `json:"enabled"`
		PushMode string `json:"push_mode"`
		PushNote string `json:"push_note"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求内容格式不对")
		return
	}
	mode := strings.TrimSpace(body.PushMode)
	if !slices.Contains([]string{"off", "notify", "auto_download"}, mode) {
		writeErr(w, http.StatusBadRequest, "Desktop 版本推送模式取值不对："+mode)
		return
	}
	note := strings.TrimSpace(body.PushNote)
	if len([]rune(note)) > 200 {
		writeErr(w, http.StatusBadRequest, "Desktop 升级说明不能超过 200 个字符")
		return
	}
	cur, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	next := cur.Clone()
	if body.Enabled != nil {
		next.Distribution.Enabled = *body.Enabled
	}
	next.Distribution.PushMode = mode
	next.Distribution.PushNote = note
	if err := s.store.SaveSettings(r.Context(), next, currentUser(r).ID); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.settings.mu.Lock()
	s.settings.v = nil
	s.settings.mu.Unlock()
	s.hub.notify()
	s.audit(r, auditAgentReleasePush, mode, map[string]any{"enabled": next.Distribution.Enabled, "push_mode": mode, "push_note": note})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "enabled": next.Distribution.Enabled, "push_mode": mode, "push_note": note})
}

func parseAgentHost(raw string) (kind, version, target string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "unknown", "", ""
	}
	if raw == "cli" {
		return "cli", "", ""
	}
	parseDesktop := func(rest, hostKind string) (string, string, string) {
		parts := strings.Split(rest, "/")
		v := strings.TrimSpace(parts[0])
		if strings.EqualFold(v, "unknown") {
			v = ""
		}
		var t string
		if len(parts) >= 2 {
			cand := strings.TrimSpace(parts[1])
			if cand == "mac-arm64" || cand == "mac-x64" || cand == "win-x64" {
				t = cand
			}
		}
		return hostKind, v, t
	}
	if rest, ok := strings.CutPrefix(raw, "neigong-desktop/"); ok {
		return parseDesktop(rest, "neigong_desktop")
	}
	if rest, ok := strings.CutPrefix(raw, "dsh-desktop/"); ok {
		return parseDesktop(rest, "upstream_dsh")
	}
	if rest, ok := strings.CutPrefix(raw, "desktop/"); ok {
		return parseDesktop(rest, "upstream_dsh")
	}
	return "unknown", "", ""
}

func isAllASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func compareDigitStrings(a, b string) int {
	a = strings.TrimLeft(a, "0")
	if a == "" {
		a = "0"
	}
	b = strings.TrimLeft(b, "0")
	if b == "" {
		b = "0"
	}
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

func compareReleaseVersion(a, b string) int {
	parse := func(v string) ([]int, string) {
		v = strings.TrimSpace(v)
		v = strings.TrimPrefix(strings.TrimPrefix(v, "v"), "V")
		v, _, _ = strings.Cut(v, "+")
		core, pre, _ := strings.Cut(v, "-")
		segs := strings.Split(core, ".")
		nums := make([]int, len(segs))
		for i, seg := range segs {
			n, _ := strconv.Atoi(seg)
			nums[i] = n
		}
		return nums, pre
	}
	an, ap := parse(a)
	bn, bp := parse(b)
	n := len(an)
	if len(bn) > n {
		n = len(bn)
	}
	for i := 0; i < n; i++ {
		var av, bv int
		if i < len(an) {
			av = an[i]
		}
		if i < len(bn) {
			bv = bn[i]
		}
		if av != bv {
			if av < bv {
				return -1
			}
			return 1
		}
	}
	if ap == bp {
		return 0
	}
	if ap == "" {
		return 1
	}
	if bp == "" {
		return -1
	}
	as := strings.Split(ap, ".")
	bs := strings.Split(bp, ".")
	limit := len(as)
	if len(bs) < limit {
		limit = len(bs)
	}
	for i := 0; i < limit; i++ {
		if as[i] == bs[i] {
			continue
		}
		aNum := isAllASCIIDigits(as[i])
		bNum := isAllASCIIDigits(bs[i])
		if aNum && bNum {
			return compareDigitStrings(as[i], bs[i])
		}
		if aNum != bNum {
			if aNum {
				return -1
			}
			return 1
		}
		return strings.Compare(as[i], bs[i])
	}
	if len(as) < len(bs) {
		return -1
	}
	return 1
}

func (s *Server) handleAdminAgentReleaseClients(w http.ResponseWriter, r *http.Request) {
	set, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items, err := s.store.ListAllAgentClients(r.Context(), time.Now().Add(-30*24*time.Hour))
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	releases, err := s.store.ListAgentReleases(r.Context(), "")
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	recommended := map[string]string{}
	uniqueVersions := map[string]bool{}
	for _, rel := range releases {
		if rel.Recommended && rel.State == store.ReleaseMirrored {
			if _, ok := recommended[rel.Target]; !ok {
				recommended[rel.Target] = rel.Version
				uniqueVersions[rel.Version] = true
			}
		}
	}
	fallbackVersion := ""
	if len(uniqueVersions) == 1 {
		for v := range uniqueVersions {
			fallbackVersion = v
		}
	}

	type fleetClient struct {
		Username           string     `json:"username"`
		Department         string     `json:"department"`
		ClientName         string     `json:"client_name"`
		LastClient         string     `json:"last_client"`
		LastHost           string     `json:"last_host"`
		HostKind           string     `json:"host_kind"`
		Version            string     `json:"version"`
		Target             string     `json:"target"`
		RecommendedVersion string     `json:"recommended_version"`
		Status             string     `json:"status"`
		LastUsedAt         *time.Time `json:"last_used_at"`
	}
	out := make([]fleetClient, 0, len(items))
	summary := map[string]int{"total": 0, "up_to_date": 0, "outdated": 0, "upstream": 0, "unknown": 0}
	seenDevices := map[string]bool{}
	for _, item := range items {
		kind, ver, target := parseAgentHost(item.LastHost)
		var dedupeKey string
		if cname := strings.ToLower(strings.TrimSpace(item.ClientName)); cname != "" {
			dedupeKey = fmt.Sprintf("u:%d:k:%s:c:%s", item.UserID, kind, cname)
		} else if kind != "unknown" || target != "" {
			dedupeKey = fmt.Sprintf("u:%d:h:%s:%s", item.UserID, kind, target)
		}
		if dedupeKey != "" {
			if seenDevices[dedupeKey] {
				continue
			}
			seenDevices[dedupeKey] = true
		}
		rec := ""
		status := "unknown"
		switch kind {
		case "neigong_desktop":
			if target != "" {
				rec = recommended[target]
			} else {
				rec = fallbackVersion
			}
			if ver != "" && rec != "" {
				if compareReleaseVersion(ver, rec) >= 0 {
					status = "up_to_date"
				} else {
					status = "outdated"
				}
			}
		case "upstream_dsh":
			status = "upstream"
		}
		summary["total"]++
		summary[status]++
		out = append(out, fleetClient{
			Username:           item.Username,
			Department:         item.Department,
			ClientName:         item.ClientName,
			LastClient:         item.LastClient,
			LastHost:           item.LastHost,
			HostKind:           kind,
			Version:            ver,
			Target:             target,
			RecommendedVersion: rec,
			Status:             status,
			LastUsedAt:         item.LastUsedAt,
		})
	}
	pushMode := set.Distribution.PushMode
	if pushMode == "" {
		pushMode = "notify"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"push_mode":   pushMode,
		"push_note":   set.Distribution.PushNote,
		"summary":     summary,
		"recommended": recommended,
		"clients":     out,
	})
}

func (s *Server) handleImportAgentRelease(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	item := &store.AgentRelease{
		Target:     q.Get("target"),
		Version:    strings.TrimSpace(q.Get("version")),
		File:       q.Get("file"),
		ReleasedAt: time.Now(),
		State:      store.ReleaseMirrored,
	}
	item.Kind = releaseKind(item.File)
	ext := strings.ToLower(filepath.Ext(item.File))
	if ext == ".dmg" {
		item.Kind = "dmg"
	}
	part, err := s.releasePartPath(item)
	windowsFile := ext == ".exe" || ext == ".msi"
	macFile := ext == ".zip" || ext == ".dmg"
	if err != nil || !agentReleaseVersionPattern.MatchString(item.Version) || strings.ContainsAny(item.File, "\x00\r\n") ||
		(item.Target == "win-x64" && !windowsFile) || (item.Target != "win-x64" && !macFile) {
		writeErr(w, http.StatusBadRequest, "平台、版本或安装包文件名无效")
		return
	}
	var expected []byte
	rawSum := strings.TrimSpace(q.Get("sha512"))
	if len(rawSum) >= 7 && strings.EqualFold(rawSum[:7], "sha512:") {
		rawSum = rawSum[7:]
	}
	rawSum = strings.Join(strings.Fields(rawSum), "")
	if rawSum != "" || strings.TrimSpace(q.Get("sha512")) != "" {
		expected, err = base64.StdEncoding.DecodeString(rawSum)
		if err != nil || len(expected) != sha512.Size {
			expected, err = hex.DecodeString(rawSum)
		}
		if err != nil || len(expected) != sha512.Size {
			writeErr(w, http.StatusBadRequest, "SHA-512 格式无效，请仅粘贴完整的 sha512 值")
			return
		}
	}
	s.releaseMu.Lock()
	if s.releaseJobs[item.Target] {
		s.releaseMu.Unlock()
		writeErr(w, http.StatusConflict, "该平台正在下载或导入，请稍后重试")
		return
	}
	s.releaseJobs[item.Target] = true
	s.releaseMu.Unlock()
	defer func() {
		s.releaseMu.Lock()
		delete(s.releaseJobs, item.Target)
		s.releaseMu.Unlock()
	}()

	ctx := r.Context()
	rows, err := s.store.ListAgentReleases(ctx, item.Target)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var old *store.AgentRelease
	for _, row := range rows {
		if row.Kind == item.Kind && row.Version == item.Version {
			old = row
			item.ID = row.ID
		}
		if (row.File == item.File && (row.Version != item.Version || row.Kind != item.Kind)) ||
			(row.Kind == item.Kind && row.Version == item.Version && row.State == store.ReleaseDownloading) {
			writeErr(w, http.StatusConflict, "该平台正在下载或导入，或文件名已被其他版本使用")
			return
		}
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if old != nil {
		if err = s.store.UpdateAgentReleaseState(ctx, old.ID, store.ReleaseDownloading, old.LocalPath, ""); err != nil {
			s.internalErr(w, r, err)
			return
		}
	}
	renamed, finished := false, false
	defer func() {
		if finished {
			return
		}
		recoveryCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if renamed && item.ID != 0 {
			msg := "离线安装包导入失败"
			if err != nil {
				msg = err.Error()
			}
			_ = s.store.UpdateAgentReleaseState(recoveryCtx, item.ID, store.ReleaseFailed, "", msg)
		} else if !renamed && old != nil {
			_ = s.store.RestoreAgentReleaseState(recoveryCtx, old)
		} else if renamed {
			_ = os.Remove(item.LocalPath)
		}
	}()

	if err = os.MkdirAll(filepath.Dir(part), 0o700); err != nil {
		s.internalErr(w, r, err)
		return
	}
	f, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	defer func() { _ = f.Close(); _ = os.Remove(part) }()
	r.Body = http.MaxBytesReader(w, r.Body, maxImportedAgentReleaseBytes)
	h := sha512.New()
	size, err := io.Copy(io.MultiWriter(f, h), r.Body)
	if err != nil || size == 0 {
		var tooLarge *http.MaxBytesError
		status := http.StatusBadRequest
		if errors.As(err, &tooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeErr(w, status, "安装包为空、超过大小限制或上传中断")
		return
	}
	if expected != nil && !bytes.Equal(expected, h.Sum(nil)) {
		writeErr(w, http.StatusBadRequest, "SHA-512 校验不一致，请核对文件与校验值")
		return
	}
	if err = f.Sync(); err != nil {
		s.internalErr(w, r, err)
		return
	}
	if err = f.Close(); err != nil {
		s.internalErr(w, r, err)
		return
	}
	item.Size = size
	item.SHA512 = base64.StdEncoding.EncodeToString(h.Sum(nil))
	item.LocalPath = strings.TrimSuffix(part, ".part")
	if err = os.Rename(part, item.LocalPath); err != nil {
		s.internalErr(w, r, err)
		return
	}
	renamed = true
	if old == nil {
		item.State = store.ReleaseDownloading
		err = s.store.CreateAgentRelease(ctx, item)
	} else {
		err = s.store.UpdateImportedAgentReleaseMetadata(ctx, item)
	}
	if err == nil {
		err = s.store.FinishAgentRelease(ctx, item.ID, size, item.SHA512, item.LocalPath)
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if old != nil && old.LocalPath != "" && old.LocalPath != item.LocalPath {
		if err = os.Remove(old.LocalPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.internalErr(w, r, err)
			return
		}
	}
	finished = true
	recommended := false
	if rec := strings.TrimSpace(q.Get("recommend")); rec == "1" || strings.EqualFold(rec, "true") {
		if err = s.store.SetAgentReleaseRecommended(ctx, item.ID); err != nil {
			s.internalErr(w, r, err)
			return
		}
		recommended = true
	}
	if err = s.cleanupAgentReleases(ctx, item.Target, set.Distribution.KeepVersions); err != nil {
		s.log.Warn("离线导入后清理旧版本失败", "target", item.Target, "err", err)
	}
	s.hub.notify()
	s.audit(r, auditAgentReleaseImport, item.Target+"/"+item.File, map[string]any{"version": item.Version, "recommended": recommended})
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "id": item.ID, "target": item.Target, "version": item.Version, "recommended": recommended})
}

func (s *Server) handleDeleteAgentRelease(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	item, err := s.store.AgentReleaseByID(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "版本不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if item.Recommended {
		writeErr(w, http.StatusBadRequest, store.ErrReleaseRecommended.Error())
		return
	}
	if item.State == store.ReleaseDownloading {
		writeErr(w, http.StatusConflict, "下载中的版本不能删除")
		return
	}
	if item.LocalPath != "" {
		if err := os.Remove(item.LocalPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.internalErr(w, r, err)
			return
		}
	}
	if err := s.store.ResetAgentRelease(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.hub.notify()
	s.audit(r, auditAgentReleaseDelete, item.Target+"/"+item.File, map[string]any{"version": item.Version})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDownloadAgentRelease(w http.ResponseWriter, r *http.Request) {
	target, file := r.PathValue("target"), r.PathValue("file")
	if target == "" || file == "" || file == "." || file == ".." || strings.Contains(file, `/`) || strings.Contains(file, `\`) {
		writeErr(w, http.StatusBadRequest, "安装包路径无效")
		return
	}
	items, err := s.store.ListAgentReleases(r.Context(), target)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var item *store.AgentRelease
	for _, candidate := range items {
		if candidate.File == file && candidate.State == store.ReleaseMirrored {
			item = candidate
			break
		}
	}
	if item == nil {
		writeErr(w, http.StatusNotFound, "安装包不存在或尚未下载到 dsh-neigong")
		return
	}
	part, err := s.releasePartPath(item)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "安装包路径无效")
		return
	}
	name := strings.TrimSuffix(part, ".part")
	f, err := os.Open(filepath.Clean(name))
	if errors.Is(err, os.ErrNotExist) {
		writeErr(w, http.StatusNotFound, "本地安装包不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	modTime := item.ReleasedAt
	if item.MirroredAt != nil {
		modTime = *item.MirroredAt
	}
	if modTime.Equal(time.Time{}) {
		modTime = info.ModTime()
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": item.File}))
	w.Header().Set("X-Checksum-Sha512", item.SHA512)
	http.ServeContent(w, r, item.File, modTime, f)
}
