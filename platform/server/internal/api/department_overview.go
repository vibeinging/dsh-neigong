package api

import (
	"net/http"
	"strconv"
)

func (s *Server) handleDepartmentOverview(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	include := false
	if value := r.URL.Query().Get("include_descendants"); value != "" {
		var err error
		include, err = strconv.ParseBool(value)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "含下级参数无效")
			return
		}
	}
	includeInactive := false
	if value := r.URL.Query().Get("include_inactive"); value != "" {
		var err error
		includeInactive, err = strconv.ParseBool(value)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "含未生效成员参数无效")
			return
		}
	}
	result, err := s.store.DepartmentOverviewOptions(r.Context(), id, include, includeInactive)
	if err != nil {
		s.organizationError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleQuotaModelNames(w http.ResponseWriter, r *http.Request) {
	models, err := s.store.PublicModels(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	names := make([]string, 0, len(models))
	for _, m := range models {
		names = append(names, m.Name)
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": names})
}
