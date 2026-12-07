package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	maxPersonalMemoriesPerUser = 100
	maxMemoryTitleRunes        = 120
	maxMemoryContentRunes      = 2000
	auditPersonalMemoryChange  = "personal_memory.change"
)

func formatPersonalMemoriesPrompt(memories []*store.PersonalMemory, header string) string {
	if len(memories) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n" + header + "\n")
	for _, m := range memories {
		pin := ""
		if m.Pinned {
			pin = "[置顶] "
		}
		fmt.Fprintf(&b, "- (%s) %s%s：%s\n", m.Kind, pin, m.Title, clipRunes(m.Content, 300))
	}
	return b.String()
}

func sanitizeMemoryText(raw string, limit int) string {
	cleaned := redactAssistantSecrets(strings.TrimSpace(raw))
	if limit > 0 {
		r := []rune(cleaned)
		if len(r) > limit {
			cleaned = string(r[:limit])
		}
	}
	return strings.TrimSpace(cleaned)
}

func (s *Server) savePersonalMemoryForUser(ctx context.Context, user *store.User, kind, title, content, source string, pinned bool) (*store.PersonalMemory, int, string) {
	if user == nil {
		return nil, http.StatusUnauthorized, "请先登录"
	}
	cnt, err := s.store.CountPersonalMemories(ctx, user.ID)
	if err != nil {
		return nil, http.StatusInternalServerError, "查询个人记忆失败"
	}
	if cnt >= maxPersonalMemoriesPerUser {
		return nil, http.StatusBadRequest, fmt.Sprintf("个人记忆最多保留 %d 条，请先清理旧记忆", maxPersonalMemoriesPerUser)
	}
	cleanContent := sanitizeMemoryText(content, maxMemoryContentRunes)
	if cleanContent == "" {
		return nil, http.StatusBadRequest, "记忆内容不能为空"
	}
	cleanTitle := sanitizeMemoryText(title, maxMemoryTitleRunes)
	if cleanTitle == "" {
		cleanTitle = clipRunes(cleanContent, 24)
	}
	if !store.ValidMemoryKind(kind) {
		kind = store.MemoryKindFact
	}
	m := &store.PersonalMemory{
		UserID:  user.ID,
		Kind:    kind,
		Title:   cleanTitle,
		Content: cleanContent,
		Source:  source,
		Pinned:  pinned,
	}
	if err := s.store.CreatePersonalMemory(ctx, m); err != nil {
		return nil, http.StatusInternalServerError, "保存个人记忆失败"
	}
	return m, http.StatusCreated, ""
}

// GET /api/me/memories
func (s *Server) handleListMyMemories(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	items, err := s.store.ListPersonalMemories(r.Context(), u.ID, maxPersonalMemoriesPerUser)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"limit": maxPersonalMemoriesPerUser,
	})
}

// POST /api/me/memories
func (s *Server) handleCreateMyMemory(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	var req struct {
		Kind    string `json:"kind"`
		Title   string `json:"title"`
		Content string `json:"content"`
		Pinned  bool   `json:"pinned"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	m, status, errMsg := s.savePersonalMemoryForUser(r.Context(), u, req.Kind, req.Title, req.Content, "manual", req.Pinned)
	if errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	s.auditProactive(r.Context(), u, auditPersonalMemoryChange, "memory:"+strconv.FormatInt(m.ID, 10), map[string]any{
		"action": "create", "kind": m.Kind, "pinned": m.Pinned,
	})
	writeJSON(w, http.StatusCreated, map[string]any{"memory": m})
}

// PATCH /api/me/memories/{id}
func (s *Server) handlePatchMyMemory(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的记忆 ID")
		return
	}
	var req struct {
		Kind    *string `json:"kind"`
		Title   *string `json:"title"`
		Content *string `json:"content"`
		Pinned  *bool   `json:"pinned"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	patch := store.PersonalMemoryPatch{
		Kind:   req.Kind,
		Pinned: req.Pinned,
	}
	if req.Title != nil {
		t := sanitizeMemoryText(*req.Title, maxMemoryTitleRunes)
		if t == "" {
			writeErr(w, http.StatusBadRequest, "标题不能为空")
			return
		}
		patch.Title = &t
	}
	if req.Content != nil {
		c := sanitizeMemoryText(*req.Content, maxMemoryContentRunes)
		if c == "" {
			writeErr(w, http.StatusBadRequest, "记忆内容不能为空")
			return
		}
		patch.Content = &c
	}
	updated, err := s.store.UpdatePersonalMemory(r.Context(), u.ID, id, patch)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "个人记忆不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), u, auditPersonalMemoryChange, "memory:"+strconv.FormatInt(id, 10), map[string]any{
		"action": "update", "kind": updated.Kind, "pinned": updated.Pinned,
	})
	writeJSON(w, http.StatusOK, map[string]any{"memory": updated})
}

// DELETE /api/me/memories/{id}
func (s *Server) handleDeleteMyMemory(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, "请先登录")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "无效的记忆 ID")
		return
	}
	if err := s.store.DeletePersonalMemory(r.Context(), u.ID, id); errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "个人记忆不存在")
		return
	} else if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.auditProactive(r.Context(), u, auditPersonalMemoryChange, "memory:"+strconv.FormatInt(id, 10), map[string]any{
		"action": "delete",
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
