/**
 * 企业级 HAR 敏感凭据自动脱敏 + 接口摘要提取 + 大输出落盘（Spill）。
 *
 * 设计目标：
 * - 开发人员从内网浏览器导出老系统 HAR 后，往往携带真实 Cookie / Authorization /
 *   密码 / 手机 / 身份证等敏感值；在把 HAR 喂给 REA 或大模型前，先本地 1 秒脱敏。
 * - 脱敏规则：**完整保留** 协议结构、Header 键名、Cookie 键名（如 JSESSIONID）、
 *   签名头名称（如 X-Sign / X-Timestamp）、URL 路径、参数键名与 JSON 字段结构，
 *   只替换敏感值本身为可识别占位符（如 `<REDACTED_COOKIE_VALUE>`）。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { tmpdir } from 'node:os'

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie2?|set-cookie2?|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-session-id|api-key|apikey|token|access-token|refresh-token|private-token|x-auth-code|x-user-token|x-token|x-session-token|x-app-secret|x-app-key|x-ent-credential|x-dshent-shared-credential|x-redmine-api-key)$/i
const SENSITIVE_HEADER_SUFFIX_RE = /(?:^|-)(?:token|secret|password|passwd|api-?key|auth-?code|credential|session-?id|cookie\d*)$/i
const SIGNATURE_HEADER_RE = /^(?:x-[a-z0-9-]*(?:sign|sig|hmac|sm3|nonce|timestamp|ts|app-?id|app-?key|tenant|org|dept|company|corp|auth-?code)[a-z0-9-]*|signature|digest)$/i
const SENSITIVE_FIELD_RE = /(?:pass(?:word|wd)?|pwd|secret|token|ticket|cookie|session|credential|apikey|api_key|private_?key|access_?key|auth|bearer|_?csrf|_?xsrf|id_?card|idcard|identity|bank_?card|phone|mobile|tel|salary|payroll)/i
const SENSITIVE_QUERY_ONLY_RE = /^(?:code|auth_?code|oauth_?code|state|session_state|id_token|_?csrf|_?xsrf)$/i
const STATIC_ASSET_RE = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|webp|mp4|webm|mp3)(?:\?|$)/i
const HTML_SENSITIVE_ATTR_NAME_RE = /(?:pass(?:word|wd)?|pwd|secret|token|_?csrf|_?xsrf|api_?key|credential)/i
const SCRIPT_SECRET_PROP_RE = /(['"]?)([A-Za-z0-9_$-]*(?:password|passwd|pwd|secret|token|api_?key|access_?key|private_?key|_?csrf|_?xsrf|authorization|x-[a-z0-9-]*sign))\1(\s*:\s*)(['"])((?:\\.|(?!\4)[^\\])*)\4/gi
const SCRIPT_SECRET_VAR_RE = /(\b(?:const|let|var)\s+([A-Za-z0-9_$]*(?:password|passwd|pwd|secret|token|api_?key|access_?key|csrf|xsrf|credential)[A-Za-z0-9_$]*)\s*=\s*)(['"])((?:\\.|(?!\3)[^\\])*)\3/gi
const DOCUMENT_COOKIE_RE = /(\bdocument\.cookie\s*=\s*)(['"])((?:\\.|(?!\2)[^\\])*)\2/gi
const INLINE_SENSITIVE_QUERY_RE = /([?&#])([A-Za-z0-9_.-]+)=([^&#\s'"`<>]+)/g
const XML_SENSITIVE_TAG_RE = /<([A-Za-z0-9_.-]*:)?([A-Za-z0-9_.-]*(?:Password|Passwd|Pwd|Secret|SessionToken|AccessToken|IdToken|ApiKey|Token|Credential|AuthCode))(\b[^>]*)>([^<]+)<\/\1?\2>/gi
const MAX_HAR_FILE_BYTES = 50 * 1024 * 1024

function isSensitiveInputTag(tag) {
  if (/\btype\s*=\s*(?:(['"]?)password\1)/i.test(tag)) return true
  for (const m of tag.matchAll(/\b(?:id|name)\s*=\s*(?:(['"])([^'"]*)\1|([^\s>]+))/gi)) {
    const val = m[2] ?? m[3] ?? ''
    if (HTML_SENSITIVE_ATTR_NAME_RE.test(val)) return true
  }
  return false
}

function redactHtmlOrScriptText(text, stats) {
  if (typeof text !== 'string' || text === '') return text
  let out = text.replace(/<input\b[^>]*>/gi, (tag) => {
    if (!isSensitiveInputTag(tag)) return tag
    return tag.replace(/(\bvalue\s*=\s*)(?:(['"])((?:\\.|(?!\2)[^\\])*)\2|([^\s>]+))/gi, (_, prefix, quote) => {
      stats.fields += 1
      const q = quote || '"'
      return `${prefix}${q}<REDACTED_INPUT>${q}`
    })
  })
  out = out.replace(/<meta\b[^>]*>/gi, (tag) => {
    let isSecretMeta = false
    for (const m of tag.matchAll(/\bname\s*=\s*(?:(['"])([^'"]*)\1|([^\s>]+))/gi)) {
      const val = m[2] ?? m[3] ?? ''
      if (HTML_SENSITIVE_ATTR_NAME_RE.test(val)) {
        isSecretMeta = true
        break
      }
    }
    if (!isSecretMeta) return tag
    return tag.replace(/(\bcontent\s*=\s*)(?:(['"])((?:\\.|(?!\2)[^\\])*)\2|([^\s>]+))/gi, (_, prefix, quote) => {
      stats.fields += 1
      const q = quote || '"'
      return `${prefix}${q}<REDACTED_META>${q}`
    })
  })
  out = out.replace(XML_SENSITIVE_TAG_RE, (_full, ns, local, attrs) => {
    stats.fields += 1
    const tag = `${ns ?? ''}${local}`
    return `<${tag}${attrs}>&lt;REDACTED:${local}&gt;</${tag}>`
  })
  out = redactInlineQueryTokens(out, stats)
  out = out.replace(SCRIPT_SECRET_PROP_RE, (_full, q1, key, colon, q2) => {
    stats.fields += 1
    return `${q1}${key}${q1}${colon}${q2}<REDACTED:${key}>${q2}`
  })
  out = out.replace(SCRIPT_SECRET_VAR_RE, (_full, prefix, key, q) => {
    stats.fields += 1
    return `${prefix}${q}<REDACTED:${key}>${q}`
  })
  out = out.replace(DOCUMENT_COOKIE_RE, (_full, prefix, q) => {
    stats.fields += 1
    return `${prefix}${q}<REDACTED_COOKIE>${q}`
  })
  return redactTextPatterns(out)
}

function normalizeEntryTimings(entry) {
  const next = {}
  if (typeof entry?.time === 'number' && entry.time < 0) {
    next.time = 0
  }
  if (entry?.timings && typeof entry.timings === 'object') {
    const timings = { ...entry.timings }
    let changed = false
    for (const field of ['blocked', 'dns', 'connect', 'send', 'wait', 'receive', 'ssl']) {
      if (typeof timings[field] === 'number' && timings[field] < 0) {
        timings[field] = 0
        changed = true
      }
    }
    if (changed) next.timings = timings
  }
  return next
}

const PHONE_CN_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const IDCARD_CN_RE = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g
const BANKCARD_CN_RE = /(?<!\d)(?:62\d{14,17}|(?:4|5[1-5])\d{14,15})(?!\d)/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const BASIC_AUTH_RE = /\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi

/** 只保留 Cookie 键名，把所有值替换为占位符。 */
export function redactCookieHeader(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return raw
  return raw
    .split(';')
    .map((part) => {
      const idx = part.indexOf('=')
      if (idx === -1) return part.trim()
      const key = part.slice(0, idx).trim()
      return `${key}=<REDACTED_COOKIE>`
    })
    .join('; ')
}

