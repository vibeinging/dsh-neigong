import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import type { DshContext } from '../src/dsh.js'
import { registerExpertSessions } from '../src/expert-sessions.js'
import type { HttpClient } from '../src/http.js'
import { MeetingCLI } from '../src/meeting-cli.js'

it('loads the published role and instructions pinned to each dedicated chat', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-app-versions-'))
  vi.stubEnv('DSH_HOME', home)
  const config = normalizeConfig({ base: 'http://example.test' })
  const meetings = new MeetingCLI(home)
  let published = { version: 1, content: '担任记录员。按议题整理结论。' }
  const http = {
    scope: async () => ({ base: config.base, key: 'employee' }),
    fetch: async () => Response.json({ ...published, title: '会议助手', asset_id: 9, user_id: 7 }),
  } as unknown as HttpClient
  type PromptText = (context: { agent: { id: string } }) => string
  let text!: PromptText
  const ctx: DshContext = {
    on() {},
    effect: callback => { callback() },
    get: service => service === 'sessionController'
      ? { create: async (input: { sessionId: string }) => input }
      : { section: (input: { text: PromptText }) => { text = input.text } },
  }
  try {
    const sessions = registerExpertSessions(ctx, config, http, meetings)
    const oldRole = published.content
    const first = await sessions.start('meeting')
    published = { version: 2, content: '担任主持人。按负责人列出待办。' }
    const second = await sessions.start('meeting')
    expect(second).not.toBe(first)
    expect(text({ agent: { id: first } })).toBe(oldRole)
    expect(text({ agent: { id: second } })).toBe(published.content)
    expect(text({ agent: { id: 'ordinary-chat' } })).toBe('')
  } finally {
    meetings.dispose()
    vi.unstubAllEnvs()
    await fs.rm(home, { recursive: true, force: true })
  }
})
