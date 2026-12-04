import { delimiter } from 'node:path'
import { expect, it } from 'vitest'
import { desktopHostEnvironment, desktopNodeEnvironment } from '../src/node-environment.ts'

it('keeps private Desktop launchers out of the Host environment inherited by PTC', () => {
  const environment = { PATH: '/user/bin', HOME: '/user' }
  expect(desktopNodeEnvironment('/desktop/electron', undefined, environment)).toEqual({
    ...environment, ELECTRON_RUN_AS_NODE: '1',
  })
  expect(environment).toEqual({ PATH: '/user/bin', HOME: '/user' })
})

it('provides private launchers only to package installation processes', () => {
  expect(desktopNodeEnvironment('/desktop/electron', '/desktop/bin', { PATH: '/user/bin' })).toEqual({
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: '/desktop/electron',
    PATH: `/desktop/bin${delimiter}/user/bin`,
  })
})

it('starts the enterprise host without personal model credentials or SDK overrides', () => {
  const env = desktopHostEnvironment('/electron', {
    PATH: '/bin', OPENAI_API_KEY: 'personal', OpenAI_Custom_Headers: 'local', ANTHROPIC_AUTH_TOKEN: 'personal',
    ENT_TOKEN: 'environment-login', ENT_TOKEN_REFRESH: 'environment-refresh', PI_CACHE_RETENTION: 'long',
  })
  expect(env).toEqual({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' })
})
