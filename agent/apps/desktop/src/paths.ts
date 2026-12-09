/** Filesystem ownership for the Electron-managed DSH-Neigong desktop installation. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const NEIGONG_HOME_DIR_NAME = '.dsh-neigong'
export const NEIGONG_HOME_ENV = 'DSH_NEIGONG_HOME'

function expandHomePath(raw: string, fallbackHomeDir: string): string {
  if (raw === '~') return resolve(fallbackHomeDir)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(fallbackHomeDir, raw.slice(2))
  return resolve(raw)
}

/**
 * Resolve the isolated home directory for DSH-Neigong Desktop so it can coexist
 * side-by-side with upstream DeepSeek Harness (`~/.dsh`).
 * Precedence: `DSH_NEIGONG_HOME` > `DSH_HOME` > `~/.dsh-neigong`.
 */
export function resolveNeigongDesktopHome(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHomeDir: string = homedir(),
): string {
  const neigongHome = (env[NEIGONG_HOME_ENV] ?? '').trim()
  if (neigongHome !== '') return expandHomePath(neigongHome, fallbackHomeDir)
  const explicitDshHome = (env.DSH_HOME ?? '').trim()
  if (explicitDshHome !== '') return expandHomePath(explicitDshHome, fallbackHomeDir)
  return join(fallbackHomeDir, NEIGONG_HOME_DIR_NAME)
}

/** Stable desktop installation paths under the isolated DSH-Neigong home. */
export interface DesktopPaths {
  readonly home?: string
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve every Electron-owned path under the DSH-Neigong desktop home.
 * @param dshHome - DSH-Neigong home directory (defaults to `~/.dsh-neigong`).
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(dshHome: string = resolveNeigongDesktopHome()): DesktopPaths {
  return {
    home: dshHome,
    profile: join(dshHome, 'profiles', 'desktop'),
    lock: join(dshHome, 'profiles', 'desktop', 'lock'),
  }
}
