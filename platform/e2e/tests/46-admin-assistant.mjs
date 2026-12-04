import http from "node:http";
import {
  ADMIN_PW,
  BASE,
  api,
  assert,
  assertEq,
  login,
  newPage,
  shot,
  step,
} from "../lib.mjs";

function startMockOpenAI() {
  let deptStep = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const msgs = body.messages ?? [];
      const tools = body.tools ?? [];
      const lastMsg = msgs[msgs.length - 1] ?? {};
      let lastUser = "";
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "user") {
          lastUser = msgs[i].content ?? "";
          break;
        }
      }
      const sendSSEChunks = (chunks) => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        let idx = 0;
        const pump = () => {
          if (idx >= chunks.length) {
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify(chunks[idx++])}\n\n`);
          setTimeout(pump, 18);
        };
        pump();
      };

      if (!tools.length) {
        const text =
          "已为你准备好操作确认卡，请核对以下信息：\n\n**变更核对清单**\n| 维度 | 说明 |\n|---|---|\n| 安全边界 | 仅执行卡片内列出的单项变更 |\n| 实时联动 | 确认后左侧页面自动刷新 |\n\n- **安全边界**：所有对话与操作均写入 `audit_logs`\n- **实时联动**：点击确认后左侧后台页面会自动刷新\n\n> 如需修改参数，直接回复即可重新生成确认卡。";
        if (body.stream) {
          const parts = text.match(/.{1,14}/gs) ?? [text];
          sendSSEChunks(
            parts.map((p) => ({
              choices: [{ delta: { content: p } }],
            })),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: text } }],
          }),
        );
        return;
      }

      if (lastUser.includes("邀请码")) {
        const argsStr = JSON.stringify({
          action: "create",
          note: "AI 助手生成",
          max_uses: 1,
          expires_hours: 24,
        });
        if (body.stream) {
          sendSSEChunks([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_e2e_invite", function: { name: "ent_invites", arguments: argsStr.slice(0, 20) } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: argsStr.slice(20) } }],
                  },
                },
              ],
            },
          ]);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_e2e_invite",
                      type: "function",
                      function: { name: "ent_invites", arguments: argsStr },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      deptStep++;
      if (lastMsg.role === "user") {
        const argsStr = JSON.stringify({ action: "directory" });
        if (body.stream) {
          sendSSEChunks([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: "call_e2e_read_dir", function: { name: "ent_hub", arguments: argsStr } }],
                  },
                },
              ],
            },
          ]);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { id: "call_e2e_read_dir", type: "function", function: { name: "ent_hub", arguments: argsStr } },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (deptStep >= 2) {
        const argsStr = JSON.stringify({ action: "create_department", name: "AI安全组" });
        if (body.stream) {
          sendSSEChunks([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_e2e_create_dept", function: { name: "ent_org", arguments: argsStr.slice(0, 18) } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: argsStr.slice(18) } }],
                  },
                },
              ],
            },
          ]);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { id: "call_e2e_create_dept", type: "function", function: { name: "ent_org", arguments: argsStr } },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

export default async function (t) {
  const mock = await startMockOpenAI();
  try {
    const admin = await newPage(t);
    await login(admin, "admin", ADMIN_PW);
    const consoleErrors = [];
    admin.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    // 注册本地 Mock OpenAI 供应商
    const prov = await api(admin, "POST", "/api/admin/providers", {
      name: "e2e-mock-llm",
      vendor: "custom",
      base_url: mock.url,
      api_key: "sk-e2e-mock-secret",
      models: ["e2e-gpt"],
    });
    assertEq(prov.status, 201, "注册 Mock 供应商");

    // 1. 在部门管理页唤起右侧 AI 助手侧栏：无设置入口、无工程黑话、具备浏览器式页签栏
    await admin.goto(BASE + "/admin/departments");
    await admin.getByRole("button", { name: /AI 助手/ }).click();
    const panel = admin.locator("[data-admin-assistant-panel]");
    await panel.waitFor();
    await panel.getByText("部门管理").waitFor();
    await panel.getByText("查看当前部门架构与各部门人数").waitFor();
    assertEq(await panel.getByText(/API 工具/).count(), 0, "侧栏不应暴露底层 API 工具数量或工程黑话");
    assertEq(await panel.getByRole("button", { name: /助手设置/ }).count(), 0, "侧栏不应再包含助手设置入口");
    assertEq(await panel.locator("[data-assistant-tab]").count(), 1, "初始应有 1 个对话页签");
    await shot(admin, "46-assistant-empty-light");

    // 2. 在页签 1 发送建部门指令：自动执行只读查询 + 写操作弹确认卡片（此时尚未建部门）
    await panel.locator("textarea").fill("请帮我在企业直属下新建部门 AI安全组");
    await panel.getByRole("button", { name: "发送" }).click();

    const confCard = panel.locator("[data-assistant-confirmation]").first();
    await confCard.waitFor();
    assertEq(await confCard.getAttribute("data-status"), "pending", "写操作应处于待确认状态");
    await panel.getByText("查看组织与部门架构").waitFor();
    assertEq(await panel.getByText("ent_hub.directory").count(), 0, "不应在主对话流暴露原始 RPC 名称");
    await confCard.getByText("新建部门").waitFor();
    await confCard.getByText("将在企业直属下新建一级部门「AI安全组」。").waitFor();
    await panel.locator("strong", { hasText: "安全边界" }).waitFor();
    await panel.locator("table th", { hasText: "维度" }).waitFor();
    await panel.locator("table td", { hasText: "仅执行卡片内列出的单项变更" }).waitFor();
    await panel.locator("blockquote").waitFor();
    assertEq(await panel.getByText("|---|---|").count(), 0, "Markdown 表格不应以原始竖线文本渲染");
    assertEq(await admin.locator('button[title="AI安全组"]').count(), 0, "未确认前部门树不应出现 AI安全组");
    await shot(admin, "46-assistant-confirm-light");
    step("页签 1 完成只读查询、Markdown 渲染与写操作确认卡片（浅色主题）");

    // 3. 管理员点击「确认执行」→ 部门落库 + 左侧部门管理页无刷新实时出现新部门
    await confCard.getByRole("button", { name: "确认执行" }).click();
    await confCard.getByText("已执行").waitFor();
    await admin.locator('button[title="AI安全组"]').waitFor({ timeout: 5000 });
    const dirRes = await api(admin, "GET", "/api/org/directory");
    assert(
      (dirRes.data?.departments ?? []).some((d) => d.name === "AI安全组"),
      "确认后 AI安全组应已落库",
    );
    await panel.getByText("已创建部门「AI安全组」。").first().waitFor();
    step("确认执行后部门落库，且左侧部门管理页面自动实时刷新");

    // 4. 浏览器式多页签交互：点 + 新建页签 2、保留各自草稿、跨页签切换、页签 2 生成一次性邀请码
    await panel.locator("[data-assistant-new-tab]").click();
    assertEq(await panel.locator("[data-assistant-tab]").count(), 2, "点击 + 后应存在 2 个并列页签");
    await panel.locator("textarea").fill("帮我生成一个员工入职邀请码");

    // 切回页签 1，确认对话内容完好；再切回页签 2，确认未发送草稿完好保留
    await panel.locator("[data-assistant-tab]").first().locator("button").first().click();
    await panel.getByText("已创建部门「AI安全组」。").first().waitFor();
    await panel.locator("[data-assistant-tab]").nth(1).locator("button").first().click();
    assertEq(await panel.locator("textarea").inputValue(), "帮我生成一个员工入职邀请码", "切换页签后草稿应独立保留");

    await panel.getByRole("button", { name: "发送" }).click();
    const inviteCard = panel.locator("[data-assistant-confirmation]").first();
    await inviteCard.waitFor();
    assertEq(await inviteCard.getAttribute("data-status"), "pending", "邀请码操作应处于待确认状态");
    await inviteCard.getByText("生成员工入职邀请码", { exact: true }).waitFor();
    await inviteCard.getByRole("button", { name: "确认执行" }).click();
    await inviteCard.getByText("已执行").waitFor();
    await inviteCard.locator("code").waitFor();
    const codeText = (await inviteCard.locator("code").textContent())?.trim() ?? "";
    assert(codeText.length >= 10, "确认卡片应展示一次性邀请码明文");
    step("浏览器式多页签并行切换、草稿独立保留与邀请码一次性展示验证通过");

    // 5. 切换深色主题截图多页签 + 拖拽左边缘调宽 + 拖至最左吸附全屏 + Esc/按钮切换 + 双击重置
    await admin.evaluate(() => {
      localStorage.setItem("dsh-neigong:theme", "dark");
      document.documentElement.classList.add("dark");
    });
    await admin.waitForTimeout(200);
    await shot(admin, "46-assistant-chat-dark");

    const handle = panel.locator("[data-assistant-resize-handle]");
    await handle.waitFor();
    const beforeBox = await panel.boundingBox();
    assert(beforeBox && beforeBox.width >= 420 && beforeBox.width <= 460, "默认侧栏宽度应约 440px");

    const hBox = await handle.boundingBox();
    assert(hBox, "应存在左侧拖拽调宽手柄");
    await admin.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await admin.mouse.down();
    await admin.mouse.move(hBox.x - 180, hBox.y + hBox.height / 2, { steps: 6 });
    await admin.mouse.up();
    await admin.waitForTimeout(100);
    const resizedBox = await panel.boundingBox();
    assert(
      resizedBox && resizedBox.width >= beforeBox.width + 140,
      `左拖后宽度应显著增大（before=${beforeBox.width}, after=${resizedBox?.width}）`,
    );

    // 拖至左边缘吸附全屏
    const hBox2 = await handle.boundingBox();
    await admin.mouse.move(hBox2.x + hBox2.width / 2, hBox2.y + hBox2.height / 2);
    await admin.mouse.down();
    await admin.mouse.move(40, hBox2.y + hBox2.height / 2, { steps: 8 });
    await panel.getByText("松开进入全屏").waitFor();
    await admin.mouse.up();
    await admin.waitForTimeout(120);
    assertEq(await panel.getAttribute("data-fullscreen"), "true", "拖至最左松开应进入全屏模式");
    await shot(admin, "46-assistant-fullscreen-dark");

    await admin.keyboard.press("Escape");
    await admin.waitForTimeout(100);
    assertEq(await panel.getAttribute("data-fullscreen"), "false", "按 Esc 应退出全屏");

    await panel.getByRole("button", { name: "全屏展开" }).click();
    assertEq(await panel.getAttribute("data-fullscreen"), "true", "点击全屏按钮应展开全屏");
    await panel.getByRole("button", { name: "退出全屏" }).click();
    assertEq(await panel.getAttribute("data-fullscreen"), "false", "点击退出全屏应恢复侧栏");

    await handle.dblclick();
    await admin.waitForTimeout(100);
    const resetBox = await panel.boundingBox();
    assert(resetBox && Math.abs(resetBox.width - 440) <= 4, "双击手柄应恢复默认 440px 宽度");

    // 关闭页签 1，并在历史会话中移除页签 1 对应的会话（测试软归档后审计仍保留）
    await panel.locator("[data-assistant-tab]").first().getByRole("button", { name: "关闭页签" }).click();
    assertEq(await panel.locator("[data-assistant-tab]").count(), 1, "关闭一个页签后应剩 1 个页签");
    await panel.getByRole("button", { name: "历史会话" }).click();
    const deptHistItem = panel.locator("li", { hasText: /请帮我在企业直属下新建部门/ }).first();
    await deptHistItem.waitFor();
    await deptHistItem.getByRole("button", { name: "从列表移除" }).click();
    await admin.waitForTimeout(250);
    assertEq(
      await panel.locator("li", { hasText: /请帮我在企业直属下新建部门/ }).count(),
      0,
      "从个人历史移除后侧栏不再显示该会话",
    );
    await panel.getByRole("button", { name: "收起", exact: true }).click();
    step("拖拽调宽、吸附全屏、关闭页签与软归档移除验证通过");

    // 6. 前往「审计日志」页验证：操作审计（含中文翻译与对话跳转）+ AI 对话审计（含已移除会话完整只读回放）
    await admin.goto(BASE + "/admin/audit");
    await admin.getByRole("tab", { name: "操作审计" }).waitFor();
    await admin.getByText("AI 助手对话").first().waitFor();
    await admin.getByText("确认执行 AI 操作").first().waitFor();
    await admin.getByText("移除 AI 会话（审计留存）").first().waitFor();
    await shot(admin, "46-audit-ops-dark");

    await admin.getByRole("tab", { name: "AI 对话审计" }).click();
    const archivedRow = admin.locator("tr", { hasText: /请帮我在企业直属下新建部门/ }).first();
    await archivedRow.waitFor();
    await archivedRow.getByText("已移除（审计留存）").waitFor();
    await archivedRow.getByRole("button", { name: "查看回放" }).click();

    const replayDialog = admin.getByRole("dialog");
    await replayDialog.waitFor();
    await replayDialog.getByText(/只读审计留痕/).waitFor();
    await replayDialog.getByText("将在企业直属下新建一级部门「AI安全组」。").waitFor();
    await replayDialog.getByText("已创建部门「AI安全组」。").first().waitFor();
    await admin.waitForTimeout(150);
    await shot(admin, "46-audit-chat-replay-dark");
    step("审计日志「操作审计」与「AI 对话审计」只读回放（含已移除会话）全部验证通过");

    // 7. 接口校验 admin_ai 审计留痕数量
    const auditRes = await api(admin, "GET", "/api/admin/audit?via=admin_ai&limit=30");
    assertEq(auditRes.status, 200, "查询 admin_ai 审计日志");
    assert((auditRes.data?.logs ?? []).length >= 6, "应完整记录会话、对话、确认单、执行与移除审计记录");
    step("审计日志完整记录全部操作与 AI 对话留痕");

    assertEq(consoleErrors.length, 0, "浏览器不应有 console.error：" + consoleErrors.join("; "));
  } finally {
    await mock.close();
  }
}
