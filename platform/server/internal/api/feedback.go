package api

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 反馈与「答不上来的问题」（第一版 M8）。
// Agent 终端里每条回答旁的 👍👎 打到 POST /api/agent/feedback；app__ 工具报错、被点 👎
// 都会聚合成 unanswered，作者在自己的应用详情里看到合并后的待办（只有问题文本和次数）。

// handleAgentFeedback：员工对一次回答打分。app 是会话当前绑定的应用（接入应用填），可以空。
func (s *Server) handleAgentFeedback(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	var req struct {
		App     string `json:"app"`
		Session string `json:"session"`
		Message string `json:"message"`
		Vote    int    `json:"vote"`
		Note    string `json:"note"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Vote != 1 && req.Vote != -1 {
		writeErr(w, http.StatusBadRequest, "vote 只能是 1 或 -1")
		return
	}
	var assetID int64
	if slug := strings.TrimSpace(req.App); slug != "" {
		if a, err := s.store.GetAssetBySlug(r.Context(), slug); err == nil && a.Kind == store.KindApp {
			assetID = a.ID
		}
	}
	f := &store.Feedback{UserID: v.user.ID, AssetID: assetID, SessionRef: req.Session, MessageRef: req.Message, Vote: req.Vote}
	// 按字符截断：列是字符长度，按字节切会把中文截成半个字符。
	req.Note = truncate(req.Note, 500)
	f.Note = req.Note
	ctx := context.WithoutCancel(r.Context())
	if err := s.store.RecordFeedback(ctx, f); err != nil {
		s.internalErr(w, r, err)
		return
	}
	if req.Vote < 0 {
		q := req.Note
		if q == "" {
			q = "（未说明原因的差评）"
		}
		if err := s.store.RecordUnanswered(ctx, assetID, "thumbs_down", q); err != nil {
			s.log.Warn("记录答不上来的问题失败", "err", err)
		}
	}
	s.audit(r, "feedback.vote", req.App, map[string]any{"vote": req.Vote})
	s.recordTokenUse(r, p)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleAgentFeedbackNote：员工从 Agent 终端「用户 → 意见反馈」提交的自由文本。
// 不要求绑定某次回答；app 可选（反馈针对某个应用时带上 slug）。
func (s *Server) handleAgentFeedbackNote(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	var req struct {
		App  string `json:"app"`
		Note string `json:"note"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Note = strings.TrimSpace(req.Note)
	if req.Note == "" {
		writeErr(w, http.StatusBadRequest, "反馈内容不能为空")
		return
	}
	if utf8.RuneCountInString(req.Note) > 2000 {
		writeErr(w, http.StatusBadRequest, "反馈内容最多 2000 字")
		return
	}
	var assetID int64
	if slug := strings.TrimSpace(req.App); slug != "" {
		if a, err := s.store.GetAssetBySlug(r.Context(), slug); err == nil && a.Kind == store.KindApp {
			assetID = a.ID
		}
	}
	if err := s.store.RecordFeedbackNote(context.WithoutCancel(r.Context()), v.user.ID, assetID, req.Note); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, "feedback.note", req.App, nil)
	s.recordTokenUse(r, p)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleAdminFeedbackNotes：管理端查看员工自由文本反馈（内容不进模型上下文）。
func (s *Server) handleAdminFeedbackNotes(w http.ResponseWriter, r *http.Request) {
	notes, err := s.store.ListFeedbackNotes(r.Context(), 200)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"notes": notes})
}

// feedbackExtras 给能力详情补上反馈统计与待办问题（只有问题文本和次数，看不到是谁）。
func (s *Server) feedbackExtras(r *http.Request, resp map[string]any, a *store.Asset) {
	if a.Kind != store.KindApp {
		return
	}
	if st, err := s.store.FeedbackStats(r.Context(), a.ID); err == nil && (st.Up+st.Down) > 0 {
		resp["feedback"] = st
	}
	if qs, err := s.store.UnansweredFor(r.Context(), a.ID, 10); err == nil && len(qs) > 0 {
		resp["questions"] = qs
	}
}
