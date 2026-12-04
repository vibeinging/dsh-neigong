package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/im"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type imChannelView struct {
	ID              int64            `json:"id"`
	Platform        string           `json:"platform"`
	Name            string           `json:"name"`
	Enabled         bool             `json:"enabled"`
	Mode            string           `json:"mode"`
	PrimaryID       string           `json:"primary_id"`
	RobotCode       string           `json:"robot_code,omitempty"`
	SecretSet       bool             `json:"secret_set"`
	SecretHint      string           `json:"secret_hint,omitempty"`
	Config          im.ChannelConfig `json:"config"`
	Status          string           `json:"status"`
	LastConnectedAt *time.Time       `json:"last_connected_at,omitempty"`
	LastError       string           `json:"last_error,omitempty"`
	CreatedAt       time.Time        `json:"created_at"`
	UpdatedAt       time.Time        `json:"updated_at"`
}

func (s *Server) imChannelToView(ch *store.IMChannel) imChannelView {
	var cfg im.ChannelConfig
	if len(ch.ConfigJSON) > 0 {
		_ = json.Unmarshal(ch.ConfigJSON, &cfg)
	}
	primaryID := ""
	robotCode := ""
	secretSet := false
	if len(ch.CredentialsEnc) > 0 && s.box != nil {
		if plain, err := s.box.Open(ch.CredentialsEnc); err == nil {
			var creds im.Credentials
			if json.Unmarshal(plain, &creds) == nil {
				primaryID = creds.PrimaryID(ch.Platform)
				robotCode = strings.TrimSpace(creds.RobotCode)
				secretSet = creds.PrimarySecret(ch.Platform) != ""
			}
		}
	}
	status := ch.Status
	lastErr := ch.LastError
	lastConn := ch.LastConnectedAt
	if s.imMgr != nil {
		if rs, re, rt, ok := s.imMgr.RuntimeStatus(ch.ID); ok {
			status = rs
			lastErr = re
			if rt != nil {
				lastConn = rt
			}
		}
	}
	return imChannelView{
		ID:              ch.ID,
		Platform:        ch.Platform,
		Name:            ch.Name,
		Enabled:         ch.Enabled,
		Mode:            ch.Mode,
		PrimaryID:       primaryID,
		RobotCode:       robotCode,
		SecretSet:       secretSet,
		SecretHint:      ch.SecretHint,
		Config:          cfg,
		Status:          status,
		LastConnectedAt: lastConn,
		LastError:       lastErr,
		CreatedAt:       ch.CreatedAt,
		UpdatedAt:       ch.UpdatedAt,
	}
}

type imChannelPayload struct {
	Platform     string           `json:"platform"`
	Name         string           `json:"name"`
	Enabled      *bool            `json:"enabled"`
	Mode         string           `json:"mode"`
	AppID        string           `json:"app_id"`
	AppSecret    string           `json:"app_secret"`
	ClientID     string           `json:"client_id"`
	ClientSecret string           `json:"client_secret"`
	RobotCode    string           `json:"robot_code"`
	BotID        string           `json:"bot_id"`
	Secret       string           `json:"secret"`
	Config       im.ChannelConfig `json:"config"`
}

func mergeIMCredentials(platform string, existing im.Credentials, p imChannelPayload) im.Credentials {
	out := existing
	switch platform {
	case store.IMPlatformFeishu:
		if v := strings.TrimSpace(p.AppID); v != "" {
			out.AppID = v
		}
		if v := strings.TrimSpace(p.AppSecret); v != "" {
			out.AppSecret = v
		}
	case store.IMPlatformDingTalk:
		if v := strings.TrimSpace(p.ClientID); v != "" {
			out.ClientID = v
		}
		if v := strings.TrimSpace(p.ClientSecret); v != "" {
			out.ClientSecret = v
		}
		if v := strings.TrimSpace(p.RobotCode); v != "" {
			out.RobotCode = v
		}
	case store.IMPlatformWeCom:
		if v := strings.TrimSpace(p.BotID); v != "" {
			out.BotID = v
		}
		if v := strings.TrimSpace(p.Secret); v != "" {
			out.Secret = v
		}
	}
	return out
}

