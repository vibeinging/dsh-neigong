package registry

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// FeedSourceMeta 描述一个内置的 DSH 插件市场索引源（Format 1 dsh-index.json）。
type FeedSourceMeta struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	URL   string `json:"url"`
}

// FeedPlugin 是上游插件市场目录（dsh-index.json 索引 format 1）里的一条，上游预载从这里挑。
type FeedPlugin struct {
	Name           string         `json:"name"`
	Title          string         `json:"title,omitempty"`
	Description    string         `json:"description,omitempty"`
	Author         string         `json:"author,omitempty"`
	Icon           string         `json:"icon,omitempty"`
	Homepage       string         `json:"homepage,omitempty"`
	Repository     string         `json:"repository,omitempty"`
	Category       string         `json:"category,omitempty"`
	Featured       bool           `json:"featured,omitempty"`
	Stars          *int           `json:"stars,omitempty"`
	Score          *int           `json:"score,omitempty"`
	Version        string         `json:"version,omitempty"`
	PublishedAt    int64          `json:"published_at,omitempty"`
	SourceType     string         `json:"source_type,omitempty"`
	FeedSource     string         `json:"feed_source,omitempty"`
	Industries     []string       `json:"industries,omitempty"`
	Trust          string         `json:"trust,omitempty"`
	CuratedOffline *bool          `json:"curated_offline,omitempty"`
	Rationale      *LocalizedText `json:"rationale,omitempty"`
	AuditSHA256    string         `json:"audit_sha256,omitempty"`
}

func (f *FeedPlugin) patch() store.CatalogPatch {
	p := store.CatalogPatch{Featured: &f.Featured, UpstreamScore: f.Score, UpstreamStars: f.Stars}
	if f.Title != "" {
		p.Title = &f.Title
	}
	if f.Description != "" {
		d := truncateRunes(f.Description, 1000)
		p.Description = &d
	}
	if f.Author != "" {
		p.Author = &f.Author
	}
	if icon := iconURL(f.Icon); icon != "" {
		p.Icon = &icon
	}
	if home := httpURL(f.Homepage); home != "" {
		p.Homepage = &home
	}
	if repo := httpURL(f.Repository); repo != "" {
		p.Repository = &repo
	}
	for _, c := range Categories {
		if c == f.Category {
			p.Category = &f.Category
		}
	}
	return p
}

type feedCacheEntry struct {
	at      time.Time
	url     string
	plugins []FeedPlugin
}

type feedPool struct {
	mu      sync.Mutex
	entries map[string]feedCacheEntry
}

func (p *feedPool) get(key string) (feedCacheEntry, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.entries == nil {
		return feedCacheEntry{}, false
	}
	e, ok := p.entries[key]
	if !ok || time.Since(e.at) >= time.Hour || e.plugins == nil {
		return feedCacheEntry{}, false
	}
	return e, true
}

func (p *feedPool) put(key string, e feedCacheEntry) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.entries == nil {
		p.entries = map[string]feedCacheEntry{}
	}
	// 控制缓存上限，避免任意自定义 URL 无限占用内存
	if len(p.entries) >= 16 {
		var oldestKey string
		var oldestAt time.Time
		for k, v := range p.entries {
			if oldestKey == "" || v.at.Before(oldestAt) {
				oldestKey, oldestAt = k, v.at
			}
		}
		if oldestKey != "" {
			delete(p.entries, oldestKey)
		}
	}
	p.entries[key] = e
}

func (p *feedPool) findPlugin(name string) *FeedPlugin {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.entries {
		for i := range e.plugins {
			if e.plugins[i].Name == name {
				cp := e.plugins[i]
				return &cp
			}
		}
	}
	return nil
}

// InvalidateNeigongMarketCache 清空内存里缓存的 neigong-market 目录（绑定或令牌变更后调用）。
func (s *Service) InvalidateNeigongMarketCache() {
	s.feeds.mu.Lock()
	defer s.feeds.mu.Unlock()
	for k := range s.feeds.entries {
		if strings.HasPrefix(k, "neigong-market:") {
			delete(s.feeds.entries, k)
		}
	}
}

