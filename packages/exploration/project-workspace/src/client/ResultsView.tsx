/**
 * 漏洞结果页（对齐 ARTEX findings：列表 + 独立详情页）。
 *
 * 两种形态，同一组件内切换：
 *   - 列表：可扫视的表（严重度 / 漏洞 / 资产 / 状态 / 发现时间），状态列可直接改。
 *   - 详情：点某一行进入，占满整个面板 —— 头部（标题 + 严重度 + 返回）、
 *     左侧「摘要 → 证据 → 详细报告(Markdown)」，右侧「状态栏」。
 *
 * 不做行内展开：表格里塞报告会把行高撑到几千像素、把其它漏洞挤出视口，
 * 那只是「打开」，不是「详情」。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { ExplorationGraph, type GraphEdge, type GraphNode } from './ExplorationGraph.tsx'
import type { ProjectTranslate } from './locales.ts'
import css from './ResultsView.module.css'

type Review = 'clear' | 'attention'
/** 处置状态：与后端 LIFECYCLE_VALUES 一致（9 档）。 */
type Lifecycle = 'pending' | 'in_progress' | 'confirmed' | 'resolved' | 'fixed'
  | 'false_positive' | 'ignored' | 'duplicate' | 'risk_accepted'
/** 列表筛选档：all + 单一处置状态 + open（未收场）。 */
type LifecycleFilter = 'all' | 'open' | Lifecycle
type Severity = 'critical' | 'high' | 'medium' | 'low'
type Row = {
  id: string
  category: string
  impact: unknown
  location: unknown
  asset_id: string | null
  status: string
  review: string
  lifecycle?: Lifecycle
  conditions: unknown
  confirmed_version: unknown
  severity?: Severity
  evidence: { supports: number; contradicts: number; total: number }
  created_at?: string
}
type Page = {
  vulnerabilities: Row[]
  vulnerability_page: {
    total: number
    next_cursor: string | null
    has_more: boolean
    lifecycle_counts?: Record<string, number>
  }
  generated_at: string
  assets?: Array<{ id: string; original_input?: string | null; canonical_key: string }>
}
type Evidence = { membership_id: string; member_kind: string; member_id: string; stance: string; status: string }
type Detail = {
  record: Record<string, unknown>
  evidence_index: Evidence[]
  relations: { edges: unknown[]; truncated: boolean }
  [key: string]: unknown
}
type EvidenceState = { id: string; loading: boolean; error: boolean; value?: Detail }
type ReportState = { loading: boolean; error: boolean; markdown: string | null; version?: string | undefined }
/** 到达链：默认只画「最短发现路径」，可切到全量祖先子图。 */
type Lineage = {
  nodes: GraphNode[]
  edges: GraphEdge[]
  truncated?: boolean
  mode?: string | undefined
  total_ancestors?: number | undefined
}
type CaptureSummary = {
  id: string
  method: string
  url: string
  observed_at?: string | null
  response_bytes: number
  response_sha256?: string | null
  has_body: boolean
  has_headers: boolean
}
type RawCapturePayload = {
  capture: { id: string; method: string; url: string; observed_at?: string | null }
  request: { method: string; url: string; headers: Record<string, unknown> | null; body: string | null; truncated?: boolean }
  response: {
    status: number | null
    headers: Record<string, unknown> | null
    raw_headers_text?: string | null
    body: string | null
    byte_size: number
    truncated: boolean
    sha256: string | null
    error?: string | null
  }
}
type ViewState = {
  projectId: string
  review: Review
  lifecycle: LifecycleFilter
  rows: Row[]
  assets: NonNullable<Page['assets']>
  next: string | null
  total: number
  generatedAt: string | null
  hasMore: boolean
  error: boolean
  loading: boolean
  counts: Record<string, number>
}

const base = '/api/exploration'
const text = (value: unknown): string => value == null || value === '' ? '—' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)
/** 服务端已按 status/review/lifecycle 过滤，前端只需确认是已确认漏洞。 */
const included = (row: Row): boolean => row.status === 'confirmed'

async function json<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { ...(signal ? { signal } : {}) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<T>
}
function resultsUrl(projectId: string, review: Review, lifecycle: LifecycleFilter, cursor?: string): string {
  const query = new URLSearchParams({ review })
  if (lifecycle !== 'all') query.set('lifecycle', lifecycle)
  if (cursor) query.set('vulnerability_cursor', cursor)
  return `${base}/projects/${encodeURIComponent(projectId)}/results?${query}`
}
function detailUrl(projectId: string, id: string): string {
  return `${base}/records/${encodeURIComponent(id)}?project=${encodeURIComponent(projectId)}`
}
function reportUrl(projectId: string, id: string): string {
  return `${base}/vulnerabilities/${encodeURIComponent(id)}/report?project=${encodeURIComponent(projectId)}`
}
function lineageUrl(projectId: string, id: string, mode?: 'full'): string {
  const query = new URLSearchParams({ project: projectId })
  if (mode === 'full') query.set('mode', 'full')
  return `${base}/vulnerabilities/${encodeURIComponent(id)}/lineage?${query}`
}
function capturesUrl(projectId: string, id: string): string {
  return `${base}/vulnerabilities/${encodeURIComponent(id)}/captures?project=${encodeURIComponent(projectId)}`
}
function rawCaptureUrl(projectId: string, captureId: string): string {
  return `${base}/captures/${encodeURIComponent(captureId)}/raw?project=${encodeURIComponent(projectId)}`
}
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}
function shortCaptureUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.pathname || '/'}${u.search}`
  } catch {
    return raw || '—'
  }
}
function formatHeadersBlock(headers: Record<string, unknown> | null | undefined, fallbackText?: string | null): string {
  if (headers && typeof headers === 'object') {
    return Object.entries(headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v ?? '')}`)
      .join('\n')
  }
  return fallbackText || '（无头部信息）'
}
function validatePage(page: Page): void {
  if (!Array.isArray(page.vulnerabilities) || !page.vulnerability_page || typeof page.vulnerability_page.has_more !== 'boolean' || (page.vulnerability_page.has_more && !page.vulnerability_page.next_cursor)) throw new Error('Incomplete results page')
}
function validateDetail(detail: Detail): void {
  if (!detail || detail.record == null || !Array.isArray(detail.evidence_index) || detail.relations == null) throw new Error('Incomplete record')
}

