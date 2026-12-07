// Package config 从环境变量读取服务配置。
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	// 监听地址，默认只监听本机。
	Addr string
	// PostgreSQL DSN，形如 postgres://user:pass@host:port/db?sslmode=disable。
	DSN string
	// 加密上游 API key 的 32 字节主密钥。
	SecretKey []byte
	// 部署在 HTTPS 后面时设为 true，会话 cookie 加 Secure。
	CookieSecure bool
	SessionTTL   time.Duration
	// 首次启动、用户表为空时创建的管理员。
	BootstrapAdmin         string
	BootstrapAdminPassword string
	// 本地数据目录：npm 包 tarball、上游元数据缓存。
	DataDir string
	// 对外访问地址（如 https://dsh-neigong.acme.internal），用于生成 tarball 下载地址；
	// 为空时按请求的 Host / X-Forwarded-* 推断。
	PublicURL string
	// 启动时等待数据库就绪的最长时间（docker compose 里数据库常比服务晚起来）。
	DBWait time.Duration
	// 管理模式「1 小时 / 8 小时」里「小时」的长度，默认 1h；只给自动化测试缩短用，生产不要设
	AdminModeUnit time.Duration
	// 公开演示站（DSH_NEIGONG_DEMO_MODE）：登录页显示初始管理员账号，关掉改密码等会把别人锁在外面的操作，
	// 对外请求只许连本机。DemoReset 是给访客看的重置周期说明，如「每 6 小时」。
	// DemoResetEvery 是实际的重置间隔（和 crontab 一致），用来在登录页算下次重置的时间点；0 表示不显示。
	DemoMode       bool
	DemoReset      string
	DemoResetEvery time.Duration
	// DemoVideoDir：放介绍视频 intro-zh.mp4、intro-en.mp4 的目录，演示站首页播放；空则不显示。
	// 视频不打进二进制，免得每个部署都背着它。
	DemoVideoDir string
	// DemoStatsFile：演示站的访问统计追加到这个文件（每行一个 JSON）；空则不记。
	DemoStatsFile string
	// DemoAllowedHosts：演示站额外允许拨号的内网伴随容器（逗号分隔 host:port，如 neigong-demo-erp:9001,neigong-demo-gitea:3000）；
	// 仍受内网私有 IP 限制，绝不允许访问公网或云元数据地址。
	DemoAllowedHosts []string
	// DemoSystemsJSON：演示站首页展示的已对接真实老系统入口列表（JSON 数组）。
	DemoSystemsJSON string
	// DemoTrialMode：桌面端开启「体验码准入」模式（一码一号，每人默认 ¥5 预算硬顶，管理员仅可只读浏览 Web 管理后台）。
	DemoTrialMode bool
	// DemoTrialAdminToken：仅由私有运维 CLI 使用的发码密钥（绝不暴露给公开演示 admin 会话）。
	DemoTrialAdminToken string
	// DemoWechatQRPath：微信二维码图片路径（通过 GET /demo/wechat-qr.png 提供，用于产品反馈与商务合作）。
	DemoWechatQRPath string
	// DemoFeishuQRPath：飞书开源交流群二维码图片路径（通过 GET /demo/feishu-qr.png 提供，用于扫码直取体验口令）。
	DemoFeishuQRPath string
	// DemoGroupPasscodes：飞书群/社群置顶体验口令列表（逗号分隔），输入后自动按设备签发独立 ¥5 账号。
	DemoGroupPasscodes []string
	// DemoGroupDailyCap：群口令每日全站自动签发新账号上限（默认 50，防止泄露刷爆费用）。
	DemoGroupDailyCap int
	// DemoGroupIPDailyCap：群口令每日单 IP 自动签发新账号上限（默认 3）。
	DemoGroupIPDailyCap int

	// L3 云端按需瞬时沙盒配置（Docker / gVisor / Kata）：disabled | auto | docker
	SandboxMode           string
	SandboxImage          string
	SandboxMaxConcurrency int
	SandboxMemoryMB       int
	SandboxCPUs           string
	SandboxTimeout        time.Duration
	SandboxAllowNetwork   bool
}

