// Enterprise-hardened package metadata & atomic file helper.
// Replaces upstream update.js/self-heal.js with pure local metadata reads (zero network).

import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(__dirname, '..')

export function selfDir() {
  try {
    return realpathSync(PKG_DIR)
  } catch {
    return PKG_DIR
  }
}

function readVersionFromDisk() {
  try {
    const raw = readFileSync(path.join(selfDir(), 'package.json'), 'utf8')
    return String(JSON.parse(raw).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
}

export const LOADED_VERSION = readVersionFromDisk()

export function diskVersion() {
  return readVersionFromDisk()
}

export function writeFileAtomic(dest, data) {
  const dir = path.dirname(dest)
  mkdirSync(dir, { recursive: true })
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`
  try {
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, dest)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore cleanup error */ }
    throw err
  }
}
