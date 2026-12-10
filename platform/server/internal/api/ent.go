package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/mcp"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 给员工本机 Agent 用的接口：技能目录（/api/agent/…）与企业连接的 MCP 网关（/mcp）。
// 用接入令牌（ent_npm_…，接入指南里生成）或 API key（sk-ent-…）认证。

// entPrincipal 识别 Agent 带来的令牌，并按入口检查 hub / connections scope。
func (s *Server) entPrincipal(w http.ResponseWriter, r *http.Request) (*Principal, bool) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "企业账号登录已失效，请在 PC 客户端工作台重新登录", "code": tokenInvalid})
		return nil, false
	}
	p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
	if err != nil {
		var be bearerError
		if errors.As(err, &be) {
			if r.URL.Path == "/mcp" {
				s.auditMCPAuthDenied(r, token, string(be))
			}
			w.Header().Set("WWW-Authenticate", `Bearer realm="dsh-neigong"`)
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "企业账号登录已失效，请在 PC 客户端工作台重新登录", "code": string(be)})
		} else {
			s.internalErr(w, r, err)
		}
		return nil, false
	}
	required := rbac.ScopeHub
	if r.URL.Path == "/mcp" {
		required = rbac.ScopeConnections
	}
	if !p.Scopes.Has(required) || !p.Access.Has(rbac.PortalView) {
		if r.URL.Path == "/mcp" {
			s.auditMCP(r, p, "mcp.auth_denied", "/mcp", map[string]any{"code": "forbidden_scope"})
		}
		writeErr(w, http.StatusForbidden, "你的账号没有使用工作台的权限")
		return nil, false
	}
	return p, true
}

func (s *Server) entAuth(w http.ResponseWriter, r *http.Request) (viewer, bool) {
	v, _, ok := s.entViewer(w, r)
	return v, ok
}

// entViewer 同 entAuth，并返回主体（Agent 工具要用）。
func (s *Server) entViewer(w http.ResponseWriter, r *http.Request) (viewer, *Principal, bool) {
	p, ok := s.entPrincipal(w, r)
	if !ok {
		return viewer{}, nil, false
	}
	return viewer{user: p.User, access: p.Access, agent: s.agentOn(r.Context(), p), canAdmin: p.CanAdmin, adminLive: p.AdminLive, account: p.Account, clientKind: p.ClientKind}, p, true
}

// auditMCPAuthDenied 记录 /mcp 鉴权失败事件，并尽量反查已吊销/过期令牌所属员工与令牌 ID 便于安全溯源。
func (s *Server) auditMCPAuthDenied(r *http.Request, token, code string) {
	detail := map[string]any{"code": code}
	a := &store.AuditLog{
		Action: "mcp.auth_denied",
		Target: "/mcp",
		Via:    "token",
		IP:     clientIP(r),
		Detail: detail,
	}
	trimmed := strings.TrimSpace(token)
	if strings.HasPrefix(trimmed, accessTokenPrefix) {
		if t, err := s.store.AccessTokenByHash(r.Context(), secret.Hash(trimmed)); err == nil && t != nil {
			tid := t.ID
			a.TokenID = &tid
			a.Client = t.ClientName
			if t.Prefix != "" {
				detail["token_prefix"] = t.Prefix
			}
			if u, uerr := s.store.GetUser(r.Context(), t.UserID); uerr == nil && u != nil {
				uid := u.ID
				a.ActorID = &uid
				a.ActorName = u.Username
				if u.Disabled {
					detail["user_disabled"] = true
				}
			}
		}
	}
	s.insertAudit(r, a)
}

// auditMCP 记录经由 /mcp 网关的业务工具调用或拦截事件，直接复用已解析的 Principal 避免二次查库。
func (s *Server) auditMCP(r *http.Request, p *Principal, action, target string, detail map[string]any) {
	a := &store.AuditLog{
		Action: action,
		Target: target,
		Detail: detail,
		Via:    "token",
		IP:     clientIP(r),
	}
	if p != nil {
		a.Client = p.Client
		if p.TokenID > 0 {
			tid := p.TokenID
			a.TokenID = &tid
		}
		if p.User != nil {
			uid := p.User.ID
			a.ActorID, a.ActorName = &uid, p.User.Username
		}
	}
	s.insertAudit(r, a)
}

var serverNameRe = regexp.MustCompile(`[^A-Za-z0-9_-]+`)

// mcpServerName 是 Agent 里企业连接工具的命名空间（mcp__<名字>__…），取自企业主作用域，如 @acme → acme。
func (s *Server) mcpServerName(r *http.Request) string { return s.mcpServerNameCtx(r.Context()) }

func (s *Server) mcpServerNameCtx(ctx context.Context) string {
	set, err := s.appSettings(ctx)
	if err != nil {
		return "ee"
	}
	name := serverNameRe.ReplaceAllString(strings.TrimPrefix(set.Scope, "@"), "-")
	name = strings.Trim(name, "-_")
	if name == "" || name == "company" {
		return "ee"
	}
	if len(name) > 24 {
		name = name[:24]
	}
	return name
}

// ---- 每个员工的能力目录 ----

