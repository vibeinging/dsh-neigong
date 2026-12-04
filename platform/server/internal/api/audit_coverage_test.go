package api

import "testing"

// TestAllAdminMutationRoutesMappedForAudit 机械校验管理后台每一条写路由均已在审计动作表登记，
// 配合 withAdminAuditGuarantee 兜底中间件，防止任何新增后台功能遗漏审计留痕。
func TestAllAdminMutationRoutesMappedForAudit(t *testing.T) {
	s := &Server{}
	var unmapped []string
	for _, r := range s.routes() {
		if isAuditedAdminMutation(r.pattern) {
			if _, ok := adminRouteAuditActions[r.pattern]; !ok {
				unmapped = append(unmapped, r.pattern)
			}
		}
	}
	if len(unmapped) > 0 {
		t.Fatalf("以下管理后台变更路由尚未登记到 adminRouteAuditActions：%v", unmapped)
	}
}
