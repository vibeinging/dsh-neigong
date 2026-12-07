package api_test

import (
	"testing"
)

func TestOnboardingEndpointAndProgress(t *testing.T) {
	f := newPrincipalFixture(t)

	// 无后台引导查看权限的普通员工 -> 403
	member := f.user(t, "onboard-member", nil)
	memCli := newClient(t, f.ts.URL)
	code, body := memCli.do("POST", "/api/auth/login", map[string]string{"username": member.Username, "password": "employee-password-1"}, nil)
	expect(t, "员工登录", code, 200, body)
	code, _ = memCli.do("GET", "/api/admin/onboarding", nil, nil)
	if code != 403 {
		t.Fatalf("普通员工应被拒绝查看 /api/admin/onboarding，实际 status=%d", code)
	}

	// 刚初始化完毕的管理员视角 -> 只完成模型步（1/5）
	code, body = f.admin.do("GET", "/api/admin/onboarding", nil, nil)
	expect(t, "获取引导状态", code, 200, body)
	st := decode[struct {
		Completed int `json:"completed"`
		Total     int `json:"total"`
		Percent   int `json:"percent"`
		Steps     []struct {
			Key             string `json:"key"`
			Done            bool   `json:"done"`
			Detail          string `json:"detail"`
			TargetPage      string `json:"target_page"`
			AssistantPrompt string `json:"assistant_prompt"`
		} `json:"steps"`
	}](t, body)
	if st.Total != 5 || len(st.Steps) != 5 {
		t.Fatalf("引导步骤应为 5 步，实际 total=%d steps=%d", st.Total, len(st.Steps))
	}
	for _, step := range st.Steps {
		if step.AssistantPrompt == "" || step.TargetPage == "" {
			t.Fatalf("引导步骤缺少 AssistantPrompt 或 TargetPage：%+v", step)
		}
	}
	before := st.Completed

	// 新增连接器 + 第二位员工 -> 完成数应明显增加（包含 starter、org、system 等）
	code, body = f.admin.do("POST", "/api/hub", map[string]any{
		"kind": "connection", "slug": "erp-onboard",
		"spec": map[string]any{
			"title":   "ERP 测试连接",
			"type":    "openapi",
			"url":     "https://erp.example.local",
			"auth":    map[string]any{"type": "none"},
			"openapi": `{"openapi":"3.0.3","info":{"title":"ERP","version":"1.0"},"paths":{"/ping":{"get":{"operationId":"ping","summary":"健康检查","x-read-only":true}}}}`,
		},
	}, nil)
	expect(t, "创建测试连接器", code, 201, body)
	_ = f.user(t, "onboard-staff-2", nil)

	code, body = f.admin.do("GET", "/api/admin/onboarding", nil, nil)
	expect(t, "再次读取引导状态", code, 200, body)
	after := decode[struct {
		Completed int `json:"completed"`
		Total     int `json:"total"`
	}](t, body)
	if after.Completed <= before || after.Completed < 4 {
		t.Fatalf("真实配置后完成步骤数应显著提升，before=%d after=%d", before, after.Completed)
	}
}
