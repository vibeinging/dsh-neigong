import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sanitizeHarDocument, sanitizeHarFile, spillLargeText } from '../lib/sanitize.js'

const SAMPLE_HAR = {
  log: {
    version: '1.2',
    entries: [
      {
        request: {
          method: 'GET',
          url: 'http://oa.corp.internal/static/app.js',
          headers: [],
        },
        response: { status: 200, headers: [], content: { mimeType: 'application/javascript', text: 'console.log(1)' } },
      },
      {
        request: {
          method: 'GET',
          url: 'http://oa.corp.internal/api/forms/1024?status=pending&token=secret-url-token',
          headers: [
            { name: 'Cookie', value: 'JSESSIONID=real-session-9999; ROUTEID=.node1' },
            { name: 'Authorization', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig12345678' },
            { name: 'X-SM3-Sign', value: 'abc123signature' },
            { name: 'X-Dept-Code', value: 'FIN-01' },
          ],
          cookies: [{ name: 'JSESSIONID', value: 'real-session-9999' }],
          queryString: [
            { name: 'status', value: 'pending' },
            { name: 'token', value: 'secret-url-token' },
          ],
        },
        response: {
          status: 200,
          headers: [{ name: 'Set-Cookie', value: 'JSESSIONID=rotated-8888; Path=/; HttpOnly' }],
          content: {
            mimeType: 'application/json',
            text: JSON.stringify({
              id: 1024,
              title: '差旅报销单',
              applicantPhone: '13800138000',
              idCard: '110101199001011234',
              deptCode: 'FIN-01',
              rawNote: '联系人手机 13912345678',
            }),
          },
        },
      },
      {
        request: {
          method: 'POST',
          url: 'http://oa.corp.internal/api/forms/1024/approve',
          headers: [{ name: 'Cookie', value: 'JSESSIONID=real-session-9999' }],
          postData: {
            mimeType: 'application/json',
            text: JSON.stringify({ comment: '同意', approverPassword: 'MySecretPassword!' }),
          },
        },
        response: {
          status: 200,
          headers: [],
          content: { mimeType: 'application/json', text: JSON.stringify({ ok: true }) },
        },
      },
    ],
  },
}

test('sanitizeHarDocument 100% 打码凭据与个人敏感值，同时保留键名、签名头与接口摘要', () => {
  const { sanitized, summary } = sanitizeHarDocument(SAMPLE_HAR)
  const dumped = JSON.stringify(sanitized)

  // 绝不能残留真实敏感值
  for (const secret of [
    'real-session-9999',
    'rotated-8888',
    'eyJhbGciOiJIUzI1NiJ9',
    'secret-url-token',
    '13800138000',
    '13912345678',
    '110101199001011234',
    'MySecretPassword!',
  ]) {
    assert.equal(dumped.includes(secret), false, `脱敏后不应残留敏感值：${secret}`)
  }

  // 关键结构与键名必须完整保留
  assert.equal(summary.skippedStatic, 1)
  assert.equal(summary.keptEntries, 2)
  assert.deepEqual(summary.cookieNames, ['JSESSIONID', 'ROUTEID'])
  assert.deepEqual(summary.authHeaders, ['Authorization'])
  assert.ok(summary.signatureHeaders.includes('X-SM3-Sign'))
  assert.ok(summary.signatureHeaders.includes('X-Dept-Code'))
  assert.equal(summary.endpoints.length, 2)
  assert.equal(summary.endpoints[0].path, '/api/forms/{id}')
  assert.equal(summary.endpoints[0].likelyReadOnly, true)
  assert.equal(summary.endpoints[1].path, '/api/forms/{id}/approve')
  assert.equal(summary.endpoints[1].likelyReadOnly, false)

  // 验证脱敏后响应体 JSON 依然合法且字段名保留
  const resBody = JSON.parse(sanitized.log.entries[0].response.content.text)
  assert.equal(resBody.title, '差旅报销单')
  assert.equal(resBody.deptCode, 'FIN-01')
  assert.equal(resBody.applicantPhone, '<REDACTED:applicantPhone>')
  assert.equal(resBody.idCard, '<REDACTED:idCard>')
  assert.match(resBody.rawNote, /<REDACTED_PHONE>/)
})

test('sanitizeHarFile 写出 *.sanitized.har 且可重复读取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-probe-har-'))
  try {
    const input = join(dir, 'oa.har')
    writeFileSync(input, JSON.stringify(SAMPLE_HAR), 'utf8')
    const out = sanitizeHarFile(input)
    assert.equal(out.outputPath, join(dir, 'oa.sanitized.har'))
    const raw = readFileSync(out.outputPath, 'utf8')
    assert.equal(raw.includes('real-session-9999'), false)
    assert.ok(raw.includes('JSESSIONID=<REDACTED_COOKIE>'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('spillLargeText 超长文本落盘并保留可读摘要', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-probe-spill-'))
  try {
    const big = 'A'.repeat(2500)
    const res = spillLargeText(big, { maxChars: 500, spillDir: dir, keep: 3 })
    assert.equal(res.spilled, true)
    assert.equal(readFileSync(res.filePath, 'utf8'), big)
    assert.match(res.text, /已截断/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeHarDocument 脱敏相对 Location / redirectURL / Referer / 嵌套 next 与数组内 Basic 凭据', () => {
  const har = {
    log: {
      entries: [
        {
          request: {
            method: 'GET',
            url: 'http://oa.internal/login?next=%2Fcb%3Ftoken%3Dleak_in_next%26ticket%3Dtk_nest',
            headers: [
              { name: 'Referer', value: 'http://oa.internal/sso?ticket=tk_referer_999&token=ref_tok_888' },
            ],
            cookies: [],
            queryString: [],
          },
          response: {
            status: 302,
            redirectURL: '/callback?ticket=tk_secret_777&token=abc999',
            headers: [
              { name: 'Location', value: '/callback?ticket=tk_secret_777&token=abc999' },
              { name: 'X-OA-Redirect-Full', value: 'http://oa.internal/callback?ticket=tk_abs_888&token=abs999' },
            ],
            cookies: [],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ deepArr: ['Basic dXNlcjpwYXNzMTIz', '13812345678'] }),
            },
          },
        },
      ],
    },
  }
  const { sanitized } = sanitizeHarDocument(har)
  const dumped = JSON.stringify(sanitized)
  for (const leaked of ['tk_secret_777', 'abc999', 'tk_abs_888', 'abs999', 'tk_referer_999', 'ref_tok_888', 'leak_in_next', 'tk_nest', 'dXNlcjpwYXNzMTIz', '13812345678']) {
    assert.equal(dumped.includes(leaked), false, `不应残留敏感值：${leaked}`)
  }
  assert.ok(sanitized.log.entries[0].response.redirectURL.startsWith('/callback?'))
  assert.ok(dumped.includes('Basic <REDACTED_CREDENTIAL>'))
})

test('sanitizeHarDocument 脱敏三重编码、OAuth code、multipart、截断 JSON、base64 响应体与自由文本银行卡', () => {
  const b64Payload = Buffer.from(
    JSON.stringify({ secret: 'base64_secret_leak_555', password: 'Base64Pass#999', phone: '13800138000' }),
    'utf8',
  ).toString('base64')
  const multipartBody = [
    '------WebKitFormBoundary123',
    'Content-Disposition: form-data; name="username"',
    '',
    'bob',
    '------WebKitFormBoundary123',
    'Content-Disposition: form-data; name="password"',
    '',
    'MySecretPass!99',
    '------WebKitFormBoundary123',
    'Content-Disposition: form-data; name="csrf_token"',
    '',
    'csrf_abc123',
    '------WebKitFormBoundary123--',
  ].join('\r\n')
  const har = {
    log: {
      entries: [
        {
          request: {
            method: 'POST',
            url: 'http://oa.internal/sso?jump=%252Fauth%253Faccess_token%253Dtriple_leak_444',
            headers: [],
            cookies: [],
            queryString: [{ name: 'code', value: 'oauth_qs_code_111' }],
            postData: { mimeType: 'multipart/form-data; boundary=----WebKitFormBoundary123', text: multipartBody },
          },
          response: {
            status: 302,
            redirectURL: '/cb?code=oauth_code_777&api_key=key_888',
            headers: [{ name: 'Location', value: '/sso?jump=%252Fauth%253Faccess_token%253Dtriple_leak_444' }],
            cookies: [],
            content: { mimeType: 'application/json', encoding: 'base64', text: b64Payload },
          },
        },
        {
          request: { method: 'POST', url: 'http://oa.internal/trunc', headers: [], cookies: [], queryString: [] },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: {
              mimeType: 'application/json',
              text: '{"code":0,"token": "raw_trunc_secret_000", "note": "card 6222021234567890123", "broken": ',
            },
          },
        },
      ],
    },
  }
  const { sanitized } = sanitizeHarDocument(har)
  const dumped = JSON.stringify(sanitized)
  const decodedB64 = Buffer.from(sanitized.log.entries[0].response.content.text, 'base64').toString('utf8')
  const combined = dumped + '\n' + decodedB64
  for (const leaked of [
    'triple_leak_444',
    'oauth_code_777',
    'oauth_qs_code_111',
    'key_888',
    'MySecretPass!99',
    'csrf_abc123',
    'raw_trunc_secret_000',
    '6222021234567890123',
    'base64_secret_leak_555',
    'Base64Pass#999',
    '13800138000',
  ]) {
    assert.equal(combined.includes(leaked), false, `不应残留敏感值：${leaked}`)
  }
  // 确保 JSON 业务状态码 "code":0 未被误脱敏
  assert.ok(sanitized.log.entries[1].response.content.text.includes('"code":0'))
})
