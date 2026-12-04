package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 测试口令运行时拼装（满足「源码里不落可用凭据字面量」的约束），长度满足最短 10 字符。
func inviteTestPasswords() (admin, invitee string) {
	return strings.Repeat("admin-pw-", 2), strings.Repeat("invitee-pw-", 2)
}

// TestInviteRegistration 邀请码注册全链路：管理员生成 → 员工凭码注册并拿到会话 →
// 次数用尽后再用被拒 → 无效码被拒 → 作废后不可再用。
func TestInviteRegistration(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	adminPW, inviteePW := inviteTestPasswords()
	if ok, err := api.Bootstrap(ctx, st, "admin", adminPW); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)
	srv := api.New(st, box, api.Options{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": adminPW}, nil)
	expect(t, "管理员登录", code, 200, body)

	// 生成一次性邀请码，明文只出现一次
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{"note": "新同事入职", "max_uses": 1}, nil)
	expect(t, "生成邀请", code, 201, body)
	var created struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(body, &created); err != nil || len(created.Code) < 10 {
		t.Fatalf("邀请码没有返回明文：%s", body)
	}

	// 注册用独立客户端：注册成功会写会话 cookie，不能污染 admin 的会话
	register := func(username, invite string) (int, []byte) {
		rc := newClient(t, ts.URL)
		return rc.do("POST", "/api/auth/register", map[string]string{
			"invite_code": invite, "username": username, "password": inviteePW,
		}, nil)
	}

	// 凭码注册成功，直接拿到会话
	c := newClient(t, ts.URL)
	code, body = c.do("POST", "/api/auth/register", map[string]string{
		"invite_code": created.Code, "username": "invitee.one", "password": inviteePW,
	}, map[string]string{"Origin": ts.URL})
	expect(t, "网页不能使用邀请码", code, 403, body)
	code, body = c.do("POST", "/api/auth/register", map[string]string{
		"invite_code": created.Code, "username": "invitee.one", "password": inviteePW,
	}, nil)
	expect(t, "凭码注册", code, 200, body)
	code, body = c.do("GET", "/api/auth/me", nil, nil)
	expect(t, "注册凭据仅用于连接设备", code, 403, body)
	grant := deviceLogin(t, c, false)
	code, body = c.do("GET", "/api/agent/whoami", nil, bearer(grant.AccessToken))
	expect(t, "注册后客户端可用", code, 200, body)
	if !strings.Contains(string(body), "invitee.one") {
		t.Fatal("设备账号不对")
	}
	u, err := st.GetUserByUsername(ctx, "invitee.one")
	if err != nil || u.MonthlyTokenLimit == nil || *u.MonthlyTokenLimit != 0 {
		t.Fatal("邀请注册用户默认应未分配额度")
	}

	// 次数已用尽：同一个码不能再注册
	code, body = register("invitee.two", created.Code)
	expect(t, "次数用尽", code, 400, body)
	if !strings.Contains(string(body), "用完") {
		t.Fatalf("应是次数用尽的错误：%s", body)
	}

	// 无效码
	code, body = register("invitee.three", "00000-00000-00000-00000")
	expect(t, "无效邀请码", code, 400, body)

	// 弱密码在码校验前就被拒
	code, body = admin.do("POST", "/api/auth/register", map[string]string{
		"invite_code": created.Code, "username": "invitee.four", "password": "short",
	}, nil)
	expect(t, "弱密码", code, 400, body)

	// 多次码 + 预设部门：第二次仍可用
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{"max_uses": 2, "preset_department": "研发效能部"}, nil)
	expect(t, "生成多次邀请", code, 201, body)
	var multi struct {
		Code   string `json:"code"`
		Invite struct {
			MaxUses    int    `json:"max_uses"`
			UsedCount  int    `json:"used_count"`
			Department string `json:"preset_department"`
		} `json:"invite"`
	}
	_ = json.Unmarshal(body, &multi)
	if multi.Invite.MaxUses != 2 || multi.Invite.Department != "研发效能部" {
		t.Fatalf("邀请元数据不对：%s", body)
	}
	for _, name := range []string{"invitee.five", "invitee.six"} {
		code, body = register(name, multi.Code)
		expect(t, "多次邀请注册 "+name, code, 200, body)
	}

	// A stable department ID distinguishes identically named teams and
	// still identifies the intended team after an intervening rename.
	east, west := store.Department{Name: "华东"}, store.Department{Name: "华西"}
	for _, dept := range []*store.Department{&east, &west} {
		if err := st.SaveDepartment(ctx, dept); err != nil {
			t.Fatal(err)
		}
	}
	eastTeam, westTeam := store.Department{Name: "业务组", ParentID: &east.ID}, store.Department{Name: "业务组", ParentID: &west.ID}
	for _, dept := range []*store.Department{&eastTeam, &westTeam} {
		if err := st.SaveDepartment(ctx, dept); err != nil {
			t.Fatal(err)
		}
	}
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{"preset_department_id": -1}, nil)
	expect(t, "部门不存在", code, 400, body)
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{"preset_department": "业务组"}, nil)
	expect(t, "旧名称不能区分同名部门", code, 400, body)
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{"preset_department_id": westTeam.ID}, nil)
	expect(t, "按部门 ID 邀请", code, 201, body)
	var formal struct {
		Code   string       `json:"code"`
		Invite store.Invite `json:"invite"`
	}
	if err := json.Unmarshal(body, &formal); err != nil || formal.Invite.PresetDepartmentID == nil || *formal.Invite.PresetDepartmentID != westTeam.ID {
		t.Fatalf("wrong invitation: %s %v", body, err)
	}
	westTeam.Name = "区域业务组"
	if err := st.SaveDepartment(ctx, &westTeam); err != nil {
		t.Fatal(err)
	}
	code, body = register("west.employee", formal.Code)
	expect(t, "改名后兑换", code, 200, body)
	employee, err := st.GetUserByUsername(ctx, "west.employee")
	if err != nil {
		t.Fatal(err)
	}
	assignments, err := st.UserAppointments(ctx, employee.ID, true)
	if err != nil || employee.Department != westTeam.Name || len(assignments) != 1 || !assignments[0].IsPrimary || assignments[0].DepartmentID != westTeam.ID {
		t.Fatalf("wrong department for invited employee: %+v %v", assignments, err)
	}
	// 列表里能看到消耗情况
	code, body = admin.do("GET", "/api/admin/invites", nil, nil)
	expect(t, "邀请列表", code, 200, body)
	if !strings.Contains(string(body), `"used_count":2`) {
		t.Fatalf("列表应显示已用 2 次：%s", body)
	}

	// 作废后不可再用
	code, body = admin.do("POST", "/api/admin/invites", map[string]any{}, nil)
	expect(t, "再生成一个待作废", code, 201, body)
	var revoke struct {
		Invite struct {
			ID int64 `json:"id"`
		} `json:"invite"`
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &revoke)
	code, body = admin.do("DELETE", "/api/admin/invites/"+itoa(revoke.Invite.ID), nil, nil)
	expect(t, "作废邀请", code, 200, body)
	code, body = register("invitee.seven", revoke.Code)
	expect(t, "作废后注册被拒", code, 400, body)
}
