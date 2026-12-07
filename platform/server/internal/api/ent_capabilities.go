package api

import (
	"context"
	"net/http"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type entExpertCard struct {
	entApp
	Enabled         bool               `json:"enabled"`
	Dependencies    []expertDependency `json:"dependencies"`
	MeetingSources  []string           `json:"meeting_sources,omitempty"`
	DocumentSources []string           `json:"document_sources,omitempty"`
}

type expertDependency struct {
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Title   string `json:"title"`
	State   string `json:"state"`
	AssetID int64  `json:"asset_id,omitempty"`
}

// Document sources are optional references to connectors enabled for this employee.
func publishedDocumentSources(sp *assetSpec, c *entCatalog) []string {
	var sources []string
	for _, slug := range sp.DocumentSources {
		if a := c.assets[slug]; a != nil && a.Kind == store.KindConnection && c.specs[slug].Type == "desktop" && documentConnector(slug) {
			sources = append(sources, slug)
		}
	}
	return sources
}

// Resolve the skills and connections referenced by visible experts for this employee.
func (s *Server) expertDependencies(ctx context.Context, v viewer, c *entCatalog, specs map[string]*assetSpec, assets []*store.Asset, subs map[int64]bool) error {
	needed := map[string]bool{}
	neededSkills := map[string]bool{}
	for _, sp := range specs {
		for _, name := range sp.Skills {
			neededSkills[name] = true
		}
		for _, name := range sp.Connections {
			needed[name] = true
		}
	}
	skills := map[string]expertDependency{}
	for _, sk := range c.SkillLibrary {
		state := "enable"
		if sk.Enabled {
			state = "ready"
		}
		skills[sk.Name] = expertDependency{"skill", sk.Name, sk.Title, state, sk.AssetID}
	}
	conns := map[string]expertDependency{}
	var targets, restrictedSkills []*store.Asset
	for _, a := range assets {
		if a.Kind == store.KindConnection && needed[a.Slug] {
			targets = append(targets, a)
		}
		if a.Kind == store.KindSkill && neededSkills[a.Slug] && a.Status == store.AssetActive && a.LiveVersion > 0 && !available(v, a) {
			restrictedSkills = append(restrictedSkills, a)
		}
	}
	if len(restrictedSkills) > 0 {
		pending, err := s.store.PendingAccessTargets(ctx, v.user.ID, store.RequestSkill)
		if err != nil {
			return err
		}
		for _, a := range restrictedSkills {
			state := "request"
			if pending[a.ID] {
				state = "pending"
			}
			skills[a.Slug] = expertDependency{Kind: "skill", Name: a.Slug, Title: a.Title, State: state}
		}
	}
	if len(targets) > 0 {
		mine, requestable, err := s.connectionDirectory(ctx, v, targets, subs, true)
		if err != nil {
			return err
		}
		for _, row := range mine {
			conns[row.Slug] = expertDependency{"connection", row.Slug, row.Title, row.State, row.ID}
		}
		for _, row := range requestable {
			conns[row["slug"]] = expertDependency{"connection", row["slug"], row["title"], row["state"], 0}
		}
	}
	for i := range c.Experts {
		expert := &c.Experts[i]
		expert.Missing = nil
		expert.Dependencies = []expertDependency{}
		add := func(kind, name string, source map[string]expertDependency) {
			dep, ok := source[name]
			if !ok {
				dep = expertDependency{Kind: kind, Name: name, Title: name, State: "unavailable"}
			}
			expert.Dependencies = append(expert.Dependencies, dep)
			if dep.State != "ready" && dep.State != "authorized" {
				expert.Missing = append(expert.Missing, name)
			}
		}
		sp := specs[expert.Name]
		expert.MeetingSources = sp.MeetingSources
		expert.DocumentSources = publishedDocumentSources(sp, c)
		for _, name := range sp.Skills {
			add("skill", name, skills)
		}
		for _, name := range sp.Connections {
			add("connection", name, conns)
		}
	}
	return nil
}

type entLibrarySkill struct {
	Name        string `json:"name"`
	Title       string `json:"title"`
	Description string `json:"description"`
	WhenToUse   string `json:"when_to_use,omitempty"`
	Delivery    string `json:"delivery"`
	Enabled     bool   `json:"enabled"`
	AssetID     int64  `json:"asset_id"`
	Version     int    `json:"version"`
}

func librarySkill(a *store.Asset, sp *assetSpec, version int, enabled bool) entLibrarySkill {
	return entLibrarySkill{a.Slug, sp.Title, sp.Description, sp.WhenToUse, a.Delivery, enabled, a.ID, version}
}

func (s *Server) handleAppSession(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	catalog, err := s.userCatalog(r.Context(), v)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	name := r.PathValue("name")
	for _, expert := range catalog.Experts {
		if expert.Name != name || !expert.Enabled {
			continue
		}
		w.Header().Set("Cache-Control", "no-store")
		if len(expert.Missing) > 0 {
			writeErr(w, http.StatusConflict, "请先在应用详情办理所需能力："+strings.Join(expert.Missing, "、"))
			return
		}
		if r.URL.Query().Get("check") == "1" {
			writeJSON(w, http.StatusOK, map[string]int64{"asset_id": expert.AssetID, "user_id": v.user.ID})
			return
		}
		if r.URL.Query().Get("check") == "document" {
			writeJSON(w, http.StatusOK, map[string]any{"asset_id": expert.AssetID, "user_id": v.user.ID, "document_sources": expert.DocumentSources})
			return
		}
		if r.URL.Query().Get("check") == "meeting" {
			writeJSON(w, http.StatusOK, map[string]any{"asset_id": expert.AssetID, "user_id": v.user.ID, "meeting_sources": expert.MeetingSources})
			return
		}
		s.recordTokenUse(r, p)
		writeJSON(w, http.StatusOK, struct {
			entExpertCard
			UserID     int64  `json:"user_id"`
			Content    string `json:"content"`
			ServerName string `json:"server_name"`
		}{expert, v.user.ID, appContent(catalog.specs[name], catalog), catalog.ServerName})
		return
	}
	// A session retains its original role if a later version changes the launch mode.
	// Only confirm ownership here. Personal-source checks still require a current grant.
	checkParam := r.URL.Query().Get("check")
	if checkParam == "1" || checkParam == "document" {
		for _, app := range catalog.Apps {
			if app.Name == name && app.AssetID > 0 && app.Launch != dedicatedLaunch {
				if len(app.Missing) > 0 {
					writeErr(w, http.StatusConflict, "请先办理应用所需权限")
					return
				}
				w.Header().Set("Cache-Control", "no-store")
				if checkParam == "document" {
					sp := catalog.specs[name]
					restricted := sp != nil && len(sp.DocumentSources) > 0
					sources := []string{}
					if sp != nil {
						if published := publishedDocumentSources(sp, catalog); len(published) > 0 {
							sources = published
						}
					}
					resp := map[string]any{
						"asset_id":   app.AssetID,
						"user_id":    v.user.ID,
						"restricted": restricted,
					}
					if restricted {
						resp["document_sources"] = sources
					}
					writeJSON(w, http.StatusOK, resp)
					return
				}
				writeJSON(w, http.StatusOK, map[string]int64{"asset_id": app.AssetID, "user_id": v.user.ID})
				return
			}
		}
	}
	writeErr(w, http.StatusNotFound, "此应用未启用或已不在你的可用范围内")
}

func (s *Server) handleAgentConnections(w http.ResponseWriter, r *http.Request) {
	v, ok := s.entAuth(w, r)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	s.writeMyConnections(w, r, v, true)
}

func (s *Server) handleAgentConnectionRequest(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	s.recordTokenUse(r, p)
	s.createConnectionRequest(w, r, v)
}

func (s *Server) handleAgentAccessRequest(w http.ResponseWriter, r *http.Request) {
	v, p, ok := s.entViewer(w, r)
	if !ok {
		return
	}
	s.recordTokenUse(r, p)
	s.createAccessRequest(w, r, v)
}