func validateIMConfig(cfg *im.ChannelConfig) error {
	cfg.APIBase = strings.TrimSpace(cfg.APIBase)
	cfg.WSURL = strings.TrimSpace(cfg.WSURL)
	cfg.DefaultAppSlug = strings.TrimSpace(cfg.DefaultAppSlug)
	cfg.DefaultModel = strings.TrimSpace(cfg.DefaultModel)
	if cfg.APIBase != "" && !strings.HasPrefix(cfg.APIBase, "http://") && !strings.HasPrefix(cfg.APIBase, "https://") {
		return fmt.Errorf("自定义 API 地址必须以 http:// 或 https:// 开头")
	}
	if cfg.WSURL != "" && !strings.HasPrefix(cfg.WSURL, "ws://") && !strings.HasPrefix(cfg.WSURL, "wss://") {
		return fmt.Errorf("自定义 WebSocket 地址必须以 ws:// 或 wss:// 开头")
	}
	return nil
}

// GET /api/admin/im/channels
func (s *Server) handleListIMChannels(w http.ResponseWriter, r *http.Request) {
	list, err := s.store.ListIMChannels(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items := make([]imChannelView, 0, len(list))
	for _, ch := range list {
		items = append(items, s.imChannelToView(ch))
	}
	// 同时提供可选微应用与模型清单，让配置表单开箱即用无需多调接口
	type opt struct {
		Value string `json:"value"`
		Label string `json:"label"`
	}
	appOpts := []opt{}
	if assets, err := s.store.ListAssets(r.Context()); err == nil {
		for _, a := range assets {
			if a.Kind == store.KindApp && a.LiveVersion > 0 && a.Status == store.AssetActive {
				appOpts = append(appOpts, opt{Value: a.Slug, Label: a.Title + " (/" + a.Slug + ")"})
			}
		}
	}
	modelOpts := []opt{}
	if ms, err := s.store.PublicModels(r.Context()); err == nil {
		for _, m := range ms {
			lbl := m.Name
			if m.DisplayName != "" && m.DisplayName != m.Name {
				lbl = m.DisplayName + " (" + m.Name + ")"
			}
			modelOpts = append(modelOpts, opt{Value: m.Name, Label: lbl})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":  items,
		"apps":   appOpts,
		"models": modelOpts,
	})
}

// POST /api/admin/im/channels
func (s *Server) handleCreateIMChannel(w http.ResponseWriter, r *http.Request) {
	var req imChannelPayload
	if !readJSON(w, r, &req) {
		return
	}
	req.Platform = strings.ToLower(strings.TrimSpace(req.Platform))
	if !im.ValidPlatform(req.Platform) {
		writeErr(w, http.StatusBadRequest, "仅支持飞书（feishu）、钉钉（dingtalk）或企业微信（wecom）")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		req.Name = im.PlatformLabel(req.Platform) + "机器人"
	}
	if err := validateIMConfig(&req.Config); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	creds := mergeIMCredentials(req.Platform, im.Credentials{}, req)
	sealed, hint, err := s.encodeIMCredentials(req.Platform, creds)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	cfgRaw, _ := json.Marshal(req.Config)
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = store.IMModeLongConn
	}
	uid := currentUser(r).ID
	ch, err := s.store.CreateIMChannel(r.Context(), &store.IMChannel{
		Platform:       req.Platform,
		Name:           req.Name,
		Enabled:        enabled,
		Mode:           mode,
		CredentialsEnc: sealed,
		SecretHint:     hint,
		ConfigJSON:     cfgRaw,
		CreatedBy:      &uid,
	})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMChannelChange+".create", fmt.Sprintf("im:%s:%d", ch.Platform, ch.ID), map[string]any{
		"platform": ch.Platform, "name": ch.Name, "enabled": ch.Enabled, "mode": ch.Mode, "app": req.Config.DefaultAppSlug,
	})
	if s.imMgr != nil {
		s.imMgr.ReloadChannel(ch)
	}
	writeJSON(w, http.StatusCreated, s.imChannelToView(ch))
}

