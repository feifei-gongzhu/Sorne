// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ResultsView } from '../src/client/ResultsView.tsx'
import { zh, type ProjectTranslate } from '../src/client/locales.ts'

const dictionary: Record<string, string> = zh
const t: ProjectTranslate = (key, params) => (dictionary[key] ?? key).replace(/\{([^}]+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))

const row = {
  id: 'V-1', category: 'SQL注入（未授权布尔盲注）', impact: '匿名可读整库。第二句不该出现在列表。',
  location: 'http://example.test/login.php → 参数 name', asset_id: 'A-1', status: 'confirmed', review: 'clear',
  conditions: ['匿名可达', '参数进入单引号字符串'], confirmed_version: '通达OA V11.10',
  severity: 'critical' as const, created_at: '2026-11-17T11:36:20.933Z',
  evidence: { supports: 2, contradicts: 1, total: 3 },
}
const page = (rows = [row]) => ({
  project: { id: 'P-1' }, generated_at: '2026-11-17T12:00:00Z',
  vulnerabilities: rows,
  vulnerability_page: { total: rows.length, has_more: false, next_cursor: null },
  assets: [{ id: 'A-1', canonical_key: 'example.test' }],
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const detailBody = { record: { id: 'V-1' }, evidence_index: [{ membership_id: 'M-1', member_id: 'O-1', member_kind: 'observations', stance: 'supports', status: 'active' }], relations: { edges: [], truncated: false } }

function fetchStub(overrides: { report?: string | null; rows?: unknown[]; onReview?: () => Response; lineage?: unknown } = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    void init
    if (url.includes('/lineage')) return response(overrides.lineage ?? {
      vulnerability_id: 'V-1',
      nodes: [
        { id: 'I-1', kind: 'intent', label: '读取门户组件数据', status: 'resolved', meta: {} },
        { id: 'O-1', kind: 'observation', label: '匿名取数成功', status: 'observed', meta: {} },
        { id: 'V-1', kind: 'vulnerability', label: '未授权读取', status: 'confirmed', meta: {} },
      ],
      edges: [
        { from: 'I-1', to: 'O-1', type: 'derived_from' },
        { from: 'O-1', to: 'V-1', type: 'supports' },
      ],
      truncated: false,
    })
    if (url.includes('/review')) return overrides.onReview?.() ?? response({ vulnerability_id: 'V-1', review: 'clear', changed: true })
    if (url.includes('/report')) return response({ vulnerability_id: 'V-1', version: '2', report: overrides.report === undefined ? '# 报告标题\n\n正文段落' : overrides.report })
    if (url.includes('/records/O-1')) return response({ record: { id: 'O-1', kind: 'observations', statement: '证据正文：注入点为 IP 字段' }, evidence_index: [], relations: { edges: [], truncated: false } })
    if (url.includes('/records/')) return response(detailBody)
    return response(page(overrides.rows as typeof row[] | undefined ?? [row]))
  })
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('renders one table row per confirmed vulnerability with severity, asset and status columns', async () => {
  vi.stubGlobal('fetch', fetchStub())
  render(<ResultsView projectId="P-1" t={t} />)

  expect(await screen.findByText('SQL注入（未授权布尔盲注）')).toBeTruthy()
  expect(screen.getByText('严重')).toBeTruthy()
  expect(screen.getByText('example.test')).toBeTruthy()
  const status = screen.getByLabelText('处置状态') as HTMLSelectElement
  expect(status.value).toBe('pending')
  expect(screen.getByText('匿名可读整库。')).toBeTruthy()
  expect(screen.queryByText(/第二句不该出现在列表/)).toBeNull()
  const headers = Array.from(document.querySelectorAll('thead th')).map(cell => cell.textContent?.trim() ?? '')
  for (const head of ['严重度', '漏洞', '受影响资产', '处置状态', '发现时间']) {
    expect(headers).toContain(head)
  }
})

it('opens a full detail view with summary, evidence, rendered report and state panel', async () => {
  vi.stubGlobal('fetch', fetchStub({ report: '# 报告标题\n\n这是复现步骤正文。' }))
  render(<ResultsView projectId="P-1" t={t} />)

  fireEvent.click(await screen.findByText('SQL注入（未授权布尔盲注）'))

  // 进入详情视图：列表（表头）消失，出现返回按钮与详情标题
  expect(await screen.findByRole('button', { name: /返回列表/ })).toBeTruthy()
  expect(screen.queryAllByRole('columnheader')).toHaveLength(0)
  expect(screen.getByRole('region', { name: '漏洞详情' })).toBeTruthy()

  // 发现链路：从意图 → 观察 → 漏洞的图（复用探索导图组件）
  expect(screen.getByText('发现链路')).toBeTruthy()
  expect(await screen.findByText('读取门户组件数据')).toBeTruthy()
  expect(screen.getByText('匿名取数成功')).toBeTruthy()

  // 报告经 Markdown 渲染：标题成为 heading，而非原始 "# 报告标题" 文本
  expect(await screen.findByRole('heading', { name: '报告标题' })).toBeTruthy()
  expect(screen.getByText('这是复现步骤正文。')).toBeTruthy()
  // 右栏状态面板（ID 同时出现在标题下的 chip 与状态栏，故用 getAll）
  expect(screen.getAllByText('V-1').length).toBeGreaterThan(0)
  expect(screen.getByText('匿名可达；参数进入单引号字符串')).toBeTruthy()
  expect(screen.getByText('通达OA V11.10')).toBeTruthy()

  // 返回列表
  fireEvent.click(screen.getByRole('button', { name: /返回列表/ }))
  expect(await screen.findByRole('columnheader', { name: '严重度' })).toBeTruthy()
})

it('opens a linked evidence record inline', async () => {
  vi.stubGlobal('fetch', fetchStub())
  render(<ResultsView projectId="P-1" t={t} />)
  fireEvent.click(await screen.findByText('SQL注入（未授权布尔盲注）'))
  // 证据区默认折叠；点标题展开后再操作单条证据
  fireEvent.click(screen.getByText('证据'))
  const evidenceButton = await screen.findByRole('button', { name: /O-1/ })
  expect(evidenceButton.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(evidenceButton)
  expect(await screen.findByText(/证据正文：注入点为 IP 字段/)).toBeTruthy()
})

it('says a report is missing instead of rendering a blank block', async () => {
  vi.stubGlobal('fetch', fetchStub({ report: null }))
  render(<ResultsView projectId="P-1" t={t} />)
  fireEvent.click(await screen.findByText('SQL注入（未授权布尔盲注）'))
  expect(await screen.findByText('暂无详细报告')).toBeTruthy()
})

it('changes disposition state from the status column', async () => {
  const pendingRow = { ...row, lifecycle: 'pending' as const }
  const calls: string[] = []
  const stub = fetchStub({ rows: [pendingRow] })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`)
    return stub(input, init)
  }))
  render(<ResultsView projectId="P-1" t={t} />)

  const status = await screen.findByLabelText('处置状态') as HTMLSelectElement
  expect(status.value).toBe('pending')
  // 9 档处置状态必须全部可选
  expect(Array.from(status.options).map(option => option.value)).toEqual([
    'pending', 'in_progress', 'confirmed', 'resolved', 'fixed',
    'false_positive', 'ignored', 'duplicate', 'risk_accepted',
  ])
  fireEvent.change(status, { target: { value: 'fixed' } })

  await waitFor(() =>{  expect(calls.some(call => call.startsWith('PATCH') && call.includes('/vulnerabilities/V-1/lifecycle'))).toBe(true) })
  await waitFor(() =>{  expect((screen.getByLabelText('处置状态') as HTMLSelectElement).value).toBe('fixed') })
})

it('renders every disposition tab with its count', async () => {
  const pageWithCounts = {
    ...page(),
    vulnerability_page: {
      total: 1, has_more: false, next_cursor: null,
      lifecycle_counts: { pending: 3, fixed: 2, false_positive: 1 },
    },
  }
  vi.stubGlobal('fetch', vi.fn(async () => response(pageWithCounts)))
  render(<ResultsView projectId="P-1" t={t} />)

  // 筛选栏是 role=group 里的按钮；下拉里的 <option> 不算按钮，但仍需限定在 group 内
  const group = await screen.findByRole('group', { name: '漏洞复核筛选' })
  const labels = Array.from(group.querySelectorAll('button')).map(node => node.textContent ?? '')
  for (const label of ['全部', '待处置', '待处理', '已修复', '误报']) {
    expect(labels.some(text => text.includes(label))).toBe(true)
  }
  // 计数直接来自服务端
  expect(labels.find(text => text.includes('已修复'))).toContain('2')
})

it('shows a missing-field note rather than an em dash for absent conditions', async () => {
  const sparse = { ...row, conditions: [] }
  vi.stubGlobal('fetch', fetchStub({ rows: [sparse] }))
  render(<ResultsView projectId="P-1" t={t} />)
  fireEvent.click(await screen.findByText('SQL注入（未授权布尔盲注）'))
  expect(await screen.findByText('未记录（上报时未提供）')).toBeTruthy()
})

it('distinguishes an empty result from an error', async () => {
  const stub = vi.fn(async () => response(page([])))
  vi.stubGlobal('fetch', stub)
  const view = render(<ResultsView projectId="P-1" t={t} />)
  expect(await screen.findByText(/暂无已确认漏洞/)).toBeTruthy()
  stub.mockImplementation(async () => response({}, 500))
  view.rerender(<ResultsView projectId="P-2" t={t} />)
  expect((await screen.findByRole('alert')).textContent).toContain('读取漏洞失败')
  expect(screen.queryByText(/暂无已确认漏洞/)).toBeNull()
})

it('exports results even when one vulnerability has truncated relations', async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/report')) return response({ vulnerability_id: 'V-1', version: '1', report: '# 报告' })
    if (url.includes('/records/')) {
      // 复现 V-0017 的真实形态：关系边被后端截断
      return response({
        record: { id: 'V-1' },
        evidence_index: [{ membership_id: 'M-1', member_id: 'O-1', member_kind: 'observations', stance: 'supports', status: 'active' }],
        relations: { edges: [{ id: 'R-1' }], truncated: true },
      })
    }
    return response(page())
  })
  vi.stubGlobal('fetch', fetchMock)
  // jsdom 没有 createObjectURL：拦下来并捕获 blob
  let captured: Blob | null = null
  vi.stubGlobal('URL', { ...URL, createObjectURL: (blob: Blob) => { captured = blob; return 'blob:mock' }, revokeObjectURL: () => {} })

  render(<ResultsView projectId="P-1" t={t} />)
  fireEvent.click(await screen.findByRole('button', { name: '导出漏洞' }))

  await waitFor(() =>{  expect(captured).not.toBeNull() })
  const payload = JSON.parse(await captured!.text()) as { vulnerabilities: Array<{ relations_truncated?: boolean }> }
  expect(payload.vulnerabilities).toHaveLength(1)
  // 截断被如实标注，而不是让整份导出失败
  expect(payload.vulnerabilities[0]?.relations_truncated).toBe(true)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('never displays stale project results while a new project is loading', async () => {
  let resolveSecond: ((response: Response) => void) | undefined
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => String(input).includes('/P-2/')
    ? new Promise<Response>((resolve) => { resolveSecond = resolve }) : Promise.resolve(response(page()))))
  const view = render(<ResultsView projectId="P-1" t={t} />)
  await screen.findByText('SQL注入（未授权布尔盲注）')
  view.rerender(<ResultsView projectId="P-2" t={t} />)
  expect(screen.queryByText('SQL注入（未授权布尔盲注）')).toBeNull()
  resolveSecond?.(response(page([])))
  await waitFor(() =>{  expect(screen.getByText(/暂无已确认漏洞/)).toBeTruthy() })
})
