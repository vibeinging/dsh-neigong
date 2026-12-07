package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// marketBindingSettingsKey 独立存一行，避免被所有登录员工可读的 GET /api/settings 暴露令牌。
const marketBindingSettingsKey = "market_binding"

type marketBindingStored struct {
	Mode                 string `json:"mode"` // unbound | official | custom
	URL                  string `json:"url"`
	TokenEnc             string `json:"tokenEnc,omitempty"`
	TokenPrefix          string `json:"tokenPrefix,omitempty"`
	AutoCheckRevocations bool   `json:"auto_check_revocations"`
	ReportInstalls       bool   `json:"report_installs"`
}

func defaultMarketBindingStored() marketBindingStored {
	return marketBindingStored{
		Mode:                 "unbound",
		AutoCheckRevocations: true,
		ReportInstalls:       false,
	}
}

func (s *Server) loadMarketBinding(ctx context.Context) (registry.MarketBinding, string, error) {
	st := defaultMarketBindingStored()
	if _, err := s.store.GetSettingJSON(ctx, marketBindingSettingsKey, &st); err != nil {
		return registry.MarketBinding{}, "", err
	}
	if st.Mode != "unbound" && st.Mode != "official" && st.Mode != "custom" {
		st.Mode = "unbound"
	}
	b := registry.MarketBinding{
		Mode:                 st.Mode,
		URL:                  st.URL,
		AutoCheckRevocations: st.AutoCheckRevocations,
		ReportInstalls:       st.ReportInstalls,
	}
	if st.TokenEnc != "" {
		raw, err := base64.StdEncoding.DecodeString(st.TokenEnc)
		if err != nil {
			return registry.MarketBinding{}, "", err
		}
		tok, err := s.box.Open(raw)
		if err != nil {
			return registry.MarketBinding{}, "", fmt.Errorf("解密企业市场绑定令牌失败（主密钥是否更换？）：%w", err)
		}
		b.Token = string(tok)
	}
	return b, st.TokenPrefix, nil
}

func (s *Server) loadRegistryMarketBinding(ctx context.Context) (registry.MarketBinding, error) {
	b, _, err := s.loadMarketBinding(ctx)
	return b, err
}

func (s *Server) saveMarketBinding(ctx context.Context, b registry.MarketBinding, userID int64) (string, error) {
	st := marketBindingStored{
		Mode:                 b.Mode,
		URL:                  strings.TrimRight(strings.TrimSpace(b.URL), "/"),
		AutoCheckRevocations: b.AutoCheckRevocations,
		ReportInstalls:       b.ReportInstalls,
	}
	if strings.TrimSpace(b.Token) != "" {
		tok := strings.TrimSpace(b.Token)
		sealed, err := s.box.Seal([]byte(tok))
		if err != nil {
			return "", err
		}
		st.TokenEnc = base64.StdEncoding.EncodeToString(sealed)
		if len(tok) > 10 {
			st.TokenPrefix = tok[:10] + "…"
		} else {
			st.TokenPrefix = "***"
		}
	}
	return st.TokenPrefix, s.store.PutSettingJSON(ctx, marketBindingSettingsKey, st, userID)
}

type marketBindingView struct {
	Mode                 string `json:"mode"`
	URL                  string `json:"url"`
	EffectiveURL         string `json:"effective_url"`
	DefaultOfficialURL   string `json:"default_official_url"`
	TokenSet             bool   `json:"token_set"`
	TokenPrefix          string `json:"token_prefix,omitempty"`
	AutoCheckRevocations bool   `json:"auto_check_revocations"`
	ReportInstalls       bool   `json:"report_installs"`
	EnvOverride          string `json:"env_override,omitempty"`
}

func buildMarketBindingView(b registry.MarketBinding, prefix string) marketBindingView {
	return marketBindingView{
		Mode:                 b.Mode,
		URL:                  b.URL,
		EffectiveURL:         b.EffectiveURL(),
		DefaultOfficialURL:   registry.DefaultOfficialMarketURL,
		TokenSet:             b.Token != "",
		TokenPrefix:          prefix,
		AutoCheckRevocations: b.AutoCheckRevocations,
		ReportInstalls:       b.ReportInstalls,
		EnvOverride:          strings.TrimSpace(os.Getenv("DSH_NEIGONG_MARKET_URL")),
	}
}

// GET /api/admin/market-binding
func (s *Server) handleGetMarketBinding(w http.ResponseWriter, r *http.Request) {
	b, prefix, err := s.loadMarketBinding(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, buildMarketBindingView(b, prefix))
}

