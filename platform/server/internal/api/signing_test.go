package api_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/pkgsign"
)

type signedDist struct {
	Integrity string `json:"integrity"`
	// 企业发布签名；没签的版本没有这个字段
	Signature *struct {
		KeyID string `json:"key_id"`
		Sig   string `json:"sig"`
	} `json:"dsh-ent-signature"`
}

type signingPackument struct {
	Versions map[string]struct {
		Dist signedDist `json:"dist"`
	} `json:"versions"`
}

type signingKeyView struct {
	KeyID     string `json:"key_id"`
	PublicKey string `json:"public_key"`
	State     string `json:"state"`
}

type signingView struct {
	Keys     []signingKeyView `json:"keys"`
	Unsigned int              `json:"unsigned"`
	Error    string           `json:"error"`
}

type catalogSigningView struct {
	Required    []struct{ Name, Version string } `json:"required_plugins"`
	SigningKeys []struct {
		KeyID     string `json:"key_id"`
		PublicKey string `json:"public_key"`
	} `json:"signing_keys"`
	PluginPolicy struct {
		AutoUpgrade   bool `json:"auto_upgrade"`
		RequireSigned bool `json:"require_signed"`
	} `json:"plugin_policy"`
	Revision string `json:"revision"`
}

// 发布签名：企业托管的版本上架那一刻签上企业的签名，packument 里带出来、能用目录下发的公钥验过；
// 换钥匙后旧签名照样能验；吊销后它签过的版本换成现在的钥匙重签；上游镜像的包不签；
// 密钥坏掉时不挡发布，版本以未签名上架，管理员看得到原因。
func TestPackageSigning(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	up := newFakeRegistry(t)
	up.add(t, map[string]any{"name": "left-pad", "version": "1.0.0"}, nil)
	ts := newRegistryServer(t, st, up)
	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, http.StatusOK, body)

	// 主作用域 @acme，白名单模式（发布后要审核），上游指向假 registry
	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "读设置", code, http.StatusOK, body)
	set := decodeAs[map[string]any](t, body)
	set["scope"], set["admissionMode"] = "@acme", "allowlist"
	set["upstream"].(map[string]any)["registry"] = "custom"
	set["upstream"].(map[string]any)["customRegistry"] = up.URL
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "保存设置", code, http.StatusOK, body)

	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "alice", "password": "alice-password-1"}, nil)
	expect(t, "建员工", code, http.StatusCreated, body)
	aliceID := decodeAs[struct {
		ID int64 `json:"id"`
	}](t, body).ID
	alice := newClient(t, ts.URL)
	code, body = alice.do("POST", "/api/auth/authorize-login", map[string]string{"username": "alice", "password": "alice-password-1"}, nil)
	expect(t, "员工登录", code, 200, body)
	pubTok := legacyNpmToken(t, st, aliceID, "publish")
	// 目录用 Agent 终端类型的令牌：和企业里的接入应用一样
	code, body = admin.do("POST", "/api/admin/tokens", map[string]any{"user_id": aliceID, "name": "agent", "scopes": []string{"hub", "agent"}, "client_kind": "dsh"}, nil)
	expect(t, "下发 Agent 令牌", code, http.StatusCreated, body)
	agentTok := decodeAs[map[string]any](t, body)["token"].(string)
	npm := map[string]string{"Authorization": "Bearer " + pubTok}
	anon := newClient(t, ts.URL)

	signing := func(what string) signingView {
		code, body := admin.do("GET", "/api/admin/signing", nil, nil)
		expect(t, what, code, http.StatusOK, body)
		return decodeAs[signingView](t, body)
	}
	catalog := func() catalogSigningView {
		code, body := anon.do("GET", "/api/agent/catalog", nil, bearer(agentTok))
		expect(t, "读目录", code, http.StatusOK, body)
		return decodeAs[catalogSigningView](t, body)
	}
	hello := func(version string) map[string]any {
		return map[string]any{"name": "@acme/hello", "version": version, "description": "企业插件"}
	}
	publish := func(version string) {
		code, body := anon.do("PUT", "/npm/@acme%2fhello", publishBody("@acme/hello", version, makeTgz(t, hello(version), bundleFile), hello(version), ""), npm)
		expect(t, "发布 "+version, code, http.StatusCreated, body)
	}
	approve := func(version string) {
		code, body := admin.do("POST", "/api/admin/review", map[string]string{"name": "@acme/hello", "version": version, "action": "approve"}, nil)
		expect(t, "审核通过 "+version, code, http.StatusOK, body)
	}
	packument := func() signingPackument {
		code, body := anon.do("GET", "/npm/@acme%2fhello", nil, npm)
		expect(t, "读 packument", code, http.StatusOK, body)
		return decodeAs[signingPackument](t, body)
	}
	keys := func(c catalogSigningView) map[string]string {
		out := map[string]string{}
		for _, k := range c.SigningKeys {
			out[k.KeyID] = k.PublicKey
		}
		return out
	}
	// 验签：签名必须能用目录下发的某一把公钥验过，并且验的正是 packument 里那个 integrity
	verifies := func(c catalogSigningView, version string) string {
		t.Helper()
		d := packument().Versions[version].Dist
		if d.Signature == nil {
			t.Fatalf("%s 没有签名", version)
		}
		pub, ok := keys(c)[d.Signature.KeyID]
		if !ok {
			t.Fatalf("%s 的签名是 %s 签的，目录里没有这把公钥", version, d.Signature.KeyID)
		}
		if err := pkgsign.Verify(pub, "@acme/hello", version, d.Integrity, d.Signature.Sig); err != nil {
			t.Fatalf("%s 的签名验不过：%v", version, err)
		}
		return d.Signature.KeyID
	}

	// ---- 第一把钥匙在第一次用到时生成 ----
	first := signing("读发布签名")
	if len(first.Keys) != 1 || first.Keys[0].State != "active" || first.Keys[0].KeyID == "" || first.Keys[0].PublicKey == "" || first.Error != "" {
		t.Fatalf("应有一把正在用的钥匙：%+v", first)
	}
	keyA := first.Keys[0].KeyID

	// ---- 审核通过才上架：上架之前不签，通过之后带着签名出现 ----
	publish("1.0.0")
	if v := signing("待审核时"); v.Unsigned != 0 {
		t.Fatalf("还没上架的版本不算未签名：%+v", v)
	}
	code, body = anon.do("GET", "/npm/@acme%2fhello", nil, npm)
	if code != http.StatusNotFound {
		t.Fatalf("待审核的版本不该对外可见：%d %s", code, body)
	}
	approve("1.0.0")
	if got := verifies(catalog(), "1.0.0"); got != keyA {
		t.Fatalf("1.0.0 应由第一把钥匙签，实际 %s", got)
	}
	if v := signing("上架之后"); v.Unsigned != 0 {
		t.Fatalf("刚上架的版本不该是未签名：%+v", v)
	}
	// 管理端的版本信息里看得到签没签
	code, body = admin.do("GET", "/api/admin/packages/@acme%2fhello", nil, nil)
	expect(t, "包详情", code, http.StatusOK, body)
	if want := `"sign_key_id":"` + keyA + `"`; !strings.Contains(string(body), want) {
		t.Fatalf("包详情里应写明签名用的钥匙 %s：%s", keyA, body)
	}

	// ---- 目录：公钥与安装策略，两样都进修订号 ----
	before := catalog()
	if len(before.SigningKeys) != 1 || before.SigningKeys[0].KeyID != keyA {
		t.Fatalf("目录应下发第一把公钥：%+v", before.SigningKeys)
	}
	if !before.PluginPolicy.AutoUpgrade || before.PluginPolicy.RequireSigned {
		t.Fatalf("默认策略：自动升级开、只装已签名关，实际 %+v", before.PluginPolicy)
	}
	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "读设置", code, http.StatusOK, body)
	set = decodeAs[map[string]any](t, body)
	connect := set["connect"].(map[string]any)
	connect["requireSigned"] = true
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "打开只装已签名", code, http.StatusOK, body)
	after := catalog()
	if !after.PluginPolicy.RequireSigned || after.Revision == before.Revision {
		t.Fatalf("改了安装策略，目录修订号应该变：%s → %s，策略 %+v", before.Revision, after.Revision, after.PluginPolicy)
	}
	connect["requireSigned"] = false
	connect["upgradeRequired"] = false
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "关掉自动升级", code, http.StatusOK, body)
	if c := catalog(); c.PluginPolicy.AutoUpgrade || c.PluginPolicy.RequireSigned || c.Revision == after.Revision {
		t.Fatalf("关掉自动升级后策略与修订号应跟着变：%+v %s", c.PluginPolicy, c.Revision)
	}
	connect["upgradeRequired"] = true
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "恢复自动升级", code, http.StatusOK, body)

	// ---- 换钥匙：新钥匙马上用来签，旧钥匙的公钥继续公开，旧签名不动 ----
	revision := catalog().Revision
	code, body = admin.do("POST", "/api/admin/signing/rotate", nil, nil)
	expect(t, "换钥匙", code, http.StatusOK, body)
	rotated := decodeAs[signingView](t, body)
	if len(rotated.Keys) != 2 || rotated.Keys[1].State != "active" || rotated.Keys[0].State != "retired" || rotated.Keys[0].KeyID != keyA {
		t.Fatalf("换完应是：旧的已退役、新的在用：%+v", rotated.Keys)
	}
	keyB := rotated.Keys[1].KeyID
	c := catalog()
	if _, ok := keys(c)[keyA]; !ok {
		t.Fatal("换下来的公钥要继续下发，否则旧签名验不了")
	}
	if _, ok := keys(c)[keyB]; !ok || c.Revision == revision {
		t.Fatal("目录应带上新公钥，修订号跟着变")
	}
	if got := verifies(c, "1.0.0"); got != keyA {
		t.Fatalf("换钥匙不该重签已经签好的版本，实际由 %s 签", got)
	}
	publish("1.1.0")
	approve("1.1.0")
	if got := verifies(catalog(), "1.1.0"); got != keyB {
		t.Fatalf("新上架的版本应由新钥匙签，实际 %s", got)
	}

	// ---- 吊销：公钥不再下发，它签过的版本换成现在的钥匙重签 ----
	code, body = admin.do("DELETE", "/api/admin/signing/keys/"+keyA, nil, nil)
	expect(t, "吊销旧钥匙", code, http.StatusOK, body)
	revoked := decodeAs[signingView](t, body)
	if len(revoked.Keys) != 1 || revoked.Keys[0].KeyID != keyB || revoked.Keys[0].State != "active" {
		t.Fatalf("吊销后只剩新钥匙：%+v", revoked.Keys)
	}
	c = catalog()
	if _, ok := keys(c)[keyA]; ok {
		t.Fatal("吊销的公钥不该再下发")
	}
	if got := verifies(c, "1.0.0"); got != keyB {
		t.Fatalf("吊销后 1.0.0 应换成现在的钥匙重签，实际 %s", got)
	}
	if got := verifies(c, "1.1.0"); got != keyB {
		t.Fatalf("1.1.0 本来就是 %s 签的，不该变，实际 %s", keyB, got)
	}
	// 吊销正在用的那把：一把都不剩就新生成一把，已上架的全部重签
	code, body = admin.do("DELETE", "/api/admin/signing/keys/"+keyB, nil, nil)
	expect(t, "吊销在用的钥匙", code, http.StatusOK, body)
	last := decodeAs[signingView](t, body)
	if len(last.Keys) != 1 || last.Keys[0].KeyID == keyB || last.Keys[0].State != "active" || last.Unsigned != 0 {
		t.Fatalf("吊销在用的钥匙后应新生成一把并重签：%+v", last)
	}
	keyC := last.Keys[0].KeyID
	c = catalog()
	for _, v := range []string{"1.0.0", "1.1.0"} {
		if got := verifies(c, v); got != keyC {
			t.Fatalf("%s 应由新钥匙 %s 重签，实际 %s", v, keyC, got)
		}
	}
	code, body = admin.do("DELETE", "/api/admin/signing/keys/no-such-key", nil, nil)
	expect(t, "吊销不存在的钥匙", code, http.StatusNotFound, body)

	// ---- 开放模式：发布即上架，签名在同一步 ----
	code, body = admin.do("GET", "/api/settings", nil, nil)
	expect(t, "读设置", code, http.StatusOK, body)
	set = decodeAs[map[string]any](t, body)
	set["admissionMode"] = "open"
	code, body = admin.do("PUT", "/api/admin/settings", set, nil)
	expect(t, "切到开放模式", code, http.StatusOK, body)
	publish("1.2.0")
	if got := verifies(catalog(), "1.2.0"); got != keyC {
		t.Fatalf("直接上架的版本应带上签名，实际 %s", got)
	}

	// ---- 上游镜像的公共包不签 ----
	code, body = anon.do("GET", "/npm/left-pad", nil, npm)
	expect(t, "读上游包", code, http.StatusOK, body)
	if p := decodeAs[signingPackument](t, body); p.Versions["1.0.0"].Dist.Signature != nil {
		t.Fatal("上游镜像的版本不该带企业签名")
	}

	// ---- 补签：存量没签的已上架版本一次补齐，重复调用不再改 ----
	if _, err := st.DB().ExecContext(ctx, `UPDATE npm_versions SET signature = '', sign_key_id = '', signed_at = NULL WHERE name = '@acme/hello'`); err != nil {
		t.Fatal(err)
	}
	if v := signing("清掉签名后"); v.Unsigned != 3 {
		t.Fatalf("三个已上架版本都该算未签名，实际 %+v", v)
	}
	code, body = admin.do("POST", "/api/admin/signing/resign", nil, nil)
	expect(t, "补签", code, http.StatusOK, body)
	if v := decodeAs[signingView](t, body); v.Unsigned != 0 {
		t.Fatalf("补签后不该还有未签名的：%+v", v)
	}
	c = catalog()
	for _, v := range []string{"1.0.0", "1.1.0", "1.2.0"} {
		if got := verifies(c, v); got != keyC {
			t.Fatalf("补签的 %s 应由 %s 签，实际 %s", v, keyC, got)
		}
	}

	// ---- 权限：没有 npm 源管理权限的人不能换钥匙 ----
	code, body = alice.do("POST", "/api/admin/signing/rotate", nil, nil)
	expect(t, "员工换钥匙", code, http.StatusForbidden, body)
	code, body = alice.do("GET", "/api/admin/signing", nil, nil)
	expect(t, "员工读发布签名", code, http.StatusForbidden, body)

	// ---- 密钥坏掉：不挡发布，版本以未签名上架，原因给管理员看 ----
	corrupt := []byte(`{"keys":[{"kid":"broken","private":"not-base64!!","public":"AAAA","created_at":"2026-11-24T00:00:00Z"}]}`)
	if err := st.UpdateSettingJSON(ctx, "package_signing_keys", 0, func([]byte) ([]byte, error) { return corrupt, nil }); err != nil {
		t.Fatal(err)
	}
	// 换钥匙会清掉内存里的密钥环，下一次读才看得到库里的坏钥匙
	code, body = admin.do("POST", "/api/admin/signing/rotate", nil, nil)
	expect(t, "密钥坏掉时仍能换钥匙", code, http.StatusOK, body)
	broken := decodeAs[signingView](t, body)
	if broken.Error == "" || len(broken.Keys) != 0 {
		t.Fatalf("应报出密钥损坏、且列不出钥匙：%+v", broken)
	}
	publish("1.3.0")
	if p := packument(); p.Versions["1.3.0"].Dist.Signature != nil {
		t.Fatal("签不出来时版本照常上架，但不该带着假签名")
	}
	if v := signing("签不出来之后"); v.Error == "" {
		t.Fatal("签不出来的原因要给管理员看")
	}
}
