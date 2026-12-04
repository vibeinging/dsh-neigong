package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/ldapauth"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
	"github.com/go-ldap/ldap/v3"
)

func (s *Server) seedDirectoryRoles(ctx context.Context, userID int64, source string, managed, mapped []int64) error {
	member, err := s.store.GetRoleByCode(ctx, rbac.RoleMember)
	if err != nil && !notFound(err) {
		return err
	}
	if member != nil && !slices.Contains(managed, member.ID) {
		if err := s.store.SetUserRoles(ctx, userID, []int64{member.ID}); err != nil {
			return err
		}
	}
	return s.store.SetDirectoryRoles(ctx, userID, source, mapped)
}

func ldapOrgSource(c *ldapauth.Config) string {
	return "ldap:" + strings.ToLower(strings.TrimSpace(c.URL)) + " / " + strings.ToLower(strings.TrimSpace(c.BaseDN))
}

func (s *Server) structuredLDAPUser(ctx context.Context, cfg *ldapauth.Config, e *ldapauth.Entry) (*store.User, error) {
	if e.ExternalID == "" || e.Disabled {
		return nil, errBadCredentials
	}
	name := strings.ToLower(strings.TrimSpace(e.Username))
	if !usernameRe.MatchString(name) {
		return nil, errNotProvisioned
	}
	source := ldapOrgSource(cfg)
	u, err := s.store.GetUserByUsername(ctx, name)
	if err != nil && !notFound(err) {
		return nil, err
	}
	var id int64
	if u != nil {
		id = u.ID
	}
	bound, err := s.store.DirectoryIdentity(ctx, source, e.ExternalID, id)
	if err != nil {
		return nil, err
	}
	if bound != 0 && u == nil {
		u, err = s.store.GetUser(ctx, bound)
		if err != nil {
			return nil, err
		}
	}
	copyEntry := *e
	copyEntry.Department = ""
	if u == nil {
		if !cfg.AutoCreate {
			return nil, errNotProvisioned
		}
		u, err = s.createLDAPUser(ctx, cfg, name, &copyEntry)
		if err != nil {
			return nil, err
		}
	}
	if u.Disabled || u.AccountType != store.AccountHuman || u.AuthSource != store.AuthLDAP {
		return nil, errBadCredentials
	}
	if bound == 0 && u.ExternalDN != "" {
		remote, err1 := ldap.ParseDN(e.DN)
		local, err2 := ldap.ParseDN(u.ExternalDN)
		if err1 != nil || err2 != nil || !remote.EqualFold(local) {
			return nil, fmt.Errorf("%w：同名员工的目录身份无法确认", store.ErrOrganization)
		}
	}
	if err := s.store.BindDirectoryIdentity(ctx, source, e.ExternalID, u.ID); err != nil {
		return nil, err
	}
	if err := s.applyLDAPEntry(ctx, cfg, u, &copyEntry); err != nil {
		return nil, err
	}
	return s.store.GetUser(ctx, u.ID)
}

func (s *Server) syncLDAPOrganization(ctx context.Context, cfg *ldapauth.Config, cn *ldapauth.Conn, res *ldapSyncResult, local []*store.User) error {
	dir, err := cn.Organization()
	if err != nil {
		return err
	}
	snapshot := store.DirectorySnapshot{Source: ldapOrgSource(cfg), Started: res.At}
	for _, d := range dir.Units {
		snapshot.Units = append(snapshot.Units, store.DirectoryUnit{ExternalID: d.ID, ParentID: d.ParentID, Name: d.Name})
	}
	known, err := s.store.BoundDirectoryUsers(ctx, snapshot.Source)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, p := range dir.People {
		seen[p.Entry.ExternalID] = !p.Entry.Disabled
	}
	var gone []*store.User
	for _, u := range local {
		if external := known[u.ID]; external != "" && !seen[external] {
			gone = append(gone, u)
		}
	}
	if len(gone) > 3 && len(gone)*2 > len(known) {
		return errors.New("目录中超过一半的已有账号缺失，请核对搜索范围")
	}
	for _, u := range gone {
		snapshot.People = append(snapshot.People, store.DirectoryPerson{ExternalID: known[u.ID], UserID: u.ID})
		if err := s.store.SetDirectoryRoles(ctx, u.ID, snapshot.Source, nil); err != nil {
			return err
		}
	}
	res.Checked = len(dir.People)
	for _, p := range dir.People {
		e := p.Entry
		if e.Disabled {
			continue
		}
		u, err := s.structuredLDAPUser(ctx, cfg, e)
		if errors.Is(err, errBadCredentials) || errors.Is(err, errNotProvisioned) || errors.Is(err, store.ErrOrganization) {
			res.Missing = append(res.Missing, e.Username+"（未开通或身份冲突）")
			continue
		}
		if err != nil {
			return err
		}
		snapshot.People = append(snapshot.People, store.DirectoryPerson{ExternalID: e.ExternalID, UserID: u.ID, Departments: p.Positions})
		res.Updated++
	}
	if err := s.store.ApplyDirectorySnapshot(ctx, snapshot); err != nil {
		return err
	}
	s.hub.notify()
	for _, u := range gone {
		if !cfg.SyncDisable {
			res.Missing = append(res.Missing, u.Username)
			continue
		}
		yes := true
		if err := s.store.UpdateUser(ctx, u.ID, store.UserPatch{Disabled: &yes}); err != nil {
			return err
		}
		s.purgeUserCredentials(ctx, u.ID)
		res.Disabled = append(res.Disabled, u.Username)
	}
	return nil
}

func (s *Server) enabledDirectorySources(ctx context.Context) (map[string]bool, error) {
	ldapConfig, err := s.loadLDAP(ctx)
	if err != nil {
		return nil, err
	}
	oidcConfig, err := s.loadOIDC(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]bool{
		ldapOrgSource(ldapConfig):       ldapConfig.Enabled && ldapConfig.OrgSync,
		"feishu:" + oidcConfig.ClientID: oidcConfig.Enabled && oidcConfig.Preset == "feishu",
	}, nil
}

func (s *Server) handleDirectoryMatches(w http.ResponseWriter, r *http.Request) {
	sources, err := s.enabledDirectorySources(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items, err := s.store.DirectoryMatches(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	depts, err := s.store.OrganizationDepartments(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	items = slices.DeleteFunc(items, func(item store.DirectoryMatch) bool { return !sources[item.Source] })
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "departments": depts})
}

func (s *Server) handleDirectoryMatch(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source       string `json:"source"`
		ExternalID   string `json:"external_id"`
		DepartmentID int64  `json:"department_id"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	sources, err := s.enabledDirectorySources(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !sources[req.Source] {
		writeErr(w, http.StatusConflict, "此目录来源当前未启用，请刷新列表")
		return
	}
	if err := s.store.MatchDirectoryUnit(r.Context(), req.Source, req.ExternalID, req.DepartmentID); err != nil {
		s.organizationError(w, r, err)
		return
	}
	s.audit(r, "directory.match", req.ExternalID, map[string]any{"source": req.Source, "department_id": req.DepartmentID})
	s.hub.notify()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
