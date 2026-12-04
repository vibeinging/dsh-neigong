// Offline stand-in for the two vendor executables, using their public CLI envelopes.
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const feishu = path.basename(process.argv[1]) === 'lark-cli'
const dir = process.env[feishu ? 'LARKSUITE_CLI_CONFIG_DIR' : 'TMEET_CLI_CONFIG_DIR']
if (process.env[feishu ? 'LARKSUITE_CLI_DATA_DIR' : 'TMEET_CLI_DATA_DIR'] !== path.join(dir, 'credentials')) process.exit(3)
const flag = name => args[args.indexOf(name) + 1]
const authFile = path.join(dir, 'test-grant')
if (args[0] === 'config' || args[1] === 'login') {
  const url = feishu ? 'https://open.feishu.cn/test-consent' : 'https://meeting.tencent.com/test-consent'
  console.log(feishu ? JSON.stringify({ verification_uri_complete: url }) : 'authorize url: ' + url)
  setTimeout(() => fs.writeFileSync(args[0] === 'config' ? path.join(dir, 'config.json') : authFile,
    feishu && args[1] === 'login' ? (fs.existsSync(authFile) ? fs.readFileSync(authFile, 'utf8') + ' ' : '') + flag('--scope') : '{}'), 300)
} else if (args[1] === 'status') {
  const ready = fs.existsSync(authFile)
  if (feishu) console.log(JSON.stringify({ identity: ready ? 'user' : 'bot', identities: { user: { scope: ready ? fs.readFileSync(authFile, 'utf8') : '' } } }))
  else console.log(ready ? 'Logged in\n RefreshToken: valid' : 'Not logged in.')
} else if (!fs.existsSync(authFile)) process.exit(1)
else if (feishu && args[0] === 'docs') {
  if (args[1] !== '+fetch' || flag('--as') !== 'user' || flag('--doc-format') !== 'markdown' || !fs.readFileSync(authFile, 'utf8').includes('docx:document:readonly')) process.exit(2)
  console.log(JSON.stringify({ ok: true, identity: 'user', data: { document: { content: '评审决定：周五冻结需求。' } } }))
} else if (feishu) {
  if (process.cwd().startsWith(dir + path.sep)) process.exit(4)
  const token = flag('--minute-tokens')
  if (!args.includes('--transcript') || flag('--as') !== 'user') process.exit(2)
  const file = path.join('minutes', token, 'transcript.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '林澈：周五提交验收清单。')
  console.log(JSON.stringify({ data: { minutes: [{ minute_token: token, artifacts: { transcript_file: file } }] } }))
} else {
  if (flag('--action') !== 'transcript' || !args.includes('--share-url')) process.exit(2)
  const last = args.includes('--page-token')
  const sentence = { speaker: { user_name: '苏宁' }, words: [{ text: last ? '周一确认上线窗口。' : '周五完成联调。' }] }
  console.log(JSON.stringify({ data: { minutes: [{ paragraphs: [{ sentences: [sentence] }] }], has_more: !last, next_page_token: last ? '' : 'opaque-cursor' } }))
}
