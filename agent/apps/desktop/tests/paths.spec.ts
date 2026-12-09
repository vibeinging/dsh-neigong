import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NEIGONG_HOME_DIR_NAME, NEIGONG_HOME_ENV, resolveDesktopPaths, resolveNeigongDesktopHome } from '../src/paths.ts'

describe('resolveNeigongDesktopHome', () => {
  const fakeHome = '/Users/tester'

  it('defaults to ~/.dsh-neigong when neither DSH_NEIGONG_HOME nor DSH_HOME is set', () => {
    const resolved = resolveNeigongDesktopHome({}, fakeHome)
    expect(resolved).toBe(join(fakeHome, NEIGONG_HOME_DIR_NAME))
    expect(resolved).toBe(join(fakeHome, '.dsh-neigong'))
  })

  it('honors DSH_NEIGONG_HOME over DSH_HOME', () => {
    const resolved = resolveNeigongDesktopHome({
      [NEIGONG_HOME_ENV]: '/custom/neigong-home',
      DSH_HOME: '/Users/tester/.dsh',
    }, fakeHome)
    expect(resolved).toBe(resolve('/custom/neigong-home'))
  })

  it('expands leading tilde in DSH_NEIGONG_HOME', () => {
    const resolved = resolveNeigongDesktopHome({
      [NEIGONG_HOME_ENV]: '~/my-neigong',
    }, fakeHome)
    expect(resolved).toBe(resolve(fakeHome, 'my-neigong'))
  })

  it('falls back to explicit DSH_HOME for test/dev harnesses when DSH_NEIGONG_HOME is absent', () => {
    const resolved = resolveNeigongDesktopHome({
      DSH_HOME: '/tmp/desktop-test-home',
    }, fakeHome)
    expect(resolved).toBe(resolve('/tmp/desktop-test-home'))
  })

  it('ignores whitespace-only env vars and resolves to ~/.dsh-neigong', () => {
    const resolved = resolveNeigongDesktopHome({
      [NEIGONG_HOME_ENV]: '   ',
      DSH_HOME: '',
    }, fakeHome)
    expect(resolved).toBe(join(fakeHome, '.dsh-neigong'))
  })
})

describe('resolveDesktopPaths', () => {
  it('places profile and lock under the isolated DSH-Neigong home', () => {
    const home = resolveNeigongDesktopHome({}, '/Users/tester')
    const paths = resolveDesktopPaths(home)
    expect(paths.home).toBe(home)
    expect(paths.profile).toBe(join('/Users/tester', '.dsh-neigong', 'profiles', 'desktop'))
    expect(paths.lock).toBe(join('/Users/tester', '.dsh-neigong', 'profiles', 'desktop', 'lock'))
  })
})
