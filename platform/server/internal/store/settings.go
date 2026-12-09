package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
)

// ExternalReadOnlySource 是管理员配置的外部只读 npm 源（如严选市场、企业 Nexus/Artifactory、npmmirror 等）。
// 仅用于只读回源/缓存/预载，永不写入；按配置顺序匹配（限定作用域的优先且不穿透公网默认源，空作用域匹配所有非企业包）。
type ExternalReadOnlySource struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Kind    string   `json:"kind,omitempty"`   // "npm" | "neigong-market"
	Scopes  []string `json:"scopes,omitempty"` // 可选作用域，如 ["@partner"]；空表示匹配所有非企业包
	Enabled bool     `json:"enabled"`
}

// AppSettings 是系统设置，结构与前端 web/src/lib/types.ts 的 Settings 一一对应。
// 服务端用到其中的组织名、企业作用域、收录与回源策略；其余字段原样保存给前端。
type AppSettings struct {
	OrgName string `json:"orgName"`
	// 员工访问 dsh-neigong 的地址；为空时前端用当前页面地址。
	BaseURL string `json:"baseUrl"`
	// 企业主作用域，如 @acme：只能在这里发布，永不回源上游。
	Scope string `json:"scope"`
	// allowlist：插件要审核后才上架 / open：发布即上架，靠下架处理问题
	AdmissionMode string `json:"admissionMode"`
	Scoring       struct {
		Enabled             bool `json:"enabled"`
		ShowUpstreamScore   bool `json:"showUpstreamScore"`
		AllowEmployeeRating bool `json:"allowEmployeeRating"`
		MinPreloadScore     int  `json:"minPreloadScore"`
	} `json:"scoring"`
	Upstream struct {
		// online：可以访问上游 / offline：完全离线，只用已预载与离线导入的包
		Mode        string `json:"mode"`
		DshfindFeed bool   `json:"dshfindFeed"`
		// npmjs / npmmirror / neigong-market / custom / none
		Registry       string `json:"registry"`
		CustomRegistry string `json:"customRegistry"`
		// ReadOnlySources 是可配置多个的外部只读 npm 源（按顺序优先于默认兜底源 Registry）。
		ReadOnlySources []ExternalReadOnlySource `json:"readOnlySources,omitempty"`
		// 已预载插件出了新版本：auto 自动同步并上架 / review 同步后待审核 / off 不同步
		AutoSync string `json:"autoSync"`
	} `json:"upstream"`
	Distribution struct {
		Enabled               bool   `json:"enabled"`
		AutoSync              string `json:"autoSync"`
		KeepVersions          int    `json:"keepVersions"`
		OfferDmg              bool   `json:"offerDmg"`
		PushMode              string `json:"pushMode"`
		PushNote              string `json:"pushNote"`
		AllowAlpha            bool   `json:"allowAlpha"`
		AllowCommunityDesktop bool   `json:"allowCommunityDesktop"`
	} `json:"distribution"`
	Brand struct {
		Enabled bool   `json:"enabled"`
		Name    string `json:"name"`
		LogoRev string `json:"logoRev"`
		// logo 外形：circle 圆形裁切 / rounded 圆角方形 / plain 原样
		LogoShape string `json:"logoShape"`
	} `json:"brand"`
	Auth string `json:"auth"`
	// Agent 接入插件（<主作用域>/dsh-enterprise-connect）：由 dsh-neigong 生成并发布到自己的 npm 源
	Connect struct {
		Enabled bool `json:"enabled"`
		// 把 dsh-neigong 的模型网关加为 Agent 的模型提供方并设为默认
		Model        bool   `json:"model"`
		DefaultModel string `json:"defaultModel"`
		// 预置企业插件索引（Agent 插件页的「发现」）
		Market bool `json:"market"`
		// 自动安装设为「自动安装」的插件与微应用依赖的插件
		InstallRequired bool `json:"installRequired"`
		// 多久检查一次能力目录的变化
		PollSeconds       int  `json:"pollSeconds"`
		DeviceTokenDays   int  `json:"deviceTokenDays"`
		AllowManualTokens bool `json:"allowManualTokens"`
		// 总开关：关闭后 /mcp 不再提供 ee_* 工具，系统技能也不下发
		AgentEnabled bool `json:"agentEnabled"`
		// 设备登录签一对短的访问令牌 + 刷新令牌（自动续期），而不是一枚长期滑动令牌。
		// 只对声明了自己会刷新的接入应用生效；旧版本照旧拿长期令牌
		RefreshTokens bool `json:"refreshTokens"`
		// 访问令牌有效多少分钟；刷新令牌的寿命沿用 DeviceTokenDays
		RefreshAccessMinutes int `json:"refreshAccessMinutes"`
		// 必装插件出了新版本（管理员审核通过的那一版）时，Agent 自动升级过去；关闭后保持「装过就不再动」
		UpgradeRequired bool `json:"upgradeRequired"`
		// 只安装带企业发布签名、并且验得过的版本；关闭时验不过只警告、照样安装
		RequireSigned bool `json:"requireSigned"`
	} `json:"connect"`
	Registry struct {
		// cache：企业作用域之外的包按需回源并缓存 / preloaded：只提供已预载的包
		ProxyMode   string   `json:"proxyMode"`
		ExtraScopes []string `json:"extraScopes"`
		// 安装也要令牌；关闭后匿名可读，发布仍要令牌
		RequireToken bool `json:"requireToken"`
	} `json:"registry"`
}

