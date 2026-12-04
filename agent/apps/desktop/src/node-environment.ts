/** Electron Node-mode startup, with private shell launchers scoped to package installation. */

import { delimiter } from 'node:path'

/**
 * Select Electron's Node mode and the shell launcher used by package scripts.
 * @param executable - Electron executable running the application.
 * @param bin - Directory containing the node shell launcher.
 * @param environment - Caller environment preserved for plugin execution.
 * @returns Environment for a Node-mode child process.
 */
export function desktopNodeEnvironment(executable: string, bin: string | undefined, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    ELECTRON_RUN_AS_NODE: '1',
    ...(bin === undefined ? {} : { DSH_DESKTOP_NODE_EXECUTABLE: executable, PATH: `${bin}${delimiter}${environment.PATH ?? ''}` }),
  }
}

/** The model SDK runs in this child. Keep personal provider credentials and SDK defaults out of it. */
export function desktopHostEnvironment(executable: string, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = desktopNodeEnvironment(executable, undefined, environment)
  for (const key of Object.keys(result)) {
    if (/^(OPENAI_|ANTHROPIC_|DEEPSEEK_|ENT_TOKEN(?:_|$)|PI_CACHE_RETENTION$)/i.test(key)) delete result[key]
  }
  return result
}
