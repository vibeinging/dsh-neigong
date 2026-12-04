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
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-session-id|api-key|apikey|token|access-token|refresh-token|private-token)$/i
const SIGNATURE_HEADER_RE = /^(?:x-[a-z0-9-]*(?:sign|sig|hmac|sm3|nonce|timestamp|ts|app-?id|app-?key|tenant|org|dept|company|corp)[a-z0-9-]*|signature|digest)$/i
const SENSITIVE_FIELD_RE = /(?:pass(?:word|wd)?|pwd|secret|token|ticket|cookie|session|credential|apikey|api_key|private_?key|access_?key|auth|bearer|id_?card|idcard|identity|bank_?card|phone|mobile|tel|salary|payroll)/i
const SENSITIVE_QUERY_ONLY_RE = /^(?:code|auth_?code|oauth_?code|state|session_state|id_token|csrf)$/i
const STATIC_ASSET_RE = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|webp|mp4|webm|mp3)(?:\?|$)/i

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
    if (lower === 'cookie') {
      meta.redactedHeaders += 1
      for (const seg of value.split(';')) {
        const eq = seg.indexOf('=')
        if (eq > 0) meta.cookieNames.add(seg.slice(0, eq).trim())
      }
      return { ...h, value: redactCookieHeader(value) }
    }
    if (lower === 'set-cookie') {
      meta.redactedHeaders += 1
      const eq = value.indexOf('=')
      if (eq > 0) meta.cookieNames.add(value.slice(0, eq).trim())
      return { ...h, value: redactSetCookieHeader(value) }
    }
    if (SENSITIVE_HEADER_RE.test(name)) {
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
        try { k = decodeURIComponent(k) } catch { /* keep raw */ }
        if (SENSITIVE_FIELD_RE.test(k) || SENSITIVE_QUERY_ONLY_RE.test(k)) {
          stats.fields += 1
          return `${pair.slice(0, idx)}=<REDACTED:${k}>`
        }
        return `${pair.slice(0, idx)}=${redactTextPatterns(pair.slice(idx + 1))}`
      })
      .join('&')
  }
  return redactTextPatterns(text)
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

function redactNestedQueryValue(v, stats, depth) {
  if (typeof v !== 'string' || v === '') return v
  if (depth >= 4) return redactTextPatterns(v)
  if ((v.includes('?') || v.includes('&')) && v.includes('=')) {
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

function redactUrlQuery(rawUrl, stats, depth = 0) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)
  const looksRelativeUrl = rawUrl.startsWith('/') || rawUrl.startsWith('?')
  if (!isAbsolute && !looksRelativeUrl) {
    return redactTextPatterns(rawUrl)
  }
  try {
    const u = isAbsolute ? new URL(rawUrl) : new URL(rawUrl, REL_PLACEHOLDER_ORIGIN)
    if (!u.search) return redactTextPatterns(rawUrl)
    const pairs = []
    for (const [k, v] of u.searchParams.entries()) {
      if (isSensitiveQueryParam(k)) {
        stats.fields += 1
        pairs.push(`${encodeURIComponent(k)}=<REDACTED:${k}>`)
      } else {
        const cleanedVal = redactNestedQueryValue(v, stats, depth)
        pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(cleanedVal)}`)
      }
    }
    const base = isAbsolute
      ? `${u.origin}${u.pathname}`
      : (rawUrl.startsWith('?') ? '' : u.pathname)
    const hash = u.hash ? redactTextPatterns(u.hash) : ''
    return `${base}?${pairs.join('&')}${hash}`
  } catch {
    return redactTextPatterns(rawUrl)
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

    sanitizedEntries.push({ ...entry, request: cleanReq, response: cleanRes })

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

  const sanitized = {
    ...harDoc,
    log: {
      ...(harDoc?.log ?? {}),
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
      endpoints: endpointList,
    },
  }
}

/** 读取本地原始 HAR 文件并写出脱敏文件 `*.sanitized.har`。 */
export function sanitizeHarFile(inputPath, options = {}) {
  const absInput = resolvePath(inputPath)
  const raw = readFileSync(absInput, 'utf8')
  const parsed = JSON.parse(raw)
  const { sanitized, summary } = sanitizeHarDocument(parsed, options)
  const ext = extname(absInput) || '.har'
  const base = basename(absInput, ext)
  const outputPath = options.outputPath
    ? resolvePath(options.outputPath)
    : join(dirname(absInput), `${base}.sanitized${ext}`)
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