/** 脱敏 Set-Cookie：保留 Cookie 名和属性（Path/HttpOnly/SameSite/Secure），隐藏值。 */
export function redactSetCookieHeader(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return raw
  const parts = raw.split(';')
  if (parts.length === 0) return raw
  const first = parts[0]
  const idx = first.indexOf('=')
  const head = idx === -1 ? first : `${first.slice(0, idx).trim()}=<REDACTED_COOKIE>`
  return [head, ...parts.slice(1).map((p) => p.trim())].join('; ')
}

/** 对字符串中的明文 JWT / Bearer / Basic / 银行卡 / 手机号 / 身份证号进行模式脱敏。 */
export function redactTextPatterns(text) {
  if (typeof text !== 'string' || text === '') return text
  return text
    .replace(JWT_RE, '<REDACTED_JWT>')
    .replace(BEARER_RE, '$1<REDACTED_TOKEN>')
    .replace(BASIC_AUTH_RE, '$1<REDACTED_CREDENTIAL>')
    .replace(IDCARD_CN_RE, '<REDACTED_IDCARD>')
    .replace(BANKCARD_CN_RE, '<REDACTED_BANKCARD>')
    .replace(PHONE_CN_RE, '<REDACTED_PHONE>')
}

/** 递归脱敏 JSON 值：保留所有键名和嵌套结构，只打码敏感键的值与敏感字符串模式。 */
export function redactJsonValue(value, keyName = '', stats = { fields: 0 }) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (keyName && SENSITIVE_FIELD_RE.test(keyName)) {
      stats.fields += 1
      return `<REDACTED:${keyName}>`
    }
    return redactTextPatterns(value)
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    if (keyName && SENSITIVE_FIELD_RE.test(keyName)) {
      stats.fields += 1
      return `<REDACTED:${keyName}>`
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, keyName, stats))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactJsonValue(v, k, stats)
    }
    return out
  }
  return value
}

