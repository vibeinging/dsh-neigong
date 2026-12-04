package api

import (
	"context"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestConnectBrandBundle(t *testing.T) {
	f := newReleaseFixture(t, "notify")
	ctx := context.Background()
	provider := &store.Provider{Name: "test", BaseURL: "http://127.0.0.1:8093", APIKeyEnc: []byte{1}, APIKeyHint: "…1", Enabled: true}
	if err := f.st.CreateProvider(ctx, provider); err != nil {
		t.Fatal(err)
	}
	if err := f.st.CreateModel(ctx, &store.Model{ProviderID: provider.ID, Name: "dist-chat", UpstreamModel: "dist-chat", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	_, files, disabledHash, err := f.s.buildConnect(ctx, "http://127.0.0.1:8092", "1.0.1")
	if err != nil {
		t.Fatal(err)
	}
	patch := string(files["cordis.patch.yml"])
	if !strings.Contains(patch, "X-Ent-Host: !!js") {
		t.Fatalf("模型网关也应上报 Desktop 宿主：%s", patch)
	}
	if strings.Contains(patch, "ui-brand-official") {
		t.Fatalf("品牌关闭时不应禁用官方品牌：%s", patch)
	}
	if !strings.Contains(string(files["client.js"]), "@company/dsh-enterprise-connect") || strings.Contains(string(files["client.js"]), "__ENT_CONNECT_PACKAGE__") {
		t.Fatalf("浏览器产物应替换真实包名：%s", files["client.js"][:200])
	}
	// 客户端已全面采用纯矢量 SVG 与独立亮暗主题样式，任何残余资产（如有）必须与 client.js 引用一致。
	for name, data := range files {
		if strings.HasPrefix(name, "lib/assets/") && (!strings.Contains(string(files["client.js"]), "@company/dsh-enterprise-connect/"+strings.TrimPrefix(name, "lib/")) || len(data) == 0) {
			t.Fatalf("分发包存在未引用或空资产 %s", name)
		}
	}
	manifest := string(connectManifest("@company/dsh-enterprise-connect", "1.0.1", "企业"))
	for _, want := range []string{`".": {`, `"./client"`, `"client.js"`, `"platform": "web"`, `"@deepseek-ai/dsh-api-remotes"`} {
		if !strings.Contains(manifest, want) {
			t.Errorf("插件清单缺少 %q：%s", want, manifest)
		}
	}
	set, err := f.st.GetSettings(ctx)
	if err != nil {
		t.Fatal(err)
	}
	set.Brand.Enabled = true
	set.Brand.Name = "企业 AI"
	if err := f.st.SaveSettings(ctx, set, 0); err != nil {
		t.Fatal(err)
	}
	f.s.settings.v = nil
	_, enabledFiles, enabledHash, err := f.s.buildConnect(ctx, "http://127.0.0.1:8092", "1.0.1")
	if err != nil {
		t.Fatal(err)
	}
	// 服务端不再接管 Agent 终端的外观：开关品牌不改插件内容，员工不用因此更新插件
	if strings.Contains(string(enabledFiles["cordis.patch.yml"]), "ui-brand-official") {
		t.Fatalf("品牌启用时也不应关掉官方品牌：%s", enabledFiles["cordis.patch.yml"])
	}
	if strings.Contains(string(enabledFiles["client.js"]), "__DSH_NEIGONG_BRAND_TAKEOVER__") {
		t.Fatal("浏览器产物里不应再有品牌开关占位")
	}
	if enabledHash != disabledHash {
		t.Fatal("品牌开关不应改变插件内容哈希")
	}
}
