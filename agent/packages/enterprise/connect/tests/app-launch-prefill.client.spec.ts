import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { registerAppSessions } from '../src/app-sessions.js'
import { defaultAppPrompt } from '../src/apps-view.js'
import { fillInput, fillInputWhenReady } from '../src/host-session.js'
import { accountKey, type HttpClient } from '../src/http.js'
import type { CatalogApp } from '../src/skills.js'

const procurementApp: CatalogApp = {
  name: 'nocodb-erp-workbench',
  title: '采购风控与补货决策台',
  description: '直连 NocoDB 采购表',
  starters: ['盘点 NocoDB 紧急缺货物料，给出补货优先级与优选供应商建议'],
  launch: 'resume',
  version: 2,
}

describe('app launch prefill and system prompt injection', () => {
  it('builds a clean Chinese default prompt without exposing English /slug', () => {
    expect(defaultAppPrompt(procurementApp)).toBe('盘点 NocoDB 紧急缺货物料，给出补货优先级与优选供应商建议')
    expect(defaultAppPrompt(procurementApp)).not.toContain('/nocodb-erp-workbench')
    expect(defaultAppPrompt(procurementApp, '自定义中文问题')).toBe('自定义中文问题')
    expect(defaultAppPrompt({ ...procurementApp, starters: [] })).toBe('请帮我处理「采购风控与补货决策台」相关任务：')
  })

  it('injects regular app skill content into systemPrompt and exposes Chinese header label', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ent-app-prompt-'))
    vi.stubEnv('DSH_HOME', home)
    const owner = accountKey('https://neigong.test', 42, 'tok')
    const directory = async () => ({ apps: [procurementApp], available: [], owner })
    const http = {
      fetch: vi.fn(async (url: string) => {
        expect(url).toBe('/api/agent/skills/nocodb-erp-workbench')
        return Response.json({ content: '# 采购风控与补货决策台\n请调用 mcp__dsh__nocodb-erp__ 工具。' })
      }),
    } as unknown as HttpClient

    type PromptFn = (context: { agent?: { id: string } }) => string
    let promptFn!: PromptFn
    const ctx = {
      on() {},
      effect: (fn: () => void) => { fn() },
      get: (name: string) => {
        if (name === 'sessionController') return { create: async (input: { sessionId: string }) => input }
        if (name === 'systemPrompt') return { section: (cfg: { text: PromptFn }) => { promptFn = cfg.text } }
        return undefined
      },
    }

    try {
      const sessions = registerAppSessions(ctx, directory, http)
      const id = await sessions.open({ owner, name: procurementApp.name, workspaceId: 'ws-1' })
      expect(promptFn({ agent: { id } })).toContain('mcp__dsh__nocodb-erp__')
      expect(promptFn({ agent: { id: 'ordinary-chat' } })).toBe('')
      expect(sessions.label(id)).toEqual({
        name: 'nocodb-erp-workbench',
        title: '采购风控与补货决策台',
        version: 2,
        owner,
        dedicated: false,
      })
    } finally {
      vi.unstubAllEnvs()
      await fs.rm(home, { recursive: true, force: true })
    }
  })

  it('fills composer draft cleanly with onlyIfEmpty, replace, and delayed mount retry', async () => {
    let draft = ''
    let draftRev = 1
    let mounted = false
    const focused = vi.fn()
    const insertText = vi.fn((text: string, span: { start: number; end: number; draftRev: number }) => {
      if (span.draftRev !== draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      draftRev++
      return true
    })
    const ctx = {
      sessions: {
        list: { getSnapshot: () => ({ current: 's1', byId: { s1: { id: 's1', blank: true } } }) },
        scope: (id: string) => (mounted && id === 's1' ? { id } : null),
      },
      conversation: {
        input: {
          for: () => ({
            state: { getSnapshot: () => ({ draft, draftRev, phase: 'plain', occurrences: [] }) },
            actions: { insertText },
            focus: focused,
          }),
        },
      },
    }

    // Delayed mount: composer becomes available after 80ms
    setTimeout(() => { mounted = true }, 80)
    expect(await fillInputWhenReady(ctx, '盘点缺货物料', 's1', { timeoutMs: 1000 })).toBe(true)
    expect(draft).toBe('盘点缺货物料')
    expect(focused).toHaveBeenCalled()

    // onlyIfEmpty preserves user's edited draft
    draft = '用户修改后的提问'
    expect(fillInput(ctx, '不应覆盖', 's1', { onlyIfEmpty: true })).toBe(true)
    expect(draft).toBe('用户修改后的提问')

    // replace overwrites whole draft cleanly when clicking a specific starter
    expect(fillInput(ctx, '新的示例问题', 's1', { replace: true })).toBe(true)
    expect(draft).toBe('新的示例问题')
  })
})