function redactHeaders(headers, meta) {
  if (!Array.isArray(headers)) return headers
  return headers.map((h) => {
    const name = String(h?.name ?? '')
    const lower = name.toLowerCase()
    const value = String(h?.value ?? '')
    if (SIGNATURE_HEADER_RE.test(name)) {
      meta.signatureHeaders.add(name)
    }
    if (lower === 'cookie' || lower === 'cookie2') {
      meta.redactedHeaders += 1
      for (const seg of value.split(';')) {
        const eq = seg.indexOf('=')
        if (eq > 0) meta.cookieNames.add(seg.slice(0, eq).trim())
      }
      return { ...h, value: redactCookieHeader(value) }
    }
    if (lower === 'set-cookie' || lower === 'set-cookie2') {
      meta.redactedHeaders += 1
      const eq = value.indexOf('=')
      if (eq > 0) meta.cookieNames.add(value.slice(0, eq).trim())
      return { ...h, value: redactSetCookieHeader(value) }
    }
    if (SENSITIVE_HEADER_RE.test(name) || SENSITIVE_HEADER_SUFFIX_RE.test(lower)) {
      meta.redactedHeaders += 1
      meta.authHeaders.add(name)
      const scheme = lower === 'authorization' && /^[A-Za-z]+\s+/.test(value)
        ? `${value.split(/\s+/)[0]} <REDACTED_CREDENTIAL>`
        : '<REDACTED_HEADER>'
      return { ...h, value: scheme }
    }
    if (lower === 'location' || lower === 'referer' || (value.includes('?') && value.includes('='))) {
      return { ...h, value: redactUrlQuery(value, meta) }
    }
    return { ...h, value: redactTextPatterns(value) }
  })
}

function isSensitiveQueryParam(name) {
  return SENSITIVE_FIELD_RE.test(name) || SENSITIVE_QUERY_ONLY_RE.test(name)
}

function redactNameValueList(items, stats, queryMode = false) {
  if (!Array.isArray(items)) return items
  return items.map((item) => {
    const name = String(item?.name ?? '')
    const val = String(item?.value ?? '')
    if (SENSITIVE_FIELD_RE.test(name) || (queryMode && SENSITIVE_QUERY_ONLY_RE.test(name))) {
      stats.fields += 1
      return { ...item, value: `<REDACTED:${name}>` }
    }
    return { ...item, value: queryMode ? redactNestedQueryValue(val, stats, 0) : redactTextPatterns(val) }
  })
}