type entSkill struct {
	Name           string `json:"name"`
	Title          string `json:"title"`
	Kind           string `json:"kind"`
	Description    string `json:"description"`
	WhenToUse      string `json:"when_to_use,omitempty"`
	ModelInvocable bool   `json:"model_invocable"`
	UserInvocable  bool   `json:"user_invocable"`
	Version        int    `json:"version"`
}

type entApp struct {
	Name        string   `json:"name"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Icon        string   `json:"icon,omitempty"`
	Starters    []string `json:"starters"`
	Launch      string   `json:"launch"`
	// auto（默认生效，不能停用）或 optional（员工自己启用的）
	Delivery string `json:"delivery"`
	Version  int    `json:"version"`
	AssetID  int64  `json:"asset_id"`
	// 依赖的技能、连接里，当前员工没有权限的，前端提示「部分能力不可用」
	Missing []string `json:"missing,omitempty"`
	// 右侧栏业务工作台；没有配置就不带。员工没权限的数据源由应用显示「无权限」，这里不删
	Workbench *appWorkbench `json:"workbench,omitempty"`
	// 开放了网页版（/a/<标识>）
	Web bool `json:"web,omitempty"`
	// 分类标签（如 真实开源系统 / 经营治理 / 企业办公）
	Category string `json:"category,omitempty"`
	// 绑定的企业连接 slug 列表
	Connections []string `json:"connections,omitempty"`
	// 绑定的云文档来源（feishu-docs / tencent-docs）
	DocumentSources []string `json:"document_sources,omitempty"`
	// 「它能帮你做什么」的三个要点
	Highlights []string `json:"highlights,omitempty"`
	// 最近 14 天上线（启动台显示「新」）
	New bool `json:"new,omitempty"`
	// 勾选上首页的组件数（启动台的「需要你处理」）
	Todo int `json:"todo,omitempty"`
}

type entPlugin struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	// 为什么要装：应用本身设了自动安装，或某个微应用依赖它
	Reason string `json:"reason"`
}

// entSigningKey 是一把企业发布签名的公钥。Agent 安装必装插件之前，按 key_id 挑公钥验版本上的签名。
type entSigningKey struct {
	KeyID     string `json:"key_id"`
	PublicKey string `json:"public_key"`
}

// entPluginPolicy 是必装插件怎么装。
type entPluginPolicy struct {
	// 必装插件出了新版本（审核通过的那一版）时自动升级；关闭后装过就不再动
	AutoUpgrade bool `json:"auto_upgrade"`
	// 只安装带企业签名、并且验得过的版本
	RequireSigned bool `json:"require_signed"`
}

type entConn struct {
	asset   *store.Asset
	version int
	spec    *assetSpec
	tools   []*store.ConnectionTool
}

type entCatalog struct {
	DocumentSources []string          `json:"document_sources,omitempty"`
	UserID          int64             `json:"user_id"`
	Skills          []entSkill        `json:"skills"`
	SkillLibrary    []entLibrarySkill `json:"skill_library"`
	Applications    []entExpertCard   `json:"applications"`
	Experts         []entExpertCard   `json:"experts"`
	// 员工可用的微应用，给接入应用画「企业应用」入口；旧应用忽略这个字段
	Apps []entApp `json:"apps"`
	// 在可用范围内、需要员工自己启用、但还没启用的微应用；只有展示信息，/名字 加载不到
	AvailableApps []entApp    `json:"available_apps"`
	Required      []entPlugin `json:"required_plugins"`
	// 验证必装插件签名用的企业公钥；旧服务端没有这个字段，Agent 就不验签
	SigningKeys []entSigningKey `json:"signing_keys"`
	// 必装插件怎么装；旧服务端没有这个字段，Agent 按「装过就不再动」处理
	PluginPolicy      entPluginPolicy             `json:"plugin_policy"`
	Features          map[string]rbac.FeatureTrace `json:"features,omitempty"`
	ScopedAdminGrants []store.ScopedAdminGrant     `json:"scoped_admin_grants,omitempty"`
	DesktopUpdate     *entDesktopUpdate            `json:"desktop_update,omitempty"`
	Revision          string                       `json:"revision"`
	// 企业连接在 Agent 里的工具前缀（mcp__<server_name>__）
	ServerName string   `json:"server_name"`
	Brand      entBrand `json:"brand"`

	assets map[string]*store.Asset
	specs  map[string]*assetSpec
	conns  []*entConn
	// 系统技能的正文，按名字
	system map[string]string
	// dsh-neigong 网页地址，用来给系统微应用拼原文链接；不知道时为空，不出链接
	base string
}

// userCatalog 算出某个员工的 Agent 此刻应有的技能、连接与必装应用：
// 已上架、没下架、在可用范围内，并且是「自动生效」或他自己启用了的。
func (s *Server) userCatalog(ctx context.Context, v viewer) (*entCatalog, error) {
	assets, err := s.store.ListAssets(ctx)
	if err != nil {
		return nil, err
	}
	subs, err := s.store.Subscriptions(ctx, v.user.ID)
	if err != nil {
		return nil, err
	}
	var on, offered []*store.Asset
	var ids []int64
	for _, a := range assets {
		switch {
		case !available(v, a):
		case a.Delivery == store.DeliveryAuto || subs[a.ID]:
			on = append(on, a)
			ids = append(ids, a.ID)
		case (a.Kind == store.KindApp || a.Kind == store.KindSkill) && a.Delivery == store.DeliveryOptional:
			offered = append(offered, a)
			ids = append(ids, a.ID)
		}
	}
	live, err := s.store.LiveAssetVersions(ctx, ids)
	if err != nil {
		return nil, err
	}
	c := &entCatalog{Skills: []entSkill{}, SkillLibrary: []entLibrarySkill{}, Experts: []entExpertCard{}, Apps: []entApp{}, AvailableApps: []entApp{}, Required: []entPlugin{}, ServerName: s.mcpServerNameCtx(ctx),
		assets: map[string]*store.Asset{}, specs: map[string]*assetSpec{}}
	c.UserID = v.user.ID
	if v.access != nil && len(v.access.FeatureTraces) > 0 {
		c.Features = v.access.FeatureTraces
	}
	if grants, err := s.store.LoadScopedAdminGrants(ctx, v.user.ID); err == nil && len(grants) > 0 {
		c.ScopedAdminGrants = grants
	}
	c.base, _ = s.connectBase(ctx, nil)
	expertSpecs := map[string]*assetSpec{}
	var connIDs []int64
	for _, a := range on {
		lv := live[a.ID]
		if lv == nil {
			continue
		}
		sp := parseSpec(lv.Spec)
		c.assets[a.Slug], c.specs[a.Slug] = a, sp
		switch a.Kind {
		case store.KindSkill:
			c.SkillLibrary = append(c.SkillLibrary, librarySkill(a, sp, lv.Version, true))
			model := sp.ModelInvocable == nil || *sp.ModelInvocable
			c.Skills = append(c.Skills, entSkill{Name: a.Slug, Title: sp.Title, Kind: a.Kind, Description: sp.Description, WhenToUse: sp.WhenToUse, ModelInvocable: model, UserInvocable: true, Version: lv.Version})
		case store.KindPrompt, store.KindApp:
			if sp.Launch == dedicatedLaunch {
				expertSpecs[a.Slug] = sp
				app := appEntry(a, sp, lv.Version, v.user)
				c.Experts = append(c.Experts, entExpertCard{entApp: app, Enabled: true})
				c.Apps = append(c.Apps, app)
				continue
			}
			c.Skills = append(c.Skills, entSkill{Name: a.Slug, Title: sp.Title, Kind: a.Kind, Description: sp.Description, ModelInvocable: false, UserInvocable: true, Version: lv.Version})
			if a.Kind == store.KindApp {
				c.Apps = append(c.Apps, appEntry(a, sp, lv.Version, v.user))
			}
		case store.KindConnection:
			if sp.Type == "desktop" {
				if documentConnector(a.Slug) {
					c.DocumentSources = append(c.DocumentSources, a.Slug)
				}
				continue
			}
			c.conns = append(c.conns, &entConn{asset: a, version: lv.Version, spec: sp})
			connIDs = append(connIDs, a.ID)
		}
	}
	for i := range c.Apps {
		sp := c.specs[c.Apps[i].Name]
		c.Apps[i].Missing = missingAppCapabilities(sp, c)
		c.Apps[i].DocumentSources = publishedDocumentSources(sp, c)
	}
	// 可启用的微应用不进 assets / specs：没启用前 /名字 加载不到，也不算进必装应用
	for _, a := range offered {
		if lv := live[a.ID]; lv != nil {
			sp := parseSpec(lv.Spec)
			if a.Kind == store.KindSkill {
				c.SkillLibrary = append(c.SkillLibrary, librarySkill(a, sp, lv.Version, false))
				continue
			}
			app := appEntry(a, sp, lv.Version, v.user)
			app.Missing = missingAppCapabilities(sp, c)
			app.DocumentSources = publishedDocumentSources(sp, c)
			if sp.Launch == dedicatedLaunch {
				expertSpecs[a.Slug] = sp
				c.Experts = append(c.Experts, entExpertCard{entApp: app, Enabled: false})
				c.AvailableApps = append(c.AvailableApps, app)
				continue
			}
			c.AvailableApps = append(c.AvailableApps, app)
		}
	}
	if err := s.expertDependencies(ctx, v, c, expertSpecs, assets, subs); err != nil {
		return nil, err
	}
	if len(connIDs) > 0 {
		tools, err := s.store.ConnectionTools(ctx, connIDs...)
		if err != nil {
			return nil, err
		}
		byID := map[int64]*entConn{}
		for _, cn := range c.conns {
			byID[cn.asset.ID] = cn
		}
		for _, t := range tools {
			if toolAllowed(v, t) {
				byID[t.AssetID].tools = append(byID[t.AssetID].tools, t)
			}
		}
	}

	// 必装应用：应用策略设了自动安装且在范围内的，加上启用中的微应用依赖的
	policies, err := s.store.PluginPolicies(ctx)
	if err != nil {
		return nil, err
	}
	want := map[string]string{}
	for name, p := range policies {
		if p.Delivery == store.DeliveryAuto && v.inScope(p.Scope) {
			want[name] = "policy"
		}
	}
	for slug, a := range c.assets {
		if a.Kind == store.KindApp {
			for _, p := range c.specs[slug].Plugins {
				if _, ok := want[p]; !ok {
					want[p] = "app:" + slug
				}
			}
		}
	}
	if len(want) > 0 {
		names := make([]string, 0, len(want))
		for n := range want {
			names = append(names, n)
		}
		pkgs, err := s.store.ListPackages(ctx, store.PackageFilter{Names: names})
		if err != nil {
			return nil, err
		}
		versions, err := s.store.VersionsOf(ctx, names)
		if err != nil {
			return nil, err
		}
		for _, p := range pkgs {
			if policy, ok := policies[p.Name]; ok && !v.inScope(policy.Scope) {
				continue
			}
			if lv := visibleLatest(p, versions[p.Name], store.StatusPublished); lv != nil && p.IsPlugin {
				c.Required = append(c.Required, entPlugin{Name: p.Name, Version: lv.Version, Reason: want[p.Name]})
			}
		}
	}
	// 发布签名的公钥与必装插件的安装策略。读不到密钥（主密钥换了、密钥解不开）不拖垮目录：
	// Agent 验不了签，按策略拒装或者警告；原因在管理员的「发布签名」里看得到
	c.SigningKeys = []entSigningKey{}
	if keys, err := s.pkgPublicKeys(ctx); err != nil {
		s.log.Warn("读取发布签名密钥失败，目录里不带公钥", "err", err)
	} else {
		c.SigningKeys = keys
	}
	set, err := s.appSettings(ctx)
	if err != nil {
		return nil, err
	}
	c.PluginPolicy = entPluginPolicy{AutoUpgrade: set.Connect.UpgradeRequired, RequireSigned: set.Connect.RequireSigned}
	// 系统技能：名字归系统，同名的员工能力让位
	c.system = map[string]string{}
	if v.agent {
		for _, ss := range systemSkills(set, c.ServerName, v) {
			c.Skills = slices.DeleteFunc(c.Skills, func(k entSkill) bool { return k.Name == ss.skill.Name })
			c.Skills = append(c.Skills, ss.skill)
			c.system[ss.skill.Name] = ss.body
		}
	}
	// 预置的「工作台」：名字归系统，同名的员工能力让位
	if app, skill, body := workbenchHomeApp(c, c.base); app != nil {
		c.Apps = slices.DeleteFunc(c.Apps, func(a entApp) bool { return a.Name == workbenchHomeName })
		c.Skills = slices.DeleteFunc(c.Skills, func(k entSkill) bool { return k.Name == workbenchHomeName })
		c.Apps = append([]entApp{*app}, c.Apps...)
		c.Skills = append(c.Skills, *skill)
		c.system[workbenchHomeName] = body
	}
	sort.Slice(c.Skills, func(i, j int) bool { return c.Skills[i].Name < c.Skills[j].Name })
	sort.Slice(c.Apps, func(i, j int) bool {
		if c.Apps[i].Title == c.Apps[j].Title {
			return c.Apps[i].Name < c.Apps[j].Name
		}
		return c.Apps[i].Title < c.Apps[j].Title
	})
	sort.Slice(c.AvailableApps, func(i, j int) bool {
		if c.AvailableApps[i].Title == c.AvailableApps[j].Title {
			return c.AvailableApps[i].Name < c.AvailableApps[j].Name
		}
		return c.AvailableApps[i].Title < c.AvailableApps[j].Title
	})
	sort.Slice(c.Required, func(i, j int) bool { return c.Required[i].Name < c.Required[j].Name })
	sort.Slice(c.conns, func(i, j int) bool { return c.conns[i].asset.Slug < c.conns[j].asset.Slug })

	brand, err := s.brandInfo(ctx, "")
	if err != nil {
		return nil, err
	}
	c.Brand = brand
	du, err := s.desktopUpdateCatalog(ctx, set, "")
	if err != nil {
		return nil, err
	}
	c.DesktopUpdate = du
	// 修订号：目录里任何会影响 Agent 的东西变了，它就变
	h := sha256.New()
	fmt.Fprintf(h, "user:%d;base:%s;", c.UserID, strings.TrimRight(strings.TrimSpace(set.BaseURL), "/"))
	_ = json.NewEncoder(h).Encode(c.Skills)
	_ = json.NewEncoder(h).Encode(c.SkillLibrary)
	_ = json.NewEncoder(h).Encode(c.Experts)
	_ = json.NewEncoder(h).Encode(c.DocumentSources)
	_ = json.NewEncoder(h).Encode(c.Apps)
	_ = json.NewEncoder(h).Encode(c.AvailableApps)
	_ = json.NewEncoder(h).Encode(c.Required)
	// 换了钥匙、改了安装策略，Agent 都要重新拿到目录
	_ = json.NewEncoder(h).Encode(c.SigningKeys)
	_ = json.NewEncoder(h).Encode(c.PluginPolicy)
	_ = json.NewEncoder(h).Encode(c.Brand)
	_ = json.NewEncoder(h).Encode(c.Features)
	_ = json.NewEncoder(h).Encode(c.ScopedAdminGrants)
	_ = json.NewEncoder(h).Encode(c.DesktopUpdate)
	for _, name := range slices.Sorted(maps.Keys(c.system)) {
		fmt.Fprintf(h, "sys:%s:%s;", name, c.system[name])
	}
	for _, cn := range c.conns {
		fmt.Fprintf(h, "%s@%d:", cn.asset.Slug, cn.version)
		for _, t := range cn.tools {
			fmt.Fprintf(h, "%s,", t.Name)
		}
	}
	c.Revision = hex.EncodeToString(h.Sum(nil))[:16]
	return c, nil
}

// GET /api/agent/whoami：/ee-status 显示当前账号、令牌范围与设备信息。
func (s *Server) handleAgentWhoami(w http.ResponseWriter, r *http.Request) {
	p, ok := s.entPrincipal(w, r)
	if !ok {
		return
	}
	scopes := make([]string, 0, len(p.Scopes))
	for scope := range p.Scopes {
		scopes = append(scopes, scope)
	}
	sort.Strings(scopes)
	scopedGrants, _ := s.store.LoadScopedAdminGrants(r.Context(), p.User.ID)
	isHQ := p.Account != nil && (p.Account.Super || p.Account.Has(rbac.RolesManage))
	pendingScopedApprovals := 0
	if isHQ || len(scopedGrants) > 0 {
		pendingScopedApprovals, _ = s.store.CountPendingScopedApprovals(r.Context(), p.User.ID, isHQ)
	}
	unreadNotifs, unreadCount, _ := s.store.ListUserNotifications(r.Context(), p.User.ID, true, 8)
	writeJSON(w, http.StatusOK, map[string]any{
		"user_id": p.User.ID, "username": p.User.Username, "department": p.User.Department, "scopes": scopes,
		"token_prefix": p.Prefix, "expires_at": p.ExpiresAt, "client_name": p.Client, "legacy": p.Legacy,
		"client_kind": p.ClientKind, "refresh_expires_at": p.RefreshExpiresAt,
		"agent": s.agentOn(r.Context(), p), "admin_live": p.AdminLive, "admin_until": p.AdminUntil,
		"can_connect":                   p.Access.Has(rbac.ConnectionsManage, rbac.CreativeUse),
		"can_publish_apps":              p.Access.Has(rbac.RegistryPublish),
		"can_creative":                  p.Access.Has(rbac.CreativeUse),
		"can_manage_scoped_permissions": isHQ || len(scopedGrants) > 0,
		"pending_scoped_approvals":      pendingScopedApprovals,
		"unread_notifications":          unreadCount,
		"notifications":                 unreadNotifs,
		"features":                      p.Access.FeatureTraces,
		"scoped_admin_grants":           scopedGrants,
	})
}

// GET /api/agent/catalog：接入应用轮询这个接口；带 If-None-Match 时目录没变返回 304。
func (s *Server) handleAgentCatalog(w http.ResponseWriter, r *http.Request) {
	v, ok := s.entAuth(w, r)
	if !ok {
		return
	}
	c, err := s.userCatalog(r.Context(), v)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	c.Brand, err = s.brandInfo(r.Context(), s.publicBase(r))
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	etag := `"` + c.Revision + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "no-cache")
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if c.DesktopUpdate != nil {
		if base := s.publicBase(r); base != "" {
			rels := make(map[string]entDesktopRelease, len(c.DesktopUpdate.Releases))
			for k, rel := range c.DesktopUpdate.Releases {
				if strings.HasPrefix(rel.DownloadURL, "/") {
					rel.DownloadURL = base + rel.DownloadURL
				}
				rels[k] = rel
			}
			duCopy := *c.DesktopUpdate
			duCopy.Releases = rels
			c.DesktopUpdate = &duCopy
		}
	}
	// Older clients select their launcher from separate catalog fields.
	dedicated := make(map[string]entExpertCard, len(c.Experts))
	for _, card := range c.Experts {
		dedicated[card.Name] = card
	}
	c.Applications = make([]entExpertCard, 0, len(c.Apps)+len(c.AvailableApps))
	appendApps := func(apps []entApp, enabled bool) []entApp {
		legacy := make([]entApp, 0, len(apps))
		for _, app := range apps {
			card := entExpertCard{entApp: app, Enabled: enabled}
			if app.Launch == dedicatedLaunch {
				card = dedicated[app.Name]
			} else {
				legacy = append(legacy, app)
			}
			c.Applications = append(c.Applications, card)
		}
		return legacy
	}
	c.Apps = appendApps(c.Apps, true)
	c.AvailableApps = appendApps(c.AvailableApps, false)
	writeJSON(w, http.StatusOK, c)
}

