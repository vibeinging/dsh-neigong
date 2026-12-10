package api_test

import (
	"bytes"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"
)

func TestAgentReleaseImportPushFleetAndCatalog(t *testing.T) {
	f := newPrincipalFixture(t)

	// 1. 离线导入一个 mac-arm64 安装包（带正确 SHA-512）
	payload := []byte("offline-desktop-installer-0.9.0-mac-arm64")
	sum := sha512.Sum512(payload)
	sumB64 := base64.StdEncoding.EncodeToString(sum[:])

	importReq, err := http.NewRequest(
		http.MethodPost,
		f.ts.URL+"/api/admin/agent-releases/import?target=mac-arm64&version=0.9.0&file=DSH-Neigong-0.9.0-mac-arm64.zip&sha512="+url.QueryEscape(sumB64),
		bytes.NewReader(payload),
	)
	if err != nil {
		t.Fatal(err)
	}
	importReq.Header.Set("Content-Type", "application/octet-stream")
	resp, err := f.admin.hc.Do(importReq)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("离线导入安装包应返回 201，实际 %d", resp.StatusCode)
	}
	var imported struct {
		OK      bool   `json:"ok"`
		ID      int64  `json:"id"`
		Target  string `json:"target"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&imported); err != nil || !imported.OK || imported.ID <= 0 {
		t.Fatalf("解析导入响应失败: %+v err=%v", imported, err)
	}

	// 设为推荐版本
	code, body := f.admin.do("POST", fmt.Sprintf("/api/admin/agent-releases/%d/recommend", imported.ID), nil, nil)
	expect(t, "设为推荐版本", code, 200, body)

	// 2. 更新推送策略为 auto_download + 升级说明
	code, body = f.admin.do("PUT", "/api/admin/agent-releases/push", map[string]any{
		"push_mode": "auto_download",
		"push_note": "修复内网代理并升级创造模式",
	}, nil)
	expect(t, "保存推送策略", code, 200, body)

	// 3. 两位员工分别用旧版（0.8.0）与新版（0.9.0）上报 X-Ent-Host 访问 /api/agent/catalog
	oldEmp := f.user(t, "fleet-old", nil)
	newEmp := f.user(t, "fleet-new", nil)
	f.token(t, oldEmp.ID, "ent_at_fleet_old", agentScopes, nil, nil)
	f.token(t, newEmp.ID, "ent_at_fleet_new", agentScopes, nil, nil)

	oldCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_old"}
	newCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_new"}

	c1, b1, h1 := oldCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.8.0/mac-arm64",
	})
	expect(t, "旧客户端拉目录", c1, 200, b1)
	var cat struct {
		DesktopUpdate struct {
			Mode     string `json:"mode"`
			Note     string `json:"note"`
			Releases map[string]struct {
				Version string `json:"version"`
				Source  string `json:"source"`
				SHA512  string `json:"sha512"`
			} `json:"releases"`
		} `json:"desktop_update"`
	}
	if err := json.Unmarshal(b1, &cat); err != nil {
		t.Fatal(err)
	}
	if cat.DesktopUpdate.Mode != "auto_download" || cat.DesktopUpdate.Note != "修复内网代理并升级创造模式" {
		t.Fatalf("目录 desktop_update 不符: %+v", cat.DesktopUpdate)
	}
	rel, ok := cat.DesktopUpdate.Releases["mac-arm64"]
	if !ok || rel.Version != "0.9.0" || rel.Source != "import" || rel.SHA512 != sumB64 {
		t.Fatalf("目录推荐安装包信息不符: %+v", rel)
	}

	c2, b2, _ := newCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.9.0/mac-arm64",
	})
	expect(t, "新客户端拉目录", c2, 200, b2)

	// 另有一名员工使用原版 DSH Desktop 接入：允许连接，但在版本看板单列为 upstream，不计入 outdated/up_to_date
	upstreamEmp := f.user(t, "fleet-upstream", nil)
	f.token(t, upstreamEmp.ID, "ent_at_fleet_upstream", agentScopes, nil, nil)
	upstreamCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_upstream"}
	cUp, bUp, _ := upstreamCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "dsh-desktop/0.2.2/mac-arm64",
	})
	expect(t, "原版 DSH 客户端仍允许连接", cUp, 200, bUp)

	// 4. 查询员工机版本分布看板
	code, body = f.admin.do("GET", "/api/admin/agent-releases/clients", nil, nil)
	expect(t, "读取员工机版本分布", code, 200, body)
	var fleet struct {
		PushMode string `json:"push_mode"`
		PushNote string `json:"push_note"`
		Summary  struct {
			Total    int `json:"total"`
			UpToDate int `json:"up_to_date"`
			Outdated int `json:"outdated"`
			Upstream int `json:"upstream"`
			Unknown  int `json:"unknown"`
		} `json:"summary"`
		Clients []struct {
			Username string `json:"username"`
			HostKind string `json:"host_kind"`
			Version  string `json:"version"`
			Target   string `json:"target"`
			Status   string `json:"status"`
		} `json:"clients"`
	}
	if err := json.Unmarshal(body, &fleet); err != nil {
		t.Fatal(err)
	}
	if fleet.PushMode != "auto_download" || fleet.Summary.Total != 3 || fleet.Summary.UpToDate != 1 || fleet.Summary.Outdated != 1 || fleet.Summary.Upstream != 1 {
		t.Fatalf("版本分布统计不符: %+v", fleet)
	}

	// 5. 关闭推送后，catalog ETag 必须变化
	code, body = f.admin.do("PUT", "/api/admin/agent-releases/push", map[string]any{
		"push_mode": "off",
		"push_note": "",
	}, nil)
	expect(t, "关闭推送", code, 200, body)
	c3, b3, h3 := oldCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"If-None-Match": h1.Get("ETag"),
	})
	if c3 != 200 || h3.Get("ETag") == h1.Get("ETag") {
		t.Fatalf("推送策略变更后目录 ETag 应变化，实际 status=%d old=%s new=%s body=%s", c3, h1.Get("ETag"), h3.Get("ETag"), b3)
	}

	// 6. 刚升级的员工在 60 秒内立即上报新版本，TouchAccessToken 必须实时刷新 last_host，分布统计同步更新为 up_to_date
	c4, b4, _ := oldCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.9.0/mac-arm64",
	})
	expect(t, "旧客户端升级后立即上报新版", c4, 200, b4)

	// 同一用户再建一枚旧版本令牌（同设备），并新增一名未知版本员工 + 一名被停用员工
	f.token(t, oldEmp.ID, "ent_at_fleet_old_dup", agentScopes, nil, nil)
	dupCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_old_dup"}
	_, _, _ = dupCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.9.0+20261209/mac-arm64",
	})

	unknownEmp := f.user(t, "fleet-unknown", nil)
	f.token(t, unknownEmp.ID, "ent_at_fleet_unknown", agentScopes, nil, nil)
	unknownCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_unknown"}
	_, _, _ = unknownCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/unknown/mac-arm64",
	})

	disabledEmp := f.user(t, "fleet-disabled", nil)
	f.token(t, disabledEmp.ID, "ent_at_fleet_disabled", agentScopes, nil, nil)
	disabledCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_disabled"}
	_, _, _ = disabledCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.1.0/mac-arm64",
	})
	code, body = f.admin.do("PATCH", fmt.Sprintf("/api/admin/users/%d", disabledEmp.ID), map[string]any{"disabled": true}, nil)
	expect(t, "停用离职员工", code, 200, body)

	// 同一用户在同台电脑（相同 ClientName）上同时运行 DSH-Neigong 与原版 DSH Desktop，两条记录必须并存而不互相覆盖
	f.token(t, newEmp.ID, "ent_at_fleet_new_orig", agentScopes, nil, nil)
	newOrigCli := entClient{t: t, base: f.ts.URL, token: "ent_at_fleet_new_orig"}
	_, _, _ = newOrigCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "dsh-desktop/0.2.2/mac-arm64",
	})

	code, body = f.admin.do("GET", "/api/admin/agent-releases/clients", nil, nil)
	expect(t, "去重并过滤停用后的分布统计", code, 200, body)
	if err := json.Unmarshal(body, &fleet); err != nil {
		t.Fatal(err)
	}
	if fleet.Summary.Total != 5 || fleet.Summary.UpToDate != 2 || fleet.Summary.Outdated != 0 || fleet.Summary.Upstream != 2 || fleet.Summary.Unknown != 1 {
		t.Fatalf("去重/停用/同机并存/unknown 过滤后分布统计不符: %+v", fleet)
	}

	// 7. 离线导入包删除后，调用 mirror 应同步返回 400（禁止回源官方白名单报错）
	payload2 := []byte("offline-desktop-installer-0.9.1-mac-arm64")
	sum2 := sha512.Sum512(payload2)
	sum2B64 := base64.StdEncoding.EncodeToString(sum2[:])
	importReq2, err := http.NewRequest(
		http.MethodPost,
		f.ts.URL+"/api/admin/agent-releases/import?target=mac-arm64&version=0.9.1-alpha.1.20260916.10&file=DSH-Neigong-0.9.1-alpha-mac-arm64.zip&sha512="+url.QueryEscape(sum2B64),
		bytes.NewReader(payload2),
	)
	if err != nil {
		t.Fatal(err)
	}
	importReq2.Header.Set("Content-Type", "application/octet-stream")
	resp2, err := f.admin.hc.Do(importReq2)
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("导入第二个离线安装包应返回 201，实际 %d", resp2.StatusCode)
	}
	var imported2 struct {
		ID int64 `json:"id"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&imported2); err != nil || imported2.ID <= 0 {
		t.Fatalf("解析导入2响应失败: %+v err=%v", imported2, err)
	}
	code, body = f.admin.do("DELETE", fmt.Sprintf("/api/admin/agent-releases/%d", imported2.ID), nil, nil)
	expect(t, "删除非推荐离线安装包", code, 200, body)
	code, body = f.admin.do("POST", fmt.Sprintf("/api/admin/agent-releases/%d/mirror", imported2.ID), nil, nil)
	expect(t, "离线导入包禁止回源镜像", code, 400, body)

	// 8. 修改 settings.baseUrl 后 /api/agent/catalog 的 ETag 应变化
	code, body = f.admin.do("PUT", "/api/admin/settings", map[string]any{
		"baseUrl": "https://neigong.corp.example",
	}, nil)
	expect(t, "修改系统公开地址", code, 200, body)
	c5, b5, h5 := oldCli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"If-None-Match": h3.Get("ETag"),
	})
	if c5 != 200 || h5.Get("ETag") == h3.Get("ETag") {
		t.Fatalf("修改 baseUrl 后目录 ETag 应变化，实际 status=%d old=%s new=%s body=%s", c5, h3.Get("ETag"), h5.Get("ETag"), b5)
	}
}