// DefaultSettings 是首次启动时的设置。默认「按需回源 + 插件要审核」：依赖能直接装，
// 社区插件和内部发布的插件都要管理员放行。
func DefaultSettings() *AppSettings {
	s := &AppSettings{
		Scope:         "@company",
		AdmissionMode: "allowlist",
		Auth:          "local",
	}
	s.Scoring.Enabled = true
	s.Scoring.ShowUpstreamScore = true
	s.Scoring.AllowEmployeeRating = true
	s.Scoring.MinPreloadScore = 60
	s.Upstream.Mode = "online"
	s.Upstream.DshfindFeed = true
	s.Upstream.Registry = "npmmirror"
	s.Upstream.AutoSync = "review"
	s.Distribution.Enabled = true
	s.Distribution.AutoSync = "notify"
	s.Distribution.KeepVersions = 3
	s.Distribution.PushMode = "notify"
	s.Distribution.AllowCommunityDesktop = true
	s.Connect.Enabled = true
	s.Connect.Model = true
	s.Connect.Market = true
	s.Connect.InstallRequired = true
	s.Connect.PollSeconds = 60
	s.Connect.DeviceTokenDays = 7
	s.Connect.AllowManualTokens = true
	s.Connect.AgentEnabled = true
	s.Connect.RefreshAccessMinutes = 60
	s.Connect.UpgradeRequired = true
	s.Brand.LogoShape = "circle"
	s.Registry.ProxyMode = "cache"
	s.Registry.ExtraScopes = []string{}
	s.Registry.RequireToken = true
	return s
}

// CompanyScopes 是全部企业作用域（主作用域 + 其它内部作用域）。
func (s *AppSettings) CompanyScopes() []string {
	out := []string{s.Scope}
	for _, sc := range s.Registry.ExtraScopes {
		if sc != s.Scope {
			out = append(out, sc)
		}
	}
	return out
}

// Clone 深拷贝，调用方可以放心修改。
func (s *AppSettings) Clone() *AppSettings {
	c := *s
	c.Registry.ExtraScopes = append([]string{}, s.Registry.ExtraScopes...)
	if len(s.Upstream.ReadOnlySources) > 0 {
		c.Upstream.ReadOnlySources = make([]ExternalReadOnlySource, len(s.Upstream.ReadOnlySources))
		for i, src := range s.Upstream.ReadOnlySources {
			if len(src.Scopes) > 0 {
				src.Scopes = append([]string{}, src.Scopes...)
			} else {
				src.Scopes = nil
			}
			c.Upstream.ReadOnlySources[i] = src
		}
	} else {
		c.Upstream.ReadOnlySources = nil
	}
	return &c
}

const appSettingsKey = "app"

// SetDefaultModel updates only the model key so concurrent edits to other settings survive.
func (s *Store) SetDefaultModel(ctx context.Context, model string, userID int64) (bool, error) {
	defaults := DefaultSettings()
	defaults.Connect.DefaultModel = model
	raw, err := json.Marshal(defaults)
	if err != nil {
		return false, err
	}
	res, err := s.db.ExecContext(ctx, `INSERT INTO settings(name,value,updated_by,updated_at)
		SELECT $1,$2,$3,$4 WHERE $5::text='' OR EXISTS(
			SELECT 1 FROM models m JOIN providers p ON p.id=m.provider_id WHERE m.enabled AND p.enabled AND m.name=$5)
		ON CONFLICT(name) DO UPDATE SET
			value=(settings.value::jsonb || jsonb_build_object('connect', COALESCE(settings.value::jsonb->'connect','{}'::jsonb)
				|| jsonb_build_object('defaultModel',$5::text)))::text,
			updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`, appSettingsKey, string(raw), userID, now(), model)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// GetSettings 读取设置；库里缺的字段用默认值补齐（版本升级新增字段时不会变成零值）。
func (s *Store) GetSettings(ctx context.Context) (*AppSettings, error) {
	out := DefaultSettings()
	var raw string
	err := s.db.QueryRowContext(ctx, "SELECT value FROM settings WHERE name = $1", appSettingsKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(raw), out); err != nil {
		return nil, err
	}
	if out.Registry.ExtraScopes == nil {
		out.Registry.ExtraScopes = []string{}
	}
	return out, nil
}

func (s *Store) SaveSettings(ctx context.Context, v *AppSettings, userID int64) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO settings (name, value, updated_by, updated_at) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
		appSettingsKey, string(b), userID, now())
	return err
}

