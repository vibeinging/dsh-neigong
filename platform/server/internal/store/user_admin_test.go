package store

import (
	"context"
	"errors"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

func TestKeepLastHumanSuperUser(t *testing.T) {
	st := openTokenTestStore(t)
	ctx := context.Background()
	super, err := st.GetRoleByCode(ctx, rbac.RoleSuper)
	if err != nil {
		t.Fatal(err)
	}
	create := func(username, accountType string) int64 {
		t.Helper()
		u := &User{Username: username, AccountType: accountType, PasswordHash: "test-password-hash"}
		if err := st.CreateUserWithRoles(ctx, u, []int64{super.ID}, nil); err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	first := create("first-admin", AccountHuman)
	create("admin-bot", AccountBot)
	disabled := true
	if err := st.UpdateUser(ctx, first, UserPatch{Disabled: &disabled}); !errors.Is(err, ErrLastSuperUser) {
		t.Fatalf("机器人不能作为保底管理员：%v", err)
	}
	second := create("second-admin", AccountHuman)
	start := make(chan struct{})
	outcomes := make(chan error, 2)
	go func() { <-start; outcomes <- st.UpdateUser(ctx, first, UserPatch{Disabled: &disabled}) }()
	go func() { <-start; outcomes <- st.SetUserRoles(ctx, second, nil) }()
	close(start)
	a, b := <-outcomes, <-outcomes
	if !(a == nil && errors.Is(b, ErrLastSuperUser) || b == nil && errors.Is(a, ErrLastSuperUser)) {
		t.Fatalf("并发禁用和撤角色只能成功一个：%v, %v", a, b)
	}
}
