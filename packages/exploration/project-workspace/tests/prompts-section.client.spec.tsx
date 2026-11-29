// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { allowAllAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { ExplorationPromptsSection, type ExplorationPromptsSectionProps } from '../src/client/settings/ExplorationPromptsSection.tsx'
import { zh, type ExplorationPromptsLocaleKey } from '../src/client/settings/locales.ts'

const t = (key: ExplorationPromptsLocaleKey, params?: Record<string, string | number>) =>
  (zh[key] ?? key).replace(/\{([^}]+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('lists prompts, saves a new version and resets to the built-in text', async () => {
  type Entry = {
    role: string
    current: { version: number; content: string; created_at: string; updated_by: string; note: string | null } | null
  }
  const entries: Entry[] = [{ role: 'worker', current: { version: 1, content: '内置正文', created_at: '2026-01-01T00:00:00Z', updated_by: 'system', note: null } }]
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/exploration/role-prompts' && !init?.method) return json({ prompts: entries })
    if (url === '/api/exploration/role-prompts/worker' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { content: string }
      entries[0]!.current = { version: 2, content: body.content, created_at: '2026-01-02T00:00:00Z', updated_by: 'user', note: null }
      return json({ role: 'worker', current: { version: 2 } })
    }
    if (url === '/api/exploration/role-prompts/worker/reset' && init?.method === 'POST') {
      entries[0]!.current = { version: 3, content: '内置正文', created_at: '2026-01-03T00:00:00Z', updated_by: 'user', note: '恢复内置默认' }
      return json({ role: 'worker', current: { version: 3 } })
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  const unusedHook = (): never => { throw new Error('not used') }
  const props = {
    close: () => {}, t,
    usePanelInfo: unusedHook, useSessions: unusedHook, useSessionStatus: unusedHook,
    useSessionRetainInfo: unusedHook, useWorkspaces: unusedHook, useResource: unusedHook,
    ...allowAllAccess, useContextMenu: contextMenuHook(),
  } as unknown as ExplorationPromptsSectionProps
  render(<ExplorationPromptsSection {...props} />)

  expect(await screen.findByText('内置正文')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  const editor = document.querySelector('textarea') as HTMLTextAreaElement
  expect(editor.value).toBe('内置正文')
  fireEvent.change(editor, { target: { value: '改过的正文' } })
  fireEvent.click(screen.getByRole('button', { name: '保存为新版本' }))
  await waitFor(() =>{  expect(screen.getByText(/已保存为 v2/)).toBeTruthy() })
  expect(await screen.findByText('改过的正文')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
  await waitFor(() =>{  expect(screen.getByText(/已恢复默认/)).toBeTruthy() })
  expect(await screen.findByText('内置正文')).toBeTruthy()
})
