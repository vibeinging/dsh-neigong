package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestOfficialRemoteSSHPassesRegistryCheck 确保官方远程 SSH 工作区插件（@dsh-neigong/remote-ssh）
// 打包后能 100% 通过内置私服的全部静态安检（bundle / patch / cordis / skills / install-scripts / secrets / license / engines / size）。
func TestOfficialRemoteSSHPassesRegistryCheck(t *testing.T) {
	root := filepath.Join("..", "..", "..", "extensions", "official", "remote-ssh")
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)

	allowedTop := map[string]bool{
		"package.json":     true,
		"cordis.patch.yml": true,
		"README.md":        true,
		"LICENSE":          true,
		"lib":              true,
	}

	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(root, p)
		if err != nil || rel == "." {
			return err
		}
		top := strings.Split(filepath.ToSlash(rel), "/")[0]
		if !allowedTop[top] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		hdr := &tar.Header{
			Name: "package/" + filepath.ToSlash(rel),
			Mode: 0o644,
			Size: int64(len(raw)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err = tw.Write(raw)
		return err
	})
	if err != nil {
		t.Fatalf("打包 remote-ssh 失败：%v", err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}

	info, err := InspectTarball(bytes.NewReader(buf.Bytes()))
	if err != nil {
		t.Fatalf("InspectTarball 失败：%v", err)
	}
	m, err := ParseManifest(info.PackageJSON)
	if err != nil {
		t.Fatalf("ParseManifest 失败：%v", err)
	}
	if !m.IsPlugin {
		t.Fatalf("@dsh-neigong/remote-ssh 必须识别为 DSH 插件")
	}
	items := Check(m, info, int64(buf.Len()), []string{"@dsh-neigong"})
	if len(items) == 0 {
		t.Fatalf("扫描结果为空")
	}
	for _, it := range items {
		if it.Level != LevelPass {
			t.Errorf("私服安检项 %q 未通过（level=%s, params=%v）", it.Key, it.Level, it.Params)
		}
	}
}
