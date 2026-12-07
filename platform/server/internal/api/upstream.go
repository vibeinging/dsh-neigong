// 承接层（P1）：AK/SK 签名鉴权的组装、请求体锁定段的注入，与保存时的模板校验。
// 设计见 docs/design/2026-11-17-upstream-adapter-layer.md：协议机制进平台，业务语义不进。
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/openapi"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/sign"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// validateSign 在保存连接时校验签名模板：头名合法、摘要枚举、模板语法用样例上下文
// 试渲染一遍（保存时就发现拼错的记号，不留到调用时报错）。
func validateSign(sg *connSign) string {
	if sg == nil {
		return "signature 鉴权需要在 sign 里配置签名串模板"
	}
	sg.SignHeader = strings.TrimSpace(sg.SignHeader)
	if sg.SignHeader == "" {
		sg.SignHeader = "x-auth-code"
	}
	if !headerNameRe.MatchString(sg.SignHeader) {
		return "签名头的名字不对，例如 x-auth-code"
	}
	switch sg.Digest {
	case "", "none", "sm3", "sha256", "hmac-sm3", "hmac-sha256":
	default:
		return "digest 只能是 none / sm3 / sha256 / hmac-sm3 / hmac-sha256"
	}
	sg.Signature = strings.TrimSpace(sg.Signature)
	if sg.Signature == "" {
		return "signature 鉴证需要签名串模板（记号语法见 internal/sign）"
	}
	sample := sampleVars()
	// 头模板先逐个校验并渲染出样例值，签名串校验时才能引用它们（运行时同序：头先、签名后）
	for k, tpl := range sg.Headers {
		if !headerNameRe.MatchString(k) {
			return "签名请求头 " + k + " 的名字不对"
		}
		val, err := sign.Render(tpl, sample)
		if err != nil {
			return "请求头 " + k + " 的模板：" + err.Error()
		}
		sample.Header.Set(k, val)
	}
	if _, err := sign.Render(sg.Signature, sample); err != nil {
		return "签名串模板：" + err.Error()
	}
	if len(sg.Headers) > 16 {
		return "签名请求头最多 16 个"
	}
	return ""
}

// validateInject 校验 body_lock 与 query_lock：必须是 JSON 对象，且字符串里的模板记号能渲染。
func validateInject(inj *connInject) string {
	for _, field := range []struct {
		name string
		raw  json.RawMessage
	}{
		{"body_lock", inj.BodyLock},
		{"query_lock", inj.QueryLock},
	} {
		if len(field.raw) == 0 {
			continue
		}
		var probe map[string]any
		if err := json.Unmarshal(field.raw, &probe); err != nil {
			return field.name + " 必须是 JSON 对象"
		}
		if _, err := sign.Render(string(field.raw), sampleVars()); err != nil {
			return field.name + " 模板：" + err.Error()
		}
	}
	return ""
}

// sampleVars 是保存校验用的样例上下文：所有记号都能解析，只查语法不查值。
func sampleVars() sign.Vars {
	return sign.Vars{
		Method:  "POST",
		Path:    "/api/example",
		Query:   "a=1",
		Body:    []byte(`{}`),
		Secret:  "sample-secret",
		Session: "ent-sample",
		Sample:  true,
		User: map[string]string{
			"id":              "1",
			"username":        "sample",
			"name":            "样例",
			"email":           "sample@example.local",
			"department":      "样例部",
			"primary_dept":    "样例部",
			"primary_dept_id": "1",
			"ext_id":          "EXT001",
			"ext_username":    "ext_sample",
			"ext_dept_id":     "D001",
		},
		Header: http.Header{},
	}
}

// userVars 把当前员工映射成模板可用的基础属性（无 DB 查询，供单测和默认回退）；系统调用（无员工）给系统身份。
func userVars(v viewer) map[string]string {
	if v.user == nil {
		return map[string]string{
			"id":              "0",
			"username":        "system",
			"name":            "dsh-neigong",
			"email":           "",
			"department":      "",
			"primary_dept":    "",
			"primary_dept_id": "",
			"ext_id":          "",
			"ext_username":    "",
			"ext_dept_id":     "",
		}
	}
	return map[string]string{
		"id":              strconv.FormatInt(v.user.ID, 10),
		"username":        v.user.Username,
		"name":            displayOf(v.user),
		"email":           v.user.Email,
		"department":      v.user.Department,
		"primary_dept":    v.user.Department,
		"primary_dept_id": "",
		"ext_id":          "",
		"ext_username":    "",
		"ext_dept_id":     "",
	}
}

