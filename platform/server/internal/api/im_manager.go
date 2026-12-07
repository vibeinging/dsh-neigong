package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/im"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type imChannelRuntime struct {
	id          int64
	platform    string
	cancel      context.CancelFunc
	driver      im.Driver
	mu          sync.RWMutex
	status      string
	lastError   string
	connectedAt *time.Time
}

func (r *imChannelRuntime) snapshot() (status, lastErr string, connectedAt *time.Time) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.status, r.lastError, r.connectedAt
}

func (r *imChannelRuntime) setState(status, lastErr string, connectedAt *time.Time) {
	r.mu.Lock()
	r.status = status
	r.lastError = lastErr
	if connectedAt != nil {
		t := *connectedAt
		r.connectedAt = &t
	}
	r.mu.Unlock()
}

// imManager 负责所有已启用 IM 渠道长连接的生命周期、自动重连、热重载与多副本选主。
type imManager struct {
	srv     *Server
	mu      sync.Mutex
	rootCtx context.Context
	started bool
	workers map[int64]*imChannelRuntime
}

func newIMManager(s *Server) *imManager {
	return &imManager{
		srv:     s,
		workers: map[int64]*imChannelRuntime{},
	}
}

func (m *imManager) Start(ctx context.Context) {
	m.mu.Lock()
	m.rootCtx = ctx
	m.started = true
	m.mu.Unlock()

	if err := m.SyncAll(ctx); err != nil {
		m.srv.log.Warn("初始化 IM 长连接通道失败", "err", err)
	}

	<-ctx.Done()
	m.StopAll()
}

func (m *imManager) StopAll() {
	m.mu.Lock()
	list := make([]*imChannelRuntime, 0, len(m.workers))
	for id, w := range m.workers {
		list = append(list, w)
		delete(m.workers, id)
	}
	m.mu.Unlock()
	for _, w := range list {
		w.cancel()
	}
}

// SyncAll 读取数据库中所有 IM 渠道，拉起已启用的长连接。
func (m *imManager) SyncAll(ctx context.Context) error {
	if m.srv.store == nil {
		return nil
	}
	channels, err := m.srv.store.ListIMChannels(ctx)
	if err != nil {
		return err
	}
	for _, ch := range channels {
		if ch.Enabled && ch.Mode == store.IMModeLongConn {
			m.ReloadChannel(ch)
		}
	}
	return nil
}

func (m *imManager) Driver(channelID int64) (im.Driver, bool) {
	m.mu.Lock()
	rt := m.workers[channelID]
	m.mu.Unlock()
	if rt == nil || rt.driver == nil {
		return nil, false
	}
	return rt.driver, true
}

func (s *Server) imDriverFor(platform string, creds im.Credentials, cfg im.ChannelConfig) (im.Driver, error) {
	if s.opts.IMDriverFactory != nil {
		return s.opts.IMDriverFactory(platform, creds, cfg, s.imHTTPClient())
	}
	return im.NewDriver(platform, creds, cfg, s.imHTTPClient())
}

// ReloadChannel 热重启（或停止）单条 IM 渠道的长连接，无需重启整个服务。
func (m *imManager) ReloadChannel(ch *store.IMChannel) {
	m.mu.Lock()
	if prev, ok := m.workers[ch.ID]; ok {
		prev.cancel()
		delete(m.workers, ch.ID)
	}
	if !m.started || m.rootCtx == nil || m.rootCtx.Err() != nil {
		m.mu.Unlock()
		return
	}
	if !ch.Enabled || ch.Mode != store.IMModeLongConn {
		m.mu.Unlock()
		_ = m.srv.store.UpdateIMChannelStatus(context.WithoutCancel(context.Background()), ch.ID, store.IMStatusDisconnected, "", nil)
		return
	}
	creds, cfg, err := m.srv.decodeIMChannel(ch)
	if err != nil {
		m.mu.Unlock()
		_ = m.srv.store.UpdateIMChannelStatus(context.WithoutCancel(context.Background()), ch.ID, store.IMStatusError, err.Error(), nil)
		return
	}
	drv, err := m.srv.imDriverFor(ch.Platform, creds, cfg)
	if err != nil {
		m.mu.Unlock()
		_ = m.srv.store.UpdateIMChannelStatus(context.WithoutCancel(context.Background()), ch.ID, store.IMStatusError, err.Error(), nil)
		return
	}
	wCtx, cancel := context.WithCancel(m.rootCtx)
	rt := &imChannelRuntime{
		id:       ch.ID,
		platform: ch.Platform,
		cancel:   cancel,
		driver:   drv,
		status:   store.IMStatusConnecting,
	}
	m.workers[ch.ID] = rt
	m.mu.Unlock()

	go m.runWorker(wCtx, ch.ID, rt)
}

func (m *imManager) StopChannel(id int64) {
	m.mu.Lock()
	prev, ok := m.workers[id]
	if ok {
		delete(m.workers, id)
	}
	m.mu.Unlock()
	if prev != nil {
		prev.cancel()
	}
}

func (m *imManager) DriverFor(id int64) im.Driver {
	m.mu.Lock()
	defer m.mu.Unlock()
	if w, ok := m.workers[id]; ok {
		return w.driver
	}
	return nil
}