func (s *Service) resolveNeigongMarket(ctx context.Context) (urls []string, token string, mode string) {
	if len(s.NeigongMarketURLs) > 0 {
		var tok string
		if s.MarketBinding != nil && ctx != nil {
			if b, err := s.MarketBinding(ctx); err == nil {
				tok = b.Token
			}
		}
		return s.NeigongMarketURLs, tok, "custom"
	}
	if s.MarketBinding != nil && ctx != nil {
		if b, err := s.MarketBinding(ctx); err == nil {
			if base := b.EffectiveURL(); base != "" {
				return []string{base + "/index.json"}, b.Token, b.Mode
			}
		}
	}
	return nil, "", "unbound"
}

// FeedSources 返回内置支持的 DSH 上游市场索引源列表（内功台严选排第一位）。
func (s *Service) FeedSources() []FeedSourceMeta {
	neigongURL := EmbeddedNeigongMarketURL
	if urls, _, _ := s.resolveNeigongMarket(context.Background()); len(urls) > 0 && strings.TrimSpace(urls[0]) != "" {
		neigongURL = urls[0]
	}
	dshMarketURL := "https://dshmarket.com/index.json"
	if len(s.DshMarketURLs) > 0 && strings.TrimSpace(s.DshMarketURLs[0]) != "" {
		dshMarketURL = s.DshMarketURLs[0]
	}
	out := []FeedSourceMeta{
		{ID: "neigong-market", Label: "内功台严选", URL: neigongURL},
		{ID: "dsh-market", Label: "dsh-market", URL: dshMarketURL},
		{ID: "dshfind", Label: "dshfind", URL: s.FeedURL},
	}
	if strings.TrimSpace(s.DshSoURL) != "" {
		out = append(out, FeedSourceMeta{ID: "dsh-so", Label: "dsh.so", URL: s.DshSoURL})
	}
	return out
}

// FindInCachedFeeds 在当前已缓存的所有市场索引中按包名查找展示元数据（用于同步时补全标题/说明/仓库）。
func (s *Service) FindInCachedFeeds(name string) *FeedPlugin {
	return s.feeds.findPlugin(name)
}

// Feed 取默认 dshfind 插件目录，内存里缓存一小时（保留给旧调用方与测试）。
func (s *Service) Feed(ctx context.Context, refresh bool) ([]FeedPlugin, time.Time, error) {
	plugins, at, _, err := s.FeedFrom(ctx, "dshfind", "", refresh)
	return plugins, at, err
}

