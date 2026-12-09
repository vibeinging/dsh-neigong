package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const agentPushUsage = `用法：dsh-neigong agent push [--server 地址] [--token 令牌] <文件或目录>...

从安装包文件名自动识别平台与版本，扫描目录时不递归子目录（支持 .zip、.dmg、.exe、.msi）。
单个文件可显式指定 --target mac-arm64|mac-x64|win-x64、--version 版本号、--sha512 校验值。
地址与令牌也可通过环境变量 DSH_NEIGONG_URL、DSH_NEIGONG_TOKEN 提供（令牌需持有「管理客户端分发」权限并开启管理模式）。
`

var (
	agentInstallerVersionCore  = regexp.MustCompile(`\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?`)
	agentInstallerSetupSuffix  = regexp.MustCompile(`(?i)[-_ ]setup$`)
	agentInstallerTargetSuffix = regexp.MustCompile(`(?i)[-_ ](?:(?:macos|mac|windows|win|linux)[-_ ])?(?:arm64|aarch64|x64|x86_64|intel)(?:[-_ ](?:macos|mac|windows|win|linux))?$`)
	agentInstallerCopySuffix   = regexp.MustCompile(` \([0-9]+\)$`)
	agentImportVersionRe       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`)
)

func cliAgentPush(args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "push" {
		args = args[1:]
	} else if len(args) == 0 || !isHelpArg(args[0]) {
		fmt.Fprint(stderr, agentPushUsage)
		return 2
	}
	if len(args) > 0 && isHelpArg(args[0]) {
		fmt.Fprint(stdout, agentPushUsage)
		return 0
	}
	o, err := parseOpts(args, "server", "token", "target", "version", "sha512")
	if err != nil {
		fmt.Fprintln(stderr, err)
	}
	if err != nil || len(o.pos) == 0 || o.asJSON {
		fmt.Fprint(stderr, agentPushUsage)
		return 2
	}
	target := strings.TrimSpace(o.vals["target"])
	relVersion := strings.TrimSpace(o.vals["version"])
	checksum := strings.TrimSpace(o.vals["sha512"])
	if target != "" || relVersion != "" || checksum != "" {
		if len(o.pos) != 1 {
			fmt.Fprintln(stderr, "--target、--version 和 --sha512 仅适用于单个文件")
			return 2
		}
		if st, err := os.Stat(o.pos[0]); err == nil && st.IsDir() {
			fmt.Fprintln(stderr, "--target、--version 和 --sha512 不适用于目录")
			return 2
		}
	}
	base := strings.TrimRight(strings.TrimSpace(firstNonEmpty(o.vals["server"], os.Getenv("DSH_NEIGONG_URL"), os.Getenv("DSH_ENT_URL"))), "/")
	token := strings.TrimSpace(firstNonEmpty(o.vals["token"], os.Getenv("DSH_NEIGONG_TOKEN"), os.Getenv("DSH_ENT_TOKEN")))
	u, err := url.Parse(base)
	if base == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || strings.Contains(base, "#") {
		fmt.Fprintln(stderr, "服务地址无效：请通过 --server 或 DSH_NEIGONG_URL 提供不含凭据和查询参数的 http(s) 地址")
		return 2
	}
	if token == "" {
		fmt.Fprintln(stderr, "缺少访问令牌：请通过 --token 或 DSH_NEIGONG_TOKEN 提供已开启管理模式的令牌")
		return 2
	}
	host := strings.TrimSuffix(u.Hostname(), ".")
	if u.Scheme == "http" && !strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback() {
		fmt.Fprintln(stderr, "警告：令牌与安装包将经由未加密 HTTP 传输，生产环境建议使用 HTTPS。")
	}
	hc := &http.Client{
		Timeout: 45 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	pushed, failed := 0, 0
	for _, input := range o.pos {
		files, err := collectInstallerFiles(input)
		if err != nil {
			failed++
			fmt.Fprintf(stderr, "推送失败 %s：%v\n", input, err)
			continue
		}
		for _, file := range files {
			if err := uploadAgentInstaller(hc, base, token, stdout, file, target, relVersion, checksum); err != nil {
				failed++
				fmt.Fprintf(stderr, "推送失败 %s：%v\n", file, err)
			} else {
				pushed++
			}
		}
	}
	fmt.Fprintf(stdout, "推送完成：%d 成功，%d 失败\n", pushed, failed)
	if failed > 0 {
		return 1
	}
	return 0
}

func isHelpArg(a string) bool {
	return a == "-h" || a == "--help" || a == "help"
}

func installerFamily(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".exe", ".msi":
		return "win"
	case ".zip", ".dmg":
		return "mac"
	}
	return ""
}

func parseInstallerDetails(filename, target, relVersion string) (string, string, error) {
	family := installerFamily(filename)
	if family == "" {
		return "", "", errors.New("仅支持 .zip、.dmg、.exe、.msi 安装包")
	}
	stem := strings.TrimSuffix(filename, filepath.Ext(filename))
	stem = agentInstallerCopySuffix.ReplaceAllString(stem, "")
	if target == "" {
		lower := strings.ToLower(stem)
		switch {
		case family == "win":
			target = "win-x64"
		case strings.Contains(lower, "arm64") || strings.Contains(lower, "aarch64"):
			target = "mac-arm64"
		case strings.Contains(lower, "x64") || strings.Contains(lower, "x86_64") || strings.Contains(lower, "intel"):
			target = "mac-x64"
		default:
			return "", "", errors.New("无法从文件名识别平台，请单独推送并指定 --target")
		}
	}
	if (family == "win" && target != "win-x64") || (family == "mac" && target != "mac-arm64" && target != "mac-x64") {
		return "", "", fmt.Errorf("平台 %q 不支持此安装包类型", target)
	}
	if relVersion == "" {
		verStem := agentInstallerSetupSuffix.ReplaceAllString(stem, "")
		verStem = agentInstallerTargetSuffix.ReplaceAllString(verStem, "")
		if loc := agentInstallerVersionCore.FindStringIndex(verStem); loc != nil {
			relVersion = verStem[loc[0]:loc[1]]
		}
	}
	if !agentImportVersionRe.MatchString(relVersion) {
		return "", "", errors.New("无法从文件名识别有效版本号，请单独推送并指定 --version")
	}
	return target, relVersion, nil
}

func collectInstallerFiles(input string) ([]string, error) {
	st, err := os.Stat(input)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		if !st.Mode().IsRegular() {
			return nil, errors.New("不是普通文件")
		}
		return []string{input}, nil
	}
	entries, err := os.ReadDir(input)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if e.Type().IsRegular() && installerFamily(e.Name()) != "" {
			names = append(names, e.Name())
		}
	}
	if len(names) == 0 {
		return nil, errors.New("目录中没有支持的安装包文件")
	}
	slices.SortFunc(names, cmp.Compare)
	out := make([]string, len(names))
	for i, n := range names {
		out[i] = filepath.Join(input, n)
	}
	return out, nil
}

func uploadAgentInstaller(hc *http.Client, base, token string, stdout io.Writer, file, target, relVersion, checksum string) error {
	name := filepath.Base(file)
	target, relVersion, err := parseInstallerDetails(name, target, relVersion)
	if err != nil {
		return err
	}
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if st.Size() == 0 {
		return errors.New("安装包文件为空")
	}
	q := url.Values{"target": {target}, "version": {relVersion}, "file": {name}}
	if checksum != "" {
		q.Set("sha512", checksum)
	}
	req, err := http.NewRequest(http.MethodPost, base+"/api/admin/agent-releases/import?"+q.Encode(), f)
	if err != nil {
		return err
	}
	req.ContentLength = st.Size()
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Ent-Client", "dsh-neigong-cli/"+version)
	fmt.Fprintf(stdout, "正在推送 %s（%s %s，%d 字节）…\n", file, target, relVersion, st.Size())
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusCreated {
		var errBody struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errBody) == nil && errBody.Error != "" {
			return fmt.Errorf("HTTP %d: %s", resp.StatusCode, errBody.Error)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var res struct {
		OK bool  `json:"ok"`
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(raw, &res); err != nil || !res.OK || res.ID <= 0 {
		return errors.New("服务端未返回有效的导入结果")
	}
	fmt.Fprintf(stdout, "已导入 %s（ID %d）\n", file, res.ID)
	return nil
}