function redactMultipartForm(text, stats) {
  // 匹配 multipart/form-data 每个字段的头部与值（支持 \r\n 与 \n）
  return text.replace(
    /(Content-Disposition:\s*form-data;[^\r\n]*\bname="([^"]+)"[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n)([\s\S]*?)(?=\r?\n--|$)/gi,
    (full, head, fieldName, bodyVal) => {
      if (SENSITIVE_FIELD_RE.test(fieldName) || SENSITIVE_QUERY_ONLY_RE.test(fieldName)) {
        stats.fields += 1
        return `${head}<REDACTED:${fieldName}>`
      }
      return `${head}${redactTextPatterns(bodyVal)}`
    },
  )
}

function redactMalformedJsonText(text, stats) {
  // JSON 截断或非法导致 JSON.parse 失败时，仍按键名打码明文字符串/数字字段
  const afterStrings = text.replace(
    /"([^"\\]+)"(\s*:\s*)"((?:\\.|[^"\\])*)"/g,
    (full, key, colon) => {
      if (SENSITIVE_FIELD_RE.test(key)) {
        stats.fields += 1
        return `"${key}"${colon}"<REDACTED:${key}>"`
      }
      return full
    },
  )
  const afterNums = afterStrings.replace(
    /"([^"\\]+)"(\s*:\s*)(-?\d+(?:\.\d+)?)/g,
    (full, key, colon) => {
      if (SENSITIVE_FIELD_RE.test(key)) {
        stats.fields += 1
        return `"${key}"${colon}"<REDACTED:${key}>"`
      }
      return full
    },
  )
  return redactTextPatterns(afterNums)
}

function redactBodyText(text, mimeType, stats) {
  if (typeof text !== 'string' || text === '') return text
  const mime = String(mimeType ?? '').toLowerCase()
  const trimmed = text.trim()
  if (mime.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      return JSON.stringify(redactJsonValue(parsed, '', stats))
    } catch {
      return redactMalformedJsonText(text, stats)
    }
  }
  if (mime.includes('multipart/form-data') || /Content-Disposition:\s*form-data;/i.test(text)) {
    return redactMultipartForm(text, stats)
  }
  if (mime.includes('x-www-form-urlencoded')) {
    return text
      .split('&')
      .map((pair) => {
        const idx = pair.indexOf('=')
        if (idx === -1) return redactTextPatterns(pair)
        let k = pair.slice(0, idx)
        try { k = decodeURIComponent(k.replace(/\+/g, ' ')) } catch { /* keep raw */ }
        if (SENSITIVE_FIELD_RE.test(k) || SENSITIVE_QUERY_ONLY_RE.test(k)) {
          stats.fields += 1
          return `${pair.slice(0, idx)}=<REDACTED:${k}>`
        }
        const rawV = pair.slice(idx + 1)
        let decodedV = rawV
        try { decodedV = decodeURIComponent(rawV.replace(/\+/g, ' ')) } catch { /* keep raw */ }
        const cleaned = redactNestedQueryValue(decodedV, stats, 0)
        if (cleaned !== decodedV) {
          return `${pair.slice(0, idx)}=${encodeURIComponent(cleaned)}`
        }
        return `${pair.slice(0, idx)}=${redactTextPatterns(rawV)}`
      })
      .join('&')
  }
  return redactHtmlOrScriptText(text, stats)
}

function redactResponseContent(content, stats) {
  if (!content) return content
  const text = content.text
  if (typeof text !== 'string' || text === '') return content
  const mime = String(content.mimeType ?? '').toLowerCase()
  const isBase64 = String(content.encoding ?? '').toLowerCase() === 'base64'
  if (isBase64) {
    const isBinary = /^(?:image|audio|video|font)\//i.test(mime) || mime === 'application/octet-stream' || mime === 'application/pdf'
    if (isBinary) return content
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8')
      const cleaned = redactBodyText(decoded, mime, stats)
      return { ...content, text: Buffer.from(cleaned, 'utf8').toString('base64') }
    } catch {
      return content
    }
  }
  return { ...content, text: redactBodyText(text, mime, stats) }
}

