import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

test('sanitizeHarDocument 脱敏后的 request.url 严格符合 RFC 3986 / absolute-url 格式', () => {
  const har = {
    log: {
      entries: [
        {
          request: {
            method: 'GET',
            url: 'http://oa.corp.internal:8080/api/users/13812345678/detail?dept=FIN&token=secret_tok_123&next=%2Fcb%3Fcode%3Doauth_999#sec=13900001111',
            headers: [],
            cookies: [],
            queryString: [],
          },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { mimeType: 'application/json', text: '{}' },
          },
        },
        {
          request: {
            method: 'GET',
            url: 'http://oa.corp.internal:8080/api/jwt/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig987654#13812345678',
            headers: [],
            cookies: [],
            queryString: [],
          },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { mimeType: 'application/json', text: '{}' },
          },
        },
      ],
    },
  }
  const { sanitized } = sanitizeHarDocument(har)
  for (const entry of sanitized.log.entries) {
    const u = entry.request.url
    assert.equal(u.includes('<'), false, `URL 不应含未编码的 <: ${u}`)
    assert.equal(u.includes('>'), false, `URL 不应含未编码的 >: ${u}`)
    assert.equal(URL.parse(u)?.href, u, `URL 应通过 WHATWG absolute-url 往返校验: ${u}`)
  }
  const dumped = JSON.stringify(sanitized)
  for (const secret of ['13812345678', 'secret_tok_123', 'oauth_999', '13900001111', 'sig987654']) {
    assert.equal(dumped.includes(secret), false, `不应残留敏感值：${secret}`)
  }
})

test('sanitizeHarDocument 归一化负 timings 并脱敏 HTML 表单密码与内联 JS CSRF/签名值', () => {
  const html = `<!doctype html><html><body>
    <input id="password" type="password" value="oa-legacy-pass-99" />
    <script>
      fetch('/oa/api/v1/approvals/summary?deptCode=FIN-01&_csrf=secret_csrf_8812', {
        headers: { 'X-SM3-Sign': 'sm3_demo_sig_2026' },
        body: JSON.stringify({ action: 'approve', token: 'secret_csrf_8812' })
      })
    </script>
  </body></html>`
  const har = {
    log: {
      entries: [
        {
          time: -1,
          timings: { blocked: -1, dns: -1, connect: -1, send: 1, wait: 4, receive: -1 },
          request: {
            method: 'GET',
            url: 'http://127.0.0.1:62043/?_csrf=secret_csrf_8812',
            headers: [],
            cookies: [],
            queryString: [],
          },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { mimeType: 'text/html', text: html },
          },
        },
      ],
    },
  }
  const { sanitized } = sanitizeHarDocument(har)
  const cleanEntry = sanitized.log.entries[0]
  assert.equal(cleanEntry.time, 0)
  assert.equal(cleanEntry.timings.receive, 0)
  assert.equal(cleanEntry.timings.blocked, 0)
  assert.equal(cleanEntry.timings.send, 1)
  assert.equal(cleanEntry.timings.wait, 4)

  const dumped = JSON.stringify(sanitized)
  for (const secret of ['oa-legacy-pass-99', 'secret_csrf_8812', 'sm3_demo_sig_2026']) {
    assert.equal(dumped.includes(secret), false, `不应残留 HTML/JS 敏感值：${secret}`)
  }
  assert.ok(cleanEntry.response.content.text.includes('deptCode=FIN-01'))
  assert.ok(cleanEntry.response.content.text.includes('X-SM3-Sign'))
})

