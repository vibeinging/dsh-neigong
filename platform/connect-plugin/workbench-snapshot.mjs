import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dest = fileURLToPath(new URL('./src/shared/', import.meta.url))
const lock = join(dest, 'workbench.snapshot.json')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// The standalone Server build has no Agent checkout or TypeScript workspace.
export function workbenchSnapshot(agent, verify) {
  const plugin = join(agent, 'packages/enterprise/connect')
  const source = join(plugin, 'src/workbench.ts')
  const files = ['workbench.js', 'workbench.d.ts']
  if (verify) {
    const expected = JSON.parse(readFileSync(lock, 'utf8'))
    if (existsSync(source) && hash(readFileSync(source)) !== expected.source) {
      throw Error('Workbench source changed. Rebuild the plugin snapshot.')
    }
    for (const name of files) {
      if (hash(readFileSync(join(dest, name))) !== expected[name]) throw Error('Workbench snapshot mismatch: ' + name)
    }
    return
  }
  const hashes = { source: hash(readFileSync(source)) }
  mkdirSync(dest, { recursive: true })
  for (const name of files) {
    const emitted = readFileSync(join(plugin, 'lib/types', name), 'utf8').replace(/^\/\/# sourceMappingURL=.*$/gm, '').trimEnd()
    const bytes = '// Generated from the Agent workbench model by connect-plugin/build.mjs.\n' + emitted + '\n'
    writeFileSync(join(dest, name), bytes)
    hashes[name] = hash(bytes)
  }
  writeFileSync(lock, JSON.stringify(hashes, null, 2) + '\n')
}
