package sign

import (
	"net/http"
	"strings"
	"testing"
)

// SM3 标准向量：sm3("abc") = 66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0
func TestSm3HexBody(t *testing.T) {
	got, err := Render("{{sm3hex(body)}}", Vars{Body: []byte("abc")})
	if err != nil {
		t.Fatal(err)
	}
	if got != "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0" {
		t.Fatalf("sm3hex(body) = %s", got)
	}
	// 空体：SM3(b"") = 1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b
	got, err = Render("{{sm3hex(body)}}", Vars{})
	if err != nil {
		t.Fatal(err)
	}
	if got != "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b" {
		t.Fatalf("sm3hex(空) = %s", got)
	}
}

// sha256hex(body)：空体向量 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
func TestSha256HexBody(t *testing.T) {
	got, err := Render("{{sha256hex(body)}}", Vars{})
	if err != nil {
		t.Fatal(err)
	}
	if got != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
		t.Fatalf("sha256hex(空) = %s", got)
	}
}

// 会话派生：sha256(紧凑 JSON 数组 [method,path,query]) 前 32 位。
// 手工对拍：json(["POST","/api/openapi/x",""]) 的 sha256 取前 32 hex。
func TestSha256HexJsonArgs(t *testing.T) {
	v := Vars{Method: "POST", Path: "/api/openapi/x", Query: ""}
	full, err := Render("{{sha256hex(json([method,path,query]))}}", v)
	if err != nil {
		t.Fatal(err)
	}
	if len(full) != 64 {
		t.Fatalf("完整摘要长度 = %d", len(full))
	}
	got, err := Render("{{sha256hex(json([method,path,query]))[:32]}}", v)
	if err != nil {
		t.Fatal(err)
	}
	if got != full[:32] {
		t.Fatalf("[:32] 截断不一致：%s vs %s", got, full[:32])
	}
	// 确定性：同输入两次一致
	again, _ := Render("{{sha256hex(json([method,path,query]))[:32]}}", v)
	if got != again {
		t.Fatal("同输入两次渲染不一致")
	}
}

// 签名串形态对拍（SM3 拼接签名规则）：按名 ASCII 升序 & 拼接，全取传输值。
func TestSM3ConcatSignatureShape(t *testing.T) {
	v := Vars{
		Method: "POST", Path: "/api/openapi/ask/v1/chat", Query: "",
		Body:   []byte(`{"client_request_id":"c1","message":"hi"}`),
		Secret: "agt_sk_test",
		User:   map[string]string{"username": "zhang.san"},
	}
	h := http.Header{}
	h.Set("x-app-id", "signed-ask-ent")
	h.Set("x-nonce", "n0123456789abcdefghijklmnopqrstuv")
	h.Set("x-session-id", "ask.0123456789abcdef0123456789abcdef.rsiu7")
	h.Set("x-timestamp", "1731812345678")
	h.Set("x-uid", "zhang.san")
	v.Header = h

	bodySum, err := Render("{{sm3hex(body)}}", v)
	if err != nil {
		t.Fatal(err)
	}
	tpl := "rawBody=" + bodySum + "&secretKey={{secret}}&x-app-id={{x-app-id}}&x-nonce={{x-nonce}}&x-session-id={{x-session-id}}&x-timestamp={{x-timestamp}}&x-uid={{x-uid}}"
	got, err := Render(tpl, v)
	if err != nil {
		t.Fatal(err)
	}
	want := "rawBody=" + bodySum + "&secretKey=agt_sk_test&x-app-id=signed-ask-ent&x-nonce=n0123456789abcdefghijklmnopqrstuv&x-session-id=ask.0123456789abcdef0123456789abcdef.rsiu7&x-timestamp=1731812345678&x-uid=zhang.san"
	if got != want {
		t.Fatalf("签名串形态：\n得到 %s\n期望 %s", got, want)
	}
}

func TestHeaderValuesOrderedAndReferencing(t *testing.T) {
	v := Vars{User: map[string]string{"username": "li.si"}, Secret: "s3"}
	tpls := map[string]string{
		"x-app-id":     "app-1",
		"x-uid":        "{{user.username}}",
		"x-timestamp":  "{{ts_ms}}",
		"x-inner-echo": "{{x-app-id}}-echo",
	}
	out, err := HeaderValues(tpls, v)
	if err != nil {
		t.Fatal(err)
	}
	if out["x-uid"] != "li.si" {
		t.Fatalf("x-uid = %s", out["x-uid"])
	}
	// x-inner-echo 按 key 排序在 x-app-id 之后渲染，才能引用它
	if out["x-inner-echo"] != "app-1-echo" {
		t.Fatalf("头互相引用（排序保证可见性）失败：%s", out["x-inner-echo"])
	}
	if len(out["x-timestamp"]) != 13 {
		t.Fatalf("ts_ms 应为 13 位毫秒：%s", out["x-timestamp"])
	}
}

func TestUnknownTokenAndUnclosed(t *testing.T) {
	if _, err := Render("{{not_a_token}}", Vars{}); err == nil {
		t.Fatal("未知记号应报错")
	}
	if _, err := Render("{{sm3hex(", Vars{}); err == nil {
		t.Fatal("未闭合应报错")
	}
	if _, err := Render("{{user.nope}}", Vars{User: map[string]string{}}); err == nil {
		t.Fatal("未知用户属性应报错")
	}
	if _, err := Render("{{sm3hex(weird)}}", Vars{}); err == nil {
		t.Fatal("不支持实参应报错")
	}
	// 纯文本不变形
	got, err := Render("plain text", Vars{})
	if err != nil || got != "plain text" {
		t.Fatalf("纯文本：%q %v", got, err)
	}
}

func TestNonceShape(t *testing.T) {
	n1, _ := Render("{{nonce32}}", Vars{})
	n2, _ := Render("{{nonce32}}", Vars{})
	if len(n1) != 32 || n1 == n2 {
		t.Fatalf("nonce 应为 32 位且每次不同：%s %s", n1, n2)
	}
	for _, c := range n1 {
		if !strings.ContainsRune("0123456789abcdefghijklmnopqrstuvwxyz", c) {
			t.Fatalf("nonce 含非法字符 %q", c)
		}
	}
}