// FeedFrom 从指定内置市场源（neigong-market / dsh-market / dshfind / dsh-so）或自定义 Format-1 index.json URL 拉取目录，按源缓存一小时。
func (s *Service) FeedFrom(ctx context.Context, sourceID, customURL string, refresh bool) ([]FeedPlugin, time.Time, string, error) {
	sourceID = strings.TrimSpace(sourceID)
	customURL = strings.TrimSpace(customURL)
	if customURL == "" && (strings.HasPrefix(sourceID, "http://") || strings.HasPrefix(sourceID, "https://")) {
		customURL = sourceID
		sourceID = "custom"
	}

	var urls []string
	var label string
	var cacheKey string
	var fallbackEmbedded bool
	var bearerToken string
	switch {
	case customURL != "":
		u, err := url.Parse(customURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, time.Time{}, "", fmt.Errorf("自定义市场索引地址无效，需以 http:// 或 https:// 开头")
		}
		sourceID = "custom"
		label = u.Host
		urls = []string{customURL}
		cacheKey = "custom:" + customURL
	case sourceID == "neigong-market":
		label = "内功台严选"
		urls, bearerToken, _ = s.resolveNeigongMarket(ctx)
		fallbackEmbedded = true
		tokTag := ""
		if bearerToken != "" {
			sum := sha256.Sum256([]byte(bearerToken))
			tokTag = ":" + hex.EncodeToString(sum[:4])
		}
		cacheKey = "neigong-market:" + strings.Join(urls, "|") + tokTag
	case sourceID == "" || sourceID == "dsh-market":
		sourceID = "dsh-market"
		label = "dsh-market"
		urls = s.DshMarketURLs
		if len(urls) == 0 {
			urls = []string{"https://dshmarket.com/index.json", "https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json"}
		}
		cacheKey = "dsh-market:" + strings.Join(urls, "|")
	case sourceID == "dshfind":
		label = "dshfind"
		urls = []string{s.FeedURL}
		cacheKey = "dshfind:" + s.FeedURL
	case sourceID == "dsh-so":
		label = "dsh.so"
		urls = []string{s.DshSoURL}
		cacheKey = "dsh-so:" + s.DshSoURL
	default:
		return nil, time.Time{}, "", fmt.Errorf("不支持的市场目录源：%s", sourceID)
	}

	if !refresh {
		if e, ok := s.feeds.get(cacheKey); ok {
			return e.plugins, e.at, e.url, nil
		}
	}

	var lastErr error
	for _, target := range urls {
		target = strings.TrimSpace(target)
		if target == "" {
			continue
		}
		plugins, err := s.fetchIndexURL(ctx, target, sourceID, label, bearerToken)
		if err == nil {
			now := time.Now()
			s.feeds.put(cacheKey, feedCacheEntry{at: now, url: target, plugins: plugins})
			return plugins, now, target, nil
		}
		lastErr = err
	}
	if fallbackEmbedded {
		plugins, at, err := EmbeddedNeigongPlugins()
		if err == nil {
			if at.IsZero() {
				at = time.Now()
			}
			s.feeds.put(cacheKey, feedCacheEntry{at: at, url: EmbeddedNeigongMarketURL, plugins: plugins})
			return plugins, at, EmbeddedNeigongMarketURL, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("未配置 %s 目录地址", label)
	}
	return nil, time.Time{}, "", lastErr
}

func (s *Service) fetchIndexURL(ctx context.Context, target, sourceID, label, bearerToken string) ([]FeedPlugin, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "dsh-neigong")
	if strings.TrimSpace(bearerToken) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(bearerToken))
	}
	resp, err := s.up.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("访问 %s 目录：%w", label, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s 目录返回 %d", label, resp.StatusCode)
	}
	plugins, _, err := parseIndexReader(io.LimitReader(resp.Body, 64<<20), sourceID, label)
	return plugins, err
}

