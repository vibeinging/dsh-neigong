package registry

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"slices"
	"sync"
	"time"
)

// EmbeddedNeigongMarketURL 表示直接从服务端内嵌的 neigong-market 严选快照提供目录。
const EmbeddedNeigongMarketURL = "embedded://neigong-market"

//go:embed neigong_market_index.json
var embeddedNeigongMarketIndex []byte

//go:embed neigong_market_packs.json
var embeddedNeigongMarketPacks []byte

//go:embed official_legacy_probe.tgz
var embeddedLegacyProbeTarball []byte

const (
	// OfficialLegacyProbeName 为服务端内嵌的 L3 官方老系统勘测插件包名。
	OfficialLegacyProbeName = "@dsh-neigong/legacy-probe"
	// OfficialLegacyProbeVersion 为服务端内嵌的 L3 官方老系统勘测插件版本。
	OfficialLegacyProbeVersion = "0.1.0"
)

// EmbeddedOfficialTarball 返回服务端随二进制内嵌的 L3 官方插件 tarball（纯离线可用，不依赖外网 npm）。
func EmbeddedOfficialTarball(name, version string) ([]byte, string, bool) {
	if name == OfficialLegacyProbeName && (version == "" || version == OfficialLegacyProbeVersion) {
		return embeddedLegacyProbeTarball, OfficialLegacyProbeVersion, true
	}
	return nil, "", false
}

// AllEmbeddedOfficialNames 判断给定包名列表是否全部为服务端内嵌的 L3 官方包（纯离线可直接导入）。
func AllEmbeddedOfficialNames(names []string, version string) bool {
	if len(names) == 0 {
		return false
	}
	for _, n := range names {
		if _, _, ok := EmbeddedOfficialTarball(n, version); !ok {
			return false
		}
	}
	return true
}

// LocalizedText 表示中英双语展示文案。
type LocalizedText struct {
	Zh string `json:"zh"`
	En string `json:"en"`
}

// MarketIndustry 描述 neigong-market 的行业场景分类。
type MarketIndustry struct {
	ID      string        `json:"id"`
	Label   LocalizedText `json:"label"`
	Tagline LocalizedText `json:"tagline"`
}

// MarketPack 描述面向某一行业的推荐一键装机插件包。
type MarketPack struct {
	ID       string        `json:"id"`
	Industry string        `json:"industry"`
	Title    LocalizedText `json:"title"`
	Summary  LocalizedText `json:"summary"`
	Plugins  []string      `json:"plugins"`
}

// NeigongPacksBundle 为内嵌的行业分类与推荐装机包清单。
type NeigongPacksBundle struct {
	SchemaVersion int              `json:"schemaVersion"`
	GeneratedAt   string           `json:"generatedAt"`
	Industries    []MarketIndustry `json:"industries"`
	Packs         []MarketPack     `json:"packs"`
}

var (
	neigongPacksOnce   sync.Once
	neigongPacksCached NeigongPacksBundle

	neigongIndexOnce    sync.Once
	neigongIndexCached  []FeedPlugin
	neigongIndexAt      time.Time
	neigongIndexErr     error
)

// EmbeddedNeigongPacks 返回内嵌的 neigong-market 行业分类与装机包配置。
func EmbeddedNeigongPacks() NeigongPacksBundle {
	neigongPacksOnce.Do(func() {
		_ = json.Unmarshal(embeddedNeigongMarketPacks, &neigongPacksCached)
	})
	return NeigongPacksBundle{
		SchemaVersion: neigongPacksCached.SchemaVersion,
		GeneratedAt:   neigongPacksCached.GeneratedAt,
		Industries:    slices.Clone(neigongPacksCached.Industries),
		Packs:         slices.Clone(neigongPacksCached.Packs),
	}
}

// EmbeddedNeigongPlugins 返回内嵌的 neigong-market 严选插件目录（Format 1，已做 tarball 静态安检与 SHA-256 锁定）。
func EmbeddedNeigongPlugins() ([]FeedPlugin, time.Time, error) {
	neigongIndexOnce.Do(func() {
		neigongIndexCached, neigongIndexAt, neigongIndexErr = parseIndexReader(
			bytes.NewReader(embeddedNeigongMarketIndex),
			"neigong-market",
			"内功台严选",
		)
	})
	if neigongIndexErr != nil {
		return nil, time.Time{}, neigongIndexErr
	}
	return slices.Clone(neigongIndexCached), neigongIndexAt, nil
}