// sessionOf 每员工稳定：部分上游要求「追问与断线恢复沿用同一会话」，
// 按员工派生天然满足；系统调用用固定值。
func sessionOf(v viewer) string {
	if v.user == nil {
		return "ent-system"
	}
	return "ent-" + strconv.FormatInt(v.user.ID, 10)
}

// openapiSigner 组装 AK/SK 签名回调。凭据（签名密钥）走连接的凭据链解密，
// 只在回调内出现；头模板按名排序渲染，签名串最后渲染（可引用其余头），再按 digest 摘要。
func (s *Server) openapiSigner(ctx context.Context, a *store.Asset, sp *assetSpec, v viewer, resolvedUser map[string]string, override ...*string) openapi.Signer {
	if sp.Auth == nil || sp.Auth.Type != "signature" || sp.Auth.Sign == nil {
		return nil
	}
	sg := sp.Auth.Sign
	uv := resolvedUser
	if uv == nil {
		uv = userVars(v)
	}
	var secretOverride *string
	if len(override) > 0 {
		secretOverride = override[0]
	}
	return func(req *http.Request, rawBody []byte) error {
		secret, err := s.connSecret(ctx, assetIDOf(a), sp, secretOverride)
		if err != nil {
			return err
		}
		if secret == "" {
			return sign.ErrEmptySecret
		}
		vars := sign.Vars{
			Method:         req.Method,
			Path:           req.URL.Path,
			Query:          req.URL.RawQuery,
			Body:           rawBody,
			Secret:         secret,
			Session:        sessionOf(v),
			User:           uv,
			StrictUserVars: v.user != nil,
		}
		hdrs, err := sign.HeaderValues(sg.Headers, vars)
		if err != nil {
			return err
		}
		for k, val := range hdrs {
			req.Header.Set(k, val)
		}
		vars.Header = req.Header
		sigStr, err := sign.Render(sg.Signature, vars)
		if err != nil {
			return fmt.Errorf("签名串：%w", err)
		}
		out, err := sign.ApplyDigest(sg.Digest, sigStr, secret)
		if err != nil {
			return err
		}
		req.Header.Set(sg.SignHeader, out)
		return nil
	}
}

func assetIDOf(a *store.Asset) int64 {
	if a == nil {
		return 0
	}
	return a.ID
}

// applyBodyLock 把锁定段深合并进工具参数的 body（以及 OpenAPI 匹配的 query 参数）：锁定路径覆盖模型给的值。
func applyBodyLock(sp *assetSpec, v viewer, m map[string]any, ops ...openapi.Operation) error {
	return applyBodyLockWithUser(sp, v, userVars(v), m, ops...)
}

// applyBodyLockWithUser 使用完整解析后的员工属性（含外部账号映射、主部门、扩展字段）展开锁定段。
func applyBodyLockWithUser(sp *assetSpec, v viewer, uv map[string]string, m map[string]any, ops ...openapi.Operation) error {
	if sp.Inject == nil || (len(sp.Inject.BodyLock) == 0 && len(sp.Inject.QueryLock) == 0) {
		return nil
	}
	if uv == nil {
		uv = userVars(v)
	}
	vars := sign.Vars{User: uv, Session: sessionOf(v), StrictUserVars: v.user != nil}
	var renderNode func(v any) (any, error)
	renderNode = func(v any) (any, error) {
		switch x := v.(type) {
		case string:
			return sign.Render(x, vars)
		case map[string]any:
			out := make(map[string]any, len(x))
			for k, val := range x {
				rv, err := renderNode(val)
				if err != nil {
					return nil, err
				}
				out[k] = rv
			}
			return out, nil
		case []any:
			out := make([]any, len(x))
			for i, val := range x {
				rv, err := renderNode(val)
				if err != nil {
					return nil, err
				}
				out[i] = rv
			}
			return out, nil
		default:
			return v, nil
		}
	}
	renderObj := func(name string, raw json.RawMessage) (map[string]any, error) {
		var obj map[string]any
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&obj); err != nil || obj == nil {
			return nil, fmt.Errorf("%s 不是 JSON 对象：%w", name, err)
		}
		rendered, err := renderNode(obj)
		if err != nil {
			return nil, fmt.Errorf("%s 渲染：%w", name, err)
		}
		out, _ := rendered.(map[string]any)
		return out, nil
	}
	var bodyLock map[string]any
	if len(sp.Inject.BodyLock) > 0 {
		var err error
		bodyLock, err = renderObj("body_lock", sp.Inject.BodyLock)
		if err != nil {
			return err
		}
		var body map[string]any
		if existing, ok := m["body"].(map[string]any); ok {
			body = existing
		} else {
			body = map[string]any{}
		}
		m["body"] = deepMergeLocked(bodyLock, body)
	}
	if len(ops) > 0 {
		var queryLock map[string]any
		explicitQueryLock := len(sp.Inject.QueryLock) > 0
		if explicitQueryLock {
			var err error
			queryLock, err = renderObj("query_lock", sp.Inject.QueryLock)
			if err != nil {
				return err
			}
		} else {
			queryLock = bodyLock
		}
		if len(queryLock) > 0 {
			setScalar := func(k string, lv any) {
				if lv == nil {
					return
				}
				switch lv.(type) {
				case map[string]any, []any:
					return
				default:
					m[k] = lv
				}
			}
			if explicitQueryLock {
				for k, lv := range queryLock {
					setScalar(k, lv)
				}
			} else {
				for _, p := range ops[0].Params {
					if p.In != "query" {
						continue
					}
					if lv, ok := queryLock[p.Name]; ok {
						setScalar(p.Name, lv)
					}
				}
			}
		}
	}
	return nil
}