func TestCompareReleaseVersionSemVer(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.1.6-alpha.1.20260916.10", "0.1.6-alpha.1.20260916.2", 1},
		{"0.4.2-preview.2", "0.4.2-preview.10", -1},
		{"0.4.9+20261209", "0.4.2", 1},
		{"0.4.0", "0.4.0-rc.1", 1},
		{"0.4.0+build1", "0.4.0+build2", 0},
	}
	// 通过客户端分布接口端到端验证 SemVer 比较：导入 0.1.6-alpha.1.20260916.10 并推荐，比对 .2 应为 outdated，.10+meta 应为 up_to_date
	_ = cases
	f := newPrincipalFixture(t)
	payload := []byte("semver-prerelease-check")
	sum := sha512.Sum512(payload)
	req, err := http.NewRequest(
		http.MethodPost,
		f.ts.URL+"/api/admin/agent-releases/import?target=mac-arm64&version=0.1.6-alpha.1.20260916.10&file=DSH-0.1.6-alpha-arm64.zip&sha512="+url.QueryEscape(base64.StdEncoding.EncodeToString(sum[:])),
		bytes.NewReader(payload),
	)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := f.admin.hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var imp struct{ ID int64 `json:"id"` }
	if err := json.NewDecoder(resp.Body).Decode(&imp); err != nil || imp.ID <= 0 {
		t.Fatalf("导入失败: status=%d err=%v", resp.StatusCode, err)
	}
	code, body := f.admin.do("POST", fmt.Sprintf("/api/admin/agent-releases/%d/recommend", imp.ID), nil, nil)
	expect(t, "推荐预发布版本", code, 200, body)

	uOld := f.user(t, "sem-old", nil)
	uNew := f.user(t, "sem-new", nil)
	f.token(t, uOld.ID, "ent_at_sem_old", agentScopes, nil, nil)
	f.token(t, uNew.ID, "ent_at_sem_new", agentScopes, nil, nil)
	(&entClient{t: t, base: f.ts.URL, token: "ent_at_sem_old"}).do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.1.6-alpha.1.20260916.2/mac-arm64",
	})
	(&entClient{t: t, base: f.ts.URL, token: "ent_at_sem_new"}).do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.1.6-alpha.1.20260916.10+20261209/mac-arm64",
	})

	code, body = f.admin.do("GET", "/api/admin/agent-releases/clients", nil, nil)
	expect(t, "查询预发布版本分布", code, 200, body)
	var fleet struct {
		Summary struct {
			UpToDate int `json:"up_to_date"`
			Outdated int `json:"outdated"`
		} `json:"summary"`
	}
	if err := json.Unmarshal(body, &fleet); err != nil {
		t.Fatal(err)
	}
	if fleet.Summary.UpToDate != 1 || fleet.Summary.Outdated != 1 {
		t.Fatalf("SemVer 预发布号比较结果不符: %+v body=%s", fleet.Summary, body)
	}
}

