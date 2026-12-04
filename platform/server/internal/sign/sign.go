// Package sign 实现「AK/SK 请求签名」连接鉴权里的模板引擎：把管理员配置的
// 签名串/请求头模板渲染成最终值。这是承接层鉴权轴的通用机制——协议知识（哪些
// 头、按什么顺序拼）全部在配置里，引擎只认识一小组合令安全的记号。
//
// 记号语法（两个花括号，内部不允许嵌套）：
//
//	{{method}} {{path}} {{query}} {{body}} {{secret}} {{nonce32}} {{ts_ms}} {{session}}
//	{{user.id}} {{user.username}} {{user.name}} {{user.department}}
//	{{sm3hex(body)}} {{sha256hex(body)}} {{hmacsha256hex(body)}}
//	{{sha256hex(json([method,path,query]))[:32]}}   ← 函数支持 json 数组实参与 [:N] 截断
//
// 设计边界：函数与实参是封闭枚举，不做表达式求值——配置由管理员录入，
// 能力越强攻击面越大（见 docs/design/2026-11-17-upstream-adapter-layer.md §5）。
package sign

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tjfoc/gmsm/sm3"
)

// Vars 是模板可引用的全部上下文。Body 是实际发送的原始字节（nil 视为空）。
type Vars struct {
	Method  string
	Path    string // 不含查询串的请求路径
	Query   string // 原始查询串（保持编码与顺序，不含 ?）
	Body    []byte
	Secret  string
	User    map[string]string
	Session string            // 平台派生的稳定会话 ID（按员工）
	Header  http.Header       // 已设置的请求头，供模板互相引用（如签名串里拼 x-app-id 的值）
	Extra   map[string]string // 连接配置里的静态变量（预留：app_id 之类的自定义键）
	// Sample 为 true 时仅用于保存阶段语法试渲染，允许引用任意合法的 {{user.field.<key>}} 扩展字段。
	Sample bool
	// StrictUserVars 为 true 时，模板中引用的任何 {{user.*}} 变量若解析为空字符串，直接报错阻断（Fail-Closed），
	// 防止向老系统发送空筛选条件（如 empNo=""）导致越权查出全公司数据。
	StrictUserVars bool
}

// ErrEmptyUserVar 表示模板引用的员工隔离属性为空，网关按 Fail-Closed 拦截。
var ErrEmptyUserVar = errors.New("员工缺少必填隔离属性")

// Render 渲染模板。未知记号、语法错误都报错——宁可失败也不静默产出错误签名。
func Render(tpl string, v Vars) (string, error) {
	var b strings.Builder
	for {
		i := strings.Index(tpl, "{{")
		if i < 0 {
			b.WriteString(tpl)
			return b.String(), nil
		}
		j := strings.Index(tpl[i:], "}}")
		if j < 0 {
			return "", fmt.Errorf("模板记号未闭合：%s", tpl[i:])
		}
		b.WriteString(tpl[:i])
		token := strings.TrimSpace(tpl[i+2 : i+j])
		val, err := eval(token, v)
		if err != nil {
			return "", err
		}
		b.WriteString(val)
		tpl = tpl[i+j+2:]
	}
}

func eval(token string, v Vars) (string, error) {
	// 函数记号：name(arg)[:N]——先剥掉可选的截断后缀再识别形态，后缀在 evalFunc 里重新解析
	if k := strings.LastIndex(token, "["); k > 0 && strings.HasSuffix(token, "]") {
		if sliceOK(token[k:]) {
			if fn := funcName(token[:k]); fn != "" {
				return evalFunc(token, fn, v)
			}
		}
	}
	if fn := funcName(token); fn != "" {
		return evalFunc(token, fn, v)
	}
	switch token {
	case "method":
		return v.Method, nil
	case "path":
		return v.Path, nil
	case "query":
		return v.Query, nil
	case "body":
		return string(v.Body), nil
	case "secret":
		return v.Secret, nil
	case "nonce32":
		return nonce32(), nil
	case "ts_ms":
		return fmt.Sprintf("%d", time.Now().UnixMilli()), nil
	case "session":
		return v.Session, nil
	}
	if strings.HasPrefix(token, "user.") {
		attr := strings.TrimPrefix(token, "user.")
		if val, ok := v.User[attr]; ok {
			if v.StrictUserVars && !v.Sample && strings.TrimSpace(val) == "" {
				return "", fmt.Errorf("%w：%s", ErrEmptyUserVar, token)
			}
			return val, nil
		}
		if strings.HasPrefix(attr, "field.") {
			fk := strings.TrimPrefix(attr, "field.")
			if isValidFieldKey(fk) {
				if v.Sample {
					return "sample-" + fk, nil
				}
				if v.StrictUserVars {
					return "", fmt.Errorf("%w：%s", ErrEmptyUserVar, token)
				}
				return "", nil
			}
		}
		return "", fmt.Errorf("模板记号 %q：没有这个用户属性", token)
	}
	if val, ok := v.Extra[token]; ok {
		return val, nil
	}
	if vals := v.Header.Values(token); len(vals) > 0 {
		return vals[0], nil
	}
	return "", fmt.Errorf("未知模板记号 %q", token)
}

var funcNames = map[string]bool{"sm3hex": true, "sha256hex": true, "hmacsha256hex": true}

