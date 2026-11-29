// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ResultsView } from '../src/client/ResultsView.tsx'
import { zh, type ProjectTranslate } from '../src/client/locales.ts'

const dictionary: Record<string, string> = zh
const t: ProjectTranslate = (key, params) => (dictionary[key] ?? key).replace(/\{([^}]+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
const makeRow = (id: string, status: string, review: string) => ({ id, status, review, category: id, impact: '', location: '', asset_id: null, conditions: [], confirmed_version: null, evidence: { supports: 0, contradicts: 0, total: 0 } })
const payload = (rows: ReturnType<typeof makeRow>[]) => ({ generated_at: '2026-01-01', vulnerabilities: rows, vulnerability_page: { total: rows.length, has_more: false, next_cursor: null }, assets: [] })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps suspected and ordinary observations out of the attention view', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const attention = String(input).includes('review=attention')
    const rows = attention ? [makeRow('待复核漏洞', 'confirmed', 'pending'), makeRow('未确认猜测', 'suspected', 'pending')] : [makeRow('已确认漏洞', 'confirmed', 'clear')]
    return new Response(JSON.stringify({ ...payload(rows), deliverables: { observations: [{ statement: '普通观察' }] } }), { status: 200 })
  }))
  render(<ResultsView projectId="P-1" t={t} />)
  await screen.findByText('已确认漏洞')
  fireEvent.click(screen.getByRole('button', { name: '待复核' }))
  expect(await screen.findByText('待复核漏洞')).toBeTruthy()
  expect(screen.queryByText('未确认猜测')).toBeNull()
  expect(screen.queryByText('普通观察')).toBeNull()
})