test('sanitizeHarDocument 脱敏 Neigong/企业凭据头、Hash Fragment、任意属性顺序 input、compound JS key、SOAP 与 form-urlencoded 嵌套重定向', () => {
  const html = `
    <input id="f1" name="password" value="pw-reordered-1" />
    <meta content="meta_csrf_secret_2" name="csrf-token" />
    <soapenv:Envelope><soapenv:Header><Password>soap_pass_3</Password></soapenv:Header></soapenv:Envelope>
    <script>
      const cfg = { "accessToken": "compound_tok_4", 'csrfToken': 'compound_csrf_5' };
      const apiSecret = "var_secret_6";
      document.cookie = "JSESSIONID=doc_cookie_7";
    </script>
  `
  const har = {
    log: {
      pages: [{ id: 'p1', title: 'https://oa.corp/sso?token=page_title_tok_8' }],
      entries: [
        {
          _initiator: {
            type: 'script',
            url: 'https://oa.corp/app.js?auth_code=init_code_9',
            stack: { callFrames: [{ url: 'https://oa.corp/sso?ticket=stack_tk_10' }] },
          },
          request: {
            method: 'POST',
            url: 'https://oa.corp/sso#access_token=frag_tok_11&code=frag_code_12',
            headers: [
              { name: 'X-Auth-Code', value: 'auth_code_13' },
              { name: 'X-User-Token', value: 'user_tok_14' },
              { name: 'X-DshEnt-Shared-Credential', value: 'shared_cred_15' },
              { name: 'Cookie2', value: 'SID=cookie2_val_16' },
            ],
            cookies: [],
            queryString: [{ name: 'state', value: '{"token":"json_in_query_17"}' }],
            postData: {
              mimeType: 'application/x-www-form-urlencoded',
              params: [{ name: '_csrf', value: 'param_csrf_18' }],
              text: 'redirect_uri=https%3A%2F%2Foa.corp%2Fcb%3Fticket%3Dform_nest_19&_csrf=form_csrf_20',
            },
          },
          response: {
            status: 200,
            headers: [{ name: 'Location', value: 'callback.jsp?ticket=rel_ticket_21' }],
            cookies: [],
            content: { mimeType: 'text/html', text: html },
          },
        },
      ],
    },
  }
  const { sanitized } = sanitizeHarDocument(har)
  const dumped = JSON.stringify(sanitized)
  for (const s of [
    'pw-reordered-1', 'meta_csrf_secret_2', 'soap_pass_3', 'compound_tok_4', 'compound_csrf_5',
    'var_secret_6', 'doc_cookie_7', 'page_title_tok_8', 'init_code_9', 'stack_tk_10',
    'frag_tok_11', 'frag_code_12', 'auth_code_13', 'user_tok_14', 'shared_cred_15',
    'cookie2_val_16', 'json_in_query_17', 'param_csrf_18', 'form_nest_19', 'form_csrf_20',
    'rel_ticket_21',
  ]) {
    assert.equal(dumped.includes(s), false, `不应残留敏感值：${s}`)
  }
})

test('sanitizeHarFile 支持 baseDir 路径限制与 maxFileBytes 上限拦截', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-probe-confinement-'))
  const outside = mkdtempSync(join(tmpdir(), 'legacy-probe-outside-'))
  try {
    const insideHar = join(dir, 'captures', 'app.har')
    const outsideHar = join(outside, 'secret.har')
    mkdirSync(join(dir, 'captures'), { recursive: true })
    writeFileSync(insideHar, JSON.stringify(SAMPLE_HAR), 'utf8')
    writeFileSync(outsideHar, JSON.stringify(SAMPLE_HAR), 'utf8')
    assert.throws(() => sanitizeHarFile(outsideHar, { baseDir: dir, confineToBaseDir: true }), /范围之外/)
    assert.throws(() => sanitizeHarFile(insideHar, { baseDir: dir, confineToBaseDir: true, maxFileBytes: 10 }), /过大/)
    const ok = sanitizeHarFile('./captures/app.har', { baseDir: dir, confineToBaseDir: true })
    assert.equal(realpathSync(ok.outputPath), join(realpathSync(dir), 'captures', 'app.sanitized.har'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('sanitizeHarDocument 脱敏非 URL pages[].title 中的 #hash 凭据及嵌套重定向 fragment', () => {
  const har = {
    log: {
      pages: [
        { id: 'p1', title: 'OA Portal - /sso/cb#access_token=title_frag_secret_1&id_token=title_id_2' },
        { id: 'p2', title: 'Login redirect #token=title_hash_tok_3' },
      ],
      entries: [
        {
          request: {
            method: 'GET',
            url: 'https://oa.corp/jump?next=%2Fhome%23access_token%3Dnested_frag_4&state=ok',
            headers: [],
            cookies: [],
            queryString: [
              { name: 'next', value: '/home#access_token=qs_nested_frag_5&code=qs_frag_code_6' },
            ],
          },
          response: {
            status: 302,
            redirectURL: 'callback.jsp?target=/done#ticket=nested_rel_ticket_7',
            headers: [],
            cookies: [],
            content: { mimeType: 'text/plain', text: 'ok' },
          },
        },
      ],
    },
  }
  const { sanitized, summary } = sanitizeHarDocument(har)
  const dumped = JSON.stringify(sanitized)
  for (const s of [
    'title_frag_secret_1',
    'title_id_2',
    'title_hash_tok_3',
    'nested_frag_4',
    'qs_nested_frag_5',
    'qs_frag_code_6',
    'nested_rel_ticket_7',
  ]) {
    assert.equal(dumped.includes(s), false, `不应残留敏感值：${s}`)
  }
  assert.equal(summary.audit.passed, true)
  assert.equal(summary.audit.residualHighRiskMatches, 0)
  assert.ok(summary.audit.redactedFieldCount >= 3)
})

test('sanitizeHarDocument audit 报告统计 redactedHeaders 与残留检测结果', () => {
  const { summary } = sanitizeHarDocument(SAMPLE_HAR)
  assert.equal(summary.audit.passed, true)
  assert.equal(summary.audit.residualHighRiskMatches, 0)
  assert.ok(summary.audit.redactedHeaders > 0, `expected redactedHeaders > 0, got ${summary.audit.redactedHeaders}`)
  assert.ok(summary.audit.redactedFieldCount > 0)
})
