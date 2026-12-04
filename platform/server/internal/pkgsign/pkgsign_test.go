package pkgsign

import (
	"bytes"
	"errors"
	"regexp"
	"testing"
)

func TestSignAndVerify(t *testing.T) {
	key, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	const name, version, integrity = "@company/hello", "1.2.3", "sha512-AbCdEf=="
	sig := key.Sign(name, version, integrity)
	if sig == "" {
		t.Fatal("签名不该为空")
	}
	if err := Verify(key.Public(), name, version, integrity, sig); err != nil {
		t.Fatalf("自己的公钥验不过自己的签名：%v", err)
	}
	// 内容的任何一段变了都对不上
	for _, c := range []struct{ what, name, version, integrity, sig string }{
		{"换了包名", "@company/other", version, integrity, sig},
		{"换了版本号", name, "1.2.4", integrity, sig},
		{"换了 tarball", name, version, "sha512-Xyz==", sig},
		{"换了签名", name, version, integrity, sig[:len(sig)-4] + "AAAA"},
	} {
		if err := Verify(key.Public(), c.name, c.version, c.integrity, c.sig); !errors.Is(err, ErrBadSignature) {
			t.Errorf("%s：应报签名不对，实际 %v", c.what, err)
		}
	}
	// 别的企业的钥匙验不过
	other, _ := Generate()
	if err := Verify(other.Public(), name, version, integrity, sig); !errors.Is(err, ErrBadSignature) {
		t.Errorf("别的公钥不该验过：%v", err)
	}
	// 公钥、签名格式不对也按签名不对处理，不返回别的错误
	for _, bad := range [][2]string{{"not-a-key", sig}, {key.Public(), "***"}, {"", sig}} {
		if err := Verify(bad[0], name, version, integrity, bad[1]); !errors.Is(err, ErrBadSignature) {
			t.Errorf("公钥 %q 签名 %q：应报签名不对，实际 %v", bad[0], bad[1], err)
		}
	}
}

func TestSeedRoundTripAndKeyID(t *testing.T) {
	key, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	again, err := FromSeed(key.Seed())
	if err != nil {
		t.Fatal(err)
	}
	if again.ID != key.ID || again.Public() != key.Public() {
		t.Fatal("同一颗种子应该恢复出同一把钥匙")
	}
	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(key.ID) {
		t.Errorf("key_id 应是 16 位十六进制，实际 %q", key.ID)
	}
	if KeyID(key.Public()) != key.ID {
		t.Errorf("key_id 应由公钥算出：%s ≠ %s", KeyID(key.Public()), key.ID)
	}
	if KeyID("garbage") != "" {
		t.Error("算不出公钥时 key_id 应为空")
	}
	if _, err := FromSeed([]byte("short")); err == nil {
		t.Error("种子长度不对应该报错")
	}
}

// 被签名的内容是两端约定好的格式，钉住：任何一端改了，另一端的验签就全失败。
func TestMessageFormat(t *testing.T) {
	want := "dsh-ent-package-v1\n@company/hello\n1.2.3\nsha512-AbCdEf=="
	if got := string(Message("@company/hello", "1.2.3", "sha512-AbCdEf==")); got != want {
		t.Fatalf("签名内容变了：\n得到 %q\n期望 %q", got, want)
	}
	// Ed25519 签名的 base64url（不带填充）固定 86 个字符；Agent 端按这个长度解
	seed := bytes.Repeat([]byte{7}, 32)
	pinned, err := FromSeed(seed)
	if err != nil {
		t.Fatal(err)
	}
	if sig := pinned.Sign("@company/hello", "1.2.3", "sha512-AbCdEf=="); len(sig) != 86 {
		t.Errorf("Ed25519 签名的 base64url（不带填充）应是 86 个字符，实际 %d", len(sig))
	}
	if err := Verify(pinned.Public(), "@company/hello", "1.2.3", "sha512-AbCdEf==", pinned.Sign("@company/hello", "1.2.3", "sha512-AbCdEf==")); err != nil {
		t.Fatal(err)
	}
}
