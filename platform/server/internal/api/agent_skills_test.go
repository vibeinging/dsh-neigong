package api

import "testing"

func TestReservedSystemSkillPrefix(t *testing.T) {
	cases := []struct {
		slug string
		want string
	}{
		{"ent-legacy-probe", "ent-"},
		{"dsh-neigong-custom", "dsh-neigong-"},
		{"ent-guide", "ent-"},
		{"expense-policy", ""},
		{"neigong-helper", ""},
	}
	for _, tc := range cases {
		if got := reservedSystemSkillPrefix(tc.slug); got != tc.want {
			t.Errorf("reservedSystemSkillPrefix(%q) = %q, want %q", tc.slug, got, tc.want)
		}
	}
	if got := desiredImportSlug("dsh-neigong-hijack", ""); got != "imported-app" {
		t.Errorf("desiredImportSlug 应拦截 dsh-neigong- 保留前缀，实际返回 %q", got)
	}
	if got := connSlugProblem("dsh-neigong-erp"); got == "" {
		t.Errorf("connSlugProblem 应拒绝以 dsh-neigong- 开头的连接标识")
	}
}
