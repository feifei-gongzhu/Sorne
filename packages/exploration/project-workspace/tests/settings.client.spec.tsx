// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { SettingsView } from '../src/client/Settings.tsx'
import { zh, type ProjectTranslate } from '../src/client/locales.ts'

const dictionary: Record<string, string> = zh
const t: ProjectTranslate = (key, params) => (dictionary[key] ?? key).replace(/\{([^}]+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('keeps another role’s unsaved draft when saving the default connection', async () => {
  const defaultModel = {
    role: 'default', provider_label: '测试服务', base_url: 'https://example.test/v1', model: 'baseline',
    api_key_ref: 'credential-ref', has_api_key: true, revision: 1,
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url === '/api/exploration/settings' && !init?.method) {
      return json({
        models: { default: defaultModel, roles: { planner: null, orchestrator: null, worker: null, verifier: null } },
        runtime: { dataDir: null, autoRun: false },
      })
    }
    if (url === '/api/exploration/settings/diagnostics') return json({ runs: {}, tools: {}, projection: {}, provider: {} })
    if (url === '/api/exploration/settings/models/default' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { model: string; apiKey?: string }
      defaultModel.model = body.model
      defaultModel.revision += 1
      return json({ ok: true })
    }
    throw new Error(`Unexpected mocked request: ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<SettingsView t={t} projectId="PRJ-TEST" onClose={() => {}} />)

  const defaultSummary = await screen.findByText('默认通道')
  const defaultDetails = defaultSummary.closest('details')
  const plannerSummary = screen.getByText('规划者')
  const plannerDetails = plannerSummary.closest('details')
  expect(defaultDetails).not.toBeNull()
  expect(plannerDetails).not.toBeNull()
  if (!defaultDetails || !plannerDetails) throw new Error('Expected role settings panels')

  fireEvent.click(plannerSummary)
  const plannerModel = within(plannerDetails).getByLabelText('模型名称') as HTMLInputElement
  const defaultModelInput = within(defaultDetails).getByLabelText('模型名称') as HTMLInputElement
  fireEvent.change(plannerModel, { target: { value: 'planner-unsaved' } })
  fireEvent.change(defaultModelInput, { target: { value: 'updated-default' } })
  fireEvent.click(within(defaultDetails).getByRole('button', { name: '保存' }))

  await screen.findByText('默认通道已保存')
  await waitFor(() =>{  expect(defaultModelInput.value).toBe('updated-default') })
  expect(plannerModel.value).toBe('planner-unsaved')
  const saveCall = fetchMock.mock.calls.find(([url, init]) => url === '/api/exploration/settings/models/default' && init?.method === 'PUT')
  expect(saveCall).toBeDefined()
  const sentBody = JSON.parse(String(saveCall?.[1]?.body)) as { apiKey?: string }
  expect(sentBody.apiKey).toBeUndefined()
})

it('exposes the scope gate', async () => {
  const project = { project: { id: 'PRJ-TEST', resource_policy: JSON.stringify({ max_active_attempts: 4, scope_enforcement: false }) } }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url === '/api/exploration/settings' && !init?.method) {
      return json({ models: { default: null, roles: {} }, runtime: { dataDir: null, autoRun: false } })
    }
    if (url === '/api/exploration/settings/diagnostics') return json({})
    if (url === '/api/exploration/projects/PRJ-TEST') return json(project)
    if (url === '/api/exploration/projects/PRJ-TEST/policy' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { scopeEnforcement: boolean }
      project.project.resource_policy = JSON.stringify({ max_active_attempts: 4, scope_enforcement: body.scopeEnforcement })
      return json({ project_id: 'PRJ-TEST', scope_enforcement: body.scopeEnforcement })
    }
    throw new Error(`Unexpected mocked request: ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<SettingsView t={t} projectId="PRJ-TEST" onClose={() => {}} />)

  // 范围闸门：读取到的 false 要显示为“已关闭”
  expect(await screen.findByText(/已关闭/)).toBeTruthy()
  fireEvent.click(screen.getByLabelText('启用范围校验'))
  await waitFor(() =>{  expect(screen.getByText('范围校验已启用')).toBeTruthy() })
})