// GET /api/agent/skills/{name}：技能、提示词或微应用的正文。
func (s *Server) handleAgentSkill(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	c, err := s.userCatalog(r.Context(), v)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	name := r.PathValue("name")
	if body, ok := c.system[name]; ok {
		for _, sk := range c.Skills {
			if sk.Name == name {
				s.recordTokenUse(r, p)
				writeJSON(w, http.StatusOK, map[string]any{"skill": sk, "content": body})
				return
			}
		}
	}
	a, sp := c.assets[name], c.specs[name]
	if a == nil || a.Kind == store.KindConnection || sp.Launch == dedicatedLaunch {
		writeErr(w, http.StatusNotFound, "没有这项技能，或它不在你的可用范围内")
		return
	}
	s.recordTokenUse(r, p)
	content := sp.Body
	if a.Kind == store.KindApp {
		content = appContent(sp, c) + appTablesContent(a.Slug, sp.Tables) + currentUserContent(v.user)
	}
	if err := s.store.RecordAssetUsage(context.WithoutCancel(r.Context()), a.ID, v.user.ID); err != nil {
		s.log.Warn("记录能力使用失败", "err", err)
	}
	var skill entSkill
	for _, sk := range c.Skills {
		if sk.Name == name {
			skill = sk
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"skill": skill, "content": content})
}