const REL_PLACEHOLDER_ORIGIN = 'http://__dsh_rel__.invalid'

function redactHashFragment(rawHash, stats, depth) {
  if (!rawHash || rawHash === '#') return rawHash
  const body = rawHash.slice(1)
  if (!body.includes('=')) return `#${redactUrlSafeText(body)}`
  const segs = body.split('&')
  const cleaned = segs.map((seg) => {
    const eq = seg.indexOf('=')
    if (eq === -1) return redactUrlSafeText(seg)
    const rawKey = seg.slice(0, eq)
    const rawVal = seg.slice(eq + 1)
    let k = rawKey
    let v = rawVal
    try { k = decodeURIComponent(rawKey) } catch { /* ignore */ }
    try { v = decodeURIComponent(rawVal) } catch { /* ignore */ }
    if (isSensitiveQueryParam(k)) {
      stats.fields += 1
      return `${encodeURIComponent(k)}=${safeUrlRedactTag(k)}`
    }
    const cleanVal = redactNestedQueryValue(v, stats, depth)
    return `${encodeURIComponent(k)}=${encodeURIComponent(cleanVal)}`
  })
  return `#${cleaned.join('&')}`
}

function redactInlineQueryTokens(text, stats) {
  return text.replace(INLINE_SENSITIVE_QUERY_RE, (full, sep, key) => {
    if (!isSensitiveQueryParam(key)) return full
    stats.fields += 1
    return `${sep}${key}=${safeUrlRedactTag(key)}`
  })
}

function redactNestedQueryValue(v, stats, depth) {
  if (typeof v !== 'string' || v === '') return v
  if (depth >= 4) return redactTextPatterns(v)
  const trimmed = v.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed)
      return JSON.stringify(redactJsonValue(parsed, '', stats))
    } catch {
      // fall through
    }
  }
  if ((v.includes('?') || v.includes('&') || v.includes('#')) && v.includes('=')) {
    return redactUrlQuery(v, stats, depth + 1)
  }
  // 处理二次/三次 URL 编码的嵌套重定向参数（例如 %252Fauth%253Faccess_token%253D...）
  if (v.includes('%')) {
    try {
      const decoded = decodeURIComponent(v)
      if (decoded !== v) {
        const cleaned = redactNestedQueryValue(decoded, stats, depth + 1)
        if (cleaned !== decoded) {
          return encodeURIComponent(cleaned)
        }
      }
    } catch {
      // ignore malformed % sequence
    }
  }
  return redactTextPatterns(v)
}

function safeUrlRedactTag(name) {
  return `REDACTED_${String(name ?? 'VALUE').replace(/[^A-Za-z0-9._~-]/g, '_')}`
}

function redactUrlSafeText(text) {
  return redactTextPatterns(text)
    .replace(/<([A-Za-z0-9_:-]+)>/g, (_, inner) => safeUrlRedactTag(inner.replace(/^REDACTED[:_]?/i, '') || 'VALUE'))
    .replace(/[<>]/g, '')
}

