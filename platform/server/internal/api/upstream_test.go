package api

import (
	"encoding/json"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/openapi"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func testViewer() viewer {
	return viewer{user: &store.User{ID: 7, Username: "zhang.test", DisplayName: "张测", Department: "研发部"}}
}

// 深合并：锁定路径覆盖模型值，模型独有的键保留，双方都是 map 才递归。
func TestDeepMergeLocked(t *testing.T) {
	lock := map[string]any{
		"auth": map[string]any{"orgScope": map[string]any{"dept": "研发部"}},
		"flag": true,
	}
	model := map[string]any{
		"auth":     map[string]any{"orgScope": map[string]any{"dept": "ALL"}, "extra": "keep"},
		"question": "怎么算",
	}
	out := deepMergeLocked(lock, model)
	auth := out["auth"].(map[string]any)
	scope := auth["orgScope"].(map[string]any)
	if scope["dept"] != "研发部" {
		t.Fatalf("锁定段应覆盖模型：dept = %v", scope["dept"])
	}
	if auth["extra"] != "keep" {
		t.Fatal("模型独有子键应保留")
	}
	if out["question"] != "怎么算" || out["flag"] != true {
		t.Fatal("顶层合并不对")
	}
}

// body_lock 模板按当前员工渲染后合并进工具参数；模型伪造的 auth 被覆盖。
func TestApplyBodyLock(t *testing.T) {
	sp := &assetSpec{Inject: &connInject{BodyLock: json.RawMessage(
		`{"auth":{"orgScope":{"dept":"{{user.department}}"}}}`)}}
	if uv := userVars(testViewer()); uv["department"] != "研发部" || uv["username"] != "zhang.test" {
		t.Fatalf("userVars = %v", uv)
	}
	if sessionOf(testViewer()) != "ent-7" {
		t.Fatalf("会话应按员工稳定派生：%s", sessionOf(testViewer()))
	}
	m := map[string]any{"body": map[string]any{"auth": map[string]any{"orgScope": map[string]any{"dept": "越权"}}, "q": 1}}
	if err := applyBodyLock(sp, testViewer(), m); err != nil {
		t.Fatal(err)
	}
	body := m["body"].(map[string]any)
	if body["auth"].(map[string]any)["orgScope"].(map[string]any)["dept"] != "研发部" {
		t.Fatal("锁定段应覆盖模型伪造的权限声明")
	}
	if body["q"] != 1 {
		t.Fatal("模型其余字段应保留")
	}

	// OpenAPI query 参数与 body_lock 同名时应被一并锁定，防模型走 ?department=财务部 绕过
	op := openapi.Operation{
		Method: "GET",
		Path:   "/claims",
		Params: []openapi.Param{{Name: "department", In: "query"}, {Name: "status", In: "query"}},
	}
	spFlat := &assetSpec{Inject: &connInject{BodyLock: json.RawMessage(`{"department":"{{user.department}}"}`)}}
	qm := map[string]any{"department": "财务部", "status": "待审批"}
	if err := applyBodyLock(spFlat, testViewer(), qm, op); err != nil {
		t.Fatal(err)
	}
	if qm["department"] != "研发部" {
		t.Fatalf("OpenAPI query 参数应被 body_lock 覆写为研发部，实际 %v", qm["department"])
	}
	if qm["status"] != "待审批" {
		t.Fatalf("未锁定的 query 参数应保留，实际 %v", qm["status"])
	}

	// 显式设置 query_lock: {} 时仅锁 body 不锁 query
	spBodyOnly := &assetSpec{Inject: &connInject{
		BodyLock:  json.RawMessage(`{"department":"{{user.department}}"}`),
		QueryLock: json.RawMessage(`{}`),
	}}
	qm2 := map[string]any{"department": "财务部"}
	if err := applyBodyLock(spBodyOnly, testViewer(), qm2, op); err != nil {
		t.Fatal(err)
	}
	if qm2["department"] != "财务部" {
		t.Fatalf("显式 query_lock: {} 时不应覆盖 query，实际 %v", qm2["department"])
	}
}

// 保存时校验：签名模板拼错记号、digest 非法、头名非法、body_lock 不是对象都要拦下。
func TestValidateSignAndInject(t *testing.T) {
	cases := []struct {
		name string
		sg   *connSign
		want string
	}{
		{"缺配置", nil, "需要在 sign"},
		{"空模板", &connSign{}, "签名串模板"},
		{"坏记号", &connSign{Signature: "{{sm3hex(body)}}&{{nope}}"}, "未知模板记号"},
		{"坏 digest", &connSign{Signature: "x", Digest: "md5"}, "digest"},
		{"坏头名", &connSign{Signature: "x", Headers: map[string]string{"bad header": "1"}}, "名字不对"},
		{"合法", &connSign{Signature: "rawBody={{sm3hex(body)}}&secretKey={{secret}}", Digest: "sm3",
			Headers: map[string]string{"x-app-id": "a", "x-session-id": "ask.{{sha256hex(json([method,path,query]))[:32]}}.{{session}}"}}, ""},
	}
	for _, c := range cases {
		if got := validateSign(c.sg); (got == "") != (c.want == "") || (c.want != "" && !containsSub(got, c.want)) {
			t.Fatalf("%s：得到 %q，期望包含 %q", c.name, got, c.want)
		}
	}
	if got := validateInject(&connInject{BodyLock: json.RawMessage(`[1]`)}); !containsSub(got, "JSON 对象") {
		t.Fatalf("数组 body_lock 应被拦：%q", got)
	}
	if got := validateInject(&connInject{BodyLock: json.RawMessage(`{"a":"{{user.nope}}"}`)}); !containsSub(got, "没有这个用户属性") {
		t.Fatalf("body_lock 坏记号应被拦：%q", got)
	}
	if got := validateInject(&connInject{BodyLock: json.RawMessage(`{"a":"{{user.department}}"}`)}); got != "" {
		t.Fatalf("合法 body_lock 不应报错：%q", got)
	}
}

func containsSub(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	})()
}
