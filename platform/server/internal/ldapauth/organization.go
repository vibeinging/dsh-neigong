package ldapauth

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

type OrgUnit struct{ ID, ParentID, Name string }
type OrgMember struct {
	Entry     *Entry
	Positions []string
}
type Organization struct {
	Units  []OrgUnit
	People []OrgMember
}

func stableID(e *ldap.Entry) string {
	if id := strings.TrimSpace(e.GetEqualFoldAttributeValue("entryUUID")); id != "" {
		return strings.ToLower(id)
	}
	for _, a := range e.Attributes {
		if strings.EqualFold(a.Name, "objectGUID") && len(a.ByteValues) > 0 && len(a.ByteValues[0]) == 16 {
			return hex.EncodeToString(a.ByteValues[0])
		}
	}
	return ""
}

func nearestUnit(dn *ldap.DN, units map[string]string) string {
	for i := 1; i < len(dn.RDNs); i++ {
		parent := &ldap.DN{RDNs: dn.RDNs[i:]}
		if id := units[strings.ToLower(parent.String())]; id != "" {
			return id
		}
	}
	return ""
}

func (cn *Conn) Organization() (*Organization, error) {
	cfg := cn.cfg
	search := func(filter string, attrs []string) ([]*ldap.Entry, error) {
		request := ldap.NewSearchRequest(cfg.BaseDN, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, cfg.TimeoutSeconds, false, filter, attrs, nil)
		result, err := cn.l.SearchWithPaging(request, 500)
		if err != nil {
			return nil, err
		}
		return result.Entries, nil
	}
	entries, err := search("(objectClass=organizationalUnit)", []string{"ou", "entryUUID", "objectGUID"})
	if err != nil {
		return nil, err
	}
	out := &Organization{}
	byDN := map[string]string{}
	byID := map[string]bool{}
	parsed := make([]*ldap.DN, 0, len(entries))
	for _, e := range entries {
		id := stableID(e)
		name := e.GetEqualFoldAttributeValue("ou")
		if id == "" || name == "" || byID[id] {
			return nil, fmt.Errorf("部门 %s 缺少可区分的 entryUUID / objectGUID 或名称", e.DN)
		}
		byID[id] = true
		dn, err := ldap.ParseDN(e.DN)
		if err != nil {
			return nil, err
		}
		byDN[strings.ToLower(dn.String())] = id
		parsed = append(parsed, dn)
		out.Units = append(out.Units, OrgUnit{ID: id, Name: name})
	}
	for i, dn := range parsed {
		out.Units[i].ParentID = nearestUnit(dn, byDN)
	}
	entries, err = search(strings.ReplaceAll(cfg.UserFilter, "{username}", "*"), cfg.attrs())
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	unresolved := map[string]bool{}
	for _, e := range entries {
		entry, err := cn.parseEntry(e)
		if err != nil {
			return nil, err
		}
		if entry.ExternalID == "" || seen[entry.ExternalID] {
			return nil, fmt.Errorf("员工 %s 缺少唯一的 entryUUID / objectGUID", e.DN)
		}
		seen[entry.ExternalID] = true
		dn, err := ldap.ParseDN(e.DN)
		if err != nil {
			return nil, err
		}
		primary := nearestUnit(dn, byDN)
		var positions []string
		// Text labels are not department identities. Keep each employee's
		// unresolved claim separate until an administrator matches it.
		pending := func(label string) string {
			sum := sha256.Sum256([]byte(entry.ExternalID + "\x00" + label))
			id := fmt.Sprintf("unresolved-ldap:%x", sum)
			if !unresolved[id] {
				out.Units = append(out.Units, OrgUnit{ID: id, Name: label + " · " + entry.Username})
				unresolved[id] = true
			}
			return id
		}
		if cfg.OrgMembershipAttr != "" {
			for _, ref := range e.GetEqualFoldAttributeValues(cfg.OrgMembershipAttr) {
				if strings.TrimSpace(ref) == "" {
					continue
				}
				id := strings.ToLower(strings.TrimSpace(ref))
				if !byID[id] {
					if d, err := ldap.ParseDN(ref); err == nil {
						id = byDN[strings.ToLower(d.String())]
					}
				}
				if !byID[id] {
					id = pending(strings.TrimSpace(ref))
				}
				positions = append(positions, id)
			}
		}
		slices.Sort(positions)
		positions = slices.Compact(positions)
		if primary != "" {
			positions = append([]string{primary}, positions...)
		} else if len(positions) == 0 && strings.TrimSpace(entry.Department) != "" {
			positions = append(positions, pending(strings.TrimSpace(entry.Department)))
		}
		out.People = append(out.People, OrgMember{Entry: entry, Positions: positions})
	}
	return out, nil
}
