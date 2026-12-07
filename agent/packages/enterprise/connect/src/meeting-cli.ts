import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { meetingLink, meetingNames, type MeetingSource, type MeetingState } from './meeting-source.js'

import { paginateDocumentText, type DocumentLink } from './document-source.js'

const exec = promisify(execFile)
const meetingScopes = ['minutes:minutes.basic:read', 'minutes:minutes.artifacts:read']
const feishuDocReadScopes = [
  'docx:document:readonly',
  'docx:document',
  'docx:document:create',
  'docx:document:write_only',
  'docs:document.content:read',
]
const feishuDocWriteScopes = [
  'docx:document',
  'docx:document:create',
  'docx:document:write_only',
]
const feishuDocRequestScopes = [
  'docx:document:readonly',
  'docx:document:create',
  'docx:document:write_only',
  'wiki:wiki:readonly',
  'wiki:node:read',
  'search:docs:read',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet.meta:read',
  'sheets:spreadsheet:create',
  'sheets:spreadsheet:write_only',
  'base:app:read',
  'base:table:read',
  'base:field:read',
  'base:record:read',
  'base:record:create',
  'base:record:update',
  'drive:drive.metadata:readonly',
  'docs:document.comment:read',
  'docs:document.comment:create',
]
const maxBytes = 128 * 1024
type Recording = NonNullable<ReturnType<typeof meetingLink>>
type Connection = { state: MeetingState; url?: string; writable?: boolean }

// Launch the native binary behind the official npm shim so cancel also stops OAuth polling.
async function cliFile(directory: string, source: MeetingSource) {
  const windows = process.platform === 'win32'
  const bin = source === 'feishu' ? 'lark-cli' : 'tmeet'
  const direct = path.join(directory, bin + (windows ? '.exe' : ''))
  const resolved = await realpath(direct).catch(() => '')
  if (resolved && !resolved.endsWith('.js')) return resolved
  const pkg = source === 'feishu' ? '@larksuite/cli' : '@tencentcloud/tmeet'
  const root = resolved ? path.dirname(path.dirname(resolved)) : path.join(directory, 'node_modules', pkg)
  if (source === 'feishu') return path.join(root, 'bin', 'lark-cli' + (windows ? '.exe' : ''))
  const target = process.platform === 'darwin' ? (process.arch === 'arm64' ? 'macOS-AppleSilicon' : 'macOS-Intel')
    : windows ? 'Windows-x86_64.exe' : (process.arch === 'arm64' ? 'Linux-ARM64' : 'Linux-x86_64')
  return path.join(root, 'dist', 'tmeet-' + target)
}

/** Each CLI owns its credentials in a directory specific to the employee and platform. */
export class MeetingCLI {
  private waiting = new Map<string, { link: Promise<Connection>; cancel: () => void }>()
  constructor(private root: string) {}

  dispose() { for (const job of this.waiting.values()) job.cancel() }

  cancel(owner: string, purpose: MeetingSource | 'feishu-docs') {
    const source = purpose === 'feishu-docs' ? 'feishu' : purpose
    const key = owner + '/' + source
    const pending = this.waiting.get(key)
    if (pending) {
      pending.cancel()
      this.waiting.delete(key)
    }
  }

  private async command(owner: string, source: MeetingSource) {
    if (!/^[0-9a-f]{64}$/.test(owner)) throw new Error('企业账号无效')
    const dir = path.join(this.root, owner, source)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const bin = source === 'feishu' ? 'lark-cli' : 'tmeet'
    // Do not inherit workstation-wide provider tokens, CLI profiles or other agent identities.
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['PATH','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','USER','LANG','TMPDIR','TEMP','TMP','DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','SSL_CERT_FILE']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    env.LARKSUITE_CLI_CONFIG_DIR = dir
    env.LARKSUITE_CLI_DATA_DIR = path.join(dir, 'credentials')
    env.TMEET_CLI_CONFIG_DIR = dir
    env.TMEET_CLI_DATA_DIR = path.join(dir, 'credentials')
    env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1'
    env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1'
    const directories = (env.PATH ?? '').split(path.delimiter)
    if (process.platform !== 'win32') directories.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'))
    for (const directory of directories.filter(path.isAbsolute)) {
      const file = await cliFile(directory, source)
      try { await access(file, constants.X_OK); return { file, dir, env } } catch { /* next install location */ }
    }
    throw Object.assign(new Error('请安装官方 ' + bin + ' 命令行工具'), { code: 'ENOENT' })
  }