// appEntry 是目录里一个微应用的展示信息。
// u 是当前员工：工作台数据源参数里的 {{me.name}} 等按他填。
func appEntry(a *store.Asset, sp *assetSpec, version int, u *store.User) entApp {
	launch := sp.Launch
	if launch == "" {
		launch = "new"
	}
	starters := sp.Starters
	if starters == nil {
		starters = []string{}
	}
	wb := appWorkbenchForAgent(a.Slug, sp.Workbench, u)
	todo := 0
	if wb != nil {
		for _, p := range wb.Panes {
			for _, w := range p.Widgets {
				if w.Home {
					todo++
				}
			}
		}
	}
	return entApp{Name: a.Slug, Title: sp.Title, Description: sp.Description, Icon: sp.Icon, Starters: starters, Launch: launch, Delivery: a.Delivery, Version: version, AssetID: a.ID, Workbench: wb, Web: webEnabled(sp), Category: a.Category, Connections: sp.Connections, Highlights: sp.Highlights, New: a.CreatedAt.After(time.Now().AddDate(0, 0, -homeNewDays)), Todo: todo}
}

// POST / DELETE /api/agent/apps/{name}/subscription：员工在 Agent 里启用或停用「自选」微应用。
// 与网页上的启用是同一件事（同一张订阅表、同样的范围检查）；只给接入应用的界面用，不做成 AI 工具，
// 免得模型被提示注入诱导去改员工的配置。令牌需要 hub 范围（entPrincipal 统一检查）。
func (s *Server) handleAgentAppSubscription(w http.ResponseWriter, r *http.Request) {
	s.handleAgentSubscription(w, r, store.KindApp)
}