// PATCH /api/admin/im/channels/{id}
func (s *Server) handleUpdateIMChannel(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	existing, err := s.store.GetIMChannel(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "IM 渠道不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req imChannelPayload
	if !readJSON(w, r, &req) {
		return
	}
	var oldCreds im.Credentials
	if len(existing.CredentialsEnc) > 0 {
		if plain, err := s.box.Open(existing.CredentialsEnc); err == nil {
			_ = json.Unmarshal(plain, &oldCreds)
		}
	}
	mergedCreds := mergeIMCredentials(existing.Platform, oldCreds, req)
	sealed, hint, err := s.encodeIMCredentials(existing.Platform, mergedCreds)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validateIMConfig(&req.Config); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = existing.Name
	}
	enabled := existing.Enabled
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = existing.Mode
	}
	cfgRaw, _ := json.Marshal(req.Config)
	updated, err := s.store.UpdateIMChannel(r.Context(), &store.IMChannel{
		ID:             existing.ID,
		Platform:       existing.Platform,
		Name:           name,
		Enabled:        enabled,
		Mode:           mode,
		CredentialsEnc: sealed,
		SecretHint:     hint,
		ConfigJSON:     cfgRaw,
	})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMChannelChange+".update", fmt.Sprintf("im:%s:%d", updated.Platform, updated.ID), map[string]any{
		"platform": updated.Platform, "name": updated.Name, "enabled": updated.Enabled, "app": req.Config.DefaultAppSlug,
	})
	if s.imMgr != nil {
		s.imMgr.ReloadChannel(updated)
	}
	writeJSON(w, http.StatusOK, s.imChannelToView(updated))
}

// DELETE /api/admin/im/channels/{id}
func (s *Server) handleDeleteIMChannel(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	ch, err := s.store.GetIMChannel(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "IM 渠道不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if s.imMgr != nil {
		s.imMgr.StopChannel(id)
	}
	if err := s.store.DeleteIMChannel(r.Context(), id); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMChannelChange+".delete", fmt.Sprintf("im:%s:%d", ch.Platform, ch.ID), map[string]any{
		"platform": ch.Platform, "name": ch.Name,
	})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// POST /api/admin/im/channels/{id}/test {target_id?}