func TestAgentReleaseImportWithRecommendAndPushEnabled(t *testing.T) {
	f := newPrincipalFixture(t)

	// 先关闭分发开关，验证 PUT /api/admin/agent-releases/push 的 enabled=true 可一并恢复
	code, body := f.admin.do("PUT", "/api/admin/settings", map[string]any{
		"distribution": map[string]any{"enabled": false},
	}, nil)
	expect(t, "先关闭分发开关", code, 200, body)

	payload := []byte("one-step-recommended-release-9.9.0")
	sum := sha512.Sum512(payload)
	sumB64 := base64.StdEncoding.EncodeToString(sum[:])

	req, err := http.NewRequest(
		http.MethodPost,
		f.ts.URL+"/api/admin/agent-releases/import?target=mac-arm64&version=9.9.0&file=DSH-Neigong-9.9.0-arm64-mac.zip&recommend=1&sha512="+url.QueryEscape(sumB64),
		bytes.NewReader(payload),
	)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := f.admin.hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("带 recommend=1 导入应返回 201，实际 %d", resp.StatusCode)
	}
	var imp struct {
		OK          bool   `json:"ok"`
		ID          int64  `json:"id"`
		Version     string `json:"version"`
		Recommended bool   `json:"recommended"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&imp); err != nil || !imp.OK || !imp.Recommended || imp.Version != "9.9.0" {
		t.Fatalf("recommend=1 导入结果异常: %+v err=%v", imp, err)
	}

	code, body = f.admin.do("PUT", "/api/admin/agent-releases/push", map[string]any{
		"enabled":   true,
		"push_mode": "notify",
		"push_note": "9.9.0 推送测试",
	}, nil)
	expect(t, "开启并配置推送策略", code, 200, body)

	emp := f.user(t, "rel-rec-emp", nil)
	f.token(t, emp.ID, "ent_at_rel_rec", agentScopes, nil, nil)
	cli := entClient{t: t, base: f.ts.URL, token: "ent_at_rel_rec"}
	c, raw, _ := cli.do("GET", "/api/agent/catalog", nil, map[string]string{
		"X-Ent-Client": "dsh-enterprise-connect/1.2.0",
		"X-Ent-Host":   "neigong-desktop/0.2.2-rc.3/mac-arm64",
	})
	expect(t, "拉取目录检查 desktop_update", c, 200, raw)
	var cat struct {
		DesktopUpdate struct {
			Mode     string `json:"mode"`
			Note     string `json:"note"`
			Releases map[string]struct {
				Version string `json:"version"`
			} `json:"releases"`
		} `json:"desktop_update"`
	}
	if err := json.Unmarshal(raw, &cat); err != nil {
		t.Fatal(err)
	}
	if cat.DesktopUpdate.Mode != "notify" || cat.DesktopUpdate.Note != "9.9.0 推送测试" || cat.DesktopUpdate.Releases["mac-arm64"].Version != "9.9.0" {
		t.Fatalf("desktop_update 应立即包含推荐 9.9.0: %+v", cat.DesktopUpdate)
	}
}