func (s *Server) handleAgentSkillSubscription(w http.ResponseWriter, r *http.Request) {
	s.handleAgentSubscription(w, r, store.KindSkill)
}

func (s *Server) handleAgentSubscription(w http.ResponseWriter, r *http.Request, kind string) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	a, err := s.store.GetAssetBySlug(r.Context(), r.PathValue("name"))
	if errors.Is(err, store.ErrNotFound) {
		a, err = nil, nil
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if a == nil || a.Kind != kind || !available(v, a) {
		writeErr(w, http.StatusNotFound, "没有这项能力，或它不在你的可用范围内")
		return
	}
	if a.Delivery == store.DeliveryAuto {
		writeErr(w, http.StatusBadRequest, "这项能力由企业自动提供")
		return
	}
	if r.Method == http.MethodPost {
		err = s.store.Subscribe(r.Context(), v.user.ID, a.ID)
	} else {
		err = s.store.Unsubscribe(r.Context(), v.user.ID, a.ID)
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.hub.notify()
	s.recordTokenUse(r, p)
	c, err := s.userCatalog(r.Context(), v)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revision": c.Revision, "enabled": r.Method == http.MethodPost})
}

func missingAppCapabilities(sp *assetSpec, c *entCatalog) []string {
	var missing []string
	for _, slug := range append(append([]string{}, sp.Skills...), sp.Connections...) {
		if c.assets[slug] == nil {
			missing = append(missing, slug)
		}
	}
	return missing
}

// appContent 把微应用写成一段 /命令 指令：人设与工作方式，加上它能用的企业能力。
func appContent(sp *assetSpec, c *entCatalog) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n%s\n", sp.Title, sp.Persona)
	var lines []string
	for _, slug := range sp.Skills {
		if a := c.assets[slug]; a != nil && a.Kind == store.KindSkill {
			lines = append(lines, fmt.Sprintf("- 技能 `%s`（%s）：需要时用 skill 工具加载", slug, c.specs[slug].Title))
		}
	}
	for _, slug := range sp.Connections {
		if a := c.assets[slug]; a != nil && a.Kind == store.KindConnection && c.specs[slug].Type != "desktop" {
			lines = append(lines, fmt.Sprintf("- 企业系统「%s」：工具名以 `mcp__%s__%s__` 开头", c.specs[slug].Title, c.ServerName, slug))
		}
	}
	for _, p := range sp.Plugins {
		lines = append(lines, fmt.Sprintf("- 应用 `%s`", p))
	}
	if len(publishedDocumentSources(sp, c)) > 0 {
		lines = append(lines, "- 可使用 `search_documents` 搜索用户已授权的飞书/腾讯文档，使用 `read_shared_document` 读取云文档、知识库、电子表格或多维表格（支持大纲、关键词检索与字节分页续读）；需要沉淀、更新或批注时可调用 `create_shared_document` / `update_shared_document` / `comment_shared_document`（所有写操作均需经用户人工确认后执行）。若提示未连接或权限不足，请引导用户前往能力中心连接或重新授权后继续原任务。")
	}
	if len(sp.MeetingSources) > 0 {
		lines = append(lines, "- 用户提供会后链接时，用 read_meeting_transcript 读取原文。用户直接提供笔记时，根据笔记整理。读取失败时说明原因，请用户连接对应平台或提供原文。")
	}
	if len(lines) > 0 {
		b.WriteString("\n## 可用的企业能力\n\n")
		b.WriteString(strings.Join(lines, "\n"))
		b.WriteString("\n")
	}
	if missing := missingAppCapabilities(sp, c); len(missing) > 0 {
		fmt.Fprintf(&b, "\n注意：这些能力不在当前用户的可用范围内，不要尝试调用：%s\n", strings.Join(missing, "、"))
	}
	if len(sp.Starters) > 0 {
		b.WriteString("\n## 用户可以这样问\n\n")
		for _, q := range sp.Starters {
			fmt.Fprintf(&b, "- %s\n", q)
		}
	}
	b.WriteString(workbenchContent(sp.Workbench))
	return b.String()
}

