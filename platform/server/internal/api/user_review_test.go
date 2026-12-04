package api_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

func TestUserRolePolicyOnCreationAndInvites(t *testing.T) {
	f := newPrincipalFixture(t)
	ctx := context.Background()
	password := strings.Repeat("review-", 2)
	createRole := func(name string) int64 {
		code, body := f.admin.do("POST", "/api/admin/roles", map[string]any{
			"code": name, "name": name, "permissions": []string{rbac.UsersManage},
		}, nil)
		expect(t, "创建角色", code, http.StatusCreated, body)
		return decode[store.Role](t, body).ID
	}
	first, second := createRole("review-first"), createRole("review-second")
	super, err := f.st.GetRoleByCode(ctx, rbac.RoleSuper)
	if err != nil {
		t.Fatal(err)
	}
	code, body := f.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "review-approver", "password": password, "role_ids": []int64{super.ID},
	}, nil)
	expect(t, "创建审批人", code, http.StatusCreated, body)
	code, body = f.admin.do("POST", "/api/admin/invites", map[string]any{"preset_role_ids": []int64{first}}, nil)
	expect(t, "创建旧邀请", code, http.StatusCreated, body)
	oldInvite := decode[struct{ Code string }](t, body).Code

	code, body = f.admin.do("PUT", "/api/admin/policy", map[string]any{
		"exclusive": [][]string{{"review-first", "review-second"}}, "dual_approval": []string{"roles.assign"},
	}, nil)
	expect(t, "开启互斥和双人审批", code, http.StatusOK, body)

	code, body = f.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "review-conflict", "password": password, "role_ids": []int64{first, second},
	}, nil)
	expect(t, "建号时拒绝互斥角色", code, http.StatusForbidden, body)
	code, body = f.admin.do("POST", "/api/admin/invites", map[string]any{"preset_role_ids": []int64{first, second}}, nil)
	expect(t, "邀请拒绝互斥角色", code, http.StatusForbidden, body)
	code, body = f.admin.do("POST", "/api/admin/invites", map[string]any{"preset_role_ids": []int64{first}}, nil)
	expect(t, "邀请拒绝需要审批的管理角色", code, http.StatusForbidden, body)

	employee := newClient(t, f.ts.URL)
	code, body = employee.do("POST", "/api/auth/register", map[string]string{
		"username": "review-invite", "password": password, "invite_code": oldInvite,
	}, nil)
	expect(t, "旧邀请码按当前审批规则校验", code, http.StatusForbidden, body)
	invites, err := f.st.ListInvites(ctx)
	if err != nil || len(invites) != 1 || invites[0].UsedCount != 0 {
		t.Fatalf("失败注册不应消耗邀请码：%v, %v", invites, err)
	}

	code, body = f.admin.do("POST", "/api/admin/users", map[string]any{
		"username": "review-pending", "password": password, "role_ids": []int64{first},
	}, nil)
	expect(t, "建号时提交审批", code, http.StatusAccepted, body)
	result := decode[struct {
		User   store.User
		Change store.ChangeRequest `json:"change_request"`
	}](t, body)
	access, err := f.st.UserAccess(ctx, result.User.ID)
	if err != nil || access.Has(rbac.UsersManage) {
		t.Fatalf("待审批账号不应有管理权限：%v, %v", access, err)
	}
	decisionPath := "/api/admin/config/changes/" + itoa(result.Change.ID)
	code, body = f.admin.do("POST", decisionPath, map[string]bool{"approve": true}, nil)
	expect(t, "发起人不能自批", code, http.StatusForbidden, body)
	approver := newClient(t, f.ts.URL)
	code, body = approver.do("POST", "/api/auth/login", map[string]string{"username": "review-approver", "password": password}, nil)
	expect(t, "审批人登录", code, http.StatusOK, body)
	code, body = approver.do("POST", decisionPath, map[string]bool{"approve": true}, nil)
	expect(t, "第二位管理员批准", code, http.StatusOK, body)
	access, err = f.st.UserAccess(ctx, result.User.ID)
	if err != nil || !access.Has(rbac.UsersManage) {
		t.Fatalf("批准后管理权限应生效：%v, %v", access, err)
	}
}

func TestUserPasswordChangeRevokesDeviceTokens(t *testing.T) {
	f := newPrincipalFixture(t)
	for _, adminReset := range []bool{false, true} {
		username := "review-self-password"
		if adminReset {
			username = "review-admin-password"
		}
		t.Run(username, func(t *testing.T) {
			u := f.user(t, username, nil)
			employee := newClient(t, f.ts.URL)
			code, body := employee.do("POST", "/api/auth/login", map[string]string{"username": username, "password": "employee-password-1"}, nil)
			expect(t, "员工登录", code, http.StatusOK, body)
			deviceToken, manualToken := "ent_at_device_"+username, "ent_at_manual_"+username
			for source, plain := range map[string]string{"device": deviceToken, "manual": manualToken} {
				token := &store.AccessToken{UserID: u.ID, Name: source, Prefix: plain[:12], Source: source, Scopes: []string{rbac.ScopeHub}}
				if err := f.st.CreateAccessToken(context.Background(), token, secret.Hash(plain)); err != nil {
					t.Fatal(err)
				}
				code, body = employee.do("GET", "/api/agent/whoami", nil, bearer(plain))
				expect(t, "改密前令牌可用", code, http.StatusOK, body)
			}
			newPassword := strings.Repeat("changed-", 2)
			if adminReset {
				code, body = f.admin.do("PATCH", "/api/admin/users/"+itoa(u.ID), map[string]string{"password": newPassword}, nil)
				expect(t, "管理员重置密码", code, http.StatusOK, body)
			} else {
				code, body = employee.do("POST", "/api/auth/password", map[string]string{
					"old_password": "employee-password-1", "new_password": newPassword,
				}, nil)
				expect(t, "员工自行改密", code, http.StatusNoContent, body)
			}
			code, body = employee.do("GET", "/api/auth/me", nil, nil)
			expect(t, "旧网页会话失效", code, http.StatusUnauthorized, body)
			code, body = employee.do("GET", "/api/agent/whoami", nil, bearer(deviceToken))
			expect(t, "旧设备授权失效", code, http.StatusUnauthorized, body)
			code, body = employee.do("GET", "/api/agent/whoami", nil, bearer(manualToken))
			expect(t, "单独签发的令牌仍可用", code, http.StatusOK, body)
		})
	}
}