func (m *imManager) RuntimeStatus(id int64) (status, lastErr string, connectedAt *time.Time, ok bool) {
	m.mu.Lock()
	w, exists := m.workers[id]
	m.mu.Unlock()
	if !exists {
		return "", "", nil, false
	}
	s, e, t := w.snapshot()
	return s, e, t, true
}

func imAdvisoryLockKey(channelID int64) int64 {
	h := fnv.New64a()
	_, _ = fmt.Fprintf(h, "dsh-neigong:im-channel:%d", channelID)
	return int64(h.Sum64() & 0x7fffffffffffffff)
}

func (m *imManager) runWorker(ctx context.Context, channelID int64, rt *imChannelRuntime) {
	backoff := 2 * time.Second
	const maxBackoff = 60 * time.Second

	updateStatus := func(status, errMsg string, connectedAt *time.Time) {
		rt.setState(status, errMsg, connectedAt)
		if m.srv.store != nil {
			_ = m.srv.store.UpdateIMChannelStatus(context.WithoutCancel(context.Background()), channelID, status, errMsg, connectedAt)
		}
	}

	for {
		if ctx.Err() != nil {
			updateStatus(store.IMStatusDisconnected, "", nil)
			return
		}

		// 企业微信同一 BotID 仅允许一条在线长连接，多副本部署时通过 PG advisory lock 选主避免互踢。
		var releaseLock func()
		if rt.platform == store.IMPlatformWeCom && m.srv.store != nil {
			locked, release, err := m.srv.store.AcquireIMAdvisoryLock(ctx, imAdvisoryLockKey(channelID))
			if err != nil {
				updateStatus(store.IMStatusError, "获取多副本选主锁失败："+err.Error(), nil)
				if !sleepContext(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
			if !locked {
				updateStatus(store.IMStatusStandby, "另一服务端副本正在保持该企业微信长连接（待命接管）", nil)
				if !sleepContext(ctx, 15*time.Second) {
					return
				}
				continue
			}
			releaseLock = release
		}

		updateStatus(store.IMStatusConnecting, "", nil)
		err := rt.driver.Run(ctx, im.Callbacks{
			OnConnected: func(_ string) {
				backoff = 2 * time.Second
				now := time.Now().UTC()
				updateStatus(store.IMStatusConnected, "", &now)
				m.srv.log.Info("IM 长连接已在线", "channel_id", channelID, "platform", rt.platform)
			},
			OnMessage: func(msgCtx context.Context, msg im.IncomingMessage) {
				m.srv.handleIMIncomingMessage(msgCtx, channelID, rt.driver, msg)
			},
			OnCardAction: func(actCtx context.Context, ev im.CardActionEvent) im.CardActionResponse {
				return m.srv.handleIMCardAction(actCtx, channelID, rt.driver, ev)
			},
		})
		if releaseLock != nil {
			releaseLock()
		}
		if ctx.Err() != nil {
			updateStatus(store.IMStatusDisconnected, "", nil)
			return
		}
		errText := "连接已断开，等待重连"
		if err != nil {
			errText = clipRunes(err.Error(), 300)
			m.srv.log.Warn("IM 长连接断开，准备重连", "channel_id", channelID, "platform", rt.platform, "err", err, "retry_in", backoff)
		}
		updateStatus(store.IMStatusError, errText, nil)
		if !sleepContext(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func (s *Server) imHTTPClient() *http.Client {
	if s.opts.OIDCClient != nil {
		return s.opts.OIDCClient
	}
	if s.upstream != nil {
		return s.upstream
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (s *Server) decodeIMChannel(ch *store.IMChannel) (im.Credentials, im.ChannelConfig, error) {
	var creds im.Credentials
	var cfg im.ChannelConfig
	if len(ch.CredentialsEnc) > 0 {
		plain, err := s.box.Open(ch.CredentialsEnc)
		if err != nil {
			return creds, cfg, errors.New("IM 渠道凭据解密失败，请重新填写并保存")
		}
		if err := json.Unmarshal(plain, &creds); err != nil {
			return creds, cfg, errors.New("IM 渠道凭据格式损坏")
		}
	}
	if len(ch.ConfigJSON) > 0 {
		_ = json.Unmarshal(ch.ConfigJSON, &cfg)
	}
	if creds.PrimaryID(ch.Platform) == "" || creds.PrimarySecret(ch.Platform) == "" {
		return creds, cfg, fmt.Errorf("%s 渠道缺少必填凭据", im.PlatformLabel(ch.Platform))
	}
	return creds, cfg, nil
}

func (s *Server) encodeIMCredentials(platform string, creds im.Credentials) ([]byte, string, error) {
	sec := strings.TrimSpace(creds.PrimarySecret(platform))
	if creds.PrimaryID(platform) == "" || sec == "" {
		return nil, "", fmt.Errorf("请完整填写 %s 接入凭据", im.PlatformLabel(platform))
	}
	raw, err := json.Marshal(creds)
	if err != nil {
		return nil, "", err
	}
	sealed, err := s.box.Seal(raw)
	if err != nil {
		return nil, "", err
	}
	hint := ""
	if len(sec) >= 4 {
		hint = sec[:2] + "…" + sec[len(sec)-2:]
	} else {
		hint = "***"
	}
	return sealed, hint, nil
}