// ---- MCP 网关 ----

type rpcMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

func writeRPC(w http.ResponseWriter, id json.RawMessage, result any, rpcErr *mcp.Error) {
	resp := map[string]any{"jsonrpc": "2.0", "id": id}
	if rpcErr != nil {
		resp["error"] = rpcErr
	} else {
		resp["result"] = result
	}
	writeJSON(w, http.StatusOK, resp)
}

// mcpToolName 是连接工具在网关上的名字：<连接>__<工具>。
func mcpToolName(conn, tool string) string { return conn + "__" + tool }

// /mcp：POST 收 JSON-RPC；GET 打开事件流，目录变化时推 tools/list_changed；DELETE 结束会话。
func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
	case http.MethodGet:
		s.handleMCPStream(w, r)
		return
	case http.MethodDelete:
		w.WriteHeader(http.StatusOK)
		return
	default:
		w.Header().Set("Allow", "GET, POST, DELETE")
		writeErr(w, http.StatusMethodNotAllowed, "不支持的方法")
		return
	}
	v, pr, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	var msg rpcMsg
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&msg); err != nil || msg.Method == "" {
		writeRPC(w, json.RawMessage("null"), nil, &mcp.Error{Code: -32700, Message: "不是合法的 JSON-RPC 请求"})
		return
	}
	// 通知与响应不需要回复
	if len(msg.ID) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	switch msg.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(msg.Params, &p)
		version := mcp.Versions[0]
		if slices.Contains(mcp.Versions, p.ProtocolVersion) {
			version = p.ProtocolVersion
		}
		c, err := s.userCatalog(r.Context(), v)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		w.Header().Set("Mcp-Session-Id", secret.Token())
		writeRPC(w, msg.ID, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": true}},
			"serverInfo":      map[string]any{"name": "dsh-neigong", "version": s.opts.Version},
			"instructions":    mcpInstructions(c, v.agent),
		}, nil)
	case "ping":
		writeRPC(w, msg.ID, map[string]any{}, nil)
	case "tools/list":
		c, err := s.userCatalog(r.Context(), v)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		tools := []map[string]any{}
		for _, cn := range c.conns {
			for _, t := range cn.tools {
				tools = append(tools, map[string]any{
					"name":        mcpToolName(cn.asset.Slug, t.Name),
					"description": "【" + cn.spec.Title + "】" + t.Description,
					"inputSchema": t.InputSchema,
					"annotations": map[string]any{"readOnlyHint": t.ReadOnly},
					// 接入应用在写操作那一轮末尾放「已留痕」提示，链接到这个连接的网页详情
					"_meta": map[string]any{"ent": map[string]any{"asset": cn.asset.ID, "system": cn.spec.Title}},
				})
			}
		}
		if targets := s.appToolTargets(r.Context(), v, c); len(targets) > 0 {
			tools = append(tools, appToolDefs(targets)...)
		}
		tools = append(tools, homeToolDefs()...)
		for _, def := range s.agentToolList(r.Context(), pr) {
			tools = append(tools, def)
		}
		writeRPC(w, msg.ID, map[string]any{"tools": tools}, nil)
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(msg.Params, &p); err != nil {
			writeRPC(w, msg.ID, nil, &mcp.Error{Code: -32602, Message: "参数格式不对"})
			return
		}
		s.recordTokenUse(r, pr)
		if strings.HasPrefix(p.Name, "ent_") {
			writeRPC(w, msg.ID, s.agentCall(r, pr, p.Name, p.Arguments), nil)
			return
		}
		if strings.HasPrefix(p.Name, appConn+"__") {
			writeRPC(w, msg.ID, s.appCall(r, v, pr, p.Name, p.Arguments), nil)
			return
		}
		if strings.HasPrefix(p.Name, homeConn+"__") {
			c, err := s.userCatalog(r.Context(), v)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			writeRPC(w, msg.ID, s.homeCall(r.Context(), v, c, p.Name), nil)
			return
		}
		c, err := s.userCatalog(r.Context(), v)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		conn, tool, _ := strings.Cut(p.Name, "__")
		for _, cn := range c.conns {
			if cn.asset.Slug != conn {
				continue
			}
			for _, t := range cn.tools {
				if t.Name == tool {
					ctx := r.Context()
					// 写操作在弹网页确认卡之前先做参数与路径校验，明显非法的入参直接驳回不生成确认卡
					if !t.ReadOnly {
						if err := s.validateToolArgs(ctx, cn.asset, t, v, p.Arguments); err != nil {
							s.auditMCP(r, pr, "connection.call", "connection:"+cn.asset.Slug, map[string]any{
								"tool": t.Name, "read_only": false, "ok": false, "error": "参数校验未通过：" + err.Error(),
							})
							writeRPC(w, msg.ID, mcp.TextResult("参数校验未通过："+err.Error(), true), nil)
							return
						}
					}
					// 写操作：调用方不是接入应用时先由员工在网页上确认（write_confirm.go）
					if ask := s.confirmWrite(r, v, cn.asset, t, p.Arguments); ask != nil {
						writeRPC(w, msg.ID, ask, nil)
						return
					}
					res := s.callConnectionTool(ctx, cn.asset, t, v, s.callerBase(r), p.Arguments)
					detail := map[string]any{"tool": t.Name, "read_only": t.ReadOnly, "ok": !isErrorResult(res)}
					if isErrorResult(res) {
						detail["error"] = errorResultSummary(res)
					}
					s.auditMCP(r, pr, "connection.call", "connection:"+cn.asset.Slug, detail)
					writeRPC(w, msg.ID, res, nil)
					return
				}
			}
		}
		s.auditMCP(r, pr, "mcp.tool_denied", p.Name, map[string]any{"reason": "disabled_or_forbidden"})
		writeRPC(w, msg.ID, nil, &mcp.Error{Code: -32602, Message: "没有这个工具，或你没有使用它的权限：" + p.Name})
	case "resources/list":
		writeRPC(w, msg.ID, map[string]any{"resources": []any{}}, nil)
	case "resources/templates/list":
		writeRPC(w, msg.ID, map[string]any{"resourceTemplates": []any{}}, nil)
	case "prompts/list":
		writeRPC(w, msg.ID, map[string]any{"prompts": []any{}}, nil)
	default:
		writeRPC(w, msg.ID, nil, &mcp.Error{Code: -32601, Message: "不支持的方法：" + msg.Method})
	}
}

