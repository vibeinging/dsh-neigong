package api_test

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/registry"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 离线包导入的拒绝分支。以前只有「导出再导入成功」有测试盯着，篡改与缺失的分支没有：
// 离线包是从一台机器摆渡到另一台机器的文件，路上被动过手脚时每一道关卡都得真的拦住。

// bundleEntry 是离线包（tar）里的一项：清单，或一个 blobs/<sha512>。
type bundleEntry struct {
	name string
	body []byte
}

func tarOf(t *testing.T, entries []bundleEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, e := range entries {
		if err := tw.WriteHeader(&tar.Header{Name: e.name, Mode: 0o644, Size: int64(len(e.body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(e.body); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// plainPkg 是一个普通依赖包的 package.json（不是插件）。
func plainPkg(name, version string) map[string]any {
	return map[string]any{"name": name, "version": version, "description": "测试依赖 " + name, "license": "MIT"}
}

// blobKey 是 tarball 的内容寻址键：sha512 的十六进制。
func blobKey(tgz []byte) string {
	sum := sha512.Sum512(tgz)
	return hex.EncodeToString(sum[:])
}

// bundleVersion 生成清单里一个版本的条目；mutate 用来把它改坏。
func bundleVersion(t *testing.T, name, version string, tgz []byte, mutate func(*registry.BundleVersion)) registry.BundleVersion {
	t.Helper()
	pj, _ := json.Marshal(plainPkg(name, version))
	integrity, shasum := digests(tgz)
	bv := registry.BundleVersion{
		Version: version, Manifest: pj, Integrity: integrity, Shasum: shasum, Size: int64(len(tgz)),
		Blob: blobKey(tgz), IsPlugin: false,
	}
	if mutate != nil {
		mutate(&bv)
	}
	return bv
}

type importResponse struct {
	Error  *string                `json:"error"`
	Result *registry.ImportResult `json:"result"`
	Job    *store.SyncJob         `json:"job"`
}

// importBundle 以管理员身份导入一个离线包，带上合法的 Content-Type。
func importBundle(t *testing.T, f *principalFixture, body []byte) (int, importResponse) {
	t.Helper()
	req, _ := http.NewRequest("POST", f.ts.URL+"/api/admin/upstream/import", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/x-tar")
	resp, err := f.admin.hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw := readAllOf(t, resp)
	var out importResponse
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out
}

func readAllOf(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	raw := new(bytes.Buffer)
	if _, err := raw.ReadFrom(resp.Body); err != nil {
		t.Fatal(err)
	}
	return raw.Bytes()
}

func manifestOf(t *testing.T, versions ...registry.BundleVersion) []byte {
	t.Helper()
	man := registry.BundleManifest{Format: 1, Source: "测试源"}
	for _, bv := range versions {
		man.Packages = append(man.Packages, registry.BundlePackage{Name: "offline-pkg", Versions: []registry.BundleVersion{bv}})
	}
	body, err := json.Marshal(man)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestOfflineBundleRejections(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()

	good := makeTgz(t, plainPkg("offline-pkg", "1.0.0"), nil)
	goodVersion := bundleVersion(t, "offline-pkg", "1.0.0", good, nil)

	// 不是 tar
	code, out := importBundle(t, f, []byte("这不是一个 tar 文件"))
	if code != 400 || out.Error == nil || !strings.Contains(*out.Error, "不是 dsh-neigong 离线包") {
		t.Fatalf("不是 tar 应 400：%d %+v", code, out)
	}
	// 第一项不是清单
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{{name: "blobs/whatever", body: good}}))
	if code != 400 || out.Error == nil || !strings.Contains(*out.Error, "第一项应该是") {
		t.Fatalf("第一项不是清单应 400：%d %+v", code, out)
	}
	// 清单不是 JSON
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{{name: "dsh-ent-bundle.json", body: []byte("not json")}}))
	if code != 400 || out.Error == nil || !strings.Contains(*out.Error, "清单格式错误") {
		t.Fatalf("清单不是 JSON 应 400：%d %+v", code, out)
	}
	// 不认识的格式版本：将来的格式不能被现在的版本硬读
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{{name: "dsh-ent-bundle.json", body: []byte(`{"format":2,"packages":[]}`)}}))
	if code != 400 || out.Error == nil || !strings.Contains(*out.Error, "不支持的离线包格式") {
		t.Fatalf("不支持的格式应 400：%d %+v", code, out)
	}

	// 路上被改过内容：文件名还是原来的 sha512，内容却换了
	other := makeTgz(t, plainPkg("offline-pkg", "1.0.0"), map[string]string{"extra.js": "module.exports = 1\n"})
	if sum := blobKey(other); sum == blobKey(good) {
		t.Fatal("两个不同的 tarball 不该有一样的键")
	}
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{
		{name: "dsh-ent-bundle.json", body: manifestOf(t, goodVersion)},
		{name: "blobs/" + blobKey(good), body: other},
	}))
	if code != 200 || out.Error == nil || !strings.Contains(*out.Error, "可能已被篡改") || out.Job == nil || out.Job.Status != "failed" {
		t.Fatalf("内容与文件名不符应中断导入：%d %+v", code, out)
	}
	if _, err := f.st.GetVersion(ctx, "offline-pkg", "1.0.0"); err == nil {
		t.Fatal("被篡改的包不该入库")
	}

	// 清单里列了、包里却没有的版本：记为失败，不入库，其余照常
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{{name: "dsh-ent-bundle.json", body: manifestOf(t, goodVersion)}}))
	if code != 200 || out.Error != nil || out.Result == nil || out.Result.Added != 0 || out.Job == nil || out.Job.Failed != 1 || out.Job.Status != "partial" {
		t.Fatalf("缺 tarball 的版本应记失败：%d %+v", code, out)
	}
	if _, err := f.st.GetVersion(ctx, "offline-pkg", "1.0.0"); err == nil {
		t.Fatal("缺 tarball 的版本不该入库")
	}

	// 清单里的 integrity 与 tarball 对不上
	wrongIntegrity := bundleVersion(t, "offline-pkg", "1.1.0", good, func(bv *registry.BundleVersion) { bv.Integrity = "sha512-" + strings.Repeat("A", 86) })
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{
		{name: "dsh-ent-bundle.json", body: manifestOf(t, wrongIntegrity)},
		{name: "blobs/" + blobKey(good), body: good},
	}))
	if code != 200 || out.Error != nil || out.Result == nil || out.Result.Added != 0 || out.Job == nil || out.Job.Failed != 1 {
		t.Fatalf("integrity 对不上应记失败：%d %+v", code, out)
	}

	// 清单里的包名 / 版本号与外面这对不上
	mislabelled := bundleVersion(t, "offline-pkg", "1.2.0", good, nil)
	mislabelled.Manifest = func() json.RawMessage {
		pj, _ := json.Marshal(plainPkg("someone-elses-pkg", "1.2.0"))
		return pj
	}()
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{
		{name: "dsh-ent-bundle.json", body: manifestOf(t, mislabelled)},
		{name: "blobs/" + blobKey(good), body: good},
	}))
	if code != 200 || out.Error != nil || out.Result == nil || out.Result.Added != 0 || out.Job == nil || out.Job.Failed != 1 {
		t.Fatalf("清单与包名不一致应记失败：%d %+v", code, out)
	}

	// 企业作用域里的包不收：那是本企业自己发布的，不能被外部文件覆盖
	scoped := bundleVersion(t, "@company/offline-pkg", "2.0.0", good, func(bv *registry.BundleVersion) {
		pj, _ := json.Marshal(plainPkg("@company/offline-pkg", "2.0.0"))
		bv.Manifest = pj
	})
	man := registry.BundleManifest{Format: 1, Source: "测试源", Packages: []registry.BundlePackage{{Name: "@company/offline-pkg", Versions: []registry.BundleVersion{scoped}}}}
	manBody, _ := json.Marshal(man)
	code, out = importBundle(t, f, tarOf(t, []bundleEntry{
		{name: "dsh-ent-bundle.json", body: manBody},
		{name: "blobs/" + blobKey(good), body: good},
	}))
	if code != 200 || out.Result == nil || len(out.Result.Skipped) != 1 || out.Result.Skipped[0] != "@company/offline-pkg" || out.Result.Added != 0 {
		t.Fatalf("企业作用域的包应跳过：%d %+v", code, out)
	}
	if _, err := f.st.GetVersion(ctx, "@company/offline-pkg", "2.0.0"); err == nil {
		t.Fatal("企业作用域的包不该被离线包写进来")
	}

	// 完整、未被改动过的包照常导入；再导一次全部算「已存在」
	complete := tarOf(t, []bundleEntry{
		{name: "dsh-ent-bundle.json", body: manifestOf(t, goodVersion)},
		{name: "blobs/" + blobKey(good), body: good},
	})
	for i, want := range []string{"added", "existing"} {
		code, out = importBundle(t, f, complete)
		if code != 200 || out.Error != nil || out.Result == nil || out.Job == nil || out.Job.Status != "succeeded" {
			t.Fatalf("第 %d 次导入完整包：%d %+v", i+1, code, out)
		}
		if want == "added" && (out.Result.Added != 1 || out.Result.Existing != 0) || want == "existing" && (out.Result.Added != 0 || out.Result.Existing != 1) {
			t.Fatalf("第 %d 次导入的结果应是 %s：%+v", i+1, want, out.Result)
		}
	}
	if v, err := f.st.GetVersion(ctx, "offline-pkg", "1.0.0"); err != nil || v.Status != store.StatusPublished {
		t.Fatalf("导入的普通依赖应直接可用：%v %+v", err, v)
	}
}
