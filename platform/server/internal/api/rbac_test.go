package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

type meResp struct {
	ID          int64    `json:"id"`
	IsSuper     bool     `json:"is_super"`
	Permissions []string `json:"permissions"`
	Roles       []struct {
		Code string `json:"code"`
	} `json:"roles"`
}

type menuItem struct {
	ID       int64  `json:"id"`
	ParentID *int64 `json:"parent_id"`
	Kind     string `json:"kind"`
	Title    string `json:"title"`
	Path     string `json:"path"`
	PageKey  string `json:"page_key"`
}

func decode[T any](t *testing.T, body []byte) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatalf("解析响应失败：%v\n%s", err, body)
	}
	return v
}

func pageKeys(ms []menuItem) []string {
	var out []string
	for _, m := range ms {
		if m.Kind == "page" {
			out = append(out, m.PageKey)
		}
	}
	return out
}

func TestRBAC(t *testing.T) {
	st := openTestStore(t)
	if _, err := api.Bootstrap(context.Background(), st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	// 再启动一次：权限同步与菜单种子必须幂等
	if _, err := api.Bootstrap(context.Background(), st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	var sawUsage atomic.Bool
	up := fakeUpstream(t, &sawUsage)
	defer up.Close()
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	ts := httptest.NewServer(api.New(st, box, api.Options{Upstream: up.Client()}, slog.New(slog.NewTextHandler(io.Discard, nil))).Handler())
	defer ts.Close()

	login := func(user, pw string) *client {
		c := newClient(t, ts.URL)
		code, body := c.do("POST", "/api/auth/login", map[string]string{"username": user, "password": pw}, nil)
		expect(t, "登录 "+user, code, 200, body)
		return c
	}
	admin := login("admin", "admin-password-123")

	// 登录响应本身就带角色与权限（与 /api/auth/me 同构），前端登录后不必再等一次 /me
	{
		c := newClient(t, ts.URL)
		code, body := c.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
		expect(t, "登录响应", code, 200, body)
		if m := decode[meResp](t, body); !m.IsSuper || len(m.Roles) != 1 || m.Roles[0].Code != "admin" || len(m.Permissions) == 0 {
			t.Fatalf("登录响应应带角色与权限：%s", body)
		}
	}

	// 超级管理员拥有全部权限与全部菜单
	_, body := admin.do("GET", "/api/auth/me", nil, nil)
	me := decode[meResp](t, body)
	if !me.IsSuper || !slices.Contains(me.Permissions, "roles.manage") || len(me.Roles) != 1 || me.Roles[0].Code != "admin" {
		t.Fatalf("超级管理员的 me 不对：%s", body)
	}
	_, body = admin.do("GET", "/api/me/menus", nil, nil)
	menus := decode[struct{ Menus []menuItem }](t, body).Menus
	if !slices.Contains(pageKeys(menus), "admin-roles") || !slices.Contains(pageKeys(menus), "admin-users") {
		t.Fatalf("超级管理员应看到全部菜单：%v", pageKeys(menus))
	}

	// 角色：额度管理员 = 查看用户 + 分配额度
	code, body := admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "quota-admin", "name": "额度管理员", "permissions": []string{"users.view", "quotas.manage"},
	}, nil)
	expect(t, "建角色", code, 201, body)
	quotaRole := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "x", "name": "坏代码"}, nil)
	expect(t, "角色代码太短", code, 400, body)
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "ghost", "name": "幽灵", "permissions": []string{"no.such"}}, nil)
	expect(t, "不存在的权限点", code, 400, body)

	// 不传 role_ids 时默认「员工」角色
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "eve", "password": "eve-password-1"}, nil)
	expect(t, "默认角色建用户", code, 201, body)
	eveID := decode[struct{ ID int64 }](t, body).ID
	eveAccess, err := st.UserAccess(t.Context(), eveID)
	if err != nil || !eveAccess.Has("llm.use") || eveAccess.Has("users.view") {
		t.Fatalf("员工默认权限不对：%v %v", eveAccess, err)
	}

	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "bob", "password": "bob-password-1", "role_ids": []int64{quotaRole}}, nil)
	expect(t, "建额度管理员", code, 201, body)
	bobID := decode[struct{ ID int64 }](t, body).ID
	bob := login("bob", "bob-password-1")
	code, body = bob.do("GET", "/api/admin/users", nil, nil)
	expect(t, "bob 列用户", code, 200, body)
	code, body = bob.do("PATCH", "/api/admin/users/"+itoa(bobID)+"/quota", map[string]any{"monthly_token_limit": 1000}, nil)
	expect(t, "bob 分配额度", code, 200, body)
	code, body = bob.do("POST", "/api/admin/users", map[string]any{"username": "mallory", "password": "mallory-pass-1"}, nil)
	expect(t, "bob 不能建用户", code, 403, body)
	// 只有「管理用户」权限的人也能建用户（拿默认角色），但不能指定角色
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "hr", "name": "人事", "permissions": []string{"users.manage"}}, nil)
	expect(t, "建人事角色", code, 201, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "hr1", "password": "hr1-password-1", "role_ids": []int64{decode[struct{ ID int64 }](t, body).ID}}, nil)
	expect(t, "建人事", code, 201, body)
	hr := login("hr1", "hr1-password-1")
	code, body = hr.do("POST", "/api/admin/users", map[string]any{"username": "newbie", "password": "newbie-pass-1"}, nil)
	expect(t, "人事用默认角色建用户", code, 201, body)
	code, body = hr.do("POST", "/api/admin/users", map[string]any{"username": "newbie2", "password": "newbie-pass-1", "role_ids": []int64{quotaRole}}, nil)
	expect(t, "人事不能指定角色", code, 403, body)
	code, body = bob.do("GET", "/api/admin/roles", nil, nil)
	expect(t, "bob 不能看角色", code, 403, body)
	_, body = bob.do("GET", "/api/me/menus", nil, nil)
	bobPages := pageKeys(decode[struct{ Menus []menuItem }](t, body).Menus)
	if !slices.Contains(bobPages, "admin-users") || slices.Contains(bobPages, "admin-roles") || slices.Contains(bobPages, "workbench") {
		t.Fatalf("bob 的菜单不对：%v", bobPages)
	}

	// 权限变更立即影响菜单
	code, body = admin.do("PATCH", "/api/admin/roles/"+itoa(quotaRole), map[string]any{"permissions": []string{"users.view", "quotas.manage", "audit.view"}}, nil)
	expect(t, "改角色权限", code, 200, body)
	_, body = bob.do("GET", "/api/me/menus", nil, nil)
	if !slices.Contains(pageKeys(decode[struct{ Menus []menuItem }](t, body).Menus), "admin-audit") {
		t.Fatal("角色加权限后应立即可见审计日志")
	}

	// 防提权：角色管理员只能授予自己拥有的权限
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{
		"code": "role-admin", "name": "角色管理员", "permissions": []string{"roles.manage", "users.view"},
	}, nil)
	expect(t, "建角色管理员", code, 201, body)
	roleAdminRole := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "viewer", "name": "只看用户", "permissions": []string{"users.view"}}, nil)
	expect(t, "建只读角色", code, 201, body)
	viewerRole := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "carol", "password": "carol-password-1", "role_ids": []int64{roleAdminRole}}, nil)
	expect(t, "建 carol", code, 201, body)
	carolID := decode[struct{ ID int64 }](t, body).ID
	carol := login("carol", "carol-password-1")

	code, body = carol.do("POST", "/api/admin/roles", map[string]any{"code": "sneaky", "name": "偷权", "permissions": []string{"providers.manage"}}, nil)
	expect(t, "不能建超出自己权限的角色", code, 403, body)
	_, body = admin.do("GET", "/api/admin/roles", nil, nil)
	var superRole, memberRole int64
	for _, r := range decode[struct {
		Roles []struct {
			ID   int64
			Code string
		}
	}](t, body).Roles {
		switch r.Code {
		case "admin":
			superRole = r.ID
		case "member":
			memberRole = r.ID
		}
	}
	code, body = carol.do("PUT", "/api/admin/users/"+itoa(carolID)+"/roles", map[string]any{"role_ids": []int64{roleAdminRole, superRole}}, nil)
	expect(t, "不能给自己超级管理员", code, 403, body)
	code, body = carol.do("PUT", "/api/admin/users/"+itoa(carolID)+"/roles", map[string]any{"role_ids": []int64{roleAdminRole, memberRole}}, nil)
	expect(t, "不能授予含自己没有权限的角色", code, 403, body)
	code, body = carol.do("PATCH", "/api/admin/roles/"+itoa(quotaRole), map[string]any{"name": "改名"}, nil)
	expect(t, "不能改有自己没有权限的角色", code, 403, body)
	code, body = carol.do("PUT", "/api/admin/users/"+itoa(bobID)+"/roles", map[string]any{"role_ids": []int64{viewerRole}}, nil)
	expect(t, "不能改权限比自己大的用户", code, 403, body)
	code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": "dan", "password": "dan-password-12", "role_ids": []int64{}}, nil)
	expect(t, "建无角色用户", code, 201, body)
	danID := decode[struct{ ID int64 }](t, body).ID
	code, body = carol.do("PUT", "/api/admin/users/"+itoa(danID)+"/roles", map[string]any{"role_ids": []int64{viewerRole}}, nil)
	expect(t, "可以授予自己权限范围内的角色", code, 200, body)

	// 最后一个超级管理员不能被取消或禁用
	code, body = admin.do("PUT", "/api/admin/users/"+itoa(me.ID)+"/roles", map[string]any{"role_ids": []int64{}}, nil)
	expect(t, "取消最后一个超级管理员", code, 400, body)
	code, body = admin.do("DELETE", "/api/admin/roles/"+itoa(superRole), nil, nil)
	expect(t, "删除内置角色", code, 409, body)

	// 没有「调用大模型」权限的用户，key 调网关被拒
	code, body = admin.do("POST", "/api/admin/providers", map[string]any{"name": "up", "base_url": up.URL, "api_key": upstreamSecret, "models": []string{"deepseek-chat"}}, nil)
	expect(t, "建上游", code, 201, body)
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(danID)+"/quota", map[string]any{"monthly_token_limit": nil}, nil)
	expect(t, "给 dan 不限额", code, 200, body)
	code, body = admin.do("POST", "/api/admin/keys", map[string]any{"user_id": danID, "name": "dan"}, nil)
	expect(t, "给 dan 发 key", code, 201, body)
	danKey := decode[struct{ Key string }](t, body).Key
	gw := newClient(t, ts.URL)
	chat := func() (int, []byte) {
		return gw.do("POST", "/v1/chat/completions", map[string]any{"model": "deepseek-chat", "messages": []map[string]string{{"role": "user", "content": "hi"}}},
			map[string]string{"Authorization": "Bearer " + danKey})
	}
	code, body = chat()
	expect(t, "无 llm.use 调网关", code, 403, body)
	code, body = admin.do("POST", "/api/admin/roles", map[string]any{"code": "llm-user", "name": "可调模型", "permissions": []string{"llm.use"}}, nil)
	expect(t, "建可调模型角色", code, 201, body)
	llmRole := decode[struct{ ID int64 }](t, body).ID
	code, body = admin.do("PUT", "/api/admin/users/"+itoa(danID)+"/roles", map[string]any{"role_ids": []int64{viewerRole, llmRole}}, nil)
	expect(t, "授予 llm.use", code, 200, body)
	code, body = chat()
	expect(t, "有 llm.use 调网关", code, 200, body)

	code, body = admin.do("POST", "/api/admin/menus", map[string]any{"title": "新菜单"}, nil)
	expect(t, "菜单使用产品定义", code, 404, body)
	code, body = admin.do("DELETE", "/api/admin/permissions/llm.use", nil, nil)
	expect(t, "内置权限点不能删", code, 409, body)
}
