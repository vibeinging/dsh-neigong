import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseProbeInput } from '../lib/command.js'
import { PROBE_WORKFLOWS, renderWorkflowPrompt } from '../lib/workflows.js'

test('parseProbeInput 正确解析开关、档位、体检与带提问直发', () => {
  assert.deepEqual(parseProbeInput(''), { action: 'on', profile: undefined, request: '' })
  assert.deepEqual(parseProbeInput('off'), { action: 'off', profile: 'off', request: '' })
  assert.deepEqual(parseProbeInput('status'), { action: 'status', profile: undefined, request: '' })
  assert.deepEqual(parseProbeInput('doctor'), { action: 'doctor', profile: undefined, request: '' })
  assert.deepEqual(parseProbeInput('on desktop'), { action: 'on', profile: 'desktop', request: '' })
  assert.deepEqual(parseProbeInput('web 分析 ./oa.har'), { action: 'on', profile: 'web', request: '分析 ./oa.har' })
  assert.deepEqual(parseProbeInput('帮我扒一下这个老系统的登录签名'), {
    action: 'on',
    profile: undefined,
    request: '帮我扒一下这个老系统的登录签名',
  })
})

test('5 个内功台向导模板均可校验必填项并渲染完整闭环指令', () => {
  assert.equal(PROBE_WORKFLOWS.length, 5)

  assert.throws(() => renderWorkflowPrompt('screen-scout', { systemName: '老 ERP' }), /核心要跑通的业务场景/)
  const screenPrompt = renderWorkflowPrompt('screen-scout', {
    systemName: '老 ERP 采购台',
    businessGoal: '查询待审批订单与导出对账明细',
  })
  assert.match(screenPrompt, /ent-field-engineer/)
  assert.match(screenPrompt, /ent_connect/)
  assert.match(screenPrompt, /ent-app-design/)

  assert.throws(() => renderWorkflowPrompt('har-to-extension', { harPath: './a.har' }), /老系统名称/)

  const harPrompt = renderWorkflowPrompt('har-to-extension', {
    harPath: './captures/oa.har',
    systemName: '老 OA 审批系统',
    businessScope: '查待办、提交请假单',
  })
  assert.match(harPrompt, /legacy_probe_sanitize_har/)
  assert.match(harPrompt, /ent-legacy-probe/)
  assert.match(harPrompt, /ent-extension-dev/)
  assert.match(harPrompt, /dsh-neigong extension check/)

  const cdpPrompt = renderWorkflowPrompt('cdp-auth-trace', {
    targetOrigin: 'http://oa.corp.internal',
    actionDesc: '提交报销单时 X-Sign 生成',
  })
  assert.match(cdpPrompt, /list_browser_targets/)
  assert.match(cdpPrompt, /body_lock/)

  const sandboxPrompt = renderWorkflowPrompt('sandbox-from-har', {
    harPath: './captures/erp.har',
    sandboxDir: './sandbox/erp',
  })
  assert.match(sandboxPrompt, /legacy_probe_sanitize_har/)
  assert.match(sandboxPrompt, /AgentEnv/)

  const clientPrompt = renderWorkflowPrompt('client-inspect', {
    artifactPath: './MesClient.dll',
    focusArea: '入库单查询接口',
  })
  assert.match(clientPrompt, /\.NET/)
  assert.match(clientPrompt, /ent-extension-dev/)
})
