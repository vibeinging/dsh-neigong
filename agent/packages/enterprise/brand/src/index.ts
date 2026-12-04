/**
 * ent, node half. Everything the ent product changes about the UI lives in
 * the browser half; this entry exists so the composition loader has a valid
 * plugin to mount and mirrors the shape sibling ent plugins use.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'

/** Cordis plugin name. */
export const name = 'ent'

/** No host-side services are required. */
export const inject: readonly string[] = []

/** No host-side configuration. */
export interface Config {}

/** Mount: nothing to do on the host side. */
export function apply(_ctx: Context, _config: Config): void {}
