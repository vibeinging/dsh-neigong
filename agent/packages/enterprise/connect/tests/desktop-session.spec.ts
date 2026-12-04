import { describe, expect, it, vi } from 'vitest'
import { createDesktopSession } from '../src/client/desktop-session.js'

const employee = { me: { username: 'employee', owner: 'enterprise/user' } }
const signedOut = { failure: { reason: 'auth' } }

describe('desktop sign-in', () => {
  it('requires verification at startup and locks the workspace when access is revoked', async () => {
    const read = vi.fn().mockResolvedValueOnce(signedOut).mockResolvedValueOnce(employee).mockResolvedValueOnce(signedOut)
    const session = createDesktopSession(read)
    expect(session.snapshot().state).toBe('checking')
    await Promise.all([session.check(), session.check()])
    expect(read).toHaveBeenCalledTimes(1)
    expect(session.snapshot().state).toBe('signed-out')
    await session.reset()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner })
    await session.check()
    expect(session.snapshot().state).toBe('signed-out')
  })

  it('ignores an old successful check after the account or server changes', async () => {
    let finish!: (identity: typeof employee) => void
    const pending = new Promise<typeof employee>(resolve => { finish = resolve })
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(signedOut)
    const session = createDesktopSession(read)
    const stale = session.check()
    await session.reset()
    finish(employee)
    await stale
    expect(session.snapshot().state).toBe('signed-out')
  })

  it('blocks startup on connection failure and recovers when verification succeeds', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(employee)
    const session = createDesktopSession(read)
    await session.check()
    expect(session.snapshot().state).toBe('unavailable')
    await session.check()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner })
  })

  it('keeps an authenticated workspace mounted during transient network failure and recovers automatically', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(employee)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ failure: { reason: 'server' } })
      .mockResolvedValueOnce(employee)
      .mockResolvedValueOnce(signedOut)
    const session = createDesktopSession(read)
    await session.check()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner })
    await session.check()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner, offline: true })
    await session.check()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner, offline: true })
    await session.check()
    expect(session.snapshot()).toEqual({ state: 'authenticated', owner: employee.me.owner })
    await session.check()
    expect(session.snapshot().state).toBe('signed-out')
  })
})
