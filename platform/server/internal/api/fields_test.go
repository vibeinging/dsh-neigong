package api_test

import (
	"fmt"
	"strings"
	"testing"
)

// 扩展字段和访问规则：字段与规则的增删改、用户字段值的填写与保护，以及 explain / simulate 讲清用户这一侧。
// （知识库移除后，字段规则不再有文档出口可拦；这里测定义、值与试算本身。）
func TestFieldAccessRules(t *testing.T) {
	f := newSvcFixture(t)
	admin := f.admin
	alice, _ := f.user("alice")
	_, _ = f.user("bob")

	mkField := func(object, key string) int64 {
		code, body := admin.do("POST", "/api/admin/fields", map[string]any{"object": object, "key": key, "label": "等级", "type": "level", "options": []string{"普通", "重要", "核心"}, "access": true}, nil)
		expect(t, "建字段 "+object, code, 201, body)
		return decodeAs[struct{ ID int64 }](t, body).ID
	}
	mkField("document", "level")
	mkField("user", "level")
	code, body := admin.do("POST", "/api/admin/fields", map[string]any{"object": "document", "key": "note", "label": "备注", "type": "text", "access": true}, nil)
	expect(t, "文本字段不能用于访问控制", code, 400, body)

	code, body = admin.do("GET", "/api/admin/users", nil, nil)
	users := decodeAs[struct {
		Users []struct {
			ID       int64
			Username string
		}
	}](t, body)
	ids := map[string]int64{}
	for _, u := range users.Users {
		ids[u.Username] = u.ID
	}
	if ids["alice"] == 0 {
		t.Fatalf("没找到 alice：%s", body)
	}

	set := func(c *client, object string, id int64, vals map[string]any, want int) {
		t.Helper()
		code, body := c.do("PUT", fmt.Sprintf("/api/fields/%s/%d", object, id), map[string]any{"values": vals}, nil)
		expect(t, "改字段值", code, want, body)
	}
	// 员工本人不能改自己的用于访问控制的字段；管理员能改
	set(alice, "user", ids["alice"], map[string]any{"level": "核心"}, 403)
	set(admin, "user", ids["alice"], map[string]any{"level": "核心"}, 200)
	// 枚举外的值进不来
	set(admin, "user", ids["alice"], map[string]any{"level": "绝密"}, 400)
	// 没有这个字段
	set(admin, "user", ids["alice"], map[string]any{"nope": "x"}, 400)

	code, body = admin.do("GET", fmt.Sprintf("/api/fields/user/%d", ids["alice"]), nil, nil)
	expect(t, "看字段值", code, 200, body)
	if !strings.Contains(string(body), `"核心"`) {
		t.Fatalf("alice 的等级应是核心：%s", body)
	}

	code, body = admin.do("POST", "/api/admin/access-rules", map[string]any{"name": "按等级", "enabled": true, "op": "level_gte", "user_field": "level", "doc_field": "level", "missing": "deny"}, nil)
	expect(t, "建规则", code, 201, body)
	ruleID := decodeAs[struct{ ID int64 }](t, body).ID
	code, body = admin.do("POST", "/api/admin/access-rules", map[string]any{"name": "按等级", "enabled": false, "op": "level_gte", "user_field": "level", "doc_field": "level"}, nil)
	expect(t, "规则名不能重复", code, 409, body)

	// explain：bob 没填等级会有 warn，alice 填了核心是 ok
	code, body = admin.do("POST", "/api/admin/access/explain", map[string]any{"user": "alice"}, nil)
	expect(t, "explain", code, 200, body)
	ex := decodeAs[struct {
		Steps []struct{ Stage, Result, Reason string }
	}](t, body)
	if len(ex.Steps) == 0 {
		t.Fatalf("explain 没有步骤：%s", body)
	}
	code, body = admin.do("POST", "/api/admin/access/explain", map[string]any{"user": "bob"}, nil)
	expect(t, "explain bob", code, 200, body)
	if !strings.Contains(string(body), "没有填") {
		t.Fatalf("bob 没填等级应提示：%s", body)
	}

	// simulate：试算一份还没应用的配置
	code, body = admin.do("POST", "/api/admin/access/simulate", map[string]any{"users": []string{"bob", "alice"}, "config": map[string]any{
		"fields": []map[string]any{
			{"object": "document", "key": "level", "label": "等级", "type": "level", "options": []string{"普通", "重要", "核心"}, "access": true},
			{"object": "user", "key": "level", "label": "等级", "type": "level", "options": []string{"普通", "重要", "核心"}, "access": true}},
		"rules": []map[string]any{{"name": "按等级", "enabled": true, "op": "level_gte", "user_field": "level", "doc_field": "level", "missing": "open"}},
	}}, nil)
	expect(t, "simulate", code, 200, body)
	sim := decodeAs[struct {
		Rows []struct {
			User string
		}
	}](t, body)
	if len(sim.Rows) != 2 {
		t.Fatalf("simulate 应有两行：%s", body)
	}
	// 试算不改任何东西
	code, body = admin.do("GET", "/api/admin/fields", nil, nil)
	expect(t, "字段列表", code, 200, body)
	if strings.Contains(string(body), `"missing":"open"`) {
		t.Fatalf("试算不该生效：%s", body)
	}

	// 被规则用到的字段不能删、不能关掉访问控制
	code, body = admin.do("GET", "/api/admin/fields", nil, nil)
	docField := int64(0)
	for _, fd := range decodeAs[struct {
		Fields []struct {
			ID     int64
			Object string
		}
	}](t, body).Fields {
		if fd.Object == "document" {
			docField = fd.ID
		}
	}
	code, body = admin.do("DELETE", fmt.Sprintf("/api/admin/fields/%d", docField), nil, nil)
	expect(t, "删被规则用到的字段", code, 409, body)
	code, body = admin.do("PATCH", fmt.Sprintf("/api/admin/fields/%d", docField), map[string]any{"access": false}, nil)
	expect(t, "关掉访问控制", code, 409, body)
	// 停用规则后字段就能删了
	code, body = admin.do("PUT", fmt.Sprintf("/api/admin/access-rules/%d", ruleID), map[string]any{"name": "按等级", "enabled": false, "op": "level_gte", "user_field": "level", "doc_field": "level"}, nil)
	expect(t, "停用规则", code, 200, body)
	code, body = admin.do("DELETE", fmt.Sprintf("/api/admin/access-rules/%d", ruleID), nil, nil)
	expect(t, "删规则", code, 204, body)
	code, body = admin.do("DELETE", fmt.Sprintf("/api/admin/fields/%d", docField), nil, nil)
	expect(t, "删字段", code, 204, body)
}
