// Package pkgsign 给企业托管的 npm 包版本签名。
//
// Agent 端安装企业插件之前，用企业下发的公钥验这个签名：确认这个版本是企业审核过、原样下发的，
// 中间没有人换过 tarball。签名只覆盖「包名、版本号、tarball 的 integrity」，不含下载地址，
// 所以换了访问地址签名照样能用；tarball 本身的内容由 pnpm 按 integrity 再校验一次，两段接起来才是完整的链条。
package pkgsign

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// 签名内容的协议前缀，属于机器层标识（人面品牌改名时它不换）。
// 换算法或换格式时改它，旧签名自然验不过，不会被误当成新格式的签名。
const Protocol = "dsh-ent-package-v1"

// ErrBadSignature 表示签名与内容对不上，或者签名、公钥的格式不对。
var ErrBadSignature = errors.New("签名不对")

// Key 是一把 Ed25519 签名密钥。
type Key struct {
	// 由公钥算出，随签名一起下发；验签方按它挑公钥
	ID      string
	private ed25519.PrivateKey
}

// Generate 生成一把新的签名密钥。
func Generate() (*Key, error) {
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return FromSeed(private.Seed())
}

// FromSeed 由 32 字节的私钥种子恢复密钥（主密钥解开之后的那一串）。
func FromSeed(seed []byte) (*Key, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("签名私钥种子应是 %d 字节，实际 %d 字节", ed25519.SeedSize, len(seed))
	}
	private := ed25519.NewKeyFromSeed(seed)
	return &Key{ID: KeyID(encodePublic(private.Public().(ed25519.PublicKey))), private: private}, nil
}

// Seed 返回私钥种子，交给主密钥封存。
func (k *Key) Seed() []byte { return k.private.Seed() }

// Public 是公钥的 base64url 编码（不带填充），原样下发给 Agent。
func (k *Key) Public() string { return encodePublic(k.private.Public().(ed25519.PublicKey)) }

// Sign 给一个版本签名，返回 base64url 编码（不带填充）。
func (k *Key) Sign(name, version, integrity string) string {
	return base64.RawURLEncoding.EncodeToString(ed25519.Sign(k.private, Message(name, version, integrity)))
}

// Message 是被签名的内容。各段之间用换行分开；integrity 里没有换行，包名与版本号也不允许有。
func Message(name, version, integrity string) []byte {
	return []byte(Protocol + "\n" + name + "\n" + version + "\n" + integrity)
}

// KeyID 由公钥（base64url）算出：公钥 SHA-256 的前 16 位十六进制。
func KeyID(public string) string {
	raw, err := decodePublic(public)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

// Verify 用公钥（base64url）验一个版本的签名。任何一处对不上都返回 ErrBadSignature。
func Verify(public, name, version, integrity, signature string) error {
	raw, err := decodePublic(public)
	if err != nil {
		return err
	}
	sig, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(signature, "="))
	if err != nil {
		return ErrBadSignature
	}
	if !ed25519.Verify(ed25519.PublicKey(raw), Message(name, version, integrity), sig) {
		return ErrBadSignature
	}
	return nil
}

func encodePublic(public ed25519.PublicKey) string {
	return base64.RawURLEncoding.EncodeToString(public)
}

func decodePublic(public string) ([]byte, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(public, "="))
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w：公钥不是 %d 字节的 Ed25519 公钥", ErrBadSignature, ed25519.PublicKeySize)
	}
	return raw, nil
}