func parseIndexReader(r io.Reader, sourceID, label string) ([]FeedPlugin, time.Time, error) {
	var idx struct {
		Format   int `json:"format"`
		Metadata *struct {
			GeneratedAt string `json:"generatedAt"`
		} `json:"metadata"`
		Plugins []struct {
			Name        string          `json:"name"`
			Title       json.RawMessage `json:"title"`
			Description json.RawMessage `json:"description"`
			Author      json.RawMessage `json:"author"`
			Icon        string          `json:"icon"`
			Homepage    string          `json:"homepage"`
			Repository  json.RawMessage `json:"repository"`
			Metadata    struct {
				Category string         `json:"category"`
				Labels   []string       `json:"labels"`
				SortKeys map[string]any `json:"sortKeys"`
				Neigong  *struct {
					Industries   []string       `json:"industries"`
					Trust        string         `json:"trust"`
					OfflineReady *bool          `json:"offlineReady"`
					Rationale    *LocalizedText `json:"rationale"`
					SHA256       string         `json:"sha256"`
				} `json:"neigong"`
			} `json:"metadata"`
			Versions []struct {
				Version          string `json:"version"`
				PublishTimestamp int64  `json:"publishTimestamp"`
				Source           *struct {
					Type string `json:"type"`
				} `json:"source"`
			} `json:"versions"`
		} `json:"plugins"`
	}
	if err := json.NewDecoder(r).Decode(&idx); err != nil {
		return nil, time.Time{}, fmt.Errorf("%s 目录格式错误：%w", label, err)
	}
	if idx.Format != 0 && idx.Format != 1 {
		return nil, time.Time{}, fmt.Errorf("%s 目录格式版本 %d 不受支持（仅支持 format 1）", label, idx.Format)
	}
	var generatedAt time.Time
	if idx.Metadata != nil && strings.TrimSpace(idx.Metadata.GeneratedAt) != "" {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(idx.Metadata.GeneratedAt)); err == nil {
			generatedAt = t
		}
	}
	out := make([]FeedPlugin, 0, len(idx.Plugins))
	for _, p := range idx.Plugins {
		if !ValidName(p.Name) {
			continue
		}
		fp := FeedPlugin{
			Name:        p.Name,
			Title:       parseLocalizedText(p.Title),
			Description: parseLocalizedText(p.Description),
			Author:      parseLocalizedText(p.Author),
			Icon:        p.Icon,
			Homepage:    p.Homepage,
			Repository:  parseRepoURL(p.Repository),
			Category:    p.Metadata.Category,
			FeedSource:  sourceID,
		}
		for _, l := range p.Metadata.Labels {
			if l == "featured" {
				fp.Featured = true
			}
		}
		fp.Stars = intKey(p.Metadata.SortKeys["stars"])
		fp.Score = intKey(p.Metadata.SortKeys["score"])
		if ng := p.Metadata.Neigong; ng != nil {
			fp.Industries = ng.Industries
			fp.Trust = strings.TrimSpace(ng.Trust)
			fp.CuratedOffline = ng.OfflineReady
			fp.Rationale = ng.Rationale
			fp.AuditSHA256 = strings.TrimSpace(ng.SHA256)
		}
		// 兼容升序/降序 versions，优先挑最新的 npm 可镜像版本
		var bestNpmVer, bestAnyVer string
		var bestNpmTs, bestAnyTs int64
		var bestAnyType string
		for _, v := range p.Versions {
			if strings.TrimSpace(v.Version) == "" {
				continue
			}
			srcType := "npm"
			if v.Source != nil && strings.TrimSpace(v.Source.Type) != "" {
				srcType = strings.TrimSpace(v.Source.Type)
			}
			if bestAnyVer == "" || compareVersions(v.Version, bestAnyVer) > 0 {
				bestAnyVer, bestAnyTs, bestAnyType = v.Version, v.PublishTimestamp, srcType
			}
			if srcType == "npm" && (bestNpmVer == "" || compareVersions(v.Version, bestNpmVer) > 0) {
				bestNpmVer, bestNpmTs = v.Version, v.PublishTimestamp
			}
		}
		if bestNpmVer != "" {
			fp.Version, fp.PublishedAt, fp.SourceType = bestNpmVer, bestNpmTs, "npm"
		} else if bestAnyVer != "" {
			fp.Version, fp.PublishedAt, fp.SourceType = bestAnyVer, bestAnyTs, bestAnyType
		}
		out = append(out, fp)
	}
	return out, generatedAt, nil
}

// parseLocalizedText 兼容 DSH Format-1 索引中的纯字符串与多语言对象（{"zh": "...", "en": "..."}）。
func parseLocalizedText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			return strings.TrimSpace(s)
		}
		return ""
	}
	if trimmed[0] == '{' {
		var m map[string]any
		if json.Unmarshal(trimmed, &m) == nil {
			for _, k := range []string{"zh", "zh-CN", "zh-Hans", "en", "name"} {
				if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
			for _, v := range m {
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
		}
	}
	return ""
}

func parseRepoURL(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			return strings.TrimSpace(s)
		}
		return ""
	}
	if trimmed[0] == '{' {
		var o struct {
			URL string `json:"url"`
		}
		if json.Unmarshal(trimmed, &o) == nil {
			return strings.TrimSpace(o.URL)
		}
	}
	return ""
}

