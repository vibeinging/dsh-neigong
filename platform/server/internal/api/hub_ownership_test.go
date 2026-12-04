package api_test

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// TestAssetOwnership 资产归属与维护人（docs/design/2026-11-16-asset-ownership.md）：
// A 建资产（默认个人 + 维护人=A）→ B 不在维护人改版本被拒 → A 把 B 加进维护人 →
// B 能发版本 → 移交部门（个人资产 owner 本人可）→ 部门资产 A 再移交被拒（非管理员）→
// 管理员移交成功 → 禁用 B 后 B 从维护人里消失。
func TestAssetOwnership(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "管理员登录", code, 200, body)

	// alice、bob 都是普通员工（默认角色带 portal.view 与 registry.publish）
	login := func(name string) (*client, store.User) {
		t.Helper()
		code, body = admin.do("POST", "/api/admin/users", map[string]any{"username": name, "password": name + "-password-1", "department": "研发效能部"}, nil)
		expect(t, "建用户 "+name, code, 201, body)
		u := decodeAs[store.User](t, body)
		grantTestConsoleRead(t, st, u.ID)
		c := newClient(t, ts.URL)
		code, body = c.do("POST", "/api/auth/login", map[string]string{"username": name, "password": name + "-password-1"}, nil)
		expect(t, name+" 登录", code, 200, body)
		return c, u
	}
	alice, aliceUser := login("alice")
	bob, bobUser := login("bob")

	skillSpec := func(title string) map[string]any {
		return map[string]any{"title": title, "description": "差旅与报销标准", "when_to_use": "员工问报销时", "body": "住宿每晚 1300 元以内。"}
	}
	newVersion := func(c *client, id int64, title string) (int, []byte) {
		return c.do("POST", fmt.Sprintf("/api/hub/%d/versions", id), map[string]any{"spec": skillSpec(title)}, nil)
	}
	ownership := func(c *client, id int64, req map[string]any) (int, []byte) {
		return c.do("PUT", fmt.Sprintf("/api/hub/%d/ownership", id), req, nil)
	}
	detail := func(c *client, id int64) store.Asset {
		t.Helper()
		code, body := c.do("GET", fmt.Sprintf("/api/hub/%d", id), nil, nil)
		expect(t, "读详情", code, 200, body)
		return decodeAs[struct{ Asset store.Asset }](t, body).Asset
	}

	// ---- A 建资产：默认个人归属，维护人 = [A] ----
	code, body = alice.do("POST", "/api/hub", map[string]any{"kind": "skill", "slug": "expense-rules", "spec": skillSpec("报销制度")}, nil)
	expect(t, "A 提交技能", code, 201, body)
	assetID := decodeAs[struct{ Asset store.Asset }](t, body).Asset.ID
	got := detail(alice, assetID)
	if got.OwnerKind != "user" || got.OwnerDept != "" {
		t.Fatalf("新建资产应默认个人归属：%+v", got)
	}
	if len(got.Maintainers) != 1 || got.Maintainers[0] != aliceUser.ID {
		t.Fatalf("新建资产的维护人应为 [创建人]：%+v", got.Maintainers)
	}

	// ---- B 不在维护人：改版本被拒，也改不了归属 ----
	code, body = newVersion(bob, assetID, "报销制度 v2")
	expect(t, "非维护人发版本被拒", code, 403, body)
	code, body = ownership(bob, assetID, map[string]any{"maintainers": []int64{aliceUser.ID, bobUser.ID}})
	expect(t, "非维护人改维护人被拒", code, 403, body)

	// ---- 列表/详情输出维护人信息与 can_maintain ----
	code, body = bob.do("GET", fmt.Sprintf("/api/hub/%d", assetID), nil, nil)
	expect(t, "B 看不到别人的资产", code, 404, body)
	code, body = alice.do("GET", fmt.Sprintf("/api/hub/%d", assetID), nil, nil)
	expect(t, "A 读详情", code, 200, body)
	item := decodeAs[struct {
		Asset struct {
			store.Asset
			MaintainerNames []string `json:"maintainer_names"`
			CanMaintain     bool     `json:"can_maintain"`
		} `json:"asset"`
	}](t, body)
	if len(item.Asset.Maintainers) != 1 || len(item.Asset.MaintainerNames) != 1 ||
		item.Asset.MaintainerNames[0] != "alice" || !item.Asset.CanMaintain {
		t.Fatalf("详情应带维护人 id/名字与 can_maintain：%s", body)
	}

	// ---- A（个人资产 owner）把 B 加进维护人 ----
	code, body = ownership(alice, assetID, map[string]any{"maintainers": []int64{aliceUser.ID, bobUser.ID, bobUser.ID}})
	expect(t, "A 加维护人", code, 200, body)
	got = detail(alice, assetID)
	if len(got.Maintainers) != 2 { // 重复的 bob 应去重
		t.Fatalf("维护人应为去重后的 [alice, bob]：%+v", got.Maintainers)
	}

	// ---- B 现在能发版本 ----
	code, body = newVersion(bob, assetID, "报销制度 v2")
	expect(t, "维护人发版本", code, 201, body)

	// ---- 校验入参：dept 要带部门、维护人不能清空 ----
	code, body = ownership(alice, assetID, map[string]any{"owner_kind": "dept"})
	expect(t, "dept 缺部门", code, 400, body)
	code, body = ownership(alice, assetID, map[string]any{"maintainers": []int64{}})
	expect(t, "维护人清空", code, 400, body)

	// ---- A 把个人资产自愿移交给部门 ----
	code, body = ownership(alice, assetID, map[string]any{"owner_kind": "dept", "owner_dept": "研发效能部"})
	expect(t, "个人资产 owner 移交部门", code, 200, body)
	got = detail(admin, assetID)
	if got.OwnerKind != "dept" || got.OwnerDept != "研发效能部" {
		t.Fatalf("移交后应归属部门：%+v", got)
	}

	// ---- 部门资产的移交（改部门或改回个人）只有管理员 ----
	code, body = ownership(alice, assetID, map[string]any{"owner_kind": "dept", "owner_dept": "财务部"})
	expect(t, "非管理员移交部门资产被拒", code, 403, body)
	code, body = ownership(alice, assetID, map[string]any{"owner_kind": "user"})
	expect(t, "非管理员把部门资产改回个人被拒", code, 403, body)
	// 部门资产的维护人还能改维护人（归属方=现有维护人）
	code, body = ownership(bob, assetID, map[string]any{"maintainers": []int64{aliceUser.ID, bobUser.ID}})
	expect(t, "维护人改维护人", code, 200, body)

	// ---- 管理员移交成功（部门→个人）----
	code, body = ownership(admin, assetID, map[string]any{"owner_kind": "user"})
	expect(t, "管理员移交", code, 200, body)
	got = detail(admin, assetID)
	if got.OwnerKind != "user" || got.OwnerDept != "" {
		t.Fatalf("管理员移交回个人后：%+v", got)
	}

	// ---- 禁用 B：B 从所有资产的维护人里消失 ----
	code, body = admin.do("PATCH", "/api/admin/users/"+itoa(bobUser.ID), map[string]any{"disabled": true}, nil)
	expect(t, "禁用 B", code, 200, body)
	got = detail(admin, assetID)
	if len(got.Maintainers) != 1 || got.Maintainers[0] != aliceUser.ID {
		t.Fatalf("禁用后维护人应只剩 alice：%+v", got.Maintainers)
	}
}
