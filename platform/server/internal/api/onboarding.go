package api

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type onboardingStep struct {
	Key             string `json:"key"`
	Done            bool   `json:"done"`
	Detail          string `json:"detail"`
	TargetPage      string `json:"target_page"`
	AssistantPrompt string `json:"assistant_prompt"`
}

type onboardingStatus struct {
	Completed int              `json:"completed"`
	Total     int              `json:"total"`
	Percent   int              `json:"percent"`
	Steps     []onboardingStep `json:"steps"`
}

var onboardingAllowedPerms = []string{
	rbac.DashboardView,
	rbac.SettingsManage,
	rbac.ConnectionsManage,
	rbac.UsersManage,
	rbac.UsersView,
	rbac.PluginsManage,
	rbac.ProvidersManage,
	rbac.UpstreamManage,
}

func canViewOnboarding(a *rbac.Access) bool {
	if a == nil {
		return false
	}
	for _, perm := range onboardingAllowedPerms {
		if a.Has(perm) {
			return true
		}
	}
	return false
}

// GET /api/admin/onboarding：管理台「Day-1 → Day-7」5 步真实就绪度体检（无 mock）。
func (s *Server) handleAdminOnboarding(w http.ResponseWriter, r *http.Request) {
	if !canViewOnboarding(currentAccess(r)) {
		writeErr(w, http.StatusForbidden, "没有管理台引导检查权限")
		return
	}
	ctx := r.Context()

	set, err := s.appSettings(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	providers, err := s.store.ListProviders(ctx, false)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	models, err := s.store.ListModels(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	assets, err := s.store.ListAssets(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	pkgs, err := s.store.ListPackages(ctx, store.PackageFilter{CatalogOnly: true})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	depts, err := s.store.OrganizationDepartments(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	users, err := s.store.ListUsers(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	tokens, err := s.store.ListTokens(ctx, store.TokenFilter{})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	channels, err := s.store.ListIMChannels(ctx)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	cInfo, _ := s.connectInfoFor(ctx, r, set)

	// 1. llm：至少 1 个启用供应商 + 1 个启用对外模型
	enabledProviders := 0
	for _, p := range providers {
		if p.Enabled {
			enabledProviders++
		}
	}
	enabledModels := 0
	for _, m := range models {
		if m.Enabled {
			enabledModels++
		}
	}
	llmDone := enabledProviders > 0 && enabledModels > 0
	llmDetail := "尚未配置可用模型供应商与对外模型"
	if enabledProviders > 0 && enabledModels == 0 {
		llmDetail = fmt.Sprintf("已启用 %d 个供应商，还需上架至少 1 个对外模型", enabledProviders)
	} else if llmDone {
		llmDetail = fmt.Sprintf("已接入 %d 个供应商 · %d 个对外模型", enabledProviders, enabledModels)
	}

	// 2. starter：至少 1 个已发布应用 / 技能 / 云文档连接器或已上架插件
	liveHubCount := 0
	for _, a := range assets {
		if a.Status == store.AssetActive &&
			(a.Kind == store.KindApp || a.Kind == store.KindSkill || a.Kind == store.KindConnection) {
			if lv, err := s.store.LiveAssetVersion(ctx, a.ID); err == nil && lv != nil {
				liveHubCount++
			}
		}
	}
	publishedPkgs := 0
	if len(pkgs) > 0 {
		pkgNames := make([]string, 0, len(pkgs))
		for _, pk := range pkgs {
			pkgNames = append(pkgNames, pk.Name)
		}
		if versMap, err := s.store.VersionsOf(ctx, pkgNames); err == nil {
			for _, pk := range pkgs {
				for _, v := range versMap[pk.Name] {
					if v.Status == store.StatusPublished {
						publishedPkgs++
						break
					}
				}
			}
		}
	}
	starterDone := liveHubCount > 0 || publishedPkgs > 0
	starterDetail := "尚未启用云文档连接、微应用或严选扩展包"
	if starterDone {
		starterDetail = fmt.Sprintf("已上架 %d 项能力资产 · %d 个扩展包", liveHubCount, publishedPkgs)
	}

	// 3. org：已建组织部门或至少 2 位在职人员
	activeHumans := 0
	for _, u := range users {
		if u.AccountType == store.AccountHuman && !u.Disabled {
			activeHumans++
		}
	}
	orgDone := len(depts) > 0 || activeHumans >= 2
	orgDetail := fmt.Sprintf("当前 %d 个部门 · %d 位在职成员（需先建部门或开通成员）", len(depts), activeHumans)
	if orgDone {
		orgDetail = fmt.Sprintf("已有 %d 个部门 · %d 位在职成员", len(depts), activeHumans)
	}

	// 4. connect：员工接入包就绪 或 已有有效设备令牌 或 已启用 IM 渠道
	enabledIM := 0
	for _, ch := range channels {
		if ch.Enabled {
			enabledIM++
		}
	}
	activeTokens := 0
	for _, tok := range tokens {
		if tok.RevokedAt == nil {
			activeTokens++
		}
	}
	connectDone := cInfo.Ready || activeTokens > 0 || enabledIM > 0
	connectDetail := "尚未生成员工端接入安装包或启用 IM 对话入口"
	if connectDone {
		parts := []string{}
		if cInfo.Ready {
			parts = append(parts, "桌面接入包 v"+strings.TrimSpace(cInfo.Version)+" 已就绪")
		}
		if activeTokens > 0 {
			parts = append(parts, fmt.Sprintf("%d 台在线终端", activeTokens))
		}
		if enabledIM > 0 {
			parts = append(parts, fmt.Sprintf("%d 个 IM 入口", enabledIM))
		}
		connectDetail = strings.Join(parts, " · ")
	}

	// 5. system：至少 1 个活跃的非桌面业务系统连接（OpenAPI / MCP / 扩展）或已启用 IM 渠道
	businessConns := 0
	for _, a := range assets {
		if a.Kind != store.KindConnection || a.Status != store.AssetActive {
			continue
		}
		if a.Slug == "feishu-docs" || a.Slug == "tencent-docs" {
			continue
		}
		businessConns++
	}
	systemDone := businessConns > 0 || enabledIM > 0
	systemDetail := "尚未对接企业业务系统（OpenAPI / MCP / 扩展）或 IM 长连接"
	if systemDone {
		systemDetail = fmt.Sprintf("已启用 %d 个企业业务连接 · %d 个 IM 渠道", businessConns, enabledIM)
	}

	steps := []onboardingStep{
		{
			Key:             "llm",
			Done:            llmDone,
			Detail:          llmDetail,
			TargetPage:      "admin-providers",
			AssistantPrompt: "请帮我检查当前模型供应商与对外模型路由（调用 ent_models 等只读工具）。如果还没配好模型，请告诉我具体缺少哪一项并一步步带我完成设置和员工默认月度预算。",
		},
		{
			Key:             "starter",
			Done:            starterDone,
			Detail:          starterDetail,
			TargetPage:      "admin-upstream",
			AssistantPrompt: "请查看我们当前已接入的上游严选市场和已发布微应用/连接，推荐最适合 Day-1 落地的云文档连接器（飞书/腾讯文档）或严选行业装机包，并帮我规划启用步骤。",
		},
		{
			Key:             "org",
			Done:            orgDone,
			Detail:          orgDetail,
			TargetPage:      "admin-departments",
			AssistantPrompt: "请帮我检查当前的部门层级、员工数量和默认配额；如果还没建组织结构，请给我一套按「综合/研发/采购/销售」划分部门与配额的最小可行方案。",
		},
		{
			Key:             "connect",
			Done:            connectDone,
			Detail:          connectDetail,
			TargetPage:      "admin-distribution",
			AssistantPrompt: "请帮我检查员工端（DSH 桌面工作台接入包与接入命令）以及飞书/钉钉/企微 IM 入口的就绪状态，生成可以直接发到员工群的一句话开通指引。",
		},
		{
			Key:             "system",
			Done:            systemDone,
			Detail:          systemDetail,
			TargetPage:      "admin-connections",
			AssistantPrompt: "我们准备把企业里的业务系统接进内功台。无论现场有带用户态权限的 OpenAPI/HTTP 接口、MCP、纯网页老系统（legacy-probe）还是只读数据库，请根据我们当前环境帮我评估最优接入方式并指导实操。",
		},
	}

	completed := 0
	for _, st := range steps {
		if st.Done {
			completed++
		}
	}
	writeJSON(w, http.StatusOK, onboardingStatus{
		Completed: completed,
		Total:     len(steps),
		Percent:   completed * 100 / len(steps),
		Steps:     steps,
	})
}