func Load() (*Config, error) {
	c := &Config{
		Addr:                   getenv("DSH_NEIGONG_ADDR", "127.0.0.1:8080"),
		DSN:                    os.Getenv("DSH_NEIGONG_DSN"),
		BootstrapAdmin:         getenv("DSH_NEIGONG_BOOTSTRAP_ADMIN", "admin"),
		BootstrapAdminPassword: os.Getenv("DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD"),
		SessionTTL:             7 * 24 * time.Hour,
		DataDir:                getenv("DSH_NEIGONG_DATA_DIR", "./data"),
		PublicURL:              strings.TrimRight(os.Getenv("DSH_NEIGONG_PUBLIC_URL"), "/"),
		DBWait:                 2 * time.Minute,
	}
	if c.DSN == "" {
		return nil, errors.New("缺少 DSH_NEIGONG_DSN，例如 postgres://postgres@127.0.0.1:5432/dsh_ent")
	}
	raw := os.Getenv("DSH_NEIGONG_SECRET_KEY")
	if raw == "" {
		return nil, errors.New("缺少 DSH_NEIGONG_SECRET_KEY（32 字节 base64），可用 openssl rand -base64 32 生成")
	}
	key, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(key) != 32 {
		return nil, errors.New("DSH_NEIGONG_SECRET_KEY 必须是 32 字节的 base64")
	}
	c.SecretKey = key
	cookieSecureSet := false
	if v := os.Getenv("DSH_NEIGONG_COOKIE_SECURE"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_COOKIE_SECURE: %w", err)
		}
		c.CookieSecure = b
		cookieSecureSet = true
	}
	if v := os.Getenv("DSH_NEIGONG_DEMO_MODE"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_DEMO_MODE: %w", err)
		}
		c.DemoMode = b
	}
	c.DemoReset = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_RESET"))
	c.DemoVideoDir = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_VIDEO_DIR"))
	c.DemoStatsFile = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_STATS_FILE"))
	c.DemoSystemsJSON = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_SYSTEMS"))
	if v := os.Getenv("DSH_NEIGONG_DEMO_TRIAL_MODE"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_DEMO_TRIAL_MODE: %w", err)
		}
		c.DemoTrialMode = b
	}
	c.DemoTrialAdminToken = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_TRIAL_ADMIN_TOKEN"))
	c.DemoWechatQRPath = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_WECHAT_QR"))
	c.DemoFeishuQRPath = strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_FEISHU_QR"))
	if rawCodes := strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_GROUP_PASSCODE")); rawCodes != "" {
		for _, item := range strings.Split(rawCodes, ",") {
			if p := strings.TrimSpace(item); p != "" {
				c.DemoGroupPasscodes = append(c.DemoGroupPasscodes, p)
			}
		}
	}
	if v := strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_GROUP_DAILY_CAP")); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("DSH_NEIGONG_DEMO_GROUP_DAILY_CAP: 需为非负整数")
		}
		c.DemoGroupDailyCap = n
	}
	if v := strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_GROUP_IP_DAILY_CAP")); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("DSH_NEIGONG_DEMO_GROUP_IP_DAILY_CAP: 需为非负整数")
		}
		c.DemoGroupIPDailyCap = n
	}
	if rawHosts := strings.TrimSpace(os.Getenv("DSH_NEIGONG_DEMO_ALLOWED_HOSTS")); rawHosts != "" {
		for _, item := range strings.Split(rawHosts, ",") {
			if h := strings.TrimSpace(item); h != "" {
				c.DemoAllowedHosts = append(c.DemoAllowedHosts, h)
			}
		}
	}
	if v := os.Getenv("DSH_NEIGONG_DEMO_RESET_EVERY"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_DEMO_RESET_EVERY: %w", err)
		}
		if d < time.Minute || d > 24*time.Hour {
			return nil, errors.New("DSH_NEIGONG_DEMO_RESET_EVERY 要在 1m 到 24h 之间")
		}
		c.DemoResetEvery = d
	}
	if c.DemoMode && c.BootstrapAdminPassword == "" {
		return nil, errors.New("DSH_NEIGONG_DEMO_MODE 需要同时设置 DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD：登录页要把演示账号显示出来")
	}
	if v := os.Getenv("DSH_NEIGONG_SESSION_TTL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_SESSION_TTL: %w", err)
		}
		c.SessionTTL = d
	}
	if v := os.Getenv("DSH_NEIGONG_ADMIN_MODE_UNIT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			return nil, fmt.Errorf("DSH_NEIGONG_ADMIN_MODE_UNIT 必须是正的时间长度，例如 15s")
		}
		c.AdminModeUnit = d
	}
	if v := os.Getenv("DSH_NEIGONG_DB_WAIT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_DB_WAIT: %w", err)
		}
		c.DBWait = d
	}

	c.SandboxMode = strings.ToLower(strings.TrimSpace(getenv("DSH_NEIGONG_SANDBOX_MODE", "disabled")))
	if c.SandboxMode != "disabled" && c.SandboxMode != "auto" && c.SandboxMode != "docker" {
		return nil, errors.New("DSH_NEIGONG_SANDBOX_MODE 仅支持 disabled、auto 或 docker")
	}
	c.SandboxImage = strings.TrimSpace(getenv("DSH_NEIGONG_SANDBOX_IMAGE", "python:3.12-slim"))
	c.SandboxCPUs = strings.TrimSpace(getenv("DSH_NEIGONG_SANDBOX_CPUS", "1.0"))
	c.SandboxMaxConcurrency = 4
	if v := os.Getenv("DSH_NEIGONG_SANDBOX_CONCURRENCY"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 64 {
			return nil, errors.New("DSH_NEIGONG_SANDBOX_CONCURRENCY 需在 1–64 之间")
		}
		c.SandboxMaxConcurrency = n
	}
	c.SandboxMemoryMB = 512
	if v := os.Getenv("DSH_NEIGONG_SANDBOX_MEMORY_MB"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 64 || n > 16384 {
			return nil, errors.New("DSH_NEIGONG_SANDBOX_MEMORY_MB 需在 64–16384 之间")
		}
		c.SandboxMemoryMB = n
	}
	c.SandboxTimeout = 45 * time.Second
	if v := os.Getenv("DSH_NEIGONG_SANDBOX_TIMEOUT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < time.Second || d > 2*time.Minute {
			return nil, errors.New("DSH_NEIGONG_SANDBOX_TIMEOUT 需在 1s 到 2m 之间")
		}
		c.SandboxTimeout = d
	}
	if v := os.Getenv("DSH_NEIGONG_SANDBOX_ALLOW_NETWORK"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return nil, fmt.Errorf("DSH_NEIGONG_SANDBOX_ALLOW_NETWORK: %w", err)
		}
		c.SandboxAllowNetwork = b
	}
	if c.PublicURL != "" {
		u, err := url.Parse(c.PublicURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, errors.New("DSH_NEIGONG_PUBLIC_URL 必须是 http(s)://host[:port][/path] 形式")
		}
		if !cookieSecureSet && u.Scheme == "https" {
			c.CookieSecure = true
		}
	}
	return c, nil
}

func getenv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