// ApplySettingsChanges keeps edits to other fields made since the caller read the settings.
func (s *Store) ApplySettingsChanges(ctx context.Context, before, next *AppSettings, userID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "INSERT INTO settings(name,value,updated_at) VALUES($1,'{}',$2) ON CONFLICT DO NOTHING", appSettingsKey, now()); err != nil {
		return err
	}
	var raw string
	if err = tx.QueryRowContext(ctx, "SELECT value FROM settings WHERE name=$1 FOR UPDATE", appSettingsKey).Scan(&raw); err != nil {
		return err
	}
	current := DefaultSettings()
	if err = json.Unmarshal([]byte(raw), current); err != nil {
		return err
	}
	mergeSettingsFields(reflect.ValueOf(current).Elem(), reflect.ValueOf(before).Elem(), reflect.ValueOf(next).Elem())
	data, err := json.Marshal(current)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE settings SET value=$1,updated_by=$2,updated_at=$3 WHERE name=$4", string(data), userID, now(), appSettingsKey); err != nil {
		return err
	}
	if err = tx.Commit(); err == nil {
		*next = *current
	}
	return err
}

func mergeSettingsFields(current, before, next reflect.Value) {
	for i := 0; i < next.NumField(); i++ {
		field := next.Field(i)
		if field.Kind() == reflect.Struct {
			mergeSettingsFields(current.Field(i), before.Field(i), field)
		} else if !reflect.DeepEqual(before.Field(i).Interface(), field.Interface()) {
			current.Field(i).Set(field)
		}
	}
}

// GetSettingJSON 读取一行独立保存的设置（如 LDAP 配置，员工不可读）；不存在时返回 false，dst 不变。
func (s *Store) GetSettingJSON(ctx context.Context, name string, dst any) (bool, error) {
	return getSettingJSON(ctx, s.db, name, dst)
}

func getSettingJSON(ctx context.Context, db queryExecer, name string, dst any) (bool, error) {
	var raw string
	err := db.QueryRowContext(ctx, "SELECT value FROM settings WHERE name = $1", name).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, json.Unmarshal([]byte(raw), dst)
}

// PutSettingJSON 保存一行独立的设置；userID 为 0 表示系统写入（如后台同步）。
func (s *Store) PutSettingJSON(ctx context.Context, name string, v any, userID int64) error {
	if name == appSettingsKey {
		return errors.New("系统设置请用 SaveSettings")
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var by any
	if userID > 0 {
		by = userID
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO settings (name, value, updated_by, updated_at) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
		name, string(b), by, now())
	return err
}

// UpdateSettingJSON 在一个事务里读出一行设置、交给 fn 改、再写回去：几个副本同时改同一行时不会互相覆盖。
// 这一行还不存在时 fn 收到 nil；fn 返回 nil 表示不改。
func (s *Store) UpdateSettingJSON(ctx context.Context, name string, userID int64, fn func(old []byte) ([]byte, error)) error {
	if name == appSettingsKey {
		return errors.New("系统设置请用 SaveSettings")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// 先占住这一行（没有就插一行空的），后面的 FOR UPDATE 才有东西可锁
	if _, err := tx.ExecContext(ctx, "INSERT INTO settings (name, value, updated_at) VALUES ($1, '', $2) ON CONFLICT (name) DO NOTHING", name, now()); err != nil {
		return err
	}
	var raw string
	if err := tx.QueryRowContext(ctx, "SELECT value FROM settings WHERE name = $1 FOR UPDATE", name).Scan(&raw); err != nil {
		return err
	}
	var old []byte
	if raw != "" {
		old = []byte(raw)
	}
	next, err := fn(old)
	if err != nil {
		return err
	}
	if next == nil {
		if raw == "" {
			// 没改，把刚才占位的空行拿掉
			if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE name = $1 AND value = ''", name); err != nil {
				return err
			}
		}
		return tx.Commit()
	}
	var by any
	if userID > 0 {
		by = userID
	}
	if _, err := tx.ExecContext(ctx, "UPDATE settings SET value = $1, updated_by = $2, updated_at = $3 WHERE name = $4", string(next), by, now(), name); err != nil {
		return err
	}
	return tx.Commit()
}