// PUT /api/admin/market-binding
func (s *Server) handlePutMarketBinding(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Mode                 string  `json:"mode"`
		URL                  string  `json:"url"`
		Token                *string `json:"token,omitempty"`
		ClearToken           bool    `json:"clear_token,omitempty"`
		AutoCheckRevocations *bool   `json:"auto_check_revocations,omitempty"`
		ReportInstalls       *bool   `json:"report_installs,omitempty"`
	}
	if !readJSONLimit(w, r, &req, 64<<10) {
		return
	}
	req.Mode = strings.TrimSpace(req.Mode)
	if req.Mode != "unbound" && req.Mode != "official" && req.Mode != "custom" {
		writeErr(w, http.StatusBadRequest, "绑定模式只能是 unbound（不绑定）、official（官方市场）或 custom（自定义市场）")
		return
	}
	cleanURL := strings.TrimRight(strings.TrimSpace(req.URL), "/")
	if req.Mode == "custom" {
		u, err := url.Parse(cleanURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
			writeErr(w, http.StatusBadRequest, "自定义市场地址必须是 http(s):// 开头的完整 URL，且不能包含账号密码")
			return
		}
	} else if req.Mode == "official" && cleanURL != "" {
		u, err := url.Parse(cleanURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
			writeErr(w, http.StatusBadRequest, "官方市场地址格式无效")
			return
		}
	} else if req.Mode == "unbound" {
		cleanURL = ""
	}

	cur, _, err := s.loadMarketBinding(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	next := cur
	next.Mode = req.Mode
	next.URL = cleanURL
	if req.ClearToken {
		next.Token = ""
	} else if req.Token != nil && strings.TrimSpace(*req.Token) != "" {
		next.Token = strings.TrimSpace(*req.Token)
	}
	if req.AutoCheckRevocations != nil {
		next.AutoCheckRevocations = *req.AutoCheckRevocations
	}
	if req.ReportInstalls != nil {
		next.ReportInstalls = *req.ReportInstalls
	}

	prefix, err := s.saveMarketBinding(r.Context(), next, currentUser(r).ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if s.registry != nil {
		s.registry.InvalidateNeigongMarketCache()
	}
	s.audit(r, "market_binding.update", next.Mode, map[string]any{
		"mode":                   next.Mode,
		"effective_url":          next.EffectiveURL(),
		"token_set":              next.Token != "",
		"auto_check_revocations": next.AutoCheckRevocations,
		"report_installs":        next.ReportInstalls,
	})
	writeJSON(w, http.StatusOK, buildMarketBindingView(next, prefix))
}

// POST /api/admin/market-binding/test
func (s *Server) handleTestMarketBinding(w http.ResponseWriter, r *http.Request) {
	if !s.registryReady(w) {
		return
	}
	cur, _, err := s.loadMarketBinding(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req struct {
		Mode          string  `json:"mode,omitempty"`
		URL           string  `json:"url,omitempty"`
		Token         *string `json:"token,omitempty"`
		UseSavedToken bool    `json:"use_saved_token,omitempty"`
	}
	if r.Body != nil {
		if decErr := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); decErr != nil && !errors.Is(decErr, io.EOF) {
			writeErr(w, http.StatusBadRequest, "请求格式错误")
			return
		}
	}

	testBinding := cur
	if strings.TrimSpace(req.Mode) != "" {
		testBinding.Mode = strings.TrimSpace(req.Mode)
		testBinding.URL = strings.TrimRight(strings.TrimSpace(req.URL), "/")
		if req.Token != nil && strings.TrimSpace(*req.Token) != "" {
			testBinding.Token = strings.TrimSpace(*req.Token)
		} else if !req.UseSavedToken {
			testBinding.Token = ""
		}
	}
	if testBinding.Mode == "unbound" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"mode":    "unbound",
			"message": "当前处于独立不绑定模式（零外呼），仅使用随系统内嵌的严选快照与本地离线导入",
		})
		return
	}
	target := testBinding.EffectiveURL()
	if target == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "请填写有效的市场根地址"})
		return
	}
	manifest, lat, err := s.registry.FetchMarketManifest(r.Context(), target, testBinding.Token)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         false,
			"mode":       testBinding.Mode,
			"target":     target,
			"latency_ms": lat.Milliseconds(),
			"error":      err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"mode":       testBinding.Mode,
		"target":     target,
		"latency_ms": lat.Milliseconds(),
		"manifest":   manifest,
	})
}