  async connection(owner: string, purpose: MeetingSource | 'feishu-docs', connect = false, signal?: AbortSignal): Promise<Connection> {
    const source = purpose === 'feishu-docs' ? 'feishu' : purpose
    const scopes = purpose === 'feishu-docs' ? feishuDocRequestScopes : meetingScopes
    const key = owner + '/' + source
    const existing = this.waiting.get(key)
    if (existing) return existing.link
    const cmd = await this.command(owner, source).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!cmd) return { state: 'install' }
    let state: MeetingState = 'authorize'
    let writable: boolean | undefined
    if (source === 'feishu') {
      const configured = await access(path.join(cmd.dir, 'config.json')).then(() => true, () => false)
      if (!configured) state = 'setup'
      else {
        const { stdout } = await exec(cmd.file, ['auth', 'status', '--json'], { env: cmd.env, cwd: cmd.dir, timeout: 15000, signal })
        const info = JSON.parse(stdout)
        const user = info.identities?.user
        const granted = new Set(String(user?.scope ?? info.scope ?? '').split(/\s+/).filter(Boolean))
        const ok = purpose === 'feishu-docs'
          ? feishuDocReadScopes.some(scope => granted.has(scope))
          : meetingScopes.every(scope => granted.has(scope))
        if (info.identity === 'user' && ok) {
          state = 'ready'
          if (purpose === 'feishu-docs') writable = feishuDocWriteScopes.some(scope => granted.has(scope))
        }
      }
    } else {
      const { stdout } = await exec(cmd.file, ['auth', 'status'], { env: cmd.env, cwd: cmd.dir, timeout: 20000, signal })
      if (/^Logged in\s*$/m.test(stdout) && /RefreshToken:\s*valid\b/.test(stdout)) state = 'ready'
    }
    if (!connect) return { state, ...(writable !== undefined ? { writable } : {}) }
    const raced = this.waiting.get(key)
    if (raced) return raced.link
    const args = source === 'tencent' ? ['auth', 'login', '--no-browser']
      : state === 'setup' ? ['config', 'init', '--new'] : ['auth', 'login', '--scope', scopes.join(' '), '--json']
    const child = spawn(cmd.file, args, { env: cmd.env, cwd: cmd.dir, stdio: ['ignore','pipe','pipe'], timeout: 310000, windowsHide: true })
    const link = new Promise<Connection>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => { child.kill(); reject(new Error('暂时无法获取授权链接，请重试')) }, 30000)
      const receive = (chunk: Buffer) => {
        buffer = (buffer + chunk.toString()).slice(-32768)
        for (const line of buffer.split(/\r?\n/).slice(0,-1)) {
          const candidate = line.trim().replace(/^authorize url:\s*/i, '')
          let address = candidate
          if (candidate.startsWith('{')) {
            try { address = JSON.parse(candidate).verification_uri_complete } catch { continue }
          }
          if (!address || !/^https:\/\//.test(address)) continue
          try {
            const url = new URL(address)
            const domains = source === 'feishu' ? ['feishu.cn', 'larksuite.com', 'larkoffice.com'] : ['meeting.tencent.com', 'meeting.qq.com']
            if (url.username || url.password || url.port || !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) continue
            clearTimeout(timer); resolve({ state: 'waiting', url: address }); return
          } catch { /* CLI progress line */ }
        }
      }
      child.stdout.on('data', receive)
      child.stderr.on('data', receive)
      const end = () => {
        clearTimeout(timer)
        if (this.waiting.get(key)?.link === link) this.waiting.delete(key)
        reject(new Error('授权窗口已结束，请重新连接' + meetingNames[source]))
      }
      child.once('error', end)
      child.once('close', end)
    })
    this.waiting.set(key, { link, cancel: () => child.kill() })
    return link
  }

  async runFeishu(
    owner: string,
    args: string[],
    signal: AbortSignal,
    opts?: { cwd?: string; maxBuffer?: number; checkConnection?: boolean },
  ): Promise<string> {
    if (opts?.checkConnection !== false && (await this.connection(owner, 'feishu-docs', false, signal)).state !== 'ready') {
      throw new Error('请在能力中心的「连接器」里连接飞书文档，再回到本会话继续。')
    }
    const cmd = await this.command(owner, 'feishu')
    try {
      const { stdout } = await exec(cmd.file, args, {
        env: cmd.env,
        cwd: opts?.cwd ?? cmd.dir,
        signal,
        timeout: 60000,
        maxBuffer: opts?.maxBuffer ?? 4 << 20,
      })
      return stdout
    } catch (error: any) {
      signal.throwIfAborted()
      const detail = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`
      if (/99991672|99991679|insufficient.*scope|missing.*scope|scope.*required/i.test(detail)) {
        throw new Error('飞书文档当前授权缺少该操作所需权限，请到能力中心点击飞书文档「重新授权」后重试。')
      }
      throw error
    }
  }

  async document(owner: string, link: DocumentLink, signal: AbortSignal): Promise<string> {
    if (link.source !== 'feishu-docs') throw new Error('需要飞书文档链接')
    let content: unknown
    try {
      const stdout = await this.runFeishu(owner, ['docs', '+fetch', '--doc', link.url, '--as', 'user', '--doc-format', 'markdown', '--json'], signal, {
        maxBuffer: 4 << 20,
      })
      const result = JSON.parse(stdout)
      if (!result.ok || result.identity !== 'user') throw new Error()
      content = result.data?.document?.content
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.message.includes('连接飞书文档')) throw error
      if (error instanceof Error && error.message.includes('重新授权')) throw error
      throw new Error('飞书文档读取失败。请用已连接的飞书账号打开原文，确认有查看权限，并检查知识库页面是否为文字文档。')
    }
    return paginateDocumentText(content)
  }

  async transcript(owner: string, recording: Recording, signal: AbortSignal): Promise<string> {
    if ((await this.connection(owner, recording.source, false, signal)).state !== 'ready') {
      throw new Error('请点会话顶部的应用名称，连接' + meetingNames[recording.source] + '，回到本会话后继续。')
    }
    const { file, dir, env } = await this.command(owner, recording.source)
    const run = async (args: string[], cwd: string) => {
      try {
        const { stdout } = await exec(file, args, { env, cwd, signal, timeout: 60000, maxBuffer: 8 << 20 })
        return JSON.parse(stdout)
      } catch {
        signal.throwIfAborted()
        throw new Error(meetingNames[recording.source] + '读取失败，请检查录制是否已生成、本账号的查看权限和连接状态。')
      }
    }
    if (recording.source === 'feishu') {
      // Feishu protects its configuration tree from artifact writes.
      const work = await mkdtemp(path.join(os.tmpdir(), 'ent-meeting-transcript-'))
      try {
        const result = await run(['minutes','+detail','--minute-tokens',recording.token,'--transcript','--as','user','--json'], work)
        const item = (result.data?.minutes ?? result.minutes)?.find((r: { minute_token: string }) => r.minute_token === recording.token)
        const reported = item?.artifacts?.transcript_file
        if (typeof reported !== 'string' || !reported) throw new Error('此妙记暂无可读取的逐字稿，请检查转写状态和妙记查看权限。')
        const filePath = await realpath(path.resolve(work, reported))
        if (!filePath.startsWith(await realpath(work) + path.sep) || path.basename(filePath) !== 'transcript.txt') throw new Error('逐字稿文件无效')
        if ((await stat(filePath)).size > maxBytes) throw new Error('逐字稿超过单次读取上限，请分段提供会议笔记。')
        const text = (await readFile(filePath, 'utf8')).trim()
        if (!text) throw new Error('飞书尚未生成逐字稿')
        return text
      } finally { await rm(work, { recursive: true, force: true }) }
    }
    const lines: string[] = []
    const cursors = new Set<string>()
    let cursor = '', bytes = 0
    do {
      const args = ['record','content','--action','transcript','--share-url',recording.url,'--format','json']
      if (cursor) args.push('--page-token', cursor)
      const { data } = await run(args, dir)
      if (!Array.isArray(data?.minutes)) throw new Error('腾讯会议未返回逐字稿，请检查录制链接和查看权限。')
      if (data.minutes.some((part: { is_transcripts_complete?: boolean }) => part.is_transcripts_complete === false)) {
        throw new Error('腾讯会议仍在生成逐字稿，请稍后再试。')
      }
      for (const minute of data.minutes) for (const para of minute.paragraphs ?? []) for (const sentence of para.sentences ?? []) {
        const words = (sentence.words ?? []).map((word: { text: string }) => word.text).join('')
        if (!words) continue
        const speaker = sentence.speaker?.user_name ?? sentence.speaker?.username
        const line = speaker ? speaker + '：' + words : words
        bytes += Buffer.byteLength(line) + 1
        if (bytes > maxBytes) throw new Error('逐字稿超过单次读取上限，请分段提供会议笔记。')
        lines.push(line)
      }
      if (!data.has_more) break
      cursor = data.next_page_token
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || cursors.size >= 100) throw new Error('腾讯会议逐字稿分页不完整，请稍后重试。')
      cursors.add(cursor)
    } while (cursor)
    if (!lines.length) throw new Error('腾讯会议尚未生成可读取的逐字稿')
    return lines.join('\n')
  }
}
