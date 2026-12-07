// Offline stand-in for the two vendor executables, using their real CLI JSON envelopes.
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const feishu = path.basename(process.argv[1]) === 'lark-cli'
const dir = process.env[feishu ? 'LARKSUITE_CLI_CONFIG_DIR' : 'TMEET_CLI_CONFIG_DIR']
if (process.env[feishu ? 'LARKSUITE_CLI_DATA_DIR' : 'TMEET_CLI_DATA_DIR'] !== path.join(dir, 'credentials')) process.exit(3)
const flag = name => {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}
const readAtFile = val => (typeof val === 'string' && val.startsWith('@') ? fs.readFileSync(val.slice(1), 'utf8') : val)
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
  const granted = fs.readFileSync(authFile, 'utf8')
  if (args[1] === '+fetch') {
    if (flag('--as') !== 'user' || flag('--doc-format') !== 'markdown' || !granted.includes('docx:document:readonly')) process.exit(2)
    const scope = flag('--scope')
    if (scope === 'outline') {
      console.log(JSON.stringify({ ok: true, identity: 'user', data: { document: { content: '# 一、需求评审\n## 二、验收标准' } } }))
    } else if (scope === 'keyword') {
      console.log(JSON.stringify({ ok: true, identity: 'user', data: { document: { content: '关键词命中：' + flag('--keyword') } } }))
    } else if (flag('--doc').includes('LongDoc')) {
      console.log(JSON.stringify({ ok: true, identity: 'user', data: { document: { content: '超长段落内容。'.repeat(12000) } } }))
    } else {
      console.log(JSON.stringify({ ok: true, identity: 'user', data: { document: { content: '评审决定：周五冻结需求。' } } }))
    }
  } else if (args[1] === '+search') {
    console.log(JSON.stringify({
      ok: true, identity: 'user',
      data: {
        results: [{
          entity_type: 'DOC',
          title_highlighted: '<h>Q4采购</h>制度',
          result_meta: {
            doc_types: 'DOCX',
            token: 'Policy1',
            url: 'https://acme.feishu.cn/docx/Policy1',
            update_time_iso: '2026-12-01T10:00:00+08:00',
          },
        }],
      },
    }))
  } else if (args[1] === '+create') {
    const content = readAtFile(flag('--content'))
    console.log(JSON.stringify({
      ok: true, identity: 'user',
      data: { url: 'https://acme.feishu.cn/docx/NewDoc1', title: flag('--title'), length: content.length },
    }))
  } else if (args[1] === '+update') {
    const content = readAtFile(flag('--content'))
    console.log(JSON.stringify({
      ok: true, identity: 'user',
      data: { updated: true, command: flag('--command'), length: content.length },
    }))
  } else process.exit(2)
} else if (feishu && args[0] === 'sheets') {
  if (args[1] === '+workbook-info') {
    console.log(JSON.stringify({
      ok: true, identity: 'user',
      data: {
        sheets: [
          { sheet_id: 's1', sheet_name: '比价明细', resource_type: 'sheet', row_count: 10, column_count: 4 },
        ],
      },
    }))
  } else if (args[1] === '+cells-get') {
    console.log(JSON.stringify({
      ok: true, identity: 'user',
      data: {
        ranges: [{
          actual_range: 'A1:B2',
          cells: [[{ value: '物料' }, { value: '报价' }], [{ value: '螺丝' }, { value: 12.5 }]],
        }],
      },
    }))
  } else if (args[1] === '+cells-set') {
    const cells = JSON.parse(readAtFile(flag('--cells')))
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { updated: cells.length } }))
  } else if (args[1] === '+workbook-create') {
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { url: 'https://acme.feishu.cn/sheets/NewSheet1' } }))
  } else process.exit(2)
} else if (feishu && args[0] === 'base') {
  if (args[1] === '+table-list') {
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { tables: [{ id: 'tbl1', name: '采购台账' }] } }))
  } else if (args[1] === '+field-list') {
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { fields: [{ id: 'fld1', name: '供应商', type: 'text' }] } }))
  } else if (args[1] === '+record-list') {
    console.log('| 供应商 | 金额 |\n| --- | --- |\n| 华星 | 5000 |')
  } else if (args[1] === '+record-upsert') {
    if (flag('--format') !== 'json') process.exit(2)
    const fields = JSON.parse(flag('--json'))
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { record: { record_id: flag('--record-id') || 'rec_new', fields } } }))
  } else process.exit(2)
} else if (feishu && args[0] === 'drive') {
  if (args[1] === '+inspect') {
    const url = flag('--url')
    if (url.includes('WikiSheet')) console.log(JSON.stringify({ ok: true, identity: 'user', data: { type: 'sheet', token: 'SheetFromWiki' } }))
    else console.log(JSON.stringify({ ok: true, identity: 'user', data: { type: 'docx', token: 'DocFromWiki' } }))
  } else if (args[1] === '+add-comment') {
    const body = JSON.parse(readAtFile(flag('--content')))
    console.log(JSON.stringify({ ok: true, identity: 'user', data: { comment_id: 'cmt_1', count: body.length } }))
  } else process.exit(2)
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