// GET /api/admin/market-binding/catalog
// 返回独立市场统一目录视图（行业、装机包、严选插件、微应用模板、企业技能、黑名单及本地命中预警）。
// 当处于 unbound 或离线模式时，绝不发起外呼请求。
func (s *Server) handleMarketBindingCatalog(w http.ResponseWriter, r *http.Request) {
	if !s.registryReady(w) {
		return
	}
	ctx := r.Context()
	b, prefix, err := s.loadMarketBinding(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	online := set.Upstream.Mode != "offline"
	baseURL := b.EffectiveURL()
	bound := baseURL != "" && online

	var plugins []registry.FeedPlugin
	var srcURL string
	if !bound {
		plugins, _, _ = registry.EmbeddedNeigongPlugins()
		srcURL = registry.EmbeddedNeigongMarketURL
	} else {
		plugins, _, srcURL, err = s.registry.FeedFrom(ctx, "neigong-market", "", r.URL.Query().Get("refresh") == "1")
		if err != nil {
			plugins, _, _ = registry.EmbeddedNeigongPlugins()
			srcURL = registry.EmbeddedNeigongMarketURL
		}
	}
	pluginItems, err := s.enrichFeedItems(ctx, plugins, false)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}

	packsBundle := registry.EmbeddedNeigongPacks()
	var manifest *registry.RemoteMarketManifest
	templates := []registry.MarketTemplateItem{}
	skills := []registry.MarketSkillItem{}
	revocations := []registry.MarketRevocation{}
	affected := []map[string]any{}
	var remoteErr string

	if bound {
		if m, _, err := s.registry.FetchMarketManifest(ctx, baseURL, b.Token); err == nil {
			manifest = m
		} else {
			remoteErr = err.Error()
		}
		if pb, err := s.registry.FetchMarketPacks(ctx, baseURL, b.Token); err == nil {
			packsBundle = *pb
		}
		if tpls, err := s.registry.FetchMarketTemplates(ctx, baseURL, b.Token); err == nil {
			templates = tpls
		}
		if sks, err := s.registry.FetchMarketSkills(ctx, baseURL, b.Token); err == nil {
			skills = sks
		}
		if revs, err := s.registry.FetchMarketRevocations(ctx, baseURL, b.Token); err == nil {
			revocations = revs
			affected = s.matchLocalRevocations(ctx, revs)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"binding":            buildMarketBindingView(b, prefix),
		"bound":              bound,
		"source_url":         srcURL,
		"remote_error":       remoteErr,
		"manifest":           manifest,
		"industries":         packsBundle.Industries,
		"packs":              packsBundle.Packs,
		"plugins":            pluginItems,
		"templates":          templates,
		"skills":             skills,
		"revocations":        revocations,
		"affected_installed": affected,
	})
}

func (s *Server) matchLocalRevocations(ctx context.Context, revs []registry.MarketRevocation) []map[string]any {
	if len(revs) == 0 {
		return nil
	}
	pkgs, err := s.store.ListPackages(ctx, store.PackageFilter{})
	if err != nil {
		return nil
	}
	installed := map[string]*store.NpmPackage{}
	for _, p := range pkgs {
		installed[p.Name] = p
	}
	var out []map[string]any
	for _, rv := range revs {
		if rv.Kind != "plugin" && rv.Kind != "" {
			continue
		}
		if pkg, ok := installed[rv.Slug]; ok {
			out = append(out, map[string]any{
				"slug":          rv.Slug,
				"severity":      rv.Severity,
				"reason":        rv.Reason,
				"version_range": rv.VersionRange,
				"local_origin":  pkg.Origin,
			})
		}
	}
	return out
}

// POST /api/admin/market-binding/import-template
func (s *Server) handleMarketImportTemplate(w http.ResponseWriter, r *http.Request) {
	if !s.registryReady(w) {
		return
	}
	ctx := r.Context()
	b, _, err := s.loadMarketBinding(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	baseURL := b.EffectiveURL()
	if baseURL == "" {
		writeErr(w, http.StatusConflict, "当前未绑定在线市场，请先绑定市场或通过「本地文件导入」上传 .ent-app.json")
		return
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if set.Upstream.Mode == "offline" {
		writeErr(w, http.StatusConflict, "当前处于离线模式，无法从远端市场拉取模板")
		return
	}

	var req struct {
		Slug              string `json:"slug"`
		OwnerDepartmentID int64  `json:"owner_department_id"`
		TargetSlug        string `json:"target_slug,omitempty"`
		Mode              string `json:"mode,omitempty"`
		Submit            bool   `json:"submit,omitempty"`
	}
	if !readJSONLimit(w, r, &req, 64<<10) {
		return
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" {
		writeErr(w, http.StatusBadRequest, "请选择要导入的模板标识")
		return
	}
	raw, err := s.registry.FetchMarketTemplateFile(ctx, baseURL, b.Token, slug)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "拉取市场模板失败："+err.Error())
		return
	}
	s.importAppBundle(w, r, importReq{
		File:              json.RawMessage(raw),
		OwnerDepartmentID: req.OwnerDepartmentID,
		Slug:              req.TargetSlug,
		Mode:              req.Mode,
		Submit:            req.Submit,
	})
}