function redactUrlQuery(rawUrl, stats, depth = 0) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)
  const looksRelativeUrl = rawUrl.startsWith('/') || rawUrl.startsWith('?') || rawUrl.startsWith('#') ||
    (!/[\s"'<>]/.test(rawUrl) && rawUrl.includes('?') && rawUrl.includes('='))
  if (!isAbsolute && !looksRelativeUrl) {
    return redactTextPatterns(redactInlineQueryTokens(rawUrl, stats))
  }
  const addedLeadingSlash = !isAbsolute && !rawUrl.startsWith('/') && !rawUrl.startsWith('?') && !rawUrl.startsWith('#')
  const parseInput = addedLeadingSlash ? `/${rawUrl}` : rawUrl
  try {
    const u = isAbsolute ? new URL(rawUrl) : new URL(parseInput, REL_PLACEHOLDER_ORIGIN)
    const cleanPathRaw = redactUrlSafeText(u.pathname)
    const cleanPath = addedLeadingSlash ? cleanPathRaw.replace(/^\//, '') : cleanPathRaw
    const base = isAbsolute
      ? `${u.origin}${cleanPath}`
      : (rawUrl.startsWith('?') || rawUrl.startsWith('#') ? '' : cleanPath)
    const hash = u.hash ? redactHashFragment(u.hash, stats, depth) : ''
    if (!u.search) return `${base}${hash}`
    const pairs = []
    for (const [k, v] of u.searchParams.entries()) {
      if (isSensitiveQueryParam(k)) {
        stats.fields += 1
        pairs.push(`${encodeURIComponent(k)}=${safeUrlRedactTag(k)}`)
      } else {
        const cleanedVal = redactNestedQueryValue(v, stats, depth)
        pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(cleanedVal)}`)
      }
    }
    return `${base}?${pairs.join('&')}${hash}`
  } catch {
    return redactUrlSafeText(rawUrl)
  }
}

function normalizeEndpointPath(rawUrl) {
  try {
    const u = new URL(rawUrl)
    const normalizedPath = u.pathname
      .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/{uuid}')
      .replace(/\/\d+(?=\/|$)/g, '/{id}')
    return { origin: u.origin, path: normalizedPath, queryKeys: [...new Set([...u.searchParams.keys()])] }
  } catch {
    return { origin: 'unknown', path: String(rawUrl ?? ''), queryKeys: [] }
  }
}

/**
 * 脱敏整份 HAR 对象并返回脱敏副本 + 面向内功台扩展对接的结构化摘要。
 */
export function sanitizeHarDocument(harDoc, options = {}) {
  const dropStaticAssets = options.dropStaticAssets !== false
  const entries = Array.isArray(harDoc?.log?.entries) ? harDoc.log.entries : []
  const meta = {
    redactedHeaders: 0,
    fields: 0,
    cookieNames: new Set(),
    authHeaders: new Set(),
    signatureHeaders: new Set(),
    origins: new Set(),
  }
  const endpoints = new Map()
  const sanitizedEntries = []
  let skippedStatic = 0

  for (const entry of entries) {
    const reqUrl = String(entry?.request?.url ?? '')
    if (dropStaticAssets && STATIC_ASSET_RE.test(reqUrl)) {
      skippedStatic += 1
      continue
    }
    const method = String(entry?.request?.method ?? 'GET').toUpperCase()
    const status = Number(entry?.response?.status ?? 0)
    const { origin, path, queryKeys } = normalizeEndpointPath(reqUrl)
    if (origin !== 'unknown') meta.origins.add(origin)

    const cleanReq = {
      ...entry.request,
      url: redactUrlQuery(reqUrl, meta),
      headers: redactHeaders(entry.request?.headers, meta),
      cookies: Array.isArray(entry.request?.cookies)
        ? entry.request.cookies.map((c) => {
            if (c?.name) meta.cookieNames.add(String(c.name))
            return { ...c, value: '<REDACTED_COOKIE>' }
          })
        : entry.request?.cookies,
      queryString: redactNameValueList(entry.request?.queryString, meta, true),
      postData: entry.request?.postData
        ? {
            ...entry.request.postData,
            params: redactNameValueList(entry.request.postData.params, meta),
            text: redactBodyText(entry.request.postData.text, entry.request.postData.mimeType, meta),
          }
        : entry.request?.postData,
    }
    const cleanRes = {
      ...entry.response,
      ...(typeof entry.response?.redirectURL === 'string'
        ? { redirectURL: redactUrlQuery(entry.response.redirectURL, meta) }
        : {}),
      headers: redactHeaders(entry.response?.headers, meta),
      cookies: Array.isArray(entry.response?.cookies)
        ? entry.response.cookies.map((c) => {
            if (c?.name) meta.cookieNames.add(String(c.name))
            return { ...c, value: '<REDACTED_COOKIE>' }
          })
        : entry.response?.cookies,
      content: redactResponseContent(entry.response?.content, meta),
    }

    const cleanInitiator = entry?._initiator && typeof entry._initiator === 'object'
      ? {
          ...entry._initiator,
          ...(typeof entry._initiator.url === 'string' ? { url: redactUrlQuery(entry._initiator.url, meta) } : {}),
          ...(entry._initiator.stack && Array.isArray(entry._initiator.stack.callFrames)
            ? {
                stack: {
                  ...entry._initiator.stack,
                  callFrames: entry._initiator.stack.callFrames.map((cf) => ({
                    ...cf,
                    ...(typeof cf?.url === 'string' ? { url: redactUrlQuery(cf.url, meta) } : {}),
                  })),
                },
              }
            : {}),
        }
      : entry?._initiator

    sanitizedEntries.push({
      ...entry,
      ...normalizeEntryTimings(entry),
      ...(cleanInitiator !== undefined ? { _initiator: cleanInitiator } : {}),
      request: cleanReq,
      response: cleanRes,
    })

    const epKey = `${method} ${origin}${path}`
    const existing = endpoints.get(epKey) ?? {
      method,
      origin,
      path,
      count: 0,
      statuses: new Set(),
      queryKeys: new Set(),
      likelyReadOnly: method === 'GET' || method === 'HEAD',
    }
    existing.count += 1
    if (status > 0) existing.statuses.add(status)
    for (const qk of queryKeys) existing.queryKeys.add(qk)
    endpoints.set(epKey, existing)
  }

  const cleanPages = Array.isArray(harDoc?.log?.pages)
    ? harDoc.log.pages.map((p) => ({
        ...p,
        ...(typeof p?.title === 'string' ? { title: redactUrlQuery(p.title, meta) } : {}),
      }))
    : harDoc?.log?.pages

  const sanitized = {
    ...harDoc,
    log: {
      ...(harDoc?.log ?? {}),
      ...(cleanPages !== undefined ? { pages: cleanPages } : {}),
      entries: sanitizedEntries,
    },
  }

  const endpointList = [...endpoints.values()]
    .map((e) => ({
      method: e.method,
      origin: e.origin,
      path: e.path,
      count: e.count,
      statuses: [...e.statuses].sort((a, b) => a - b),
      queryKeys: [...e.queryKeys].sort(),
      likelyReadOnly: e.likelyReadOnly,
    }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))

  const audit = auditSanitizedHar(sanitized, meta)

  return {
    sanitized,
    summary: {
      totalEntries: entries.length,
      keptEntries: sanitizedEntries.length,
      skippedStatic,
      origins: [...meta.origins].sort(),
      cookieNames: [...meta.cookieNames].sort(),
      authHeaders: [...meta.authHeaders].sort(),
      signatureHeaders: [...meta.signatureHeaders].sort(),
      redactedHeaders: meta.redactedHeaders,
      redactedFields: meta.fields,
      audit,
      endpoints: endpointList,
    },
  }
}

const AUDIT_HIGH_RISK_PATTERNS = [
  /Bearer (?!<REDACTED|%3CREDACTED|REDACTED_)[A-Za-z0-9._-]{16,}/g,
  /Basic (?!<REDACTED|%3CREDACTED|REDACTED_)[A-Za-z0-9+/=]{12,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /[?&#](?:access_token|id_token|refresh_token|ticket|auth_code|api_key)=(?!<REDACTED|%3CREDACTED|REDACTED_)[^&"'\s]{4,}/gi,
]

export function auditSanitizedHar(sanitized, meta = {}) {
  const dumped = JSON.stringify(sanitized) ?? ''
  let residualCount = 0
  for (const re of AUDIT_HIGH_RISK_PATTERNS) {
    re.lastIndex = 0
    const matches = dumped.match(re)
    if (matches) residualCount += matches.length
  }
  const redactedFieldCount = Number.isFinite(meta.fields) ? meta.fields : 0
  const redactedHeaders = Number.isFinite(meta.redactedHeaders) ? meta.redactedHeaders : 0
  return {
    redactedHeaders,
    redactedFieldCount,
    residualHighRiskMatches: residualCount,
    passed: residualCount === 0,
  }
}

function isWithinRoot(targetPath, rootDir) {
  let realTarget
  let realRoot
  try {
    realRoot = realpathSync(resolvePath(rootDir))
  } catch {
    return false
  }
  try {
    realTarget = realpathSync(targetPath)
  } catch {
    const parent = dirname(targetPath)
    try {
      realTarget = join(realpathSync(parent), basename(targetPath))
    } catch {
      return false
    }
  }
  const rel = relative(realRoot, realTarget)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 读取本地原始 HAR 文件并写出脱敏文件 `*.sanitized.har`。 */
export function sanitizeHarFile(inputPath, options = {}) {
  const baseDir = options.baseDir ? resolvePath(options.baseDir) : process.cwd()
  const absInput = isAbsolute(inputPath) ? resolvePath(inputPath) : resolvePath(baseDir, inputPath)
  if (Array.isArray(options.allowedRoots) && options.allowedRoots.length > 0) {
    const allowed = options.allowedRoots.some((root) => isWithinRoot(absInput, root))
    if (!allowed) {
      throw new Error(`拒绝读取允许目录范围之外的文件：${absInput}`)
    }
  } else if (options.confineToBaseDir && !isWithinRoot(absInput, baseDir)) {
    throw new Error(`拒绝读取当前工作目录范围之外的 HAR 文件：${absInput}`)
  }
  const st = statSync(absInput)
  if (st.isDirectory()) {
    throw new Error(`目标路径是目录，无法作为 HAR 读取：${absInput}`)
  }
  const maxBytes = Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
    ? options.maxFileBytes
    : MAX_HAR_FILE_BYTES
  if (st.size > maxBytes) {
    throw new Error(`HAR 文件过大（${st.size} 字节，上限 ${maxBytes} 字节），请先缩小抓包范围或开启过滤静态资源。`)
  }
  const raw = readFileSync(absInput, 'utf8')
  const parsed = JSON.parse(raw)
  const { sanitized, summary } = sanitizeHarDocument(parsed, options)
  const ext = extname(absInput) || '.har'
  const base = basename(absInput, ext)
  const outputPath = options.outputPath
    ? (isAbsolute(options.outputPath) ? resolvePath(options.outputPath) : resolvePath(baseDir, options.outputPath))
    : join(dirname(absInput), `${base}.sanitized${ext}`)
  if (Array.isArray(options.allowedRoots) && options.allowedRoots.length > 0) {
    const allowed = options.allowedRoots.some((root) => isWithinRoot(outputPath, root))
    if (!allowed) {
      throw new Error(`拒绝写入允许目录范围之外的文件：${outputPath}`)
    }
  } else if (options.confineToBaseDir && !isWithinRoot(outputPath, baseDir)) {
    throw new Error(`拒绝写入当前工作目录范围之外的 HAR 文件：${outputPath}`)
  }
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
  return { inputPath: absInput, outputPath, summary }
}

/**
 * 大输出落盘（Spill）：超长抓包或脚本分析结果不撑爆上下文，落盘并返回路径与前段摘要。
 */
export function spillLargeText(text, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 20000
  const str = String(text ?? '')
  if (str.length <= maxChars) {
    return { spilled: false, text: str, totalChars: str.length }
  }
  const spillDir = options.spillDir ? resolvePath(options.spillDir) : join(tmpdir(), 'ent-legacy-probe-spill')
  const keep = Number.isFinite(options.keep) && options.keep > 0 ? options.keep : 40
  mkdirSync(spillDir, { recursive: true })
  const hash = createHash('sha256').update(str).digest('hex').slice(0, 10)
  const filePath = join(spillDir, `${Date.now()}-${hash}.txt`)
  writeFileSync(filePath, str, 'utf8')

  // 滚动清理超出保留数的旧文件
  try {
    const items = readdirSync(spillDir)
      .map((name) => {
        const full = join(spillDir, name)
        return { full, mtime: statSync(full).mtimeMs }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of items.slice(keep)) {
      try { unlinkSync(stale.full) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const head = str.slice(0, maxChars)
  return {
    spilled: true,
    filePath,
    totalChars: str.length,
    text: `${head}\n\n[已截断：总长 ${str.length} 字符，全文已落盘至 ${filePath}，可使用 legacy_probe_read_spill 分段查看]`,
  }
}
