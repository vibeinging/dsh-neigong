/** Package terminal launch scripts that reuse the installed Electron runtime. */

import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Copy the platform launcher into the application's public command directory.
 * @param destination - Physical runtime/cli directory prepared for the application.
 * @param platform - Target Desktop operating system.
 */
export function prepareDesktopCli(destination: string, platform: 'darwin' | 'win32'): void {
  const name = platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const alias = platform === 'win32' ? 'dsh-neigong.cmd' : 'dsh-neigong'
  const source = join(import.meta.dirname, '..', 'cli', name)
  const binDir = join(destination, 'bin')
  mkdirSync(binDir, { recursive: true })
  for (const targetName of [name, alias]) {
    const command = join(binDir, targetName)
    copyFileSync(source, command)
    if (platform === 'darwin') chmodSync(command, 0o755)
  }
}
