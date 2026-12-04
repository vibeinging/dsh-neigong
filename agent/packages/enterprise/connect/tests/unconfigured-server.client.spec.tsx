// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { HttpClient } from '../src/http.js'
import { TokenManager } from '../src/token.js'
import { AccountForm } from '../src/client/account-form.js'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('offers server settings before allowing a login without an address', async () => {
  const openServerEditor = vi.fn()
  const authenticate = vi.fn()
  const page = render(<AccountForm readBase={async () => ''} openServerEditor={openServerEditor} authenticate={authenticate} />)
  await waitFor(() => expect(page.getByRole('button', { name: '登录' }).hasAttribute('disabled')).toBe(true))
  fireEvent.click(page.getByRole('button', { name: '设置服务器地址' }))
  expect(openServerEditor).toHaveBeenCalledOnce()
  expect(authenticate).not.toHaveBeenCalled()
})

it('does not read or send saved credentials until a server is configured', async () => {
  const credentials = { resolve: vi.fn(async () => ({ value: 'saved-login', source: 'fixture' })) }
  const tokens = new TokenManager({ get: () => credentials, effect: () => {}, on: () => {} }, normalizeConfig({}))
  const fetch = vi.spyOn(globalThis, 'fetch')
  expect(await tokens.resolve()).toBeUndefined()
  await expect(new HttpClient(tokens).fetch('/api/agent/whoami')).rejects.toThrow('填写服务器地址')
  expect(fetch).not.toHaveBeenCalled()
  expect(credentials.resolve).not.toHaveBeenCalled()
})