func (s *Server) handleTestIMChannel(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	ch, err := s.store.GetIMChannel(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "IM 渠道不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var req struct {
		TargetID string `json:"target_id"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if !readJSON(w, r, &req) {
			return
		}
	}
	var drv im.Driver
	if s.imMgr != nil {
		drv = s.imMgr.DriverFor(ch.ID)
	}
	if drv == nil {
		creds, cfg, err := s.decodeIMChannel(ch)
		if err != nil {
			writeJSON(w, http.StatusOK, im.TestResult{OK: false, Error: err.Error()})
			return
		}
		drv, err = im.NewDriver(ch.Platform, creds, cfg, s.imHTTPClient())
		if err != nil {
			writeJSON(w, http.StatusOK, im.TestResult{OK: false, Error: err.Error()})
			return
		}
	}
	testCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res := drv.Test(testCtx, strings.TrimSpace(req.TargetID))
	s.audit(r, auditIMChannelChange+".test", fmt.Sprintf("im:%s:%d", ch.Platform, ch.ID), map[string]any{
		"ok": res.OK, "sent_msg": res.SentMsg,
	})
	writeJSON(w, http.StatusOK, res)
}

// POST /api/admin/im/channels/{id}/reconnect
func (s *Server) handleReconnectIMChannel(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	ch, err := s.store.GetIMChannel(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "IM 渠道不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !ch.Enabled {
		writeErr(w, http.StatusConflict, "请先启用该 IM 渠道后再重连")
		return
	}
	if s.imMgr != nil {
		s.imMgr.ReloadChannel(ch)
	}
	s.audit(r, auditIMChannelChange+".reconnect", fmt.Sprintf("im:%s:%d", ch.Platform, ch.ID), map[string]any{
		"platform": ch.Platform, "name": ch.Name,
	})
	writeJSON(w, http.StatusOK, s.imChannelToView(ch))
}

// ---- 管理员身份绑定管理 ----

// GET /api/admin/im/bindings
func (s *Server) handleListIMBindings(w http.ResponseWriter, r *http.Request) {
	platform := strings.TrimSpace(r.URL.Query().Get("platform"))
	items, err := s.store.ListIMBindings(r.Context(), platform)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// POST /api/admin/im/bindings {platform, external_user_id, external_name?, user_id}
func (s *Server) handleCreateIMBinding(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Platform       string `json:"platform"`
		ExternalUserID string `json:"external_user_id"`
		ExternalName   string `json:"external_name"`
		UserID         int64  `json:"user_id"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Platform = strings.ToLower(strings.TrimSpace(req.Platform))
	req.ExternalUserID = strings.TrimSpace(req.ExternalUserID)
	req.ExternalName = strings.TrimSpace(req.ExternalName)
	if !im.ValidPlatform(req.Platform) || req.ExternalUserID == "" || req.UserID <= 0 {
		writeErr(w, http.StatusBadRequest, "请选择平台、填写外部用户 ID 并选择内功台员工")
		return
	}
	u, err := s.store.GetUser(r.Context(), req.UserID)
	if notFound(err) || (err == nil && u.AccountType != store.AccountHuman) {
		writeErr(w, http.StatusNotFound, "目标员工不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	b, err := s.store.UpsertIMBinding(r.Context(), req.Platform, nil, req.ExternalUserID, req.ExternalName, u.ID, "admin")
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMBind+".create", fmt.Sprintf("im:%s:%s", req.Platform, req.ExternalUserID), map[string]any{
		"user_id": u.ID, "username": u.Username,
	})
	writeJSON(w, http.StatusCreated, b)
}

// DELETE /api/admin/im/bindings/{id}
func (s *Server) handleDeleteIMBinding(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.store.DeleteIMBinding(r.Context(), id); notFound(err) {
		writeErr(w, http.StatusNotFound, "绑定记录不存在")
		return
	} else if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMBind+".delete", fmt.Sprintf("im_binding:%d", id), nil)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---- 员工一次性自助绑定（零通讯录依赖） ----

// GET /api/me/im/bind/{code}
func (s *Server) handleGetIMBindCode(w http.ResponseWriter, r *http.Request) {
	rawCode := strings.TrimSpace(r.PathValue("code"))
	if rawCode == "" {
		writeErr(w, http.StatusBadRequest, "缺少绑定码")
		return
	}
	bc, err := s.store.GetIMBindCode(r.Context(), secret.Hash(rawCode))
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "绑定链接无效，请回到 IM 给机器人发消息重新获取")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	chName := im.PlatformLabel(bc.Platform)
	if ch, err := s.store.GetIMChannel(r.Context(), bc.ChannelID); err == nil {
		chName = ch.Name
	}
	u := currentUser(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"platform":         bc.Platform,
		"platform_label":   im.PlatformLabel(bc.Platform),
		"channel_name":     chName,
		"external_user_id": bc.ExternalUserID,
		"external_name":    bc.ExternalName,
		"expires_at":       bc.ExpiresAt,
		"expired":          !time.Now().Before(bc.ExpiresAt),
		"used":             bc.UsedAt != nil,
		"account": map[string]any{
			"username":     u.Username,
			"display_name": u.DisplayName,
			"department":   u.Department,
		},
	})
}

// POST /api/me/im/bind/{code}
func (s *Server) handleConfirmIMBindCode(w http.ResponseWriter, r *http.Request) {
	rawCode := strings.TrimSpace(r.PathValue("code"))
	if rawCode == "" {
		writeErr(w, http.StatusBadRequest, "缺少绑定码")
		return
	}
	u := currentUser(r)
	if u.Disabled || u.AccountType != store.AccountHuman {
		writeErr(w, http.StatusForbidden, "当前账号不可用")
		return
	}
	bc, binding, err := s.store.ConsumeIMBindCode(r.Context(), secret.Hash(rawCode), u.ID)
	if notFound(err) {
		writeErr(w, http.StatusConflict, "绑定链接已使用或已过期，请回到 IM 给机器人发消息重新获取")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditIMBind+".confirm", fmt.Sprintf("im:%s:%s", bc.Platform, bc.ExternalUserID), map[string]any{
		"channel_id": bc.ChannelID, "user_id": u.ID, "username": u.Username,
	})
	// 异步给员工在 IM 里发一条绑定成功欢迎消息
	if s.imMgr != nil {
		if drv := s.imMgr.DriverFor(bc.ChannelID); drv != nil {
			target := bc.ExternalUserID
			if bc.Platform == store.IMPlatformWeCom && bc.ChatID != "" {
				target = bc.ChatID
			}
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				_, _ = drv.SendDirectText(ctx, target, fmt.Sprintf("✅ 已成功绑定到内功台账号 **%s（%s）**！现在可以直接提问，或发送 `/apps` 查看可用企业微应用。", u.DisplayName, u.Username))
			}()
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"binding": binding,
	})
}