func mcpInstructions(c *entCatalog, agent bool) string {
	var b strings.Builder
	if agent {
		b.WriteString("ent_* 工具用来操作企业工作台 dsh-neigong 本身（额度、能力中心、应用、使用记录），用法见技能 ent-guide。\n")
	}
	if len(c.conns) == 0 {
		b.WriteString("当前账号没有可用的企业连接。")
		return b.String()
	}
	b.WriteString("这些工具连着企业内部系统，经 dsh-neigong 按当前员工的权限转发，每次调用都会记录。工具名的第一段是系统名：\n")
	for _, cn := range c.conns {
		fmt.Fprintf(&b, "- %s：%s", cn.asset.Slug, cn.spec.Title)
		if cn.spec.Description != "" {
			fmt.Fprintf(&b, "。%s", cn.spec.Description)
		}
		if cn.spec.Instructions != "" {
			fmt.Fprintf(&b, "\n  %s", strings.ReplaceAll(cn.spec.Instructions, "\n", "\n  "))
		}
		b.WriteString("\n")
	}
	return b.String()
}

// handleMCPStream 打开服务端到 Agent 的事件流：能力目录变化时推 notifications/tools/list_changed，
// Agent 收到后重新 tools/list。每 25 秒发一行注释保活。
func (s *Server) handleMCPStream(w http.ResponseWriter, r *http.Request) {
	if !strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		w.Header().Set("Allow", "POST, DELETE")
		writeErr(w, http.StatusMethodNotAllowed, "GET 只用于事件流")
		return
	}
	v, ok := s.entAuth(w, r)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "不支持流式响应")
		return
	}
	ch, cancel := s.hub.subscribeUser(v.user.ID)
	defer cancel()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, ": dsh-neigong\n\n")
	flusher.Flush()
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.streamsDone:
			return
		case <-ping.C:
			_, _ = io.WriteString(w, ": ping\n\n")
		case <-ch:
			_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n")
		}
		flusher.Flush()
	}
}

// currentUserContent 是应用指令末尾的「当前员工」：人设里说「按当前员工的姓名查」「申请人填当前员工」时用得上。
func currentUserContent(u *store.User) string {
	if u == nil {
		return ""
	}
	dept := u.Department
	if dept == "" {
		dept = "未填"
	}
	return fmt.Sprintf("\n\n## 当前员工\n\n姓名：%s（用户名 %s），部门：%s。查「我的 …」、填申请人 / 报修人 / 拜访人时用这个名字，不要再问用户是谁。\n", displayOf(u), u.Username, dept)
}