func isValidFieldKey(s string) bool {
	if s == "" || len(s) > 96 || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9') && r != '_' && r != '-' && r != '.' && r != '/' {
			return false
		}
	}
	return true
}

// parseSlice 识别形如 "[:32]" 的截断后缀，返回 N。
func parseSlice(s string) (int, bool) {
	if len(s) < 4 || s[0] != '[' || s[len(s)-1] != ']' || s[1] != ':' {
		return 0, false
	}
	n, err := strconv.Atoi(s[2 : len(s)-1])
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// sliceOK 是 parseSlice 的布尔形式，供形态识别用。
func sliceOK(s string) bool {
	_, ok := parseSlice(s)
	return ok
}

// funcName 识别「函数(实参)」形态；纯变量记号返回空。
func funcName(token string) string {
	i := strings.Index(token, "(")
	if i <= 0 || !strings.HasSuffix(token, ")") {
		return ""
	}
	name := token[:i]
	if funcNames[name] {
		return name
	}
	return ""
}

func evalFunc(token, fn string, v Vars) (string, error) {
	// 可选截断后缀 [:N]
	slice := 0
	body := token
	if k := strings.LastIndex(token, "["); k > 0 && strings.HasSuffix(token, "]") {
		if n, ok := parseSlice(token[k:]); ok {
			slice = n
			body = token[:k]
		}
	}
	i := strings.Index(body, "(")
	arg := strings.TrimSpace(body[i+1 : len(body)-1])

	var input []byte
	switch arg {
	case "body":
		input = v.Body
	case "json([method,path,query])":
		raw, err := json.Marshal([]string{v.Method, v.Path, v.Query})
		if err != nil {
			return "", err
		}
		input = raw
	default:
		return "", fmt.Errorf("函数 %s 不支持实参 %q（只支持 body 与 json([method,path,query])）", fn, arg)
	}

	var sum string
	switch fn {
	case "sm3hex":
		sum = hex.EncodeToString(sm3.Sm3Sum(input))
	case "sha256hex":
		sum = hex.EncodeToString(func() []byte { h := sha256.Sum256(input); return h[:] }())
	case "hmacsha256hex":
		mac := hmac.New(sha256.New, []byte(v.Secret))
		mac.Write(input)
		sum = hex.EncodeToString(mac.Sum(nil))
	}
	if slice > 0 && slice <= len(sum) {
		sum = sum[:slice]
	}
	return sum, nil
}

const nonceDigits = "0123456789abcdefghijklmnopqrstuvwxyz"

// nonce32 用 crypto/rand：nonce 承担防重放职责，可预测即失效。
func nonce32() string {
	b := make([]byte, 32)
	for i := range b {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(nonceDigits))))
		if err != nil {
			// crypto/rand 失败在本平台视为不可继续：签名 nonce 退化成可预测值会打开重放窗口
			panic(fmt.Sprintf("生成 nonce 失败：%v", err))
		}
		b[i] = nonceDigits[n.Int64()]
	}
	return string(b)
}

// HeaderValues 把 headers 模板表整体渲染成请求头值。渲染顺序按 key 排序，
// 保证同配置结果确定；一个头的模板可以引用另一个已渲染的头（按排序，声明在前才可见，
// 避免循环）。
func HeaderValues(tpls map[string]string, v Vars) (map[string]string, error) {
	keys := make([]string, 0, len(tpls))
	for k := range tpls {
		keys = append(keys, k)
	}
	// 简单排序：签名结果头（引用其他头）应最后渲染；调用方把 sign 头单独传，不放进 tpls
	sortStrings(keys)
	out := make(map[string]string, len(tpls))
	h := http.Header{}
	for _, k := range keys {
		val, err := Render(tpls[k], mergeVars(v, h))
		if err != nil {
			return nil, fmt.Errorf("请求头 %s：%w", k, err)
		}
		h.Set(k, val)
		out[k] = val
	}
	return out, nil
}

func mergeVars(v Vars, h http.Header) Vars {
	if v.Header == nil {
		v.Header = h
	}
	return v
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

// ErrEmptySecret 供调用方区分「没配密钥」与「配置错误」。
var ErrEmptySecret = errors.New("签名连接缺少密钥（secret）")

// ApplyDigest 对渲染后的签名串做最终摘要。name：none（默认，原文直出）/ sm3 / sha256 /
// hmac-sm3 / hmac-sha256（后两者以密钥为 key）。AK/SK 签名两种主流形态：
// 模板直出（GitHub Webhook 风格 {{hmacsha256hex(body)}}）与「拼串再摘要」（如 SM3(拼接串)）。
func ApplyDigest(name, input, secret string) (string, error) {
	switch name {
	case "", "none":
		return input, nil
	case "sm3":
		return hex.EncodeToString(sm3.Sm3Sum([]byte(input))), nil
	case "sha256":
		h := sha256.Sum256([]byte(input))
		return hex.EncodeToString(h[:]), nil
	case "hmac-sm3":
		mac := hmac.New(sm3.New, []byte(secret))
		mac.Write([]byte(input))
		return hex.EncodeToString(mac.Sum(nil)), nil
	case "hmac-sha256":
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(input))
		return hex.EncodeToString(mac.Sum(nil)), nil
	default:
		return "", fmt.Errorf("未知摘要算法 %q", name)
	}
}
