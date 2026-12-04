import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDsh, stateEvents, waitFor } from '../lib.mjs'
import { startFakeLlm } from './fake-llm.mjs'

const spikeDir = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(spikeDir, '../../..')
const dsh = process.env.DSH_BIN ?? path.join(repo, '.tools/dsh-rc5/node_modules/.bin/dsh')
const pluginSource = path.join(spikeDir, 'plugin')
let plugin
const workRoot = process.env.SPIKE_WORK ?? path.join(repo, '.tools/dsh-spikes')
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const { command, startWeb, stopWeb, openPage, submitTask } = createDsh({ dsh, repo, chrome, workspaceLabel: process.env.SPIKE_WORKSPACE_LABEL })

fs.mkdirSync(workRoot, { recursive: true })

function environment(home, fake, state) {
  return {
    ...process.env,
    DSH_HOME: home,
    ENT_TOKEN: 'token-one',
    SPIKE_LLM_URL: fake.url,
    SPIKE_STATE: state,
    SPIKE_PLUGIN_ROOT: plugin,
    DSH_PERMISSION_MODE: 'workspace-write',
  }
}

async function install(profile, env) {
  await command(['plugin', '--profile', profile, 'add', plugin], env, { echo: true })
}

async function runS1(work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  await install('web', env)
  const web = await startWeb(env, path.join(work, 'web.log'))
  let browser
  try {
    const opened = await openPage(web.url)
    browser = opened.browser
    const { page } = opened
    await page.screenshot({ path: path.join(work, 's1-initial.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's1-initial-body.txt'), await page.locator('body').innerText())
    await submitTask(page, 'Run the authorization spike')
    await page.waitForTimeout(2000)
    await page.screenshot({ path: path.join(work, 's1-after-submit.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's1-after-submit-body.txt'), await page.locator('body').innerText())
    await waitFor(() => fake.requests.length >= 2, 'authorization outcome')
    await page.screenshot({ path: path.join(work, 's1-chat.png'), fullPage: true })
    const body = await page.locator('body').innerText()
    fs.writeFileSync(path.join(work, 's1-body.txt'), body)
    fs.writeFileSync(path.join(work, 'fake-requests.json'), JSON.stringify(fake.requests, null, 2))
    const toolResult = fake.requests[1].body.messages.find((message) => message.role === 'tool')
    const serialized = JSON.stringify(toolResult)
    assert.ok(serialized.includes('authorized'))
    assert.ok(serialized.includes('KQ7M-4XPD'))
    let settingsBody = ''
    try {
      await page.mouse.click(50, 974)
      const settings = page.getByText('Settings', { exact: true }).last()
      await waitFor(() => settings.isVisible(), 'settings entry', 5_000)
      await settings.click()
      await page.waitForTimeout(1000)
      settingsBody = await page.locator('body').innerText()
      await page.screenshot({ path: path.join(work, 's1-settings.png'), fullPage: true })
      fs.writeFileSync(path.join(work, 's1-settings-body.txt'), settingsBody)
    } catch (error) {
      fs.writeFileSync(path.join(work, 's1-settings-error.txt'), String(error))
    }
    const webNoticeVisible = `${body}\n${settingsBody}`.includes('KQ7M-4XPD')
    const result = {
      service: 'pass',
      outcome: 'authorized',
      noticeCode: 'KQ7M-4XPD',
      toolResult,
      webNoticeVisible,
      webUi: webNoticeVisible ? 'pass' : 'no-generic-authorization-surface',
      requests: fake.requests.length,
    }
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return result
  } finally {
    await browser?.close()
    await stopWeb(web)
  }
}

async function runS4Web(work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  await install('web', env)
  const web = await startWeb(env, path.join(work, 'web.log'))
  let browser
  try {
    const opened = await openPage(web.url)
    browser = opened.browser
    const { page } = opened
    await submitTask(page, 'Run the write approval spike')
    const allow = page.getByRole('button', { name: 'Allow once', exact: true })
    await waitFor(() => allow.isVisible(), 'web approval prompt')
    await page.screenshot({ path: path.join(work, 's4-approval.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's4-approval-body.txt'), await page.locator('body').innerText())
    await allow.click()
    await waitFor(() => fake.requests.length >= 2, 'approved write completion')
    const events = stateEvents(state)
    assert.ok(events.some((event) => event.type === 's4-approval-requested'))
    assert.ok(events.some((event) => event.type === 's4-write-executed'))
    await page.screenshot({ path: path.join(work, 's4-approved.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 'fake-requests.json'), JSON.stringify(fake.requests, null, 2))
    const result = { status: 'pass', web: 'allowed-once-and-executed', writeExecuted: true }
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return result
  } finally {
    await browser?.close()
    await stopWeb(web)
  }
}

async function runS7(work, fake, state, webMode) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  const expected = '企业账号登录已失效，在对话框输入 /ee-login 重新登录'
  let result
  if (!webMode) {
    await install('headless', env)
    const { stdout, stderr } = await command(['headless', '--json', 'Trigger the revoked token error'], env, { allowExit: true })
    fs.writeFileSync(path.join(work, 'headless.jsonl'), stdout)
    fs.writeFileSync(path.join(work, 'headless.err'), stderr)
    assert.ok(`${stdout}\n${stderr}`.includes(expected))
    result = { status: 'pass', cli: 'error-message-visible' }
  } else {
    await install('web', env)
    const web = await startWeb(env, path.join(work, 'web.log'))
    let browser
    try {
      const opened = await openPage(web.url)
      browser = opened.browser
      const { page } = opened
      await submitTask(page, 'Trigger the revoked token error')
      await waitFor(async () => (await page.locator('body').innerText()).includes('This turn failed'), 'provider failure')
      const body = await page.locator('body').innerText()
      await page.screenshot({ path: path.join(work, 's7-error.png'), fullPage: true })
      fs.writeFileSync(path.join(work, 's7-error-body.txt'), body)
      const masked = body.includes('API key is invalid')
      const visible = body.includes(expected)
      // 401 / 403：上游按错误文本里的 401/403 归为 AUTH，Web 固定显示 API key is invalid。
      // 400（dsh-neigong 对接入应用的请求改用 400）：Web 原样显示响应体里的文案。
      if (webMode === '400') assert.ok(visible && !masked, 'S7-400 web should show the dsh-neigong message')
      else assert.ok(masked)
      result = {
        status: 'pass',
        web: masked ? 'provider-message-masked' : 'provider-message-visible',
        expectedMessageVisible: visible,
        requests: fake.requests.length,
        clientHeader: fake.requests[0]?.headers['x-ent-client'] ?? null,
      }
    } finally {
      await browser?.close()
      await stopWeb(web)
    }
  }
  fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  return result
}

async function runS8Web(work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  await install('web', env)
  const web = await startWeb(env, path.join(work, 'web.log'))
  let browser
  try {
    const opened = await openPage(web.url)
    browser = opened.browser
    const { page } = opened
    const input = page.locator('textarea:visible, [contenteditable=true]:visible').first()
    await waitFor(() => input.isVisible(), 'chat input')
    await input.fill('/ee')
    await page.waitForTimeout(500)
    const completion = await page.locator('body').innerText()
    await page.screenshot({ path: path.join(work, 's8-completion.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's8-completion-body.txt'), completion)
    await input.fill('')
    // 命令结果卡片只渲染在已有会话的对话里：先跑一轮普通对话（员工令牌失效时也总是在一个失败的对话里）。
    await submitTask(page, 'First turn before login')
    await waitFor(async () => (await page.locator('body').innerText()).includes('S8 first turn'), 'first turn reply')
    await submitTask(page, '/ee-login')
    await waitFor(async () => (await page.locator('body').innerText()).includes('KQ7M-4XPD'), 'command result row', 10_000).catch(() => {})
    const commandBody = await page.locator('body').innerText()
    await page.screenshot({ path: path.join(work, 's8-command.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's8-command-body.txt'), commandBody)
    const linkClickable = await page.locator('a[href*="device?code=KQ7M-4XPD"]').count() > 0
    await waitFor(() => stateEvents(state).some((event) => event.type === 's8-background-completed'), 'background login')
    const events = stateEvents(state)
    const returned = events.findIndex((event) => event.type === 's8-command-returned')
    const completed = events.findIndex((event) => event.type === 's8-background-completed')
    assert.ok(returned >= 0 && completed > returned)
    await submitTask(page, '/ee-status')
    await waitFor(async () => (await page.locator('body').innerText()).includes('已登录'), 'status result row', 10_000).catch(() => {})
    const statusBody = await page.locator('body').innerText()
    await page.screenshot({ path: path.join(work, 's8-status.png'), fullPage: true })
    await submitTask(page, 'Run the model after login')
    await waitFor(() => fake.requests.length >= 2, 'model request with rotated credential')
    const last = fake.requests.at(-1).headers.authorization
    assert.equal(last, 'Bearer token-two')
    const result = {
      status: 'pass',
      completion: completion.includes('ee-login'),
      commandReturnedBeforeCompletion: true,
      backgroundContinued: true,
      commandResultVisible: commandBody.includes('KQ7M-4XPD'),
      statusResultVisible: statusBody.includes('已登录'),
      linkClickable,
      successNoticeVisible: statusBody.includes('登录成功'),
      firstRequestAuthorization: fake.requests[0].headers.authorization,
      nextRequestAuthorization: last,
    }
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return result
  } finally {
    await browser?.close()
    await stopWeb(web)
  }
}

async function runS8Cli(work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  const { stdout, stderr } = await command(['tui', '--from-default-profile', 'tui', '--dump-config'], env, { allowExit: true })
  const output = `${stdout}\n${stderr}`
  fs.writeFileSync(path.join(work, 'tui-template.log'), output)
  assert.ok(output.includes('unknown default profile "tui"'))
  const result = { status: 'pass', cli: 'tui-not-shipped', availableDefaultProfiles: ['acp', 'headless', 'sdk', 'sdk-minimal', 'web'] }
  fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  return result
}

async function runS9(work, fake, state) {
  const home = path.join(work, 'home')
  const pendingPath = path.join(home, 'dsh-ent/token.pending')
  fs.mkdirSync(path.dirname(pendingPath), { recursive: true, mode: 0o700 })
  fs.writeFileSync(pendingPath, 'token-pending\n', { mode: 0o600 })
  fs.writeFileSync(path.join(plugin, 'runtime.json'), JSON.stringify({ statePath: state, pendingPath }))
  const env = environment(home, fake, state)
  await install('headless', env)
  const { stdout, stderr } = await command(['headless', '--json', 'Run the first request after pending import'], env)
  fs.writeFileSync(path.join(work, 'headless.jsonl'), stdout)
  fs.writeFileSync(path.join(work, 'headless.err'), stderr)
  assert.equal(fake.requests.length, 1)
  assert.equal(fake.requests[0].headers.authorization, 'Bearer token-pending')
  assert.equal(fs.existsSync(pendingPath), false)
  assert.ok(stateEvents(state).some((event) => event.type === 's9-imported'))
  const result = { status: 'pass', firstRequestAuthorization: fake.requests[0].headers.authorization, pendingDeleted: true }
  fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  return result
}

async function runS5(work, fake, state) {
  const home = path.join(work, 'home')
  fs.writeFileSync(path.join(plugin, 'runtime.json'), JSON.stringify({ statePath: state, s5: true }))
  const env = environment(home, fake, state)
  await install('web', env)
  const web = await startWeb(env, path.join(work, 'web.log'))
  let browser
  try {
    const opened = await openPage(web.url)
    browser = opened.browser
    const { page } = opened
    await submitTask(page, 'Run all schema tools')
    await waitFor(() => fake.requests.length >= 4, 'schema tool calls')
    const body = await page.locator('body').innerText()
    await page.screenshot({ path: path.join(work, 's5-tools.png'), fullPage: true })
    fs.writeFileSync(path.join(work, 's5-body.txt'), body)
    fs.writeFileSync(path.join(work, 'fake-requests.json'), JSON.stringify(fake.requests, null, 2))
    const events = stateEvents(state)
    const result = {
      status: 'pass',
      registrations: events.filter((event) => event.type.startsWith('s5-')),
      validToolResultVisible: body.includes('42'),
      badNameResults: fake.requests.slice(1, 3).map((request) => request.body.messages.find((message) => message.role === 'tool')?.content),
    }
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return result
  } finally {
    await browser?.close()
    await stopWeb(web)
  }
}

async function runS6(work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  fs.writeFileSync(path.join(plugin, 'runtime.json'), JSON.stringify({ statePath: state, sseUrl: fake.url.replace(/\/v1$/, '/sse') }))
  await install('web', env)
  const web = await startWeb(env, path.join(work, 'web.log'))
  try {
    await waitFor(() => stateEvents(state).some((event) => event.type === 's6-sse-opened'), 'initial SSE connection')
    const initial = { ...fake.sse }
    fs.writeFileSync(path.join(work, 'initial.json'), JSON.stringify(initial, null, 2))
    fs.appendFileSync(path.join(plugin, 'index.js'), '\n// Trigger module hot reload for S6.\n')
    await waitFor(() => stateEvents(state).some((event) => event.type === 's6-disposed'), 'plugin disposal during HMR', 10_000)
    const events = stateEvents(state)
    const afterReload = { ...fake.sse }
    assert.equal(afterReload.active, 1)
    assert.equal(afterReload.opened, 2)
    assert.equal(afterReload.closed, 1)
    assert.ok(events.some((event) => event.type === 's6-disposed'))
    await command(['plugin', '--profile', 'web', 'remove', '@dsh-neigong/agent-connect-spikes'], env)
    await waitFor(() => fake.sse.active === 0, 'SSE release after plugin removal')
    const result = {
      status: 'pass',
      afterReload,
      afterRemove: { ...fake.sse },
      disposedEvents: events.filter((event) => event.type === 's6-disposed').length,
    }
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return result
  } finally {
    await stopWeb(web)
  }
}

async function runHeadless(scenario, work, fake, state) {
  const home = path.join(work, 'home')
  const env = environment(home, fake, state)
  await install('headless', env)
  const args = ['headless', '--json', `Run the ${scenario} spike`]
  const { stdout, stderr } = await command(args, env)
  fs.writeFileSync(path.join(work, 'headless.jsonl'), stdout)
  fs.writeFileSync(path.join(work, 'headless.err'), stderr)
  const events = stateEvents(state)
  let result
  if (scenario === 's2') {
    assert.equal(fake.requests.length, 2)
    assert.equal(fake.requests[0].headers.authorization, 'Bearer token-one')
    assert.equal(fake.requests[1].headers.authorization, 'Bearer token-two')
    assert.ok(events.some((event) => event.type === 's2-rotated'))
    result = { status: 'pass', authorizationHeaders: fake.requests.map((request) => request.headers.authorization) }
  } else if (scenario === 's3') {
    assert.equal(fake.requests.length, 3)
    const tools = fake.requests.map((request) => (request.body.tools ?? []).map((tool) => tool.function?.name ?? tool.name))
    assert.equal(tools[0].includes('spike_dynamic'), false)
    assert.equal(tools[1].includes('spike_dynamic'), true)
    assert.equal(tools[2].includes('spike_dynamic'), false)
    assert.ok(events.some((event) => event.type === 's3-dynamic-executed'))
    result = { status: 'pass', dynamicVisibleByRequest: tools.map((names) => names.includes('spike_dynamic')) }
  } else {
    assert.equal(fake.requests.length, 2)
    assert.ok(events.some((event) => event.type === 's4-approval-requested'))
    assert.equal(events.some((event) => event.type === 's4-write-executed'), false)
    result = { status: 'pass', headless: 'denied-without-interactive-approval', writeExecuted: false }
  }
  fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  return result
}

async function run(scenario) {
  const work = path.join(workRoot, scenario)
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(work, { recursive: true })
  const state = path.join(work, 'events.jsonl')
  plugin = path.join(work, 'plugin')
  fs.cpSync(pluginSource, plugin, { recursive: true })
  fs.writeFileSync(path.join(plugin, 'runtime.json'), JSON.stringify({ statePath: state }))
  const fake = await startFakeLlm(scenario)
  try {
    if (scenario === 's1') return await runS1(work, fake, state)
    if (scenario === 's4-web') return await runS4Web(work, fake, state)
    if (scenario.startsWith('s7')) return await runS7(work, fake, state, scenario.endsWith('-web') && (scenario.startsWith('s7-400') ? '400' : true))
    if (scenario === 's8-web') return await runS8Web(work, fake, state)
    if (scenario === 's8-cli') return await runS8Cli(work, fake, state)
    if (scenario === 's9') return await runS9(work, fake, state)
    if (scenario === 's5') return await runS5(work, fake, state)
    if (scenario === 's6') return await runS6(work, fake, state)
    return await runHeadless(scenario, work, fake, state)
  } catch (error) {
    fs.writeFileSync(path.join(work, 'failure.txt'), error.stack ?? String(error))
    throw error
  } finally {
    await fake.close()
  }
}

const requested = process.argv[2] ?? 'all'
const scenarios = requested === 'all' ? ['s1', 's2', 's3', 's4', 's4-web', 's5', 's6', 's7', 's7-web', 's7-403', 's7-403-web', 's7-400', 's7-400-web', 's8-web', 's8-cli', 's9'] : [requested]
for (const scenario of scenarios) {
  assert.ok(['s1', 's2', 's3', 's4', 's4-web', 's5', 's6', 's7', 's7-web', 's7-403', 's7-403-web', 's7-400', 's7-400-web', 's8-web', 's8-cli', 's9'].includes(scenario), `unknown scenario ${scenario}`)
  console.log(`\n=== ${scenario.toUpperCase()} ===`)
  await run(scenario)
}