// OfficialDSHBundles 返回 DSH（DeepSeek Harness）官方可选扩展组合包清单。
// 这些包声明了 dsh.bundle，可在企业私服中按需同步或以离线 .tgz/.tar 方式导入并下发给客户端。
func OfficialDSHBundles() []FeedPlugin {
	const repo = "https://github.com/deepseek-ai/deepseek-harness"
	return []FeedPlugin{
		{
			Name:        "@deepseek-ai/dsh-experimental-terminal-bundle",
			Title:       "交互终端面板",
			Description: "让 Agent 运行长时命令，并在侧边栏实时查看交互式终端输出。",
			Author:      "DeepSeek Harness",
			Category:    "ui",
			Repository:  repo,
			Featured:    true,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-voice-input-bundle",
			Title:       "本地语音输入",
			Description: "基于本地 SenseVoice 引擎提供端侧语音转文字输入能力。",
			Author:      "DeepSeek Harness",
			Category:    "ui",
			Repository:  repo,
			Featured:    true,
		},
		{
			Name:        "@deepseek-ai/dsh-cua-bundle",
			Title:       "电脑操作（Computer Use）",
			Description: "为 macOS 与 Windows 桌面端提供可选的图形界面操作能力。",
			Author:      "DeepSeek Harness",
			Category:    "tools",
			Repository:  repo,
			Featured:    true,
		},
		{
			Name:        "@deepseek-ai/dsh-timeline",
			Title:       "任务时间线",
			Description: "在长会话中以任务树、实时进度条与阶段汇报替代普通待办列表。",
			Author:      "DeepSeek Harness",
			Category:    "agent",
			Repository:  repo,
			Featured:    true,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-session-search",
			Title:       "历史会话检索",
			Description: "为 Agent 提供跨会话搜索与读取当前工作区历史记录的工具。",
			Author:      "DeepSeek Harness",
			Category:    "memory",
			Repository:  repo,
			Featured:    true,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-forge-bundle",
			Title:       "Git 变更评审与 Worktree",
			Description: "为 Git 仓库会话提供变更请求面板与隔离 Worktree 工作模式。",
			Author:      "DeepSeek Harness",
			Category:    "tools",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-cot-translation-bundle",
			Title:       "思考过程翻译",
			Description: "自动翻译展开的模型推理过程，方便中文团队阅读。",
			Author:      "DeepSeek Harness",
			Category:    "ui",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-deepseek-chat-import",
			Title:       "DeepSeek 对话导入",
			Description: "将导出的 DeepSeek 对话记录导入为指定工作区中的本地会话。",
			Author:      "DeepSeek Harness",
			Category:    "tools",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-ralph-bundle",
			Title:       "多轮自动化循环（Ralph）",
			Description: "按明确指令反复拉起全新子会话执行多轮迭代任务。",
			Author:      "DeepSeek Harness",
			Category:    "agent",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-session-titles-bundle",
			Title:       "自动刷新会话标题",
			Description: "随新提问动态更新会话标题，保持多会话列表清晰可读。",
			Author:      "DeepSeek Harness",
			Category:    "ui",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-subagent-claude-code",
			Title:       "Claude Code 子代理",
			Description: "通过官方 Agent SDK 挂载一次性 Claude Code 子代理提供方。",
			Author:      "DeepSeek Harness",
			Category:    "agent",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-subagent-codex",
			Title:       "Codex 子代理",
			Description: "通过官方 app-server 协议挂载一次性 Codex 子代理提供方。",
			Author:      "DeepSeek Harness",
			Category:    "agent",
			Repository:  repo,
		},
		{
			Name:        "@deepseek-ai/dsh-experimental-liveshare",
			Title:       "会话协作共享（LiveShare）",
			Description: "按只读或受限写入权限通过中继共享当前会话协作。",
			Author:      "DeepSeek Harness",
			Category:    "channel",
			Repository:  repo,
		},
	}
}

func intKey(v any) *int {
	if f, ok := v.(float64); ok {
		i := int(f)
		return &i
	}
	return nil
}