// POST /api/admin/market-binding/import-skill
func (s *Server) handleMarketImportSkill(w http.ResponseWriter, r *http.Request) {
	if !s.registryReady(w) {
		return
	}
	ctx := r.Context()
	b, _, err := s.loadMarketBinding(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	baseURL := b.EffectiveURL()
	if baseURL == "" {
		writeErr(w, http.StatusConflict, "当前未绑定在线市场，请先绑定市场")
		return
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if set.Upstream.Mode == "offline" {
		writeErr(w, http.StatusConflict, "当前处于离线模式，无法从远端市场拉取技能")
		return
	}

	var req struct {
		Slug              string `json:"slug"`
		TargetSlug        string `json:"target_slug,omitempty"`
		OwnerDepartmentID int64  `json:"owner_department_id,omitempty"`
	}
	if !readJSONLimit(w, r, &req, 64<<10) {
		return
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" {
		writeErr(w, http.StatusBadRequest, "请选择要导入的技能标识")
		return
	}
	raw, err := s.registry.FetchMarketSkillFile(ctx, baseURL, b.Token, slug)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "拉取市场技能失败："+err.Error())
		return
	}
	var sp assetSpec
	if err := json.Unmarshal(raw, &sp); err != nil {
		writeErr(w, http.StatusBadGateway, "市场技能格式无效："+err.Error())
		return
	}
	if errMsg := validateSpec(store.KindSkill, &sp); errMsg != "" {
		writeErr(w, http.StatusBadRequest, "技能内容不合格："+errMsg)
		return
	}
	targetSlug := strings.TrimSpace(req.TargetSlug)
	if targetSlug == "" {
		targetSlug = slug
	}
	if !slugRe.MatchString(targetSlug) || len(targetSlug) > maxSlug || reservedSystemSkillPrefix(targetSlug) != "" {
		writeErr(w, http.StatusBadRequest, "技能标识格式不对或与系统保留名冲突")
		return
	}

	if existing, err := s.store.GetAssetBySlug(ctx, targetSlug); err == nil {
		if existing.Kind != store.KindSkill {
			writeErr(w, http.StatusConflict, "标识 "+targetSlug+" 已被其他类型能力占用")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status": "existing",
			"asset":  map[string]any{"id": existing.ID, "slug": existing.Slug, "title": existing.Title},
		})
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		s.internalErr(w, r, err)
		return
	}

	v := viewerOf(r)
	scope := store.Scope{All: true}
	if req.OwnerDepartmentID > 0 {
		scope = (store.Scope{DepartmentRules: []store.DepartmentRule{{DepartmentID: req.OwnerDepartmentID}}}).Normalize()
	} else if len(v.access.Appointments) > 0 {
		for _, ap := range v.access.Appointments {
			if ap.IsPrimary {
				scope = (store.Scope{DepartmentRules: []store.DepartmentRule{{DepartmentID: ap.DepartmentID}}}).Normalize()
				break
			}
		}
	}
	specRaw, _ := json.Marshal(sp)
	owner := v.user.ID
	skAsset := &store.Asset{
		Kind:        store.KindSkill,
		Slug:        targetSlug,
		Title:       sp.Title,
		Description: sp.Description,
		OwnerID:     &owner,
		Scope:       scope,
		Delivery:    store.DeliveryOptional,
	}
	if err := s.store.CreateAsset(ctx, skAsset, specRaw, store.StatusPublished, v.user.ID); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			writeErr(w, http.StatusConflict, "标识 "+targetSlug+" 已存在")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	_ = s.store.Subscribe(ctx, v.user.ID, skAsset.ID)
	s.audit(r, "market_binding.import_skill", "skill:"+targetSlug, map[string]any{
		"id":          skAsset.ID,
		"source_slug": slug,
		"market_url":  baseURL,
	})
	s.hub.notify()
	writeJSON(w, http.StatusCreated, map[string]any{
		"status": "created",
		"asset":  map[string]any{"id": skAsset.ID, "slug": targetSlug, "title": sp.Title},
	})
}

var _ = slices.Contains[[]string, string]