function shortAsset(asset: { original_input?: string | null; canonical_key?: string } | undefined, id: string | null): string {
  const label = asset?.original_input || asset?.canonical_key
  return label || id || '—'
}
/** 列表摘要：只取 impact 第一句。 */
function brief(value: unknown): string {
  const raw = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
  if (!raw) return '—'
  const match = /^[^。！？.!?\n]+[。！？.!?]?/.exec(raw.trim())
  return (match?.[0] ?? raw).trim()
}
function fmtTime(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
/** 列表筛选档：全部 / 未收场 / 9 个处置状态。 */
const LIFECYCLE_TABS = [
  ['all', 'resultsViewLifecycleAll'],
  ['open', 'resultsViewLifecycleOpen'],
  ['pending', 'resultsViewLifecyclePending'],
  ['in_progress', 'resultsViewLifecycleInProgress'],
  ['confirmed', 'resultsViewLifecycleConfirmed'],
  ['resolved', 'resultsViewLifecycleResolved'],
  ['fixed', 'resultsViewLifecycleFixed'],
  ['false_positive', 'resultsViewLifecycleFalsePositive'],
  ['ignored', 'resultsViewLifecycleIgnored'],
  ['duplicate', 'resultsViewLifecycleDuplicate'],
  ['risk_accepted', 'resultsViewLifecycleRiskAccepted'],
] as const satisfies ReadonlyArray<readonly [LifecycleFilter, string]>

/** 「未收场」= 还没被标成已修复/误报/忽略/重复/风险接受（与后端 lifecycle=open 一致）。 */
const OPEN_VALUES: readonly Lifecycle[] = ['pending', 'in_progress', 'confirmed', 'resolved']

/** 状态下拉的 9 个选项。 */
const LIFECYCLE_OPTIONS = LIFECYCLE_TABS.filter(([key]) => key !== 'all' && key !== 'open')

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low']
const SEVERITY_KEY = {
  critical: 'resultsViewSeverityCritical',
  high: 'resultsViewSeverityHigh',
  medium: 'resultsViewSeverityMedium',
  low: 'resultsViewSeverityLow',
} as const

export function ResultsView({
  projectId,
  t,
  initialOpenId = null,
  onConsumeInitialOpen,
}: {
  projectId: string
  t: ProjectTranslate
  initialOpenId?: string | null
  onConsumeInitialOpen?: () => void
}): React.ReactElement {
  const tr = t
  const [review, setReview] = useState<Review>('clear')
  const [lifecycle, setLifecycle] = useState<LifecycleFilter>('all')
  const [state, setState] = useState<ViewState | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [detail, setDetail] = useState<{ loading: boolean; error: boolean; value?: Detail }>({ loading: false, error: false })
  const [report, setReport] = useState<ReportState>({ loading: false, error: false, markdown: null })
  const [evidence, setEvidence] = useState<Record<string, EvidenceState>>({})
  const [lineage, setLineage] = useState<Lineage | null>(null)
  const [lineageLoading, setLineageLoading] = useState(false)
  const [lineageError, setLineageError] = useState(false)
  const [lineageFull, setLineageFull] = useState(false)
  const [captures, setCaptures] = useState<CaptureSummary[]>([])
  const [activeCaptureId, setActiveCaptureId] = useState<string | null>(null)
  const [rawCapture, setRawCapture] = useState<{
    loading: boolean
    error: string | null
    data: RawCapturePayload | null
  }>({ loading: false, error: null, data: null })
  const [rawTab, setRawTab] = useState<'body' | 'headers' | 'request'>('body')
  const [prettyJson, setPrettyJson] = useState(false)
  const [rawCopied, setRawCopied] = useState(false)
  const rawPanelRef = useRef<HTMLElement | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const generation = useRef(0)
  const identity = useRef({ projectId, review, lifecycle })
  identity.current = { projectId, review, lifecycle }
  const controllers = useRef<Set<AbortController>>(new Set())
  const current = state?.projectId === projectId && state.review === review && state.lifecycle === lifecycle ? state : null

  const markdownLabels = useMemo(() => ({ code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }), [])

  useEffect(() => {
    const version = ++generation.current
    const active = controllers.current
    const controller = new AbortController()
    active.add(controller)
    setOpenId(null); setDetail({ loading: false, error: false }); setReport({ loading: false, error: false, markdown: null })
    setEvidence({}); setExporting(false); setBusy(null); setNotice(null)
    setState({
      projectId, review, lifecycle, rows: [], assets: [], next: null,
      total: 0, generatedAt: null, hasMore: false, error: false, loading: true, counts: {},
    })
    void json<Page>(resultsUrl(projectId, review, lifecycle), controller.signal).then((page) => {
      validatePage(page)
      if (generation.current !== version) return
      setState({
        projectId, review, lifecycle,
        rows: page.vulnerabilities.filter(row => included(row)),
        assets: page.assets ?? [],
        next: page.vulnerability_page.next_cursor,
        total: page.vulnerability_page.total,
        generatedAt: page.generated_at,
        hasMore: page.vulnerability_page.has_more,
        error: false, loading: false,
        counts: page.vulnerability_page.lifecycle_counts ?? {},
      })
    }).catch(() => {
      if (generation.current === version && !controller.signal.aborted) {
        setState({
          projectId, review, lifecycle, rows: [], assets: [], next: null,
          total: 0, generatedAt: null, hasMore: false, error: true, loading: false, counts: {},
        })
      }
    }).finally(() => active.delete(controller))
    return () => { generation.current++; active.forEach((item) =>{  item.abort() }); active.clear() }
  }, [projectId, review, lifecycle])

  useEffect(() => {
    if (!initialOpenId || !current || current.loading) return
    void openDetail(initialOpenId)
    onConsumeInitialOpen?.()
  }, [initialOpenId, current?.loading])

  /** 进入详情：独立取详情与最新报告。 */
  /** 加载到达链：mode=path（默认，最短链）或 full（全量祖先）。 */
  async function loadLineage(id: string, mode: 'path' | 'full'): Promise<void> {
    const version = generation.current
    setLineageLoading(true); setLineageError(false); setLineageFull(mode === 'full')
    const controller = new AbortController(); controllers.current.add(controller)
    try {
      const payload = await json<Lineage>(lineageUrl(projectId, id, mode === 'full' ? 'full' : undefined), controller.signal)
      if (generation.current === version) {
        setLineage({
          nodes: payload.nodes ?? [],
          edges: payload.edges ?? [],
          truncated: payload.truncated === true,
          mode: payload.mode,
          total_ancestors: payload.total_ancestors,
        })
      }
    } catch {
      if (generation.current === version && !controller.signal.aborted) setLineageError(true)
    } finally {
      controllers.current.delete(controller)
      if (generation.current === version) setLineageLoading(false)
    }
  }

  async function openRawCapture(captureId: string, scrollIntoView = false): Promise<void> {
    setActiveCaptureId(captureId)
    setRawTab('body')
    setPrettyJson(false)
    setRawCopied(false)
    setRawCapture({ loading: true, error: null, data: null })
    if (scrollIntoView) {
      window.setTimeout(() => rawPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40)
    }
    const controller = new AbortController(); controllers.current.add(controller)
    try {
      const payload = await json<RawCapturePayload>(rawCaptureUrl(projectId, captureId), controller.signal)
      setRawCapture({ loading: false, error: null, data: payload })
    } catch (failure) {
      if (!controller.signal.aborted) {
        setRawCapture({ loading: false, error: (failure as Error).message, data: null })
      }
    } finally {
      controllers.current.delete(controller)
    }
  }

  async function openDetail(id: string): Promise<void> {
    const version = ++generation.current
    setOpenId(id)
    setDetail({ loading: true, error: false })
    setReport({ loading: true, error: false, markdown: null })
    setLineage(null); setLineageFull(false); setLineageLoading(true); setLineageError(false)
    setCaptures([]); setActiveCaptureId(null); setRawCapture({ loading: false, error: null, data: null })
    setEvidence({})
    const controller = new AbortController(); controllers.current.add(controller)
    const signal = controller.signal
    const detailTask = json<Detail>(detailUrl(projectId, id), signal).then((value) => {
      validateDetail(value)
      if (generation.current === version) setDetail({ loading: false, error: false, value })
    }).catch(() => {
      if (generation.current === version && !signal.aborted) setDetail({ loading: false, error: true })
    })
    const reportTask = json<{ report: string | null; version?: string }>(reportUrl(projectId, id), signal).then((payload) => {
      if (generation.current === version) setReport({ loading: false, error: false, markdown: payload.report, version: payload.version })
    }).catch(() => {
      if (generation.current === version && !signal.aborted) setReport({ loading: false, error: true, markdown: null })
    })
    const capturesTask = json<{ captures?: CaptureSummary[] }>(capturesUrl(projectId, id), signal).then((payload) => {
      if (generation.current === version) setCaptures(Array.isArray(payload.captures) ? payload.captures : [])
    }).catch(() => {
      if (generation.current === version && !signal.aborted) setCaptures([])
    })
    const lineageTask = json<Lineage>(lineageUrl(projectId, id), signal).then((payload) => {
      if (generation.current === version) {
        setLineage({
          nodes: payload.nodes ?? [],
          edges: payload.edges ?? [],
          truncated: payload.truncated === true,
          mode: payload.mode,
          total_ancestors: payload.total_ancestors,
        })
      }
    }).catch(() => {
      if (generation.current === version && !signal.aborted) setLineageError(true)
    }).finally(() => {
      if (generation.current === version) setLineageLoading(false)
    })
    void Promise.allSettled([detailTask, reportTask, capturesTask, lineageTask]).finally(() => {
      controllers.current.delete(controller)
    })
  }

  function closeDetail(): void { setOpenId(null); setEvidence({}); setLineage(null); setLineageFull(false) }

  async function toggleEvidence(id: string): Promise<void> {
    if (evidence[id]?.value) {
      setEvidence(previous => Object.fromEntries(Object.entries(previous).filter(([k]) => k !== id)))
      return
    }
    if (evidence[id]?.loading) return
    const version = generation.current
    const controller = new AbortController(); controllers.current.add(controller)
    setEvidence(previous => ({ ...previous, [id]: { id, loading: true, error: false } }))
    try {
      const value = await json<Detail>(detailUrl(projectId, id), controller.signal); validateDetail(value)
      if (generation.current === version) setEvidence(previous => ({ ...previous, [id]: { id, loading: false, error: false, value } }))
    } catch {
      if (generation.current === version && !controller.signal.aborted) {
        setEvidence(previous => ({ ...previous, [id]: { id, loading: false, error: true } }))
      }
    } finally { controllers.current.delete(controller) }
  }

  async function loadMore(): Promise<void> {
    if (!current?.next || current.loading) return
    const version = generation.current
    const controller = new AbortController(); controllers.current.add(controller)
    setState({ ...current, loading: true, error: false })
    try {
      const page = await json<Page>(resultsUrl(projectId, review, lifecycle, current.next), controller.signal); validatePage(page)
      if (page.vulnerability_page.has_more && page.vulnerability_page.next_cursor === current.next) throw new Error('Repeated cursor')
      if (generation.current !== version) return
      setState(previous => previous && previous.projectId === projectId && previous.review === review && previous.lifecycle === lifecycle
        ? {
          ...previous,
          rows: [...previous.rows, ...page.vulnerabilities.filter(row => included(row))],
          assets: [...previous.assets, ...(page.assets ?? [])],
          next: page.vulnerability_page.next_cursor,
          hasMore: page.vulnerability_page.has_more,
          loading: false,
        }
        : previous)
    } catch {
      if (generation.current === version && !controller.signal.aborted) {
        setState(previous => previous ? { ...previous, loading: false, error: true } : previous)
      }
    } finally { controllers.current.delete(controller) }
  }

  async function setReviewState(id: string, next: 'clear' | 'pending'): Promise<void> {
    if (busy !== null) return
    setBusy(id); setNotice(null)
    const version = generation.current
    try {
      const response = await fetch(`${base}/vulnerabilities/${encodeURIComponent(id)}/review`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: projectId, review: next }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      if (generation.current !== version) return
      setState(previous => previous
        ? { ...previous, rows: previous.rows.map(row => row.id === id ? { ...row, review: next } : row) }
        : previous)
    } catch {
      if (generation.current === version) setNotice(tr('resultsViewReviewError'))
    } finally {
      if (generation.current === version) setBusy(null)
    }
  }

  /** 改处置状态：与复核分离，任何状态都可改。 */
  async function setLifecycleState(id: string, next: Lifecycle): Promise<void> {
    if (busy !== null) return
    setBusy(id); setNotice(null)
    const version = generation.current
    try {
      const response = await fetch(`${base}/vulnerabilities/${encodeURIComponent(id)}/lifecycle`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: projectId, lifecycle: next }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      if (generation.current !== version) return
      setState(previous => previous
        ? {
          ...previous,
          rows: previous.rows.map(row => row.id === id ? { ...row, lifecycle: next } : row),
          counts: (() => {
            const from = previous.rows.find(row => row.id === id)?.lifecycle ?? 'pending'
            if (from === next) return previous.counts
            return {
              ...previous.counts,
              [from]: Math.max(0, (previous.counts[from] ?? 1) - 1),
              [next]: (previous.counts[next] ?? 0) + 1,
            }
          })(),
        }
        : previous)
    } catch {
      if (generation.current === version) setNotice(tr('resultsViewLifecycleError'))
    } finally {
      if (generation.current === version) setBusy(null)
    }
  }

  async function exportResults(): Promise<void> {
    if (exporting || !current || current.loading || current.error) return
    const version = generation.current; const controller = new AbortController(); controllers.current.add(controller)
    setExporting(true); setNotice(null)
    try {
      const rows: Row[] = []; const assets = new Map<string, NonNullable<Page['assets']>[number]>(); const seen = new Set<string>(); const ids = new Set<string>(); let cursor: string | undefined; let expectedTotal: number | undefined
      do {
        const page = await json<Page>(resultsUrl(projectId, review, lifecycle, cursor), controller.signal); validatePage(page)
        if (!Number.isInteger(page.vulnerability_page.total) || page.vulnerability_page.total < 0 || (expectedTotal !== undefined && expectedTotal !== page.vulnerability_page.total)) throw new Error('Results changed during export')
        expectedTotal = page.vulnerability_page.total
        for (const asset of page.assets ?? []) assets.set(asset.id, asset)
        for (const row of page.vulnerabilities) {
          if (!included(row) || ids.has(row.id)) throw new Error('Inconsistent results')
          ids.add(row.id); rows.push(row)
        }
        if (!page.vulnerability_page.has_more) break
        cursor = page.vulnerability_page.next_cursor ?? undefined
        if (!cursor || seen.has(cursor)) throw new Error('Repeated cursor')
        seen.add(cursor)
      } while (true)
      if (rows.length !== expectedTotal) throw new Error('Incomplete results')
      const records = await Promise.all(rows.map(async (item) => {
        const [body, rep] = await Promise.all([
          json<Detail>(detailUrl(projectId, item.id), controller.signal),
          json<{ report: string | null }>(reportUrl(projectId, item.id), controller.signal).catch(() => ({ report: null })),
        ])
        validateDetail(body)
        // 关系边被后端截断（同一漏洞挂了几十条派生关系时会发生）不应中止整份导出：
        // 原来的 `truncated !== false → throw` 让一条 V-0017 直接毁掉全部 26 条。
        // 现在保留已返回的部分，并在记录上标注 truncated 供下游知情。
        const relationsTruncated = typeof body.relations === 'object' && body.relations !== null
          && (body.relations as { truncated?: boolean }).truncated === true
        return { vulnerability: item, report: rep.report, ...body, relations_truncated: relationsTruncated }
      }))
      if (generation.current !== version || controller.signal.aborted || identity.current.projectId !== projectId
        || identity.current.review !== review || identity.current.lifecycle !== lifecycle) return
      const blob = new Blob([JSON.stringify({ project_id: projectId, review, assets: [...assets.values()].filter(asset => rows.some(item => item.asset_id === asset.id)), vulnerabilities: records }, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'results.json'; link.click(); URL.revokeObjectURL(url)
    } catch (failure) {
      // 把真实原因带出来：只显示"导出失败"会让人无从下手（这次就是被一条截断关系卡住的）。
      if (generation.current === version && !controller.signal.aborted) {
        const detail = failure instanceof Error ? failure.message : String(failure)
        setNotice(`${tr('resultsViewExportError')}（${detail.slice(0, 120)}）`)
      }
    } finally { controllers.current.delete(controller); if (generation.current === version) setExporting(false) }
  }

  /* ── 详情视图 ─────────────────────────────────────────── */
  const opened = openId !== null ? current?.rows.find(item => item.id === openId) ?? null : null
  if (openId !== null) {
    const severity: Severity = opened?.severity && SEVERITY_ORDER.includes(opened.severity) ? opened.severity : 'medium'
    const asset = opened ? current?.assets.find(item => item.id === opened.asset_id) : undefined
    return <section className={css.root} aria-label={tr('resultsViewDetailTitle')}>
      <header className={css.detailHeader}>
        <button type="button" className={css.backButton} onClick={closeDetail}>
          <span aria-hidden="true">←</span> {tr('resultsViewBack')}
        </button>
        <div className={css.detailTitleBlock}>
          <h2 className={css.detailTitle}>{opened ? text(opened.category) : tr('resultsViewLoading')}</h2>
          <div className={css.detailSubline}>
            {opened ? <span className={`${css.severity} ${css[`sev_${severity}`]}`}>{tr(SEVERITY_KEY[severity])}</span> : null}
            {opened ? <code className={css.detailIdChip}>{opened.id}</code> : null}
            {opened ? <span className={css.muted}>{fmtTime(opened.created_at)}</span> : null}
          </div>
        </div>
        {opened && captures.length > 0 ? (
          <button
            type="button"
            className={css.exportButton}
            onClick={() => {
              const first = captures[0]
              if (first) void openRawCapture(first.id, true)
            }}
          >
            查看原始响应 ({captures.length}) ↘
          </button>
        ) : null}
        {opened ? <button type="button" className={css.exportButton} onClick={() => void exportResults()} disabled={exporting}>{tr(exporting ? 'resultsViewExporting' : 'resultsViewExport')}</button> : null}
      </header>

      {opened === null ? <div role="alert" className={css.error}>{tr('resultsViewLoadError')} <button type="button" onClick={closeDetail}>{tr('resultsViewBack')}</button></div> : (
        <div className={css.detailLayout}>
          <div className={css.detailMain}>
            <section className={css.detailSection}>
              <h3 className={css.sectionTitle}>{tr('resultsViewSummary')}</h3>
              <p className={css.paragraph}>{text(opened.impact)}</p>
            </section>

            <section className={css.detailSection}>
              <h3 className={css.sectionTitle}>
                {tr('resultsViewLineage')}
                {lineage?.nodes.length ? <span className={css.sectionCount}>{lineage.nodes.length}</span> : null}
                <span className={css.sectionSpacer} />
                {lineage && (lineage.total_ancestors ?? 0) > (lineage.nodes.length - 1)
                  ? <button type="button" className={css.lineageToggle}
                    onClick={() => void loadLineage(opened.id, lineageFull ? 'path' : 'full')}>
                    {tr(lineageFull ? 'resultsViewLineagePathOnly' : 'resultsViewLineageFull', { count: (lineage.total_ancestors ?? 0) + 1 })}
                  </button>
                  : null}
              </h3>
              {lineageLoading && <p role="status" className={css.muted}>{tr('resultsViewLoading')}</p>}
              {lineageError && <p role="alert" className={css.error}>{tr('resultsViewLineageError')}</p>}
              {!lineageLoading && !lineageError && (lineage && lineage.nodes.length > 0
                ? <>
                  {lineage.mode === 'path' && (lineage.total_ancestors ?? 0) >= (lineage.nodes.length - 1) ? (
                    <p className={css.lineageHint}>{tr('resultsViewLineageHint', { total: (lineage.total_ancestors ?? 0) + 1 })}</p>
                  ) : null}
                  <div className={css.lineageCanvas}>
                    <ExplorationGraph nodes={lineage.nodes} edges={lineage.edges} truncated={lineage.truncated === true} height="100%" wheelZoom={false} />
                  </div>
                </>
                : <p className={css.muted}>{tr('resultsViewLineageEmpty')}</p>)}
            </section>

            <details className={css.detailSection}>
              <summary className={css.sectionTitle}>
                {tr('resultsViewEvidence')}<span className={css.sectionCount}>{opened.evidence?.total ?? 0}</span>
              </summary>
              {detail.loading && <p role="status" className={css.muted}>{tr('resultsViewLoading')}</p>}
              {detail.error && <p role="alert" className={css.error}>{tr('resultsViewDetailError')} <button type="button" onClick={() => void openDetail(opened.id)}>{tr('resultsViewRetry')}</button></p>}
              {detail.value && (detail.value.evidence_index.length
                ? <ul className={css.evidenceList}>{detail.value.evidence_index.map((item) => {
                  const stateOf = evidence[item.member_id]
                  return <li key={item.membership_id}>
                    <button type="button" className={css.evidenceLink} aria-expanded={stateOf?.value !== undefined}
                      title={tr('resultsViewOpenEvidence')} onClick={() => void toggleEvidence(item.member_id)}>
                      <span className={css.evidenceStance}>{tr(item.stance === 'supports' ? 'resultsViewSupports' : item.stance === 'contradicts' ? 'resultsViewContradicts' : 'resultsViewEvidenceOther')}</span>
                      <span className={css.evidenceId}>{item.member_id}</span>
                      <span className={css.evidenceStatus}>{item.status}</span>
                      <span className={css.evidenceChevron} aria-hidden="true">{stateOf?.value ? '−' : '+'}</span>
                    </button>
                    {stateOf?.loading && <p role="status" className={css.evidenceBody}>{tr('resultsViewLoading')}</p>}
                    {stateOf?.error && <p role="alert" className={css.evidenceBody}>{tr('resultsViewDetailError')}</p>}
                    {stateOf?.value && <div className={css.evidenceBody}>
                      {typeof stateOf.value.record?.capture_id === 'string' && stateOf.value.record.capture_id ? (
                        <div className={css.evidenceField}>
                          <span className={css.evidenceFieldKey}>原始响应</span>
                          <span className={css.evidenceFieldValue}>
                            <button
                              type="button"
                              className={css.rawJumpBtn}
                              onClick={() => void openRawCapture(String(stateOf.value?.record?.capture_id), true)}
                            >
                              查看原始响应 ({String(stateOf.value.record.capture_id)}) ↗
                            </button>
                          </span>
                        </div>
                      ) : null}
                      {recordSummary(stateOf.value.record).map(([key, value]) => <div key={key} className={css.evidenceField}>
                        <span className={css.evidenceFieldKey}>{key}</span>
                        <span className={css.evidenceFieldValue}>{value}</span>
                      </div>)}
                    </div>}
                  </li>
                })}</ul>
                : <p className={css.muted}>{tr('resultsViewEvidenceEmpty')}</p>)}
            </details>

            <section className={css.detailSection}>
              <h3 className={css.sectionTitle}>{tr('resultsViewReport')}{report.version ? <span className={css.sectionCount}>v{report.version}</span> : null}</h3>
              {report.loading && <p role="status" className={css.muted}>{tr('resultsViewLoading')}</p>}
              {report.error && <p role="alert" className={css.error}>{tr('resultsViewReportError')} <button type="button" onClick={() => void openDetail(opened.id)}>{tr('resultsViewRetry')}</button></p>}
              {!report.loading && !report.error && (report.markdown
                ? <div className={css.reportBody}><MarkdownText text={report.markdown} labels={markdownLabels} variant="compact" /></div>
                : <p className={css.muted}>{tr('resultsViewReportEmpty')}</p>)}
            </section>

            <section ref={rawPanelRef} className={css.detailSection}>
              <h3 className={css.sectionTitle}>
                原始请求与响应
                {captures.length > 0 ? <span className={css.sectionCount}>{captures.length}</span> : null}
              </h3>
              {captures.length === 0 ? (
                <p className={css.muted}>该漏洞暂未关联可读取的 HTTP 原始抓包。</p>
              ) : (
                <>
                  <div className={css.captureStrip}>
                    {captures.map(cap => (
                      <button
                        key={cap.id}
                        type="button"
                        className={css.captureChip}
                        aria-pressed={activeCaptureId === cap.id}
                        title={`${cap.method} ${cap.url} (${cap.id})`}
                        onClick={() => void openRawCapture(cap.id)}
                      >
                        <span className={css.captureMethod}>{cap.method}</span>
                        <span className={css.capturePath}>{shortCaptureUrl(cap.url)}</span>
                        <span className={css.captureMeta}>{cap.id} · {fmtBytes(cap.response_bytes)}</span>
                      </button>
                    ))}
                  </div>
                  {activeCaptureId ? (
                    <div className={css.rawViewer}>
                      <div className={css.rawViewerHead}>
                        <div className={css.rawTabs}>
                          <button type="button" aria-pressed={rawTab === 'body'} onClick={() =>{  setRawTab('body') }}>
                            原始响应体{rawCapture.data ? ` (${fmtBytes(rawCapture.data.response.byte_size)})` : ''}
                          </button>
                          <button type="button" aria-pressed={rawTab === 'headers'} onClick={() =>{  setRawTab('headers') }}>
                            响应头{rawCapture.data?.response.status ? ` · HTTP ${rawCapture.data.response.status}` : ''}
                          </button>
                          <button type="button" aria-pressed={rawTab === 'request'} onClick={() =>{  setRawTab('request') }}>
                            原始请求
                          </button>
                        </div>
                        <div className={css.rawActions}>
                          {rawTab === 'body' && rawCapture.data?.response.body ? (
                            <button type="button" aria-pressed={prettyJson} onClick={() =>{  setPrettyJson(v => !v) }}>
                              {prettyJson ? '查看原文' : '格式化 JSON'}
                            </button>
                          ) : null}
                          {rawCapture.data ? (
                            <button
                              type="button"
                              onClick={() => {
                                const content = rawTab === 'body'
                                  ? (rawCapture.data?.response.body ?? '')
                                  : rawTab === 'headers'
                                    ? formatHeadersBlock(rawCapture.data?.response.headers, rawCapture.data?.response.raw_headers_text)
                                    : `${rawCapture.data?.request.method ?? 'GET'} ${rawCapture.data?.request.url ?? ''}\n${formatHeadersBlock(rawCapture.data?.request.headers)}\n\n${rawCapture.data?.request.body ?? ''}`
                                void navigator.clipboard?.writeText(content)
                                setRawCopied(true)
                                window.setTimeout(() =>{  setRawCopied(false) }, 1500)
                              }}
                            >
                              {rawCopied ? '已复制' : '复制'}
                            </button>
                          ) : null}
                          <button type="button" onClick={() => { setActiveCaptureId(null); setRawCapture({ loading: false, error: null, data: null }) }}>
                            收起
                          </button>
                        </div>
                      </div>
                      {rawCapture.loading ? (
                        <p role="status" className={css.rawStatus}>正在读取原始报文…</p>
                      ) : rawCapture.error ? (
                        <p role="alert" className={css.rawStatus}>读取失败：{rawCapture.error}</p>
                      ) : rawCapture.data ? (
                        <>
                          <div className={css.rawMetaBar}>
                            <span><code>{rawCapture.data.capture.id}</code></span>
                            <span>{rawCapture.data.capture.method} {rawCapture.data.capture.url}</span>
                            {rawCapture.data.response.sha256 ? (
                              <span>SHA-256: <code>{rawCapture.data.response.sha256.slice(0, 12)}…</code></span>
                            ) : null}
                            {rawCapture.data.response.truncated ? <span>（响应体超过 128 KB，已截断预览）</span> : null}
                          </div>
                          <pre className={css.rawPre}>
                            {(() => {
                              if (rawTab === 'body') {
                                const raw = rawCapture.data.response.body
                                if (raw == null) return rawCapture.data.response.error ? `（无法读取响应体：${rawCapture.data.response.error}）` : '（空响应体）'
                                if (prettyJson) {
                                  try { return JSON.stringify(JSON.parse(raw), null, 2) } catch { return raw }
                                }
                                return raw
                              }
                              if (rawTab === 'headers') {
                                const statusLine = rawCapture.data.response.status ? `HTTP ${rawCapture.data.response.status}\n` : ''
                                return `${statusLine}${formatHeadersBlock(rawCapture.data.response.headers, rawCapture.data.response.raw_headers_text)}`
                              }
                              const req = rawCapture.data.request
                              return `${req.method} ${req.url}\n${formatHeadersBlock(req.headers)}${req.body ? `\n\n${req.body}` : ''}`
                            })()}
                          </pre>
                        </>
                      ) : null}
                    </div>
                  ) : (
                    <p className={css.muted}>点击上方任意抓包条目即可展开原始响应体、响应头与请求报文。</p>
                  )}
                </>
              )}
            </section>
          </div>

          <aside className={css.detailSide}>
            <h3 className={css.sectionTitle}>{tr('resultsViewState')}</h3>
            <dl className={css.stateList}>
              <div><dt>{tr('resultsViewId')}</dt><dd><code>{opened.id}</code></dd></div>
              <div><dt>{tr('resultsViewSeverity')}</dt><dd>{tr(SEVERITY_KEY[severity])}</dd></div>
              <div><dt>{tr('resultsViewLifecycle')}</dt>
                <dd>
                  <select className={css.statusSelect} value={opened.lifecycle ?? 'pending'}
                    disabled={busy === opened.id} aria-label={tr('resultsViewLifecycle')}
                    onChange={event => void setLifecycleState(opened.id, event.target.value as Lifecycle)}>
                    {LIFECYCLE_OPTIONS.map(([key, labelKey]) => (
                      <option key={key} value={key}>{tr(labelKey)}</option>
                    ))}
                  </select>
                </dd>
              </div>
              <div><dt>{tr('resultsViewReviewState')}</dt>
                <dd>
                  <select className={css.statusSelect} value={opened.review === 'clear' ? 'clear' : 'pending'}
                    disabled={busy === opened.id} aria-label={tr('resultsViewReviewState')}
                    onChange={event => void setReviewState(opened.id, event.target.value === 'clear' ? 'clear' : 'pending')}>
                    <option value="clear">{tr('resultsViewClear')}</option>
                    <option value="pending">{tr('resultsViewPending')}</option>
                  </select>
                </dd>
              </div>
              <div><dt>{tr('resultsViewLocation')}</dt><dd>{text(opened.location)}</dd></div>
              <div><dt>{tr('resultsViewAsset')}</dt><dd>{shortAsset(asset, opened.asset_id)}</dd></div>
              <div><dt>{tr('resultsViewConditions')}</dt><dd>{Array.isArray(opened.conditions) && opened.conditions.length ? opened.conditions.map(text).join('；') : tr('resultsViewFieldMissing')}</dd></div>
              <div><dt>{tr('resultsViewConfirmedVersion')}</dt><dd>{formatConfirmedVersion(opened.confirmed_version, tr('resultsViewFieldMissing'))}</dd></div>
              <div><dt>{tr('resultsViewFoundAt')}</dt><dd>{fmtTime(opened.created_at)}</dd></div>
            </dl>
            {notice && <p role="alert" className={css.error}>{notice}</p>}
          </aside>
        </div>
      )}
    </section>
  }

  /* ── 列表视图 ─────────────────────────────────────────── */
  return <section className={css.root} aria-label={tr('resultsViewTitle')}>
    <header className={css.header}>
      <div className={css.headerMain}>
        <h2>{tr('resultsViewTitle')}</h2>
        {current && !current.loading && !current.error && <span className={css.meta}>{t('resultsViewCount', { count: current.total })}{current.generatedAt ? ` · ${fmtTime(current.generatedAt)}` : ''}</span>}
      </div>
      <button type="button" className={css.exportButton} onClick={() => void exportResults()} disabled={!current || current.loading || current.error || exporting}>{tr(exporting ? 'resultsViewExporting' : 'resultsViewExport')}</button>
    </header>

    <div className={css.filters} role="group" aria-label={tr('resultsViewFilter')}>
      {LIFECYCLE_TABS.map(([key, labelKey]) => {
        const count = key === 'all'
          ? Object.values(current?.counts ?? {}).reduce((sum, value) => sum + value, 0)
          : key === 'open'
            ? OPEN_VALUES.reduce((sum, value) => sum + (current?.counts?.[value] ?? 0), 0)
            : current?.counts?.[key] ?? 0
        return (
          <button key={key} type="button" aria-pressed={lifecycle === key}
            onClick={() =>{  setLifecycle(key) }}>
            {tr(labelKey)}
            <span className={css.filterCount}>{count}</span>
          </button>
        )
      })}
      <button type="button" className={css.attentionFilter} aria-pressed={review === 'attention'} onClick={() =>{  setReview(review === 'attention' ? 'clear' : 'attention') }}>
        {tr('resultsViewAttention')}
      </button>
    </div>

    {notice && <p role="alert" className={css.error}>{notice}</p>}
    {current?.error && (
      <div role="alert" className={css.error}>
        {tr('resultsViewLoadError')}{' '}
        <button
          type="button"
          onClick={() => {
            if (current.rows.length || current.next) void loadMore()
            else setReview(review)
          }}
        >
          {tr('resultsViewRetry')}
        </button>
      </div>
    )}
    {!current || (current.loading && !current.rows.length) ? <p role="status" className={css.muted}>{tr('resultsViewLoading')}</p> : null}
    {current && !current.loading && !current.error && !current.rows.length && !current.hasMore && <p className={css.empty}>{tr(review === 'clear' ? 'resultsViewEmpty' : 'resultsViewEmptyAttention')}</p>}

    {current && current.rows.length > 0 && <div className={css.tableWrap}>
      <table className={css.table}>
        <thead>
          <tr>
            <th className={css.colSeverity}>{tr('resultsViewSeverity')}</th>
            <th>{tr('resultsViewVuln')}</th>
            <th className={css.colAsset}>{tr('resultsViewAsset')}</th>
            <th className={css.colStatus}>{tr('resultsViewLifecycle')}</th>
            <th className={css.colTime}>{tr('resultsViewFoundAt')}</th>
            <th className={css.colOpen} aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          {current.rows.map((row) => {
            const asset = current.assets.find(item => item.id === row.asset_id)
            const severity: Severity = row.severity && SEVERITY_ORDER.includes(row.severity) ? row.severity : 'medium'
            return <tr key={row.id} className={css.row} onClick={() => void openDetail(row.id)}
              role="button" tabIndex={0}
              onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key !== 'Enter' && event.key !== ' ') return; event.preventDefault(); void openDetail(row.id) }}>
              <td className={css.colSeverity}><span className={`${css.severity} ${css[`sev_${severity}`]}`}>{tr(SEVERITY_KEY[severity])}</span></td>
              <td>
                <div className={css.vulnCell}>
                  <span className={css.vulnName}>{text(row.category)}</span>
                  <span className={css.vulnSummary}>{brief(row.impact)}</span>
                  <span className={css.vulnMeta}>{tr('resultsViewEvidenceTotal')} {row.evidence?.total ?? 0}{row.evidence?.contradicts ? ` · ${tr('resultsViewContradicts')} ${row.evidence.contradicts}` : ''}</span>
                </div>
              </td>
              <td className={css.colAsset}>
                <code className={css.assetChip} title={shortAsset(asset, row.asset_id)}>
                  {shortAsset(asset, row.asset_id)}
                </code>
              </td>
              <td className={css.colStatus} onClick={(event) =>{  event.stopPropagation() }}>
                <select className={`${css.statusSelect} ${css[`life_${row.lifecycle ?? 'pending'}`] ?? ''}`}
                  value={row.lifecycle ?? 'pending'}
                  disabled={busy === row.id} aria-label={tr('resultsViewLifecycle')}
                  onChange={event => void setLifecycleState(row.id, event.target.value as Lifecycle)}>
                  {LIFECYCLE_OPTIONS.map(([key, labelKey]) => (
                    <option key={key} value={key}>{tr(labelKey)}</option>
                  ))}
                </select>
              </td>
              <td className={css.colTime}>{fmtTime(row.created_at)}</td>
              <td className={css.colOpen}><span className={css.openHint} aria-hidden="true">›</span></td>
            </tr>
          })}
        </tbody>
      </table>
    </div>}
    {current?.hasMore && !current.error && <div className={css.more}><button type="button" disabled={current.loading} onClick={() => void loadMore()}>{tr(current.loading ? 'resultsViewLoading' : 'resultsViewMore')}</button></div>}
  </section>
}

/** 格式化 confirmed_version：解析后端 JSON 对象，避免在侧栏原样倾倒原始 JSON。 */
function formatConfirmedVersion(raw: unknown, fallback: string): string {
  if (raw === null || raw === undefined || raw === '') return fallback
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return fallback
    if (trimmed.startsWith('{')) {
      try { parsed = JSON.parse(trimmed) } catch { return trimmed }
    } else {
      return trimmed
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    const parts: string[] = []
    if (typeof obj.note === 'string' && obj.note.trim()) parts.push(obj.note.trim())
    if (typeof obj.confirmed_by === 'string' && obj.confirmed_by.trim()) parts.push(obj.confirmed_by.trim())
    if (typeof obj.confirmed_at === 'string' && obj.confirmed_at.trim()) parts.push(fmtTime(obj.confirmed_at))
    if (parts.length > 0) return parts.join(' · ')
  }
  return fallback
}

/** 证据记录里对读证据最有用的字段，按此顺序展示（其余忽略，避免整表 JSON 倾倒）。 */
const EVIDENCE_FIELDS = ['id', 'kind', 'statement', 'created_at', 'created_by', 'capture_id', 'request_url_exact', 'method', 'status', 'anchor'] as const
function recordSummary(record: Record<string, unknown>): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  for (const key of EVIDENCE_FIELDS) {
    const value = record[key]
    if (value === undefined || value === null || value === '') continue
    rows.push([key, typeof value === 'string' ? value : JSON.stringify(value)])
  }
  return rows
}