// appendLockedQueryParams 把显式声明在 query_lock 里、但 OpenAPI 文档未列出的标量 query 参数追加到 op.Params，确保能实际发往上游。
func appendLockedQueryParams(op *openapi.Operation, m map[string]any, rawQueryLock json.RawMessage) {
	if op == nil || len(rawQueryLock) == 0 {
		return
	}
	var ql map[string]any
	if json.Unmarshal(rawQueryLock, &ql) != nil || len(ql) == 0 {
		return
	}
	hasQuery := map[string]bool{}
	for _, p := range op.Params {
		if p.In == "query" {
			hasQuery[p.Name] = true
		}
	}
	for k := range ql {
		if hasQuery[k] {
			continue
		}
		val, ok := m[k]
		if !ok || val == nil {
			continue
		}
		switch val.(type) {
		case map[string]any, []any:
			continue
		}
		op.Params = append(op.Params, openapi.Param{Name: k, In: "query"})
		hasQuery[k] = true
	}
}

// deepMergeLocked 以 lock 为准合并：两边都是 map 递归，其余（含数组）lock 整值替换，模型独有的键保留。
func deepMergeLocked(lock, model map[string]any) map[string]any {
	out := map[string]any{}
	for k, mv := range model {
		out[k] = mv
	}
	for k, lv := range lock {
		if lm, ok := lv.(map[string]any); ok {
			if mm, ok := out[k].(map[string]any); ok {
				out[k] = deepMergeLocked(lm, mm)
				continue
			}
		}
		out[k] = lv
	}
	return out
}

// connSecret 从 connHeader 里抽出的解密链：优先命名共享凭据，回退 assets.secret_enc；
// override 用于表单里改凭据时的试连。signature/bearer/header 三种模式共用。
func (s *Server) connSecret(ctx context.Context, assetID int64, sp *assetSpec, override *string) (string, error) {
	if sp.Type != "sql" && (sp.Auth == nil || sp.Auth.Type == "none") {
		return "", nil
	}
	if override != nil {
		return strings.TrimSpace(*override), nil
	}
	if assetID <= 0 {
		return "", nil
	}
	var enc []byte
	var err error
	if name := sharedNameOf(sp); name != "" {
		credential, loadErr := s.store.SharedCredentialSecret(ctx, assetID, name)
		if errors.Is(loadErr, store.ErrNotFound) {
			return "", fmt.Errorf("命名共享凭据 %s 不存在，请先添加该凭据或改回默认", name)
		}
		if loadErr != nil {
			return "", loadErr
		}
		enc = credential.SecretEnc
	} else {
		enc, err = s.store.AssetSecret(ctx, assetID)
	}
	if err != nil {
		return "", err
	}
	if len(enc) == 0 {
		return "", nil
	}
	b, openErr := s.box.Open(enc)
	if openErr != nil {
		return "", fmt.Errorf("解密连接凭据（主密钥是否换过？）：%w", openErr)
	}
	return string(b), nil
}
