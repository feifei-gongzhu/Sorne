/**
 * 探索项目工作台（应用内一级面板）。
 *
 * 这是**应用自身前端的一部分**（与 dsh-client-* 同形态，编进 apps/web 产物），
 * 不是运行时可安装的扩展。侧栏项目导航是唯一入口（点击项目即切到本面板），
 * 数据面全部走同源 `/api/exploration`。
 *
 * 面板形态：项目需求卡 → 主群 feed（角色/时间/重要过滤）→ 执行者轨迹与右详情；
 * 窄屏单栏 + 项目下拉。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconFolderCloseRegular, MarkdownText, Pill, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './Workspace.module.css'
import { ResultsView } from './ResultsView.tsx'
import { CredentialsView } from './CredentialsView.tsx'
import { ExplorationGraph, type GraphEdge, type GraphNode } from './ExplorationGraph.tsx'
import { collapseStatusRuns, filterLowValueEntries, groupTimelineEntries, isLowValueEntry, type TimelineGroup } from './timeline.ts'
import type { ProjectTranslate } from './locales.ts'

const BASE = '/api/exploration'

/** 处置状态中文名（后端 LIFECYCLE_VALUES 的展示映射）。 */
const LIFECYCLE_LABEL: Record<string, string> = {
  pending: '待处理', in_progress: '处理中', confirmed: '已确认', resolved: '已处理',
  fixed: '已修复', false_positive: '误报', ignored: '忽略', duplicate: '重复',
  risk_accepted: '风险接受',
}

/** MarkdownText 的 chrome 文案；引用必须稳定，否则每次渲染都会丢流式缓存。 */
const MARKDOWN_LABELS = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' } as const

/** 五角色展示元数据（中文名与职责，对应 ARTEX 角色链）。 */
/**
 * 主活动流白名单：下推到服务端过滤，必须与 timeline.ts 的 FEED_KINDS 完全一致。
 *
 * 两份名单一旦不一致就会出现「服务端只回被前端丢弃的 kind」→ 界面上 0 条，
 * 而库里明明有数据。把名单收敛到一处，避免再次分叉。
 */
const FEED_KINDS = [
  'user.message', 'observation.appended', 'verification.result',
  'decision.recorded', 'message.handled', 'report.published', 'vulnerability.lifecycle',
  // 新资产发现：worker 每次 register_asset 都会产生，是「刚摸到什么」的第一手信号。
  'asset.discovered',
] as const

const ROLE_ORDER: ReadonlyArray<{ key: string; label: string; duty: string; glyph: string; cls?: string }> = [
  { key: 'main', label: '主 agent', duty: '人机接口与操舵', glyph: '主', cls: 'memberMain' },
  { key: 'goals', label: '目标拆解', duty: '识别最终交付结果', glyph: '标', cls: 'memberGoals' },
  { key: 'planner', label: '规划者', duty: '读态势并派发意图', glyph: '规', cls: 'memberPlanner' },
  { key: 'worker', label: '执行者', duty: '执行意图并写回发现', glyph: '执', cls: 'memberWorker' },
  { key: 'verifier', label: '复核者', duty: '独立重放 PoC 复验漏洞', glyph: '验', cls: 'memberVerifier' },
  { key: 'reporter', label: '报告撰写', duty: '把确认漏洞写成报告', glyph: '报', cls: 'memberReporter' },
]
type WorkspaceProps = { close?: () => void } & PropsLocale<'explorationWorkspace'>

interface ProjectRow {
  id: string
  name: string
  status: string
  created_at: string
  channel_id: string | null
  archived_at?: string | null
}

interface FeedLink { kind: string; id: string }

interface FeedEntry {
  id: string
  feed_seq: number
  kind: string
  author_role: string | null
  author_actor_id: string | null
  occurred_at: string
  payload: Record<string, unknown>
  important: boolean
  links?: FeedLink[]
  /** 服务端随卡片补齐的任务/执行摘要（v1.2：卡片自包含）。 */
  intent?: { id: string; question: string; status: string; requirement_version_id: string | null } | null
  attempt?: {
    id: string
    worker_id: string
    status: string
    intent_id: string
    tool_total?: number
    tool_failed?: number
    tools?: Array<{ name: string; count: number; status: string }>
  } | null
  /** Worker 执行卡片的可选载荷（对齐参考实现 workerMeta）：思考链 + 产出物。 */
  workerMeta?: {
    toolName: string
    duration: string
    thoughts: string[]
    artifactTitle: string
    artifactCode: string
  } | null
}

import { SettingsView } from './Settings.tsx'

interface RunEvent { seq: number; type: string; data: Record<string, unknown> }

/** 右侧详情：运行过程 / 证据 / 复核，由卡片引用决定（意图走整页 IntentDetailView）。 */
type Detail = { links?: FeedLink[] } & (
  | { kind: 'run'; id: string; events: RunEvent[]; header: { id: string; agentPreset: string | null } }
  | { kind: 'evidence'; id: string; record: Record<string, unknown> }
  | { kind: 'verification'; id: string; job: Record<string, unknown>; result: Record<string, unknown> | null }
)

/** 任务链（服务端 `/intents/:id/chain` 的读模型）。 */
interface ChainEvent { seq: number; type: string; data: Record<string, unknown> }
interface ChainRun {
  id: string
  role: string
  status: string
  started_at: string | null
  ended_at: string | null
  end_reason: string | null
  work_ref: string | null
  event_count: number
  events: ChainEvent[]
  events_error?: string
  envelope?: {
    id: string
    run_id: string
    role: string
    requirement_version_id: string | null
    used_tokens: number
    budget_tokens: number
  } | null
}
interface ChainSubmission {
  id: string
  attempt_id: string
  commit_seq: number
  created_at: string
  record_ids: string[]
}
interface ChainObservation {
  id: string
  attempt_id: string | null
  capture_id: string | null
  statement: string
  created_at: string
  created_by: string
}
interface ChainCapture {
  id: string
  method: string
  request_url_exact: string
  observed_at: string | null
  recorded_at: string
  integrity_status: string
}
interface ChainExtraction {
  id: string
  extractor_name: string
  extractor_version: string
  item_count: number
  status: string
  created_at: string
  category_counts?: Record<string, number>
}
interface ChainReport {
  id: string
  kind: string
  actual_outcome: string
  execution_status: string
  handling_status: string
  created_at: string
}
interface ChainAttempt {
  id: string
  worker_id: string
  assignment_id: string
  status: string
  fencing_token: number
  lease_expires_at: string | null
  created_at: string
  recovery_note?: string
  requirement_version_id?: string | null
  runs: ChainRun[]
  deliverables: {
    submissions: ChainSubmission[]
    observations: ChainObservation[]
    captures: ChainCapture[]
    extractions: ChainExtraction[]
    reports: ChainReport[]
  }
  tool_calls: Array<{ id: string; tool_name: string; status: string; started_at: string | null; ended_at: string | null }>
}
interface ChainDecision {
  id: string
  rationale: string
  created_by: string
  created_at: string
  actions: Array<{ id: string; kind: string; status: string; payload: { worker_id?: string | null; assignment_id?: string | null } }>
}
interface ChainVerification { job: Record<string, unknown>; result: Record<string, unknown> | null }
interface RequirementVersion {
  id: string
  project_id: string
  version: number
  goal: string
  scope: string
  deliverables: string
  note: string
  content_sha256: string
  created_at: string
  created_by: string
}
interface IntentChain {
  intent: Record<string, unknown>
  requirement: RequirementVersion | null
  handoff: { decisions: ChainDecision[] }
  attempts: ChainAttempt[]
  verification: ChainVerification[]
  timeline: Array<{ stage: string; at: string; label: string; refs: string[] }>
  counts: { handoff: number; attempts: number; deliveries: number; verifications: number }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message = typeof body?.message === 'string' ? body.message : `请求失败（${response.status}）`
    throw new Error(message)
  }
  return body as T
}

const styles = {
  launcher: {
    display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px',
    border: '1px solid var(--dsh-border, #d9d9d9)', borderRadius: 8,
    background: 'transparent', cursor: 'pointer', fontSize: 12,
  } as const,
  page: {
    display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0,
    background: 'var(--dsh-bg, #fff)', color: 'var(--dsh-fg, #111)',
  } as const,
  header: {
    display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px',
    borderBottom: '1px solid var(--dsh-border, #e5e5e5)', flex: '0 0 auto', flexWrap: 'wrap',
  } as const,
  projectBar: {
    display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
    padding: '6px 16px', borderBottom: '1px solid var(--dsh-border, #e5e5e5)',
    fontSize: 12, flex: '0 0 auto',
  } as const,
  body: { flex: '1 1 auto', display: 'flex', minHeight: 0 } as const,
  side: {
    width: 240, borderRight: '1px solid var(--dsh-border, #e5e5e5)', overflowY: 'auto', padding: 8,
  } as const,
  main: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minWidth: 0 } as const,
  detail: {
    width: 380, borderLeft: '1px solid var(--dsh-border, #e5e5e5)', overflowY: 'auto', padding: 12,
    fontSize: 12,
  } as const,
  eventRow: { padding: '4px 0', borderBottom: '1px dashed var(--dsh-border, #eee)' } as const,
  feed: { flex: '1 1 auto', overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } as const,
  card: {
    border: '1px solid var(--dsh-border, #e5e5e5)', borderRadius: 10, padding: '10px 12px', maxWidth: 720,
  } as const,
  cardMeta: { fontSize: 11, opacity: 0.65, marginBottom: 4 } as const,
  composer: { display: 'flex', gap: 8, padding: 12, borderTop: '1px solid var(--dsh-border, #e5e5e5)' } as const,
  input: {
    flex: '1 1 auto', padding: '8px 10px', borderRadius: 8,
    border: '1px solid var(--dsh-border, #d9d9d9)', font: 'inherit',
  } as const,
  button: {
    padding: '8px 14px', borderRadius: 8, border: '1px solid var(--dsh-border, #d9d9d9)',
    background: 'var(--dsh-accent, #2563eb)', color: '#fff', cursor: 'pointer',
  } as const,
  item: (active: boolean) => ({
    display: 'block', width: '100%', textAlign: 'left' as const, padding: '8px 10px',
    borderRadius: 8, border: 'none', cursor: 'pointer', marginBottom: 4,
    background: active ? 'var(--dsh-accent-weak, #e8f0ff)' : 'transparent',
  }),
}

/** 底栏入口：切到项目主群面板。 */
/** 中央主面板：项目列表 + 主群 feed + 输入。 */
export function ProjectWorkspaceMain({ t }: WorkspaceProps): React.ReactElement {
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [entries, setEntries] = useState<FeedEntry[]>([])
  /** 「加载更早」的历史游标：null = 还没问过服务端；数字 = 下界（更早的 seq 上界）。 */
  const [olderCursor, setOlderCursor] = useState<number | null>(null)
  /** 思考链抽屉展开状态（按消息 id）。参考实现是默认展开，点一下收起。 */
  /** 群聊滚动容器：滚到顶部自动加载更早消息。 */
  const feedViewportRef = useRef<HTMLDivElement | null>(null)
  /** 是否贴底：新消息到达时仅当用户本来在底部才自动滚动。 */
  const stickToBottomRef = useRef(true)
  const [thoughtOpen, setThoughtOpen] = useState<Record<string, boolean>>({})
  /** 表情互动计数（本地乐观累加；服务端暂无该字段，刷新后重置）。 */
  /** 报告全文缓存：feed payload 只带 160 字摘要，展开胶囊时按需拉完整 Markdown。 */
  const [reportBodies, setReportBodies] = useState<Record<string, string>>({})
  const [olderLoading, setOlderLoading] = useState(false)
  /** 是否至少有一条可用模型配置（默认通道或角色覆盖）；用于首跑引导。 */
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null)
  /** 草稿按项目保存：切换项目不互相覆盖，也不会把 A 的草稿发到 B。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [importantOnly, setImportantOnly] = useState(false)
  const [roleFilter, setRoleFilter] = useState<string | null>(null)
  const [showFilters, setShowFilters] = useState(false)
  const [view, setView] = useState<'feed' | 'settings' | 'create' | 'requirement' | 'results' | 'credentials' | 'scope' | 'assets' | 'graph' | 'intent'>('feed')
  /** 从群聊报告卡片一键跳转到结果页指定漏洞详情。 */
  const [pendingResultVulnId, setPendingResultVulnId] = useState<string | null>(null)
  const [form, setForm] = useState({ name: '', goal: '', scope: '', deliverables: '' })
  const [formError, setFormError] = useState<string | null>(null)
  const [formFieldErrors, setFormFieldErrors] = useState<Record<string, string>>({})
  const createRequestId = useRef<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [showComposer, setShowComposer] = useState(false)
  const [requirement, setRequirement] = useState<Record<string, unknown> | null>(null)
  const [requirementVersion, setRequirementVersion] = useState<RequirementVersion | null>(null)
  const [requirementHistory, setRequirementHistory] = useState<RequirementVersion[]>([])
  const [requirementEditing, setRequirementEditing] = useState(false)
  const [requirementRefresh, setRequirementRefresh] = useState(0)
  const [requirementForm, setRequirementForm] = useState({ goal: '', scope: '', deliverables: '' })
  const [requirementError, setRequirementError] = useState<string | null>(null)
  const [requirementSaving, setRequirementSaving] = useState(false)
  const [scopeAllow, setScopeAllow] = useState('')
  const [scopeDeny, setScopeDeny] = useState('')
  const [scopeSaving, setScopeSaving] = useState(false)
  const [scopeError, setScopeError] = useState<string | null>(null)
  const [scopeNotice, setScopeNotice] = useState<string | null>(null)
  /** 时间范围（小时）：null=全部。 */
  const [sinceHours, setSinceHours] = useState<number | null>(null)
  const narrow = useNarrow()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [lifecycleBusy, setLifecycleBusy] = useState<'pause' | 'resume' | 'stop' | null>(null)
  const [lifecycleNotice, setLifecycleNotice] = useState<string | null>(null)
  const [unread, setUnread] = useState(0)
  const [detail, setDetail] = useState<Detail | null>(null)
  /** 整页意图详情的选中项：只存 id，正文与任务链由 IntentDetailView 自己读。 */
  const [intentView, setIntentView] = useState<{ id: string } | null>(null)
  /** 详情请求代次：切换项目后丢弃晚到的旧详情。 */
  const detailGeneration = useRef(0)
  const draft = selected === null ? '' : drafts[selected] ?? ''
  const setDraft = useCallback((value: string): void => {
    if (selected === null) return
    setDrafts(current => ({ ...current, [selected]: value }))
  }, [selected])
  /** 正在生成的可见文本（SSE delta 累积；attempt 提交后由持久事件取代）。 */
  const [liveText, setLiveText] = useState('')
  const streamRef = useRef<EventSource | null>(null)
  /** 连接状态与工作状态分开：这里只描述「主群增量通道」。 */
  const [connection, setConnection] = useState<{ state: 'connecting' | 'live' | 'reconnecting'; lastSuccessAt: string | null; error: string | null }>(
    { state: 'connecting', lastSuccessAt: null, error: null },
  )
  const feedCursor = useRef(0)
  const feedGeneration = useRef(0)
  const feedKick = useRef<(() => void) | null>(null)
  const unreadKick = useRef<(() => void) | null>(null)

  const loadProjects = useCallback(async () => {
    try {
      const body = await request<{ projects: ProjectRow[] }>('/projects')
      setProjects(body.projects)
      // 选中项可能来自已删除/归档项目（localStorage 历史值）；列表到达后必须校验，
      // 否则主群会持续请求不存在的项目并显示连接中断。
      setSelected(current => (
        current !== null && body.projects.some(project => project.id === current)
          ? current
          : body.projects[0]?.id ?? null
      ))
    } catch (failure) {
      setError((failure as Error).message)
    }
  }, [])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  // 侧栏项目导航切换项目：同源事件 + localStorage（避免跨包状态耦合）。
  useEffect(() => {
    const onSelect = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail
      if (typeof detail?.projectId === 'string') setSelected(detail.projectId)
    }
    const onCreate = (): void =>{  setView('create') }
    window.addEventListener('exploration:project', onSelect)
    window.addEventListener('exploration:create', onCreate)
    try {
      const stored = localStorage.getItem('exploration.projectId')
      if (stored !== null) setSelected(current => current ?? stored)
    } catch { /* 隐私模式忽略 */ }
    return () => { window.removeEventListener('exploration:project', onSelect); window.removeEventListener('exploration:create', onCreate) }
  }, [])

  useEffect(() => () => { streamRef.current?.close() }, [])

  useEffect(() => {
    if (selected === null) { setRequirement(null); setRequirementVersion(null); return }
    let cancelled = false
    void request<{ project: Record<string, unknown>; requirement: RequirementVersion | null }>(`/projects/${selected}`)
      .then((body) => {
        if (cancelled) return
        setRequirement(body.project)
        setRequirementVersion(body.requirement ?? null)
        if (body.requirement) {
          setRequirementForm({
            goal: body.requirement.goal ?? '',
            scope: body.requirement.scope ?? '',
            deliverables: body.requirement.deliverables ?? '',
          })
        }
      })
      .catch(() => { if (!cancelled) { setRequirement(null); setRequirementVersion(null) } })
    return () => { cancelled = true }
  }, [selected, requirementRefresh])

  // 建项幂等键：每次打开表单会话生成一次，超时重试复用同一 id（C03）。
  useEffect(() => {
    if (view === 'create' && createRequestId.current === null) {
      createRequestId.current = `web-create-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    }
  }, [view])

  // 首跑引导：没有模型配置时 Worker 不会开始；进项目/离开设置时刷新判断。
  useEffect(() => {
    let cancelled = false
    void request<{ models: { default: unknown | null; roles: Record<string, unknown | null> } }>('/settings')
      .then((body) => {
        if (cancelled) return
        const configured = Boolean(body.models.default)
          || Object.values(body.models.roles ?? {}).some(Boolean)
        setModelConfigured(configured)
      })
      .catch(() => { if (!cancelled) setModelConfigured(null) })
    return () => { cancelled = true }
  }, [selected, view])

  // 授权范围：读取当前版本，编辑后保存为新版本（立即生效于新动作）。
  useEffect(() => {
    if (selected === null || view !== 'scope') return
    let cancelled = false
    void request<{ current: { rules?: { allow?: string[]; deny?: string[] } } | null }>(`/projects/${selected}/scope`)
      .then((body) => {
        if (cancelled) return
        const rules = body.current?.rules ?? {}
        setScopeAllow((rules.allow ?? []).join('\n'))
        setScopeDeny((rules.deny ?? []).join('\n'))
      })
      .catch((failure: Error) => { if (!cancelled) setScopeError(failure.message) })
    return () => { cancelled = true }
  }, [selected, view])

  const saveScope = async (): Promise<void> => {
    if (selected === null) return
    const lines = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(Boolean)
    const allow = lines(scopeAllow)
    const deny = lines(scopeDeny)
    if (allow.length === 0 && deny.length === 0) {
      setScopeError('至少添加一条允许目标（例如 http://oa.jou.edu.cn/*）')
      return
    }
    setScopeSaving(true)
    setScopeError(null)
    try {
      await request(`/projects/${selected}/scope`, {
        method: 'POST',
        body: JSON.stringify({ allow, deny, pending: [], summary: '项目页授权范围编辑' }),
      })
      setScopeNotice('已保存新范围版本；新动作按该版本校验')
    } catch (failure) {
      setScopeError((failure as Error).message)
    } finally {
      setScopeSaving(false)
    }
  }

  // 需求页：版本历史用于回看与差异（C05）。
  useEffect(() => {
    if (selected === null || view !== 'requirement') { setRequirementHistory([]); return }
    let cancelled = false
    void request<{ requirements: RequirementVersion[] }>(`/projects/${selected}/requirements`)
      .then((body) => { if (!cancelled) setRequirementHistory(body.requirements ?? []) })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [selected, view, requirementRefresh])

  /**
   * 主群增量轮询（v1.2）：按游标排空分页 → 2s 后再拉；断线保留游标与历史卡片，
   * 下一轮从最后成功位置续传。切换项目/筛选会换代并中止旧请求，旧响应不落地。
   */
  useEffect(() => {
    if (selected === null) return
    const generation = ++feedGeneration.current
    feedCursor.current = 0
    setEntries([])
    setOlderCursor(null); setOlderLoading(false)
    setConnection({ state: 'connecting', lastSuccessAt: null, error: null })
    let cancelled = false
    let timer: number | undefined
    let inFlight = false
    let pending = false
    const controller = new AbortController()

    const query = (after: number, tail = false): string => {
      const params = new URLSearchParams({ after: String(after), limit: '50' })
      if (tail) params.set('tail', '1')
      // 白名单下推到服务端：只在需要的 kind 里取，避免几千条流水占满分页预算。
      if (importantOnly) params.set('important', '1')
      else params.set('kinds', FEED_KINDS.join(','))
      if (roleFilter) params.set('role', roleFilter)
      if (sinceHours !== null) params.set('since', new Date(Date.now() - sinceHours * 3_600_000).toISOString())
      return params.toString()
    }

    const poll = async (): Promise<void> => {
      if (cancelled) return
      if (inFlight) {
        pending = true
        return
      }
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
      inFlight = true
      try {
        let guard = 0
        // 首次（cursor=0）取「最近 50 条」而不是从最旧一条爬起；之后按游标增量。
        const firstLoad = feedCursor.current === 0
        while (!cancelled && feedGeneration.current === generation && guard < 20) {
          guard += 1
          const page = await request<{ entries: FeedEntry[]; scanned_through: number; has_more: boolean }>(
            `/projects/${selected}/feed?${query(feedCursor.current, firstLoad && guard === 1)}`,
            { signal: controller.signal },
          )
          if (cancelled || feedGeneration.current !== generation) return
          if (page.entries.length > 0) {
            setEntries((current) => {
              const seen = new Set(current.map(entry => entry.id))
              const fresh = page.entries.filter(entry => !seen.has(entry.id))
              return fresh.length === 0 ? current : [...current, ...fresh]
            })
          }
          feedCursor.current = page.scanned_through
          // 首屏拿到的最新一页就是「更早」的上界：继续往前翻从这条之前开始。
          const oldestOfFirstPage = page.entries[0]
          if (firstLoad && guard === 1 && oldestOfFirstPage !== undefined) {
            setOlderCursor(oldestOfFirstPage.feed_seq)
          }
          if (!page.has_more) break
        }
        if (cancelled || feedGeneration.current !== generation) return
        setConnection({ state: 'live', lastSuccessAt: new Date().toISOString(), error: null })
      } catch (failure) {
        if (cancelled || controller.signal.aborted) return
        setConnection(current => ({
          state: 'reconnecting',
          lastSuccessAt: current.lastSuccessAt,
          error: (failure as Error).message,
        }))
      } finally {
        inFlight = false
        if (!cancelled) {
          if (pending) {
            pending = false
            void poll()
          } else {
            timer = window.setTimeout(() => { void poll() }, typeof EventSource !== 'undefined' ? 20_000 : 2_000)
          }
        }
      }
    }

    feedKick.current = () => { void poll() }
    void poll()
    return () => {
      cancelled = true
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
      feedKick.current = null
    }
  }, [selected, importantOnly, roleFilter, sinceHours])

  /**
   * 加载更早：向上翻一页历史，结果拼到列表头部。
   *
   * 首屏只取最近 50 条（tail），历史靠这个按钮按需向前翻——
   * 不能用首屏那种「轮询排空」的方式取历史，否则刷新页面会从最旧一条开始
   * 一页页追加，数字一路往上跳。
   */
  const loadOlder = useCallback(async (): Promise<void> => {
    if (selected === null || olderCursor === null || olderLoading) return
    const generation = feedGeneration.current
    setOlderLoading(true)
    try {
      const params = new URLSearchParams({
        after: '0',
        before: String(olderCursor),
        limit: '50',
      })
      if (importantOnly) params.set('important', '1')
      else params.set('kinds', FEED_KINDS.join(','))
      if (roleFilter) params.set('role', roleFilter)
      if (sinceHours !== null) params.set('since', new Date(Date.now() - sinceHours * 3_600_000).toISOString())
      const page = await request<{ entries: FeedEntry[]; scanned_through: number; has_more: boolean }>(
        `/projects/${selected}/feed?${params.toString()}`,
      )
      if (feedGeneration.current !== generation) return
      setEntries((current) => {
        const seen = new Set(current.map(entry => entry.id))
        const fresh = page.entries.filter(entry => !seen.has(entry.id))
        return fresh.length === 0 ? current : [...fresh, ...current]
      })
      const oldest = page.entries[0]
      setOlderCursor(oldest === undefined ? null : oldest.feed_seq)
    } catch {
      /* 失败保留原游标，用户可再点一次 */
    } finally {
      if (feedGeneration.current === generation) setOlderLoading(false)
    }
  }, [selected, olderCursor, olderLoading, importantOnly, roleFilter, sinceHours])

  /**
   * 群聊式历史加载：滚到顶部附近自动向前翻一页。
   * IM 不该有「加载更早」按钮，历史靠自然向上滚动即可得。
   */
  useEffect(() => {
    const viewport = feedViewportRef.current
    if (viewport === null) return
    const onScroll = (): void => {
      // 距底部 < 60px 视为贴底：新消息到达时才自动跟随。
      const distanceToBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      stickToBottomRef.current = distanceToBottom < 60
      if (viewport.scrollTop <= 80) void loadOlder()
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () =>{  viewport.removeEventListener('scroll', onScroll) }
  }, [loadOlder])

  /** 群聊最新一条固定贴在输入框上方：贴底时新消息到达即滚到底部。 */
  useEffect(() => {
    const viewport = feedViewportRef.current
    if (viewport === null) return
    if (!stickToBottomRef.current) return
    viewport.scrollTop = viewport.scrollHeight
  }, [entries])

  // 未读数是「阅读位置」的投影，不代表连接状态；SSE 推送触发即时刷新，仅保留兜底心跳。
  useEffect(() => {
    if (selected === null) return
    let cancelled = false
    let inFlight = false
    let pending = false
    const controller = new AbortController()
    const tick = (): void => {
      if (cancelled) return
      if (inFlight) { pending = true; return }
      inFlight = true
      void request<{ unread: number }>(`/projects/${selected}/read?user=user`, { signal: controller.signal })
        .then((position) => { if (!cancelled) setUnread(position.unread) })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false
          if (pending && !cancelled) { pending = false; tick() }
        })
    }
    unreadKick.current = tick
    tick()
    const timer = window.setInterval(tick, typeof EventSource !== 'undefined' ? 30_000 : 3_000)
    return () => { cancelled = true; unreadKick.current = null; controller.abort(); window.clearInterval(timer) }
  }, [selected])

  const closeStream = useCallback((): void => {
    streamRef.current?.close()
    streamRef.current = null
    setLiveText('')
  }, [])

  // 项目上下文隔离：切换项目即关闭运行流、清筛选/详情视图状态。
  // feed 条目与未读数由各自的轮询 effect 负责重置；这里再清会与轮询写入竞态
  // （同一项目重渲染时把刚拉到的首批数据清空，界面误报「暂无进展」）。
  useEffect(() => {
    detailGeneration.current += 1
    streamRef.current?.close()
    streamRef.current = null
    setLiveText('')
    setDetail(null)
    setReportBodies({})
    setRoleFilter(null)
    setImportantOnly(false)
    setSinceHours(null)
    setShowFilters(false)
    setLifecycleNotice(null)
    setView('feed')
  }, [selected])

  // 删除/归档事件：清掉选中项，避免页面停留在已不存在的项目上。
  useEffect(() => {
    const onDeleted = (event: Event): void => {
      const projectId = (event as CustomEvent<{ projectId?: string }>).detail?.projectId
      if (!projectId) return
      setProjects(current => current.filter(project => project.id !== projectId))
      setDrafts(current => Object.fromEntries(Object.entries(current).filter(([k]) => k !== projectId)))
      if (projectId === selected) setSelected(null)
    }
    const onUnselected = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail
      if (detail?.projectId && detail.projectId === selected) setSelected(null)
    }
    const onRenamed = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; name?: string }>).detail
      if (!detail?.projectId || typeof detail.name !== 'string') return
      setProjects(current => current.map(project => (
        project.id === detail.projectId ? { ...project, name: detail.name as string } : project
      )))
    }
    window.addEventListener('exploration:project-deleted', onDeleted)
    window.addEventListener('exploration:project-unselected', onUnselected)
    window.addEventListener('exploration:project-renamed', onRenamed)
    return () => {
      window.removeEventListener('exploration:project-deleted', onDeleted)
      window.removeEventListener('exploration:project-unselected', onUnselected)
      window.removeEventListener('exploration:project-renamed', onRenamed)
    }
  }, [selected])

  /** 项目生命周期：暂停/恢复/停止；停止会取消运行中的原生执行。 */
  const runLifecycle = async (action: 'pause' | 'resume' | 'stop'): Promise<void> => {
    if (selected === null) return
    if (action === 'stop' && !window.confirm('停止项目？\n\n运行中的任务会被取消，未完成的工作标记为中断；之后可以恢复。')) return
    setLifecycleBusy(action)
    setLifecycleNotice(action === 'stop' ? '正在停止…' : action === 'pause' ? '正在暂停…' : '正在恢复…')
    setError(null)
    try {
      const body = await request<{ project: Record<string, unknown>; cancelled_runs?: number }>(
        `/projects/${selected}/lifecycle`,
        { method: 'PATCH', body: JSON.stringify({ action }) },
      )
      const updated = body.project as unknown as ProjectRow
      setProjects(current => current.map(project => (project.id === updated.id ? { ...project, ...updated } : project)))
      setLifecycleNotice(action === 'stop'
        ? `已停止${body.cancelled_runs ? `（取消 ${body.cancelled_runs} 个运行）` : ''}`
        : action === 'pause' ? '已暂停（不再派发新工作）' : '已恢复')
      feedKick.current?.()
      void loadProjects()
    } catch (failure) {
      setLifecycleNotice(null)
      setError((failure as Error).message)
    } finally {
      setLifecycleBusy(null)
    }
  }

  const saveRequirement = async (): Promise<boolean> => {
    if (selected === null) return false
    if (!requirementForm.goal.trim() || !requirementForm.scope.trim() || !requirementForm.deliverables.trim()) {
      setRequirementError(t('workspace.requirement.validation'))
      return false
    }
    setRequirementSaving(true)
    setRequirementError(null)
    try {
      await request(`/projects/${selected}/requirements`, {
        method: 'POST',
        body: JSON.stringify({
          goal: requirementForm.goal.trim(),
          scope: requirementForm.scope.trim(),
          deliverables: requirementForm.deliverables.trim(),
        }),
      })
      setRequirementRefresh(value => value + 1)
      return true
    } catch (failure) {
      setRequirementError((failure as Error).message)
      return false
    } finally {
      setRequirementSaving(false)
    }
  }

  /** 按卡片引用的优先级选择详情类型：复核 > 证据 > 漏洞 > 运行 > 意图。 */
  const detailLinkOf = (entry: FeedEntry): { kind: string; id: string } | null => {
    const links = entry.links ?? []
    // vulnerability 排在 observation 之后：处置状态卡片只有一个 V-xxxx 引用，
    // 观察卡片同时带 CAP/O- 时仍优先展示原始证据。
    for (const kind of ['verification_job', 'capture', 'blob', 'observation', 'vulnerability', 'run', 'intent']) {
      const link = links.find(candidate => candidate.kind === kind)
      if (link) return link
    }
    return null
  }

  const openEntry = async (entry: FeedEntry): Promise<void> => {
    const link = detailLinkOf(entry)
    if (!link || selected === null) { setDetail(null); return }
    const generation = ++detailGeneration.current
    if (link.kind === 'run') { await openRunDetail(link.id, entry.links, generation); return }
    try {
      closeStream()
      if (link.kind === 'verification_job') {
        const body = await request<{ job: Record<string, unknown>; result: Record<string, unknown> | null }>(
          `/verifications/${link.id}?project=${encodeURIComponent(selected)}`,
        )
        if (generation !== detailGeneration.current) return
        setDetail({ kind: 'verification', id: link.id, job: body.job, result: body.result, links: entry.links ?? [] })
        return
      }
      if (link.kind === 'intent') {
        // 与 openLink 一致：意图详情走整页，不再塞侧栏。
        setIntentView({ id: link.id })
        setView('intent')
        return
      }
      // capture / blob / observation：走通用记录读取（返回结构化记录与证据版本）
      const body = await request<{ record?: Record<string, unknown> } & Record<string, unknown>>(
        `/records/${link.id}?project=${encodeURIComponent(selected)}`,
      )
      if (generation !== detailGeneration.current) return
      setDetail({ kind: 'evidence', id: link.id, record: (body.record ?? body), links: entry.links ?? [] })
    } catch (failure) {
      if (generation === detailGeneration.current) setError((failure as Error).message)
    }
  }

  /** 从详情里的引用跳到对应记录（交接/复核链的一步）。 */
  const openLink = async (link: FeedLink): Promise<void> => {
    if (selected === null) return
    const generation = ++detailGeneration.current
    try {
      if (link.kind === 'run') { await openRunDetail(link.id, undefined, generation); return }
      if (link.kind === 'intent') {
        // 意图详情不再塞进侧栏：意图正文加上任务链（交接/接收/交付/复核，含
        // 200 条执行轨迹）在 380px 里根本读不了。改成整页视图，侧栏只留给
        // 证据快照这类短内容。
        setIntentView({ id: link.id })
        setView('intent')
        return
      }
      if (link.kind === 'verification_job') {
        const body = await request<{ job: Record<string, unknown>; result: Record<string, unknown> | null }>(`/verifications/${link.id}?project=${encodeURIComponent(selected)}`)
        if (generation !== detailGeneration.current) return
        setDetail({ kind: 'verification', id: link.id, job: body.job, result: body.result })
        return
      }
      const body = await request<Record<string, unknown>>(`/records/${link.id}?project=${encodeURIComponent(selected)}`)
      if (generation !== detailGeneration.current) return
      setDetail({ kind: 'evidence', id: link.id, record: (body.record ?? body) as Record<string, unknown> })
    } catch (failure) { if (generation === detailGeneration.current) setError((failure as Error).message) }
  }

  const openRunDetail = async (runId: string, links?: FeedLink[], generation = detailGeneration.current): Promise<void> => {
    try {
      closeStream()
      const body = await request<{ events: RunEvent[]; header: { id: string; agentPreset: string | null } }>(`/runs/${runId}`)
      if (generation !== detailGeneration.current) return
      const lastEvent = body.events.at(-1)
      const lastSeq = lastEvent ? lastEvent.seq : 0
      setDetail({ kind: 'run', id: runId, events: body.events, header: body.header, links: links ?? [] })

      // T22：跟进增量事件。committed 事件按 seq 续传；delta 是正在生成的可见文本
      // （进程内瞬时，断线即丢——界面只把它当"生成中"提示，最终内容以事件为准）。
      const source = new EventSource(`${BASE}/runs/${runId}/stream?after=${lastSeq}`)
      streamRef.current = source
      source.onmessage = (message) => {
        if (generation !== detailGeneration.current) { source.close(); return }
        let frame: { type?: string; [key: string]: unknown }
        try { frame = JSON.parse(message.data) } catch { return }
        if (frame.type === 'delta') {
          const text = typeof frame.text === 'string' ? frame.text : ''
          setLiveText(current => current + text)
          return
        }
        if (frame.type === 'attempt-end') {
          setLiveText('')
          return
        }
        if (frame.type === 'event') {
          const event = frame.event as RunEvent | undefined
          if (!event) return
          setDetail((current) => {
            if (!current || current.kind !== 'run') return current
            const merged = current.events.some(entry => entry.seq === event.seq)
              ? current.events.map(entry => (entry.seq === event.seq ? event : entry))
              : [...current.events, event]
            return { ...current, events: merged.sort((a, b) => a.seq - b.seq) }
          })
          if (event.type === 'assistant/message') setLiveText('')
        }
      }
      source.onerror = () => {
        source.close()
        if (streamRef.current === source) streamRef.current = null
      }
    } catch (failure) {
      setError((failure as Error).message)
    }
  }

  /** 建项：一次提交需求（名称/目标/范围/交付），成功后进入该项目主群。 */
  const submitCreate = async (): Promise<void> => {
    const errors: Record<string, string> = {}
    if (form.name.trim() === '') errors.name = '项目名称必填'
    if (form.goal.trim() === '') errors.goal = '目标与需求必填'
    if (form.scope.trim() === '') errors.scope = '范围与约束必填'
    if (form.deliverables.trim() === '') errors.deliverables = '交付与验收必填'
    setFormFieldErrors(errors)
    if (Object.keys(errors).length > 0) {
      setFormError('请补齐必填字段（草稿已保留）')
      return
    }
    setCreating(true)
    setFormError(null)
    try {
      if (createRequestId.current === null) {
        createRequestId.current = `web-create-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      }
      const response = await fetch(`${BASE}/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          goal: form.goal.trim(),
          scope: form.scope.trim(),
          deliverables: form.deliverables.trim(),
          requestId: createRequestId.current,
        }),
      })
      const body = (await response.json().catch(() => ({}))) as { project?: { id: string }; message?: string }
      if (!response.ok || !body.project) throw new Error(body.message ?? `创建失败（${response.status}），草稿已保留`)
      const projectId = body.project.id
      createRequestId.current = null
      setFormFieldErrors({})
      setSelected(projectId)
      setView('feed')
      setForm({ name: '', goal: '', scope: '', deliverables: '' })
      await loadProjects()
      // 主群轮询由 selected 变化自动换代启动，无需手动拉一次。
    } catch (failure) {
      setFormError((failure as Error).message)
    } finally {
      setCreating(false)
    }
  }

  const send = async (): Promise<void> => {
    if (selected === null || draft.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      const clientMessageId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      await request(`/projects/${selected}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: draft.trim(), clientMessageId }),
      })
      setDraft('')
      // 立即拉一轮增量（不必等下一个 2s 周期），游标由轮询循环统一推进。
      feedKick.current?.()
      await request(`/projects/${selected}/read`, {
        method: 'POST',
        body: JSON.stringify({ user: 'user', seq: feedCursor.current }),
      }).catch(() => undefined)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }


  const selectedProject = useMemo(() => projects.find(project => project.id === selected) ?? null, [projects, selected])
  const projectStatusLabel = ({
    active: t('workspace.status.active'),
    waiting_for_change: t('workspace.status.waiting'),
    paused: t('workspace.status.paused'),
    stopped: t('workspace.status.stopped'),
  } as Record<string, string>)[selectedProject?.status ?? ''] ?? selectedProject?.status ?? ''
  const timelineGroups = useMemo(() => groupTimelineEntries(entries), [entries])

  /* 左栏资产树：复用同一 asset-tree 接口，只读树结构。 */
  const [shellTree, setShellTree] = useState<AssetTreeBody | null>(null)
  useEffect(() => {
    if (selected === null) { setShellTree(null); return }
    let cancelled = false
    void request<AssetTreeBody>(`/projects/${selected}/asset-tree`)
      .then((body) => { if (!cancelled) setShellTree(body) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [selected])

  const shellTreeNodes = useMemo(() => {
    const out: Array<{
      id: string
      parent: string | null
      asset_type: string
      canonical_key: string
      depth: number
      open_tasks: number
    }> = []
    const walk = (node: AssetTreeNode, depth: number, parent: string | null): void => {
      out.push({
        id: node.id,
        parent,
        asset_type: node.asset_type,
        canonical_key: node.canonical_key,
        depth,
        open_tasks: node.counts.open_tasks,
      })
      for (const child of node.children) walk(child, depth + 1, node.id)
    }
    for (const root of shellTree?.roots ?? []) walk(root, 0, null)
    return out
  }, [shellTree])
  const shellOpenTasks = shellTree?.stats.open_tasks ?? 0

  const rolesKick = useRef<(() => void) | null>(null)
  const pulseKick = useRef<(() => void) | null>(null)

  /* 项目级 SSE 实时推送：合并高频 invalidate 脉冲（100ms 尾防抖），立刻刷新动态、角色状态、未读与脉搏。 */
  useEffect(() => {
    if (selected === null || typeof EventSource === 'undefined') return
    const source = new EventSource(`${BASE}/projects/${encodeURIComponent(selected)}/events`)
    let debounceTimer: number | undefined
    const flush = (): void => {
      debounceTimer = undefined
      feedKick.current?.()
      rolesKick.current?.()
      pulseKick.current?.()
      unreadKick.current?.()
    }
    source.onmessage = (event) => {
      try {
        const frame = JSON.parse(event.data) as { type?: string }
        if (frame?.type === 'invalidate' && debounceTimer === undefined) {
          debounceTimer = window.setTimeout(flush, 100)
        }
      } catch {
        // 忽略非 JSON 帧
      }
    }
    return () => {
      if (debounceTimer !== undefined) window.clearTimeout(debounceTimer)
      source.close()
    }
  }, [selected])

  /* 六角色状态（拓扑图与成员列表用）。 */
  const [roleRuns, setRoleRuns] = useState<Array<{ role: string; status: string; runs: number }>>([])
  useEffect(() => {
    if (selected === null) { setRoleRuns([]); return }
    let cancelled = false
    let inFlight = false
    let pending = false
    const controller = new AbortController()
    const load = (): void => {
      if (cancelled) return
      if (inFlight) { pending = true; return }
      inFlight = true
      void request<{ roles: Array<{ role: string; status: string; runs: number }> }>(
        `/projects/${selected}/roles`,
        { signal: controller.signal },
      )
        .then((body) => { if (!cancelled) setRoleRuns(body.roles) })
        .catch(() => {})
        .finally(() => {
          inFlight = false
          if (pending && !cancelled) { pending = false; load() }
        })
    }
    rolesKick.current = load
    load()
    const timer = window.setInterval(load, typeof EventSource !== 'undefined' ? 30_000 : 8_000)
    return () => { cancelled = true; rolesKick.current = null; controller.abort(); window.clearInterval(timer) }
  }, [selected])

  /* 实时脉搏：让用户看出系统在动（采集速率 / 活跃执行 / 最近产出）。 */
  const [pulse, setPulse] = useState<{
    captures: number
    observations: number
    active: number
    running: string[]
    last: string | null
    lastCapture: string | null
    latest_user_message: { id: string; content: string; status: string; created_at: string } | null
    observations_since_message: number
  } | null>(null)
  useEffect(() => {
    if (selected === null) { setPulse(null); return }
    let cancelled = false
    let inFlight = false
    let pending = false
    const controller = new AbortController()
    const load = (): void => {
      if (cancelled) return
      if (inFlight) { pending = true; return }
      inFlight = true
      void request<typeof pulse & object>(`/projects/${selected}/pulse?window=5`, { signal: controller.signal })
        .then((body) => { if (!cancelled) setPulse(body) })
        .catch(() => { /* 脉搏失败不影响主视图 */ })
        .finally(() => {
          inFlight = false
          if (pending && !cancelled) { pending = false; load() }
        })
    }
    pulseKick.current = load
    load()
    const timer = window.setInterval(load, typeof EventSource !== 'undefined' ? 25_000 : 4_000)
    return () => { cancelled = true; pulseKick.current = null; controller.abort(); window.clearInterval(timer) }
  }, [selected])

  const roleState = (role: string): { status: string; runs: number } => {
    const hit = roleRuns.find(row => row.role === role)
    return { status: hit?.status ?? 'idle', runs: hit?.runs ?? 0 }
  }

  /**
   * 按需拉取一份漏洞报告全文（payload 里只有摘要）。
   * 缓存后再次展开不再请求。
   */
  const loadReportBody = useCallback(async (vulnId: string): Promise<void> => {
    if (selected === null || reportBodies[vulnId] !== undefined) return
    const projectAtCall = selected
    try {
      const body = await request<{ report: string | null }>(
        `/vulnerabilities/${vulnId}/report?project=${encodeURIComponent(projectAtCall)}`,
      )
      setReportBodies(previous => ({ ...previous, [vulnId]: body.report ?? '' }))
    } catch {
      // 瞬时网络错误不写入空串缓存，允许用户重试展开。
    }
  }, [selected, reportBodies])

  // 当前置顶指令：单行横幅（📌），不再是一张占三行的卡片——群聊流要留给对话。
  const myTrack = (() => {
    const msg = pulse?.latest_user_message ?? null
    if (!msg) return null
    const done = (pulse?.observations_since_message ?? 0) > 0
    const progress = done
      ? `已产出 ${pulse?.observations_since_message ?? 0} 条观察`
      : msg.status === 'handled' ? '已接收' : '跟进中'
    return (
      <div className={css.pinBar} title={msg.content}>
        <span className={css.pinIcon} aria-hidden="true">📌</span>
        <span className={css.pinLabel}>当前置顶指令</span>
        <span className={css.pinText}>{msg.content}</span>
        <span className={css.pinProgress}>{progress}</span>
      </div>
    )
  })()

  // 群聊正序：最上面是更早的消息，最新一条固定在底部紧贴输入框。
  // 不再提供「最新在前」切换——IM 里倒序阅读是反直觉的。
  const displayGroups = useMemo(
    () => collapseStatusRuns(filterLowValueEntries(timelineGroups)),
    [timelineGroups],
  )
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(new Set())
  const toggleRun = (key: string): void => {
    setExpandedRuns((previous) => {
      const next = new Set(previous)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  return (
    <section className={css.root} style={styles.page} aria-label={t('workspace.aria')}>
      {view !== 'create' ? (
        <header className={css.header}>
          <div className={css.headerTop}>
            <div className={css.projectIdentity}>
              <span className={css.brandEyebrow}>{t('workspace.title')}</span>
              {selectedProject ? <h1 className={css.projectName}>{selectedProject.name}</h1> : null}
              {selectedProject ? <Tag tone={selectedProject.status === 'active' ? 'success' : selectedProject.status === 'paused' || selectedProject.status === 'waiting_for_change' ? 'warning' : 'neutral'} className={css.statusTag}>
                {selectedProject.archived_at ? t('workspace.status.archived') : projectStatusLabel}
              </Tag> : null}
              {lifecycleNotice ? <span className={css.lifecycleNote}>{lifecycleNotice}</span> : null}
            </div>
            <div className={css.headerSpacer} />
            <div className={`${css.connection} ${connection.state === 'reconnecting' ? css.connectionWarning : ''}`} title={connection.error ?? shortTime(connection.lastSuccessAt)}>
              <StateDot state={connection.state === 'live' ? 'done' : connection.state === 'connecting' ? 'ongoing' : 'warning'} size={9} />
              <span>{connection.state === 'connecting'
                ? t('workspace.connection.connecting')
                : connection.state === 'live'
                  ? t('workspace.connection.live', { time: shortTime(connection.lastSuccessAt) })
                  : t('workspace.connection.reconnecting', { time: shortTime(connection.lastSuccessAt) })}</span>
            </div>
            <span className={css.unreadBadge} aria-label={t('workspace.unread', { count: unread })}>{unread}</span>
            <div className={css.headerActions}>
              {selectedProject && !selectedProject.archived_at && (selectedProject.status === 'active' || selectedProject.status === 'waiting_for_change') ? (
                <Button size="sm" variant="outline" disabled={lifecycleBusy !== null} onClick={() => { void runLifecycle('pause') }}>
                  {lifecycleBusy === 'pause' ? t('workspace.action.saving') : t('workspace.action.pause')}
                </Button>
              ) : null}
              {selectedProject && !selectedProject.archived_at && (selectedProject.status === 'paused' || selectedProject.status === 'stopped') ? (
                <Button size="sm" variant="primary" disabled={lifecycleBusy !== null} onClick={() => { void runLifecycle('resume') }}>
                  {lifecycleBusy === 'resume' ? t('workspace.action.saving') : t('workspace.action.resume')}
                </Button>
              ) : null}
              {selectedProject && !selectedProject.archived_at && selectedProject.status !== 'stopped' ? (
                <Button size="sm" disabled={lifecycleBusy !== null} onClick={() => { void runLifecycle('stop') }}>
                  {lifecycleBusy === 'stop' ? t('workspace.action.saving') : t('workspace.action.stop')}
                </Button>
              ) : null}
              {view !== 'settings' ? (
                <Button size="sm" variant="ghost" onClick={() =>{  setView('settings') }}>
                  {t('workspace.action.settings')}
                </Button>
              ) : null}
            </div>
          </div>
          <div className={css.headerBottom}>
            <nav className={css.viewTabs} aria-label={t('workspace.views.label')}>
              {([
                ['feed', 'workspace.view.feed'], ['graph', 'workspace.view.graph'], ['assets', 'workspace.view.assets'],
                ['requirement', 'workspace.view.requirement'], ['results', 'workspace.view.results'],
                ['credentials', 'workspace.view.credentials'], ['scope', 'workspace.view.scope'],
              ] as const).map(([key, label]) => (
                <Pill key={key} active={view === key} className={css.viewTab}
                  aria-current={view === key ? 'page' : undefined} onClick={() =>{  setView(key) }}>
                  {t(label)}
                </Pill>
              ))}
            </nav>
            <div className={css.filterActions}>
              {view === 'feed' ? (
                <Button size="sm" variant="outline" aria-expanded={showFilters} onClick={() =>{  setShowFilters(value => !value) }}>
                  {t(showFilters ? 'workspace.filters.close' : 'workspace.filters.open')}
                </Button>
              ) : null}
              {view === 'feed' ? (
                <Button size="sm" variant="ghost" onClick={() =>{  setShowComposer(value => !value) }}>
                  {t('workspace.action.addRequirement')}
                </Button>
              ) : null}
            </div>
          </div>
          {showFilters && view === 'feed' ? (
            <div className={css.filterPanel}>
              <div className={css.filterGroup} role="group" aria-label={t('workspace.filters.roles')}>
                {([
                  ['', 'workspace.filters.all'],
                  ['planner', 'workspace.filters.planner'],
                  ['worker', 'workspace.filters.worker'],
                  ['reporter', 'workspace.author.reporter'],
                  ['main', 'workspace.author.main'],
                ] as const).map(([role, label]) => (
                  <Pill key={role || 'all'} active={(role || null) === roleFilter} onClick={() =>{  setRoleFilter(role || null) }}>
                    {t(label)}
                  </Pill>
                ))}
              </div>
              <label className={css.importantFilter}>
                <input type="checkbox" checked={importantOnly} onChange={(event) =>{  setImportantOnly(event.target.checked) }} />
                <span>{t('workspace.filters.important')}</span>
              </label>
              <label className={css.timeFilter}>
                <span className={css.visuallyHidden}>{t('workspace.filters.time')}</span>
                <select className={css.filterSelect} value={sinceHours ?? ''}
                  onChange={(event) =>{  setSinceHours(event.target.value === '' ? null : Number(event.target.value)) }}>
                  <option value="">{t('workspace.filters.time.all')}</option>
                  <option value="1">{t('workspace.filters.time.hour')}</option>
                  <option value="24">{t('workspace.filters.time.day')}</option>
                  <option value="168">{t('workspace.filters.time.week')}</option>
                </select>
              </label>
              <Button size="sm" variant="ghost" onClick={() => { setRoleFilter(null); setImportantOnly(false); setSinceHours(null) }}>
                {t('workspace.filters.clear')}
              </Button>
            </div>
          ) : null}
        </header>
      ) : null}

      {selectedProject && modelConfigured === false ? (
        <div className={css.notice} role="status">
          <span>{t('workspace.model.missing')}</span>
          <Button size="sm" variant="outline" onClick={() =>{  setView('settings') }}>{t('settings.title')}</Button>
        </div>
      ) : null}

      {error ? <div className={css.errorBanner} role="alert">{error}</div> : null}

      {/* 群组/成员/角色拓扑只在「动态」视图出现：它们是协调关系的观察面，
          切到资产、导图、结果等具体交付物时应当让内容占满宽度，
          而不是每屏都拖着两条与当前任务无关的侧栏。 */}
      <div className={`${css.shellWorkspace} ${view === 'feed' ? '' : css.shellWorkspaceWide}`}>
        {view === 'feed' ? (
          <aside className={css.shellSidebar} aria-label="群组与成员">
            <div className={css.shellPaneHeader}><span>协同群组</span></div>
            <div className={css.shellGroupList}>
              {projects.map(project => (
                <button key={project.id} type="button"
                  className={`${css.shellGroupRow} ${project.id === selected ? css.shellGroupRowActive : ''}`}
                  onClick={() => {
                    setSelected(project.id)
                    window.localStorage.setItem('exploration.projectId', project.id)
                    window.dispatchEvent(new CustomEvent('exploration:project', { detail: { projectId: project.id } }))
                  }}>
                  <span className={css.shellGroupIcon} aria-hidden="true">◎</span>
                  <span className={css.shellGroupText}>
                    <span className={css.shellGroupName}>{project.name}</span>
                    <span className={css.shellGroupMeta}>
                      {project.status === 'active' ? '进行中' : project.status === 'paused' ? '已暂停' : project.status === 'stopped' ? '已停止' : project.status}
                    </span>
                  </span>
                </button>
              ))}
              {projects.length === 0 ? <div className={css.shellEmpty}>暂无群组</div> : null}
            </div>

            <div className={css.shellPaneHeader}>
              <span>群内角色成员</span>
              <span>{ROLE_ORDER.length}</span>
            </div>
            <div className={css.shellPaneBody}>
              {ROLE_ORDER.map((role) => {
                const state = roleState(role.key)
                const live = state.status === 'running'
                return (
                  <div key={role.key} className={css.shellMemberRow}>
                    <span className={`${css.shellMemberIcon} ${role.cls ?? ''}`} aria-hidden="true">{role.glyph}</span>
                    <span className={css.shellMemberText}>
                      <span className={css.shellMemberName}>{role.label}</span>
                      <span className={css.shellMemberTitle}>{role.duty}</span>
                    </span>
                    <span className={`${css.shellMemberState} ${live ? css.shellMemberLive : ''}`}>
                      {live ? '运行中' : state.runs > 0 ? '空闲' : '待命'}
                    </span>
                  </div>
                )
              })}
            </div>
          </aside>
        ) : null}

        <div className={css.shellCenter}>
          {view === 'create' ? (
            <div className={css.contentPage}>
              <div className={css.formCard}>
                <div className={css.formHeader}>
                  <h1 className={css.formTitle}>{t('workspace.form.title')}</h1>
                  <p className={css.formDescription}>{t('workspace.form.description')}</p>
                  <Button className={css.formBack} variant="outline" onClick={() =>{  setView('feed') }}>{t('workspace.form.back')}</Button>
                </div>
                {formError !== null ? <div className={css.errorBanner} role="alert">{formError}</div> : null}
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.form.name')}</span>
                  <input className={css.formControl} value={form.name} placeholder={t('workspace.form.name.placeholder')}
                    onChange={(event) =>{  setForm({ ...form, name: event.target.value }) }} />
                  {formFieldErrors.name ? <span className={css.fieldError}>{formFieldErrors.name}</span> : null}
                </label>
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.form.goal')}</span>
                  <textarea className={css.formControl} rows={4} value={form.goal} placeholder={t('workspace.form.goal.placeholder')}
                    onChange={(event) =>{  setForm({ ...form, goal: event.target.value }) }} />
                  {formFieldErrors.goal ? <span className={css.fieldError}>{formFieldErrors.goal}</span> : null}
                </label>
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.form.scope')}</span>
                  <textarea className={css.formControl} rows={3} value={form.scope} placeholder={t('workspace.form.scope.placeholder')}
                    onChange={(event) =>{  setForm({ ...form, scope: event.target.value }) }} />
                  {formFieldErrors.scope ? <span className={css.fieldError}>{formFieldErrors.scope}</span> : null}
                </label>
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.form.deliverables')}</span>
                  <textarea className={css.formControl} rows={3} value={form.deliverables} placeholder={t('workspace.form.deliverables.placeholder')}
                    onChange={(event) =>{  setForm({ ...form, deliverables: event.target.value }) }} />
                  {formFieldErrors.deliverables ? <span className={css.fieldError}>{formFieldErrors.deliverables}</span> : null}
                </label>
                <Button className={css.formSubmit} variant="primary" disabled={creating} onClick={() => void submitCreate()}>
                  {t(creating ? 'workspace.form.creating' : 'workspace.form.create')}
                </Button>
              </div>
            </div>
          ) : view === 'scope' ? (
            <div className={css.contentPage}>
              <div className={css.formCard}>
                <h1 className={css.formTitle}>{t('workspace.scope.title')}</h1>
                <p className={css.formDescription}>{t('workspace.scope.description')}</p>
                {scopeError !== null ? <div className={css.errorBanner} role="alert">{scopeError}</div> : null}
                {scopeNotice !== null ? <p className={css.successNotice} role="status">{scopeNotice}</p> : null}
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.scope.allow')}</span>
                  <textarea className={css.formControl} rows={4} value={scopeAllow} placeholder={t('workspace.scope.allowPlaceholder')}
                    onChange={(event) =>{  setScopeAllow(event.target.value) }} />
                </label>
                <label className={css.formField}>
                  <span className={css.formLabel}>{t('workspace.scope.deny')}</span>
                  <textarea className={css.formControl} rows={3} value={scopeDeny} placeholder={t('workspace.scope.denyPlaceholder')}
                    onChange={(event) =>{  setScopeDeny(event.target.value) }} />
                </label>
                <p className={css.formHint}>{t('workspace.scope.hint')}</p>
                <Button variant="primary" disabled={scopeSaving} onClick={() => { void saveScope() }}>
                  {t(scopeSaving ? 'workspace.action.saving' : 'workspace.scope.save')}
                </Button>
              </div>
            </div>
          ) : view === 'requirement' ? (
            <div className={css.contentPage}>
              <div className={css.formCard}>
                <div className={css.sectionHeader}>
                  <div>
                    <h1 className={css.formTitle}>{t('workspace.requirement.eyebrow')}</h1>
                    {requirementVersion ? <span className={css.subtleText}>v{requirementVersion.version}</span> : null}
                  </div>
                  <Button variant="outline" onClick={() => {
                    if (!requirementEditing && requirementVersion) {
                      setRequirementForm({
                        goal: requirementVersion.goal,
                        scope: requirementVersion.scope,
                        deliverables: requirementVersion.deliverables,
                      })
                    }
                    setRequirementEditing(value => !value)
                    setRequirementError(null)
                  }}>
                    {t(requirementEditing ? 'workspace.requirement.cancelEdit' : 'workspace.requirement.edit')}
                  </Button>
                </div>
                {requirementError !== null ? <div className={css.errorBanner} role="alert">{requirementError}</div> : null}
                {requirementEditing ? (
                  <>
                    <label className={css.formField}>
                      <span className={css.formLabel}>{t('workspace.form.goal')}</span>
                      <textarea className={css.formControl} rows={4} value={requirementForm.goal}
                        onChange={(event) =>{  setRequirementForm({ ...requirementForm, goal: event.target.value }) }} />
                    </label>
                    <label className={css.formField}>
                      <span className={css.formLabel}>{t('workspace.form.scope')}</span>
                      <textarea className={css.formControl} rows={3} value={requirementForm.scope}
                        onChange={(event) =>{  setRequirementForm({ ...requirementForm, scope: event.target.value }) }} />
                    </label>
                    <label className={css.formField}>
                      <span className={css.formLabel}>{t('workspace.form.deliverables')}</span>
                      <textarea className={css.formControl} rows={3} value={requirementForm.deliverables}
                        onChange={(event) =>{  setRequirementForm({ ...requirementForm, deliverables: event.target.value }) }} />
                    </label>
                    <p className={css.formHint}>{t('workspace.requirement.saveHint')}</p>
                    <Button variant="primary" disabled={requirementSaving}
                      onClick={() => { void saveRequirement().then((saved) => { if (saved) setRequirementEditing(false) }) }}>
                      {t(requirementSaving ? 'workspace.action.saving' : 'workspace.requirement.save')}
                    </Button>
                  </>
                ) : requirementVersion ? (
                  <>
                    <div style={{ ...styles.card, borderColor: 'var(--dsh-accent, #2563eb)' }}>
                      <div style={{ ...styles.cardMeta, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <span>
                          {requirementVersion.id} · 保存于 {shortTime(requirementVersion.created_at)} · 由 {requirementVersion.created_by}
                        </span>
                        <span style={{ fontFamily: 'ui-monospace, monospace', opacity: 0.7 }}>sha256 {requirementVersion.content_sha256.slice(0, 16)}…</span>
                      </div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', marginBottom: 6 }}><strong>目标：</strong>{requirementVersion.goal}</div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', marginBottom: 6 }}><strong>范围与约束：</strong>{requirementVersion.scope}</div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}><strong>交付与验收：</strong>{requirementVersion.deliverables}</div>
                    </div>
                    <div style={{ marginTop: 14 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>版本历史（{requirementHistory.length}）</div>
                      {requirementHistory.map(version => (
                        <details key={version.id} style={{ ...styles.card, marginBottom: 6 }}>
                          <summary style={{ cursor: 'pointer', fontSize: 12 }}>
                            {version.id} · v{version.version} · {shortTime(version.created_at)} · {version.note}
                          </summary>
                          <div style={{ fontSize: 12, marginTop: 6, whiteSpace: 'pre-wrap' }}>
                            <div><strong>目标：</strong>{version.goal}</div>
                            <div><strong>范围：</strong>{version.scope}</div>
                            <div><strong>交付：</strong>{version.deliverables}</div>
                          </div>
                        </details>
                      ))}
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 12, opacity: 0.6 }}>该项目还没有需求版本（历史项目）。点「编辑需求」补齐。</div>
                )}
              </div>
            </div>
          ) : view === 'results' ? (
            selected === null
              ? <div className={css.emptyState}>{t('workspace.error.noProject')}</div>
              : <ResultsView
                key={selected}
                projectId={selected}
                t={t}
                initialOpenId={pendingResultVulnId}
                onConsumeInitialOpen={() =>{  setPendingResultVulnId(null) }}
              />
          ) : view === 'credentials' ? (
            selected === null ? <div className={css.emptyState}>{t('workspace.error.noProject')}</div> : <CredentialsView key={selected} projectId={selected} t={t} />
          ) : view === 'graph' ? (
            <GraphView projectId={selected} />
          ) : view === 'intent' ? (
            selected === null || intentView === null
              ? <div className={css.emptyState}>{t('workspace.error.noProject')}</div>
              : <IntentDetailView
                projectId={selected}
                intentId={intentView.id}
                onBack={() => { setIntentView(null); setView('feed') }}
              />
          ) : view === 'assets' ? (
            <AssetsView projectId={selected} />
          ) : view === 'settings' ? <SettingsView onClose={() =>{  setView('feed') }} t={t} projectId={selected} /> : (
            <main className={css.main} style={styles.main}>
              {/* 群聊子导航栏（复刻参考实现）：频道名 + 成员数 + 按角色过滤 + 重置 */}
              <div className={css.chatSubheader}>
                <div className={css.chatSubLeft}>
                  <span className={css.chatSubIcon} aria-hidden="true">◎</span>
                  <span className={css.chatSubTitle}>
                    {projects.find(project => project.id === selected)?.name ?? t('workspace.title')}
                  </span>
                  <span className={css.chatSubCount}>
                    {ROLE_ORDER.length + 1} 成员{displayGroups.length > 0 ? ` · ${displayGroups.length} 条消息` : ''}
                  </span>
                </div>
                <div className={css.chatSubRight}>
                  <div className={css.roleFilterGroup} role="group" aria-label="按角色过滤">
                    {([
                      ['all', '全部消息'],
                      ['planner', '仅规划'],
                      ['worker', '仅执行产出'],
                      ['main', '仅主控'],
                    ] as const).map(([key, label]) => (
                      <button key={key} type="button"
                        className={`${css.roleFilterBtn} ${(roleFilter ?? 'all') === key ? css.roleFilterBtnOn : ''}`}
                        aria-pressed={(roleFilter ?? 'all') === key}
                        onClick={() =>{  setRoleFilter(key === 'all' ? null : key) }}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className={css.feedViewport} ref={feedViewportRef}>
                {requirement ? (
                  <button type="button" className={css.requirementPreview} onClick={() =>{  setView('requirement') }}>
                    <span className={css.activityGlyph} aria-hidden="true"><IconFolderCloseRegular size={18} /></span>
                    <span className={css.requirementPreviewText}>
                      <span className={css.requirementLabel}>{t('workspace.requirement.eyebrow')}</span>
                      <span>{shortTask(String(requirementVersion?.goal || requirement.task || t('workspace.requirement.summaryFallback')), 96)}</span>
                    </span>
                    {requirementVersion ? <Tag tone="info">v{requirementVersion.version}</Tag> : null}
                    <span className={css.requirementArrow}>›</span>
                  </button>
                ) : null}
                {selected === null ? <div className={css.emptyState}>{t('workspace.error.noProject')}</div> : null}
                {selected !== null && entries.length === 0 ? (
                  <div className={css.emptyState}>
                    <div>
                      <div className={css.emptyTitle}>{t('workspace.feed.empty')}</div>
                      {requirement !== null ? <Button variant="outline" size="sm" onClick={() =>{  setView('scope') }}>{t('workspace.view.scope')}</Button> : null}
                    </div>
                  </div>
                ) : null}
                {timelineGroups.length > 0 ? (
                  <>
                    {/* 合并为一条 36px 磨砂状态条：置顶指令 + 实时脉搏 */}
                    <div className={`${css.statusStrip} ${pulse && pulse.running.length > 0 ? css.statusStripLive : ''}`}>
                      {myTrack}
                      {pulse ? (
                        <>
                          <span className={css.pulseDot} aria-hidden="true" />
                          <span className={css.pulseLabel}>
                            {pulse.running.length > 0
                              ? `工作中：${pulse.running.map(role => ROLE_ORDER.find(r => r.key === role)?.label ?? role).join('、')}`
                              : '空闲'}
                          </span>
                          <span className={css.pulseMetrics}>
                            <span>{pulse.captures} 请求/5分</span>
                            <span>{pulse.observations} 新观察</span>
                            <span>{pulse.active} 执行中</span>
                          </span>
                          {pulse.lastCapture ? (
                            <span className={css.pulseTime}>{new Date(pulse.lastCapture).toLocaleTimeString()}</span>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                    <div className={css.activityList}>
                      {displayGroups.map((group: TimelineGroup<FeedEntry>, groupIndex: number) => {
                        // 若本组最后一条是低价值流水（如 run.ended），主气泡优先展示组内最近一条有效发言/产出，
                        // 避免主气泡退化成「系统：运行结束」而把真正的观察/决定藏进折叠明细。
                        const entry = group.entries.findLast(item => !isLowValueEntry(item)) ?? group.latest
                        // 同一角色连续发言：上一条也是同一角色时，隐藏头像/名字/徽章，只留缩进气泡。
                        const prevGroup = groupIndex > 0 ? displayGroups[groupIndex - 1] : undefined
                        const prevEntry = prevGroup?.latest
                        const prevTone = prevEntry ? entryTone(prevEntry) : null
                        /**
                     * 同角色连续合并只在「确实是同一段连续发言」时成立：
                     *   - 同角色；
                     *   - 同任务（intent_id 相同且非 null）——报告类条目的 intent_id 都是 null，
                     *     如果只比 null === null，会把 28 条无关报告并成一片无头像的气泡墙；
                     *   - 时间相邻（≤ 3 分钟）——跨越很久的两条同角色消息不该合并。
                     */
                        const prevAt = prevEntry ? Date.parse(prevEntry.occurred_at) : NaN
                        const curAt = Date.parse(entry.occurred_at)
                        const closeInTime = Number.isFinite(prevAt) && Number.isFinite(curAt)
                          ? Math.abs(curAt - prevAt) <= 3 * 60_000 : false
                        const sameTask = group.intent_id !== null && group.intent_id === (prevGroup?.intent_id ?? null)
                        const isContinuation = prevTone !== null && prevTone === entryTone(entry)
                        && closeInTime && sameTask
                        const status = entry.intent?.status
                        const statusLabel = status ? taskStatusLabel(status, t) : workStatusOf(entry, t)
                        const openDetails = (): void => {
                          if (group.intent_id !== null) {
                            void openLink({ kind: 'intent', id: group.intent_id })
                          } else {
                            void openEntry(entry)
                          }
                        }
                        const tone = entryTone(entry)
                        if (group.collapsed !== undefined) {
                          const first = group.entries[0]
                          const runOpen = expandedRuns.has(group.key)
                          return (
                            <article key={group.key} className={`${css.activityCard} ${css.statusRun}`}>
                              <span className={`${css.activityGlyph} ${css.dotSystem}`} aria-hidden="true" />
                              <div className={css.activityContent}>
                                <div className={css.activityMeta}>
                                  <span>{t(STATUS_RUN_LABEL[group.collapsed])}</span>
                                  <span className={css.taskProgress}>{t('workspace.feed.runCount', { count: group.entries.length })}</span>
                                  {first ? (
                                    <span className={css.timeStamp}>
                                      {new Date(first.occurred_at).toLocaleTimeString()}
                                      {' – '}
                                      {new Date(entry.occurred_at).toLocaleTimeString()}
                                    </span>
                                  ) : null}
                                </div>
                                {runOpen ? (
                                  <div className={css.runLines}>
                                    {group.entries.map(row => (
                                      <div key={row.id} className={css.runLine}>
                                        <span>{authorLabel(row, t)}</span>
                                        <span>{renderPayload(row, t)}</span>
                                        <span className={css.timeStamp}>{new Date(row.occurred_at).toLocaleTimeString()}</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                                <button type="button" className={css.activityAction} aria-expanded={runOpen} onClick={() =>{  toggleRun(group.key) }}>
                                  {t(runOpen ? 'workspace.feed.collapseRun' : 'workspace.feed.expandRun', { count: group.entries.length })}
                                </button>
                              </div>
                            </article>
                          )
                        }
                        const fullText = renderPayload(entry, t)
                        const spoken = speakLine(entry, t)
                        const isReport = entry.kind === 'report.published'
                        const reportVulnId = isReport && typeof entry.payload?.vulnerability_id === 'string'
                          ? entry.payload.vulnerability_id : null
                        const reportBody = reportVulnId !== null ? reportBodies[reportVulnId] : undefined
                        const hasAttachment = isReport
                          ? reportVulnId !== null
                          : (fullText.length > spoken.length + 24 || (entry.workerMeta !== null && entry.workerMeta !== undefined))
                        const detailOpen = thoughtOpen[`detail:${entry.id}`] === true
                        const stepsOpen = thoughtOpen[`steps:${entry.id}`] === true
                        const stepCount = group.entries.length
                        const attachmentLabel = isReport
                          ? '漏洞报告全文'
                          : entry.kind === 'observation.appended'
                            ? '详细探测报告'
                            : entry.kind === 'decision.recorded' ? '详细决策' : '详细内容'
                        // 胶囊上的字数：报告用 payload.bytes（真实全文长度），其余用已渲染文本长度
                        const attachBytes = isReport && typeof entry.payload?.bytes === 'number'
                          ? entry.payload.bytes : fullText.length
                        // 展开时加载报告全文
                        const expandDetail = (): void => {
                          const next = !detailOpen
                          setThoughtOpen(prev => ({ ...prev, [`detail:${entry.id}`]: next }))
                          if (next && reportVulnId !== null) void loadReportBody(reportVulnId)
                        }
                        return (
                          <article key={group.key}
                            className={`${css.msgRow} ${tone === 'user' ? css.msgRowUser : ''} ${isContinuation ? css.msgRowContinuation : ''}`}>
                            {/* 角色头像：同角色连续发言时隐藏，仅保留缩进 */}
                            {isContinuation ? (
                              <span className={css.msgAvatarSpacer} aria-hidden="true" />
                            ) : (
                              <span className={`${css.msgAvatar} ${ROLE_AVATAR_CLASS[tone] ?? css.memberReporter}`} aria-hidden="true">
                                {ROLE_GLYPH[tone] ?? '·'}
                              </span>
                            )}

                            <div className={`${css.msgBody} ${tone === 'user' ? css.msgBodyUser : ''}`}>
                              {/* 角色名 + 身份标签 + 时间：连续发言时只保留时间（悬浮才显示） */}
                              {isContinuation ? (
                                <div className={css.msgMetaContinuation}>
                                  <span className={css.msgTime}>{new Date(entry.occurred_at).toLocaleTimeString()}</span>
                                </div>
                              ) : (
                                <div className={css.msgMeta}>
                                  <span className={css.msgName}>{authorLabel(entry, t)}</span>
                                  {tone !== 'system' && ROLE_DUTY[tone] ? (
                                    <span className={`${css.msgBadge} ${ROLE_BADGE_CLASS[tone] ?? ''}`}>{ROLE_DUTY[tone]}</span>
                                  ) : null}
                                  {statusLabel ? <Tag tone={statusTone(status ?? entry.kind)}>{statusLabel}</Tag> : null}
                                  <span className={css.msgTime}>{new Date(entry.occurred_at).toLocaleTimeString()}</span>
                                </div>
                              )}

                              {/* 气泡：一句话 + 内嵌胶囊附件卡（默认 100% 收起，36px 高） */}
                              <div className={`${css.msgCard} ${tone === 'user' ? css.msgCardUser : ''} ${ROLE_BUBBLE_CLASS[tone] ?? ''}`}>
                                <div className={css.msgText}>{spoken}</div>

                                {/* 连续同角色多步：折叠步骤条，展开时展示本组全部子动作明细 */}
                                {stepCount > 1 ? (
                                  <div className={css.attachWrap}>
                                    <button type="button" className={css.stepPill}
                                      aria-expanded={stepsOpen}
                                      onClick={() =>{  setThoughtOpen(prev => ({ ...prev, [`steps:${entry.id}`]: !stepsOpen })) }}>
                                      <span aria-hidden="true">⚡</span>
                                      内部已连续推进 {stepCount} 步子动作
                                      <span className={css.stepPillAction}>{stepsOpen ? '收起明细 ▴' : '点击查看明细 ▾'}</span>
                                    </button>
                                    {stepsOpen ? (
                                      <div className={css.attachBody}>
                                        <div className={css.runLines}>
                                          {group.entries.map(row => (
                                            <div key={row.id} className={css.runLine}>
                                              <span>{authorLabel(row, t)}</span>
                                              <span>{speakLine(row, t)}</span>
                                              <span className={css.timeStamp}>{new Date(row.occurred_at).toLocaleTimeString()}</span>
                                            </div>
                                          ))}
                                        </div>
                                      </div>
                                    ) : null}
                                  </div>
                                ) : null}

                                {/* 详情胶囊：收起时只有一条 36px 高的横条 */}
                                {hasAttachment ? (
                                  <div className={css.attachWrap}>
                                    <button type="button" className={`${css.attachPill} ${detailOpen ? css.attachPillOpen : ''}`}
                                      aria-expanded={detailOpen}
                                      onClick={expandDetail}>
                                      <span className={css.attachIcon} aria-hidden="true">≡</span>
                                      <span className={css.attachLabel}>{attachmentLabel}</span>
                                      <span className={css.attachMeta}>· {attachBytes} 字</span>
                                      {entry.workerMeta ? (
                                        <>
                                          <span className={css.attachDivider} aria-hidden="true">|</span>
                                          <span className={css.attachMeta}>⏱️ {entry.workerMeta.duration}</span>
                                        </>
                                      ) : null}
                                      <span className={css.attachAction}>{detailOpen ? '收起 ▴' : '点击展开 ▾'}</span>
                                    </button>

                                    {detailOpen ? (
                                      <div className={css.attachBody}>
                                        <div className={css.attachBodyHead}>
                                          <span className={css.attachBodyTitle}>
                                            {entry.workerMeta ? `📄 ${entry.workerMeta.artifactTitle}` : attachmentLabel}
                                          </span>
                                          <span className={css.attachBodyActions}>
                                            {isReport && reportVulnId !== null ? (
                                              <button type="button" className={css.attachCopy}
                                                onClick={() => {
                                                  setPendingResultVulnId(reportVulnId)
                                                  setView('results')
                                                }}>
                                                在结果页全屏查看 ↗
                                              </button>
                                            ) : null}
                                            <button type="button" className={css.attachCopy}
                                              onClick={() => { void navigator.clipboard?.writeText(isReport ? (reportBody ?? '') : (entry.workerMeta?.artifactCode || fullText)) }}>
                                              复制内容
                                            </button>
                                            <button type="button" className={css.attachCopy}
                                              onClick={() =>{  setThoughtOpen(prev => ({ ...prev, [`detail:${entry.id}`]: false })) }}>
                                              收起 ▴
                                            </button>
                                          </span>
                                        </div>
                                        {entry.workerMeta && entry.workerMeta.thoughts.length > 0 ? (
                                          <div className={css.attachThoughts}>
                                            <div className={css.attachThoughtsTitle}>🧠 内部推理与上下文校验</div>
                                            <ul className={css.attachThoughtsList}>
                                              {entry.workerMeta.thoughts.map((thought, index) => <li key={index}>{thought}</li>)}
                                            </ul>
                                          </div>
                                        ) : null}
                                        {(entry.attempt?.tools ?? []).length > 0 ? (
                                          <div className={css.attachToolRow}>
                                            {(entry.attempt?.tools ?? []).map(tool => (
                                              <span key={tool.name} className={css.toolChip}>{tool.name} <b>×{tool.count}</b></span>
                                            ))}
                                            <span className={css.toolStripTotal}>共 {entry.attempt?.tool_total ?? 0} 次</span>
                                          </div>
                                        ) : null}
                                        {isReport && reportBody === undefined ? (
                                          <p className={css.attachLoading}>正在读取报告全文…</p>
                                        ) : isReport ? (
                                          reportBody
                                          // 报告是 Markdown：用 MarkdownText 渲染，标题/表格/代码块才成型
                                            ? <div className={css.attachMarkdown}>
                                              <MarkdownText text={reportBody} labels={MARKDOWN_LABELS} variant="compact" />
                                            </div>
                                            : <p className={css.attachLoading}>（该漏洞尚无报告版本）</p>
                                        ) : (
                                          <pre className={css.attachCode}>
                                            {(entry.workerMeta?.artifactCode || fullText).replace(/\\n/g, '\n')}
                                          </pre>
                                        )}
                                      </div>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>

                              {/* 底部操作栏：保留真实有效的任务/详情入口（移除无后端持久化的假表情计数） */}
                              {group.intent_id !== null || detailLinkOf(entry) ? (
                                <div className={`${css.msgFooter} ${css.msgFooterHasReactions} ${tone === 'user' ? css.msgFooterUser : ''}`}>
                                  <button type="button" className={css.msgQuoteBtn} onClick={openDetails}>
                                    {t(group.intent_id !== null ? 'workspace.action.viewTask' : 'workspace.action.viewDetails')}
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  </>
                ) : null}
              </div>
              {showComposer ? (
                <div className={css.composerBar}>
                  <textarea
                    className={css.composerInput}
                    rows={2}
                    placeholder={selected === null ? t('workspace.error.noProject') : t('workspace.composer.placeholder')}
                    value={draft}
                    disabled={selected === null || busy}
                    onChange={(event) =>{  setDraft(event.target.value) }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        void send()
                      }
                    }}
                  />
                  <Button variant="primary" disabled={selected === null || busy} onClick={() => void send()}>
                    {busy ? t('workspace.composer.sending') : t('workspace.composer.send')}
                  </Button>
                </div>
              ) : null}
            </main>
          )}
          {view === 'feed' && detail ? (
            <aside
              className={css.detailPanel}
              style={narrow ? {
                ...styles.detail, position: 'fixed', right: 0, top: 0, bottom: 0, width: '92vw', maxWidth: 520,
                zIndex: 60, background: 'var(--dsh-bg, #fff)', boxShadow: '-8px 0 24px rgba(15, 23, 42, 0.12)',
              } : styles.detail}
              aria-label={t('workspace.action.viewDetails')}
            >
              <div className={css.detailHeader}>
                <div className={css.detailHeaderTitle}>
                  <strong>{detailTitle(detail)}</strong>
                  <Tag tone="quiet">{detail.id}</Tag>
                </div>
                <Button size="sm" variant="ghost" onClick={() => { closeStream(); setDetail(null) }}>{t('workspace.action.close')}</Button>
              </div>
              {detail.kind === 'run' ? (
                <>
                  <div style={{ opacity: 0.7, marginBottom: 8 }}>
                    预设：{detail.header.agentPreset ?? '（无）'} · 事件 {detail.events.length} 条
                  </div>
                  {liveText !== '' ? (
                    <div style={{ ...styles.card, borderStyle: 'dashed', marginBottom: 8 }}>
                      <div style={{ opacity: 0.6, marginBottom: 4 }}>生成中…</div>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{liveText}</div>
                    </div>
                  ) : null}
                  {detail.events.map(event => (
                    <div key={`${event.seq}-${event.type}`} style={styles.eventRow}>
                      <div style={{ opacity: 0.6 }}>#{event.seq} {event.type}</div>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{summarizeEvent(event)}</div>
                    </div>
                  ))}
                </>
              ) : null}
              {detail.kind === 'evidence' ? (
                <div>
                  <div style={{ opacity: 0.7, marginBottom: 6 }}>原始材料版本与采集条件</div>
                  {Object.entries(detail.record).slice(0, 24).map(([key, value]) => (
                    <div key={key} style={styles.eventRow}>
                      <div style={{ opacity: 0.6 }}>{key}</div>
                      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                        {typeof value === 'object' ? JSON.stringify(value) : String(value)}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {detail.kind === 'verification' ? (
                <div>
                  <div style={{ opacity: 0.7, marginBottom: 6 }}>
                    任务 {String(detail.job.status)} · 策略 {String(detail.job.policy_id)}@{String(detail.job.policy_version)}
                  </div>
                  {detail.result ? (
                    <div style={{ ...styles.card, marginBottom: 8 }}>
                      <div style={{ fontSize: 13, marginBottom: 4 }}>
                        结论：<strong>{String(detail.result.outcome)}</strong>
                        {' · '}已应用：{detail.result.applied === 1 ? '是' : '否'}
                      </div>
                      <div style={{ opacity: 0.7 }}>检查项：{Array.isArray(detail.result.checks) ? detail.result.checks.map(item => `${(item as { name?: string }).name}:${(item as { passed?: boolean }).passed ? '通过' : '未通过'}`).join('，') : '—'}</div>
                      <div style={{ opacity: 0.7, marginTop: 4 }}>限制：{String(detail.result.limitations || '（无）')}</div>
                    </div>
                  ) : <div style={{ opacity: 0.6 }}>尚无复核结果（任务待处理或进行中）</div>}
                  <div style={{ opacity: 0.7 }}>被审阅 Manifest：{String(detail.job.evidence_manifest_id ?? '（未生成）')}</div>
                </div>
              ) : null}
              {detail.links && detail.links.length > 0 ? (
                <div style={{ marginTop: 10, borderTop: '1px dashed var(--dsh-border, #e5e5e5)', paddingTop: 8 }}>
                  <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 6 }}>关联记录（交接与复核链）</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {detail.links.map(link => (
                      <button key={`${link.kind}:${link.id}`} type="button"
                        style={{ ...styles.launcher, fontSize: 11 }}
                        onClick={() => { void openLink(link) }}>
                        {({ intent: '意图', run: '运行', attempt: '执行', capture: '证据', blob: '证据', verification_job: '复核', decision: '决定', message: '消息', hypothesis: '假设' } as Record<string, string>)[link.kind] ?? link.kind} · {link.id.slice(0, 18)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </aside>
          ) : null}
        </div>

        {view === 'feed' ? (
          <aside className={css.shellInspector} aria-label="角色拓扑与状态">
            <div className={css.shellPaneHeader}>
              <span>角色拓扑</span>
              <span className={css.shellTreeCount}>5 角色</span>
            </div>
            <div className={css.shellPaneBody}>
              <div className={css.shellInspectBlock}>
                <span className={css.shellInspectLabel}>角色流转链路</span>
                <div className={css.shellTopology}>
                  {ROLE_ORDER.map((role, index) => {
                    const state = roleState(role.key)
                    const live = state.status === 'running'
                    return (
                      <div key={role.key} className={css.shellTopoStep}>
                        <div className={`${css.shellTopoNode} ${role.cls ?? ''} ${live ? css.shellTopoLive : ''}`}>
                          <span className={css.shellTopoGlyph} aria-hidden="true">{role.glyph}</span>
                          <span className={css.shellTopoLabel}>{role.label}</span>
                          <span className={`${css.shellTopoDot} ${live ? css.shellTopoDotLive : ''}`} aria-hidden="true" />
                        </div>
                        {index < ROLE_ORDER.length - 1 ? (
                          <span className={`${css.shellTopoEdge} ${live ? css.shellTopoEdgeLive : ''}`} aria-hidden="true" />
                        ) : null}
                      </div>
                    )
                  })}
                </div>
                <p className={css.shellTopoHint}>主 agent 接收指令 → 目标拆解 → 规划派发 → 执行发现 → 报告撰写</p>
              </div>

              <div className={css.shellInspectBlock}>
                <span className={css.shellInspectLabel}>角色运行状态</span>
                <div className={css.shellInspectList}>
                  {ROLE_ORDER.map((role) => {
                    const state = roleState(role.key)
                    return (
                      <div key={role.key} className={css.shellInspectRow}>
                        <span className={css.shellInspectRowText}>{role.label}</span>
                        <span>{state.status === 'running' ? '运行中' : state.runs > 0 ? `${state.runs} 次` : '待命'}</span>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className={css.shellInspectBlock}>
                <span className={css.shellInspectLabel}>项目指标</span>
                <div className={css.shellInspectList}>
                  <div className={css.shellInspectRow}>
                    <span className={css.shellInspectRowText}>未完成任务</span>
                    <span>{shellOpenTasks}</span>
                  </div>
                  <div className={css.shellInspectRow}>
                    <span className={css.shellInspectRowText}>资产节点</span>
                    <span>{shellTreeNodes.length}</span>
                  </div>
                  <div className={css.shellInspectRow}>
                    <span className={css.shellInspectRowText}>需求版本</span>
                    <span>{requirementVersion ? `v${requirementVersion.version}` : '—'}</span>
                  </div>
                </div>
              </div>

              <div className={css.shellInspectBlock}>
                <span className={css.shellInspectLabel}>最近动态</span>
                <div className={css.shellInspectList}>
                  {entries.slice(-5).reverse().map(entry => (
                    <div key={entry.id} className={css.shellInspectRow}>
                      <span className={css.shellInspectRowText}>{renderPayload(entry, t)}</span>
                    </div>
                  ))}
                  {entries.length === 0 ? <span className={css.shellInspectRow}>暂无</span> : null}
                </div>
              </div>
            </div>
          </aside>
        ) : null}
      </div>
    </section>
  )
}


/* ── 探索导图页：意图/观察/漏洞 三列 DAG ─────────────────────────── */

function GraphView({ projectId }: { projectId: string | null }): React.ReactElement {
  const [scope, setScope] = useState<'attack_chains' | 'all'>('attack_chains')
  const [data, setData] = useState<{
    nodes: GraphNode[]
    edges: GraphEdge[]
    truncated?: boolean
    scope?: string
    total_vulnerabilities?: number
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (projectId === null) { setData(null); return }
    let cancelled = false
    setLoading(true)
    setError(null)
    void request<{ nodes: GraphNode[]; edges: GraphEdge[]; truncated?: boolean; scope?: string; total_vulnerabilities?: number }>(
      `/projects/${projectId}/graph?scope=${scope}`,
    )
      .then((body) => { if (!cancelled) setData(body) })
      .catch((failure: Error) => { if (!cancelled) setError(failure.message) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [projectId, scope])

  if (projectId === null) return <div className={css.emptyState}>选择一个项目查看探索导图。</div>
  if (loading && data === null) return <div className={css.emptyState}>读取导图…</div>
  if (error !== null) return <div className={css.emptyState} role="alert">导图读取失败：{error}</div>
  if (data === null || data.nodes.length === 0) return <div className={css.emptyState}>还没有可展示的探索记录。</div>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 10, padding: '8px 16px', borderBottom: '1px solid var(--dsh-border, var(--dsw-alias-border-l3))',
        fontSize: 12, flexWrap: 'wrap',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Pill active={scope === 'attack_chains'} onClick={() =>{  setScope('attack_chains') }}>
            攻击链主干{typeof data.total_vulnerabilities === 'number' && data.total_vulnerabilities > 0 ? ` (${data.total_vulnerabilities} 漏洞)` : ''}
          </Pill>
          <Pill active={scope === 'all'} onClick={() =>{  setScope('all') }}>
            全量探索图
          </Pill>
        </div>
        <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>
          {scope === 'attack_chains'
            ? '按「线索 → 意图 → 观察 → 漏洞」从左到右还原完整发现链'
            : '展示近期全部意图、观察与漏洞的因果关联'}
        </span>
      </div>
      <ExplorationGraph nodes={data.nodes} edges={data.edges} truncated={data.truncated === true} />
    </div>
  )
}

/* ── 资产页（v1.6）：分层记忆树 + 节点详情 + 该节点下的任务 ───────────── */

interface AssetTreeNode {
  id: string
  asset_type: string
  canonical_key: string
  parent_asset_id: string | null
  original_input?: string | null
  path: string[]
  depth: number
  groups: Record<string, string[]>
  children: AssetTreeNode[]
  tasks: Array<{ id: string; question: string; kind: string; status: string; priority: number; open: boolean }>
  counts: {
    children: number
    open_tasks: number
    tasks: number
    resources: number
    relations: number
    vulnerabilities?: number
    subtree_vulnerabilities?: number
    active_credentials?: number
  }
  aliases: Array<{ id: string; asset_type: string; canonical_key: string; original_input?: string | null }>
  migration_review?: { candidate_ids: string[]; reason: string } | null
}
interface AssetTreeBody {
  project: { id: string; name: string; status: string }
  stats: { nodes: number; merged: number; roots: number; open_tasks: number; unanchored_tasks?: number; migration_review?: number }
  migration_review?: Array<{ asset_id: string; candidate_ids: string[]; reason: string }>
  unanchored_tasks?: Array<{ id: string; question: string; kind: string; status: string; open: boolean }>
  truncated: boolean
  roots: AssetTreeNode[]
}
interface AssetDetailBody {
  asset: { id: string; asset_type: string; canonical_key: string; original_input?: string | null; created_at: string }
  redirected_from?: string
  path: Array<{ id: string; asset_type: string; canonical_key: string }>
  children: Array<{ id: string; asset_type: string; canonical_key: string }>
  aliases: Array<{ id: string; asset_type: string; canonical_key: string; original_input?: string | null }>
  resources: Array<{ id: string; method: string; url_exact: string }>
  relations: Array<{ id: string; from_id: string; to_id: string; relation_type: string }>
  evidence_observations: Array<{ id: string; statement: string; capture_id: string | null; created_at: string }>
  facts?: Array<{ id: string; fact_kind: string; fact_value: string; source_ref: string | null; created_at: string }>
  migration_review?: { candidate_ids: string[]; reason: string } | null
  tasks: Array<{ id: string; question: string; kind: string; status: string; priority: number; open: boolean }>
}

const ASSET_TYPE_LABEL: Record<string, string> = {
  host: '主机', service: '主机', product: '产品', version: '版本',
  entry: '入口', component: '技术组件', technology: '技术组件', domain: '域', ip: 'IP',
}
const TASK_STATUS_LABEL: Record<string, string> = {
  proposed: '待派发', queued: '已排队', running: '进行中', in_flight: '进行中',
  awaiting_review: '待复核', suspended: '已暂缓', blocked: '受阻', deferred: '已延后',
  obsolete: '已作废', resolved: '已解决', cancelled: '已取消', shelved: '已搁置',
}
const ASSET_FACT_LABEL: Record<string, string> = {
  alias: '其他写法', attribute: '属性', version: '版本依据', entry: '入口信息',
  stack: '技术栈', fingerprint: '指纹', evidence: '证据关联', note: '备注', legacy_identity: '历史写法',
}

/**
 * 把资产名拆成「名称 + 附注」。
 *
 * worker 登记资产时常把观察结论塞进 canonical_key，形如
 *   `http://host/x.php (匿名 200/2481B 会话拦截, 7 种参数形态零偏离)`
 * 312 个节点里有 168 个带这种括号，整行铺开就把树变成文字墙。
 * 这里只在「名称 + 空格 + 成对括号」这一种明确形态上拆：
 *   - 括号前那段当名称（行内单行截断）；
 *   - 括号内容当附注（第二行小字，CSS 限两行）；
 * 其他形态原样当名称返回，note 为 null，避免误伤 URL 里合法的 %28 或版本号括号。
 */
function splitAssetLabel(raw: string): { name: string; note: string | null } {
  const match = /^(.*?)\s+\((.+)\)\s*$/.exec(raw)
  if (!match) return { name: raw, note: null }
  const name = (match[1] ?? '').trim()
  const note = (match[2] ?? '').trim()
  // 名称部分必须还像是"地址/标识"，否则可能把 "(说明)" 误当附注拆掉整句。
  if (name === '' || note === '' || name.length > 200) return { name: raw, note: null }
  return { name, note }
}

/**
 * 资产概览：把「这台主机上有什么」压成几行标签。
 *
 * 用户打开资产页真正想知道的是分布和技术栈，而不是逐条读 312 个节点。
 * 这里从树里抽出 主机 / 产品 / 技术栈 / 入口数，点标签直接定位到该节点。
 */
function AssetOverview({ roots, onSelect }: { roots: AssetTreeNode[]; onSelect: (id: string) => void }): React.ReactElement {
  const walk = (node: AssetTreeNode, out: AssetTreeNode[]): void => {
    for (const child of node.children) { out.push(child); walk(child, out) }
  }
  const all: AssetTreeNode[] = []
  for (const root of roots) { all.push(root); walk(root, all) }

  const hosts = all.filter(item => ['host', 'service'].includes(item.asset_type))
  const products = all.filter(item => item.asset_type === 'product')
  const versions = all.filter(item => item.asset_type === 'version')
  // 技术栈按「框架 / 语言 / 中间件 → 其余」排序，同档保持原有发现顺序
  // （sort 在现代引擎里是稳定排序，返回 0 即维持原序，不依赖 created_seq）。
  // 资产树本身按发现顺序排，后补登记的框架（如 Yii2）会沉到列表末尾、
  // 被折进「+N」里看不见——而框架恰恰是用户最想先看到的那一类。
  const techs = all
    .filter(item => ['component', 'technology'].includes(item.asset_type) && !isSourceIntelAsset(item))
    .sort((left, right) => techWeight(left) - techWeight(right))
  const entries = all.filter(item => item.asset_type === 'entry')

  const Row = ({ label, items, limit = 8 }: { label: string; items: AssetTreeNode[]; limit?: number }): React.ReactElement | null => {
    if (items.length === 0) return null
    const seen = new Set<string>()
    const unique: AssetTreeNode[] = []
    for (const item of items) {
      const key = splitAssetLabel(item.canonical_key).name.trim().toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(item)
    }
    return <div className={css.overviewRow}>
      <span className={css.overviewLabel}>{label}</span>
      <span className={css.overviewItems}>
        {unique.slice(0, limit).map(item => (
          <button key={item.id} type="button" className={css.overviewChip} title={item.canonical_key}
            onClick={() =>{  onSelect(item.id) }}>
            {splitAssetLabel(item.canonical_key).name}
          </button>
        ))}
        {unique.length > limit ? <span className={css.overviewMore}>+{unique.length - limit}</span> : null}
      </span>
    </div>
  }

  return <section className={css.overview}>
    <Row label="主机" items={hosts} limit={3} />
    <Row label="产品" items={products} limit={5} />
    <Row label="版本" items={versions} limit={4} />
    <Row label="技术栈" items={techs} limit={8} />
    <Row label="入口" items={entries} limit={6} />
  </section>
}

/**
 * 技术栈排序权重：应用框架最重要，其次是语言运行时、中间件，最后是库/静态资源。
 *
 * 判据只看 canonical_key 里的关键词——资产没有独立的「类别」字段，
 * 而 worker 登记时几乎都会把类型写进名称（"Yii2 framework"、"UEditor 1.4.3"、
 * "nginx + PHP-FPM"）。识别不出来的一律归到最后一档，不猜。
 */
function techWeight(node: AssetTreeNode): number {
  const key = node.canonical_key.toLowerCase()
  // 应用框架：用户看技术栈首先想知道「这站是什么框架写的」
  if (/\b(yii|laravel|symfony|codeigniter|thinkphp|django|flask|spring|express|rails|ueditor)\b/.test(key)) return 0
  if (/framework|mvc|应用构建器|子应用框架/.test(key)) return 0
  // 语言运行时 / 中间件
  if (/\b(php|nginx|apache|node|java|python|fpm|fastcgi)\b/.test(key)) return 1
  // 其余（库、工具、静态资源）
  return 2
}

/** 判断组件节点是否属于白盒源码/仓库情报参考（与线上运行技术栈区分展示）。 */
function isSourceIntelAsset(node: AssetTreeNode): boolean {
  if (!['component', 'technology'].includes(node.asset_type)) return false
  const text = node.canonical_key.trim()
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+\s+/i.test(text)) return true
  if (/github\.com|gitlab\.com|gitee\.com|gh-proxy|\brepo\b|源码|仓库|镜像.*(?:凭据|密钥)|反向代理通道/i.test(text)) return true
  if (/\.(?:php|pem|py|java|go|js|ts|sql|yml|yaml|conf|ini)\b/i.test(splitAssetLabel(text).name)) return true
  return false
}

/** 提取 URL 入口的 1~2 级路径目录分组键（如 /general/system、/ispirit/interface）。 */
function entryDirectoryGroup(canonicalKey: string): string {
  const clean = splitAssetLabel(canonicalKey).name.trim()
  try {
    const url = new URL(/^https?:\/\//i.test(clean) ? clean : `http://placeholder${clean.startsWith('/') ? '' : '/'}${clean}`)
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments.length === 0) return '根路径 /'
    if (segments.length === 1) return `/${segments[0]}`
    return `/${segments[0]}/${segments[1]}`
  } catch {
    return '其他入口'
  }
}

/** 缩短入口展示名：在已有主机上下文里去掉协议+主机前缀，只保留清晰路径。 */
function shortEntryDisplayName(canonicalKey: string): string {
  const clean = splitAssetLabel(canonicalKey).name.trim()
  try {
    if (/^https?:\/\//i.test(clean)) {
      const url = new URL(clean)
      return `${url.pathname || '/'}${url.search}`
    }
  } catch { /* 非标准 URL 保留原名 */ }
  return clean
}

function AssetsView({ projectId }: { projectId: string | null }): React.ReactElement {
  const [tree, setTree] = useState<AssetTreeBody | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<AssetDetailBody | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  // 详情面板的列表默认只露前几条：56 条任务/几十条观察全展开会把右栏拉到几万像素高。
  /** 资产树分组折叠状态（key = nodeId:groupLabel）。 */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  /** 资产搜索词：过滤树中可见节点，并自动展开命中路径。 */
  const [assetQuery, setAssetQuery] = useState('')
  /** 资产视图筛选：全部 / 有漏洞 / 线上资产 / 源码参考。 */
  const [assetFilter, setAssetFilter] = useState<'all' | 'vulnerable' | 'online' | 'source'>('all')
  const [tasksShown, setTasksShown] = useState(5)
  const [observationsShown, setObservationsShown] = useState(3)
  const [expandedDetailBranches, setExpandedDetailBranches] = useState<Set<string>>(new Set())

  useEffect(() => { setTasksShown(5); setObservationsShown(3); setExpandedDetailBranches(new Set()) }, [selected])

  const loadTree = useCallback(async (): Promise<void> => {
    if (projectId === null) { setTree(null); return }
    setLoading(true)
    setError(null)
    try {
      const body = await request<AssetTreeBody>(`/projects/${projectId}/asset-tree`)
      setTree(body)
      setSelected(current => current ?? body.roots[0]?.id ?? null)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => { void loadTree() }, [loadTree])

  useEffect(() => {
    if (projectId === null || selected === null) { setDetail(null); return }
    let cancelled = false
    setDetailError(null)
    void request<AssetDetailBody>(`/projects/${projectId}/assets/${selected}`)
      .then((body) => { if (!cancelled) setDetail(body) })
      .catch((failure: Error) => { if (!cancelled) setDetailError(failure.message) })
    return () => { cancelled = true }
  }, [projectId, selected])

  const ASSET_DOT: Record<string, string> = {
    host: css.assetDotHost ?? '',
    service: css.assetDotHost ?? '',
    product: css.assetDotProduct ?? '',
    version: css.assetDotVersion ?? '',
    entry: css.assetDotEntry ?? '',
    component: css.assetDotTech ?? '',
    technology: css.assetDotTech ?? '',
  }

  /**
   * 搜索与视图筛选：命中节点保留，同时保留其祖先链（否则树断层看不到层级）。
   * 空搜索词且 assetFilter='all' 返回 null，表示不过滤。
   */
  const searchIndex = useMemo(() => {
    const keyword = assetQuery.trim().toLowerCase()
    if (keyword === '' && assetFilter === 'all') return null
    if (tree === null) return null
    const keep = new Set<string>()
    const matchesFilter = (node: AssetTreeNode): boolean => {
      if (assetFilter === 'vulnerable') return (node.counts.vulnerabilities ?? 0) > 0
      if (assetFilter === 'source') return isSourceIntelAsset(node)
      if (assetFilter === 'online') return !isSourceIntelAsset(node)
      return true
    }
    const walk = (node: AssetTreeNode, ancestors: string[]): boolean => {
      const keywordHit = keyword === ''
        || node.canonical_key.toLowerCase().includes(keyword)
        || (ASSET_TYPE_LABEL[node.asset_type] ?? '').toLowerCase().includes(keyword)
      const selfHit = keywordHit && matchesFilter(node)
      let childHit = false
      for (const child of node.children) {
        if (walk(child, [...ancestors, node.id])) childHit = true
      }
      if (selfHit || childHit) {
        for (const id of ancestors) keep.add(id)
        keep.add(node.id)
        return true
      }
      return false
    }
    for (const root of tree.roots) walk(root, [])
    return keep
  }, [assetQuery, assetFilter, tree])

  /** 搜索时命中数量（用于提示无结果）。 */
  const searchHits = searchIndex === null ? null : [...searchIndex].length

  /** 分组默认只展开前 N 个：入口按目录折叠后每目录最多露 8 个。 */
  const GROUP_PREVIEW = 8
  const groupKey = (nodeId: string, label: string): string => `${nodeId}:${label}`

  const renderNode = (node: AssetTreeNode, depth: number): React.ReactElement => {
    const matcher = (child: AssetTreeNode): boolean => searchIndex === null || searchIndex.has(child.id)
    const matchedEntries = node.children.filter(child => child.asset_type === 'entry' && matcher(child))
    const matchedTechs = node.children.filter(child => ['component', 'technology'].includes(child.asset_type) && matcher(child))
    const onlineTechs = matchedTechs.filter(child => !isSourceIntelAsset(child))
    const sourceRefs = matchedTechs.filter(child => isSourceIntelAsset(child))

    // 入口按 URL 目录前缀分组（> 6 条时自动按目录折叠，避免 200+ 平铺 URL 刷屏）
    const entryDirGroups: Array<[string, AssetTreeNode[]]> = []
    if (matchedEntries.length > 6) {
      const byDir = new Map<string, AssetTreeNode[]>()
      for (const entry of matchedEntries) {
        const dir = entryDirectoryGroup(entry.canonical_key)
        const bucket = byDir.get(dir)
        if (bucket) bucket.push(entry)
        else byDir.set(dir, [entry])
      }
      const sortedDirs = [...byDir.entries()].sort((a, b) => {
        const vulnsA = a[1].reduce((s, n) => s + (n.counts.subtree_vulnerabilities ?? n.counts.vulnerabilities ?? 0), 0)
        const vulnsB = b[1].reduce((s, n) => s + (n.counts.subtree_vulnerabilities ?? n.counts.vulnerabilities ?? 0), 0)
        if (vulnsA !== vulnsB) return vulnsB - vulnsA
        return b[1].length - a[1].length
      })
      for (const [dir, list] of sortedDirs) {
        entryDirGroups.push([`入口 · ${dir}`, list])
      }
    } else if (matchedEntries.length > 0) {
      entryDirGroups.push(['入口', matchedEntries])
    }

    const groups: Array<[string, AssetTreeNode[]]> = [
      ['版本', node.children.filter(child => child.asset_type === 'version' && matcher(child))],
      ['线上技术栈', onlineTechs],
      ['子产品', node.children.filter(child => child.asset_type === 'product' && matcher(child))],
      ...entryDirGroups,
      ['源码 / 情报参考', sourceRefs],
      ['其他', node.children.filter(child => !['version', 'entry', 'component', 'technology', 'product'].includes(child.asset_type) && matcher(child))],
    ]
    const alias = node.original_input !== undefined && node.original_input !== null && node.original_input !== node.canonical_key
      ? ` · ${node.original_input}` : ''
    // 树行只保留干净名称/短路径，把长段括号备注收到右侧详情面板，消除文字墙。
    const { name } = splitAssetLabel(node.canonical_key)
    const displayName = node.asset_type === 'entry' ? shortEntryDisplayName(node.canonical_key) : name
    const vulnBadgeCount = depth === 0
      ? (node.counts.subtree_vulnerabilities ?? node.counts.vulnerabilities ?? 0)
      : (node.counts.vulnerabilities ?? 0)
    const credCount = node.counts.active_credentials ?? 0
    return (
      <details key={node.id} open={depth === 0 || searchIndex !== null} className={css.treeNode} style={{ marginInlineStart: depth * 12 }}>
        <summary
          className={`${css.treeRow} ${selected === node.id ? css.treeRowSelected : ''}`}
          title={`${node.canonical_key} (${node.id}${alias})`}
          onClick={() => { setSelected(node.id) }}
        >
          <span className={`${css.treeDot} ${ASSET_DOT[node.asset_type] ?? ''}`} aria-hidden="true" />
          <span className={css.treeText}>
            <span className={css.treeNameRow}>
              <span className={css.treeName}>{displayName}</span>
              <span className={css.treeType}>{ASSET_TYPE_LABEL[node.asset_type] ?? node.asset_type}</span>
              {vulnBadgeCount > 0 ? (
                <span style={{
                  fontSize: 11, padding: '1px 6px', borderRadius: 999,
                  background: 'rgba(217, 45, 32, 0.1)', color: '#d92d20',
                  border: '1px solid rgba(217, 45, 32, 0.3)', whiteSpace: 'nowrap',
                }}>
                  漏洞 {vulnBadgeCount}
                </span>
              ) : null}
              {credCount > 0 ? (
                <span style={{
                  fontSize: 11, padding: '1px 6px', borderRadius: 999,
                  background: 'rgba(6, 118, 71, 0.1)', color: '#067647',
                  border: '1px solid rgba(6, 118, 71, 0.3)', whiteSpace: 'nowrap',
                }}>
                  凭据 {credCount}
                </span>
              ) : null}
              {node.counts.open_tasks > 0 ? <span className={css.treeBadge}>{node.counts.open_tasks}</span> : null}
              {node.migration_review ? <span className={css.treeWarn}>待核对</span> : null}
            </span>
          </span>
        </summary>
        {groups.filter(([, list]) => list.length > 0).map(([label, list]) => {
          const key = groupKey(node.id, label)
          const groupVulns = list.reduce((sum, item) => sum + (item.counts.subtree_vulnerabilities ?? item.counts.vulnerabilities ?? 0), 0)
          // 搜索/筛选时强制展开分组；入口目录默认折叠以降低信息密度，点击展开
          const isDirectoryGroup = label.startsWith('入口 · ') || label === '源码 / 情报参考'
          const expanded = searchIndex !== null || expandedGroups.has(key) || (!isDirectoryGroup && list.length <= GROUP_PREVIEW)
          const visible = expanded ? list : (isDirectoryGroup ? [] : list.slice(0, GROUP_PREVIEW))
          const hidden = list.length - visible.length
          return (
            <div key={label} className={css.treeGroup}>
              <button type="button" className={css.treeGroupLabel}
                aria-expanded={expanded}
                onClick={(event) => {
                  event.preventDefault()
                  setExpandedGroups((previous) => {
                    const next = new Set(previous)
                    if (next.has(key)) next.delete(key)
                    else next.add(key)
                    return next
                  })
                }}>
                <span className={css.treeGroupCaret} aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                {label}
                <span className={css.treeGroupCount}>{list.length}</span>
                {groupVulns > 0 ? (
                  <span style={{ fontSize: 11, color: '#d92d20', marginInlineStart: 4 }}>· {groupVulns} 漏洞</span>
                ) : null}
              </button>
              {visible.map(child => renderNode(child, depth + 1))}
              {!isDirectoryGroup && hidden > 0 ? (
                <button type="button" className={css.treeGroupMore}
                  onClick={() =>{  setExpandedGroups(previous => new Set(previous).add(key)) }}>
                  显示其余 {hidden} 个
                </button>
              ) : null}
            </div>
          )
        })}
      </details>
    )
  }

  return (
    <div className={css.assetPage}>
      <div className={css.assetHeader} style={{ flexWrap: 'wrap', rowGap: 8 }}>
        <strong style={{ whiteSpace: 'nowrap' }}>资产树</strong>
        <span className={css.assetHint} style={{ whiteSpace: 'nowrap' }}>主机 → 产品 → 技术栈 / 入口目录</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {([
            ['all', '全部'],
            ['vulnerable', '有漏洞'],
            ['online', '线上攻击面'],
            ['source', '源码参考'],
          ] as const).map(([key, label]) => (
            <Pill key={key} active={assetFilter === key} style={{ whiteSpace: 'nowrap' }} onClick={() =>{  setAssetFilter(key) }}>
              {label}
            </Pill>
          ))}
        </div>
        <span className={css.assetHeaderSpacer} />
        <span className={css.assetStats} style={{ whiteSpace: 'nowrap' }}>
          节点 {tree?.stats.nodes ?? '—'} · 已合并 {tree?.stats.merged ?? '—'} · 未完成任务 {tree?.stats.open_tasks ?? '—'}
          {tree?.stats.migration_review ? ` · 待核对 ${tree.stats.migration_review}` : ''}
          {tree?.truncated ? ' · 已截断' : ''}
        </span>
        <input
          className={css.assetSearch}
          type="search"
          placeholder="搜索资产（URL / 产品 / 组件）"
          value={assetQuery}
          onChange={(event) =>{  setAssetQuery(event.target.value) }}
          aria-label="搜索资产"
        />
        <Button size="sm" variant="outline" disabled={loading} onClick={() => { void loadTree() }}>
          {loading ? '刷新中…' : '刷新'}
        </Button>
        {searchHits !== null ? (
          <span className={css.assetSearchHint}>
            {searchHits === 0 ? '无匹配资产' : `命中 ${searchHits} 个节点`}
          </span>
        ) : null}
        {error !== null ? <span className={css.assetErrorText}>{error}</span> : null}
      </div>
      <div className={css.assetLayout}>
        <div className={css.assetTreePane}>
          {tree ? (
            <>
              {(tree.migration_review ?? []).length > 0 ? (
                <section className={css.assetWarning}>
                  <strong>历史资产待核对</strong>
                  <div className={css.assetWarningHint}>系统未猜测父节点，以下节点仍保留在原位置。</div>
                  {(tree.migration_review ?? []).map(item => (
                    <button key={item.asset_id} type="button" className={css.assetWarningItem}
                      onClick={() =>{  setSelected(item.asset_id) }}>
                      {item.asset_id} · {item.reason}
                    </button>
                  ))}
                </section>
              ) : null}
              {tree.roots.length === 0
                ? <div className={css.assetEmpty}>暂无资产。Worker 探测到主机/产品后会自动登记。</div>
                : <>
                  <AssetOverview roots={tree.roots} onSelect={setSelected} />
                  {tree.roots.filter(node => searchIndex === null || searchIndex.has(node.id)).map(node => renderNode(node, 0))}
                </>}
              {(tree.unanchored_tasks ?? []).length > 0 ? (
                <div className={css.unanchored}>
                  <div className={css.unanchoredTitle}>未锚定资产的任务（{tree.unanchored_tasks?.length}）</div>
                  <div className={css.unanchoredHint}>历史任务没有 target_asset_ids；重新规划时把它们挂到对应资产节点。</div>
                  {(tree.unanchored_tasks ?? []).map(task => (
                    <div key={task.id} className={css.unanchoredRow}>
                      {task.id} · {TASK_STATUS_LABEL[task.status] ?? task.status} · {task.question.slice(0, 60)}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : loading ? <div className={css.assetEmpty}>读取资产树…</div> : null}
        </div>
        <div className={css.assetDetailPane}>
          {detailError !== null ? <div className={css.assetErrorText} role="alert">节点读取失败：{detailError}</div> : null}
          {detail === null ? (
            detailError === null ? <div className={css.assetEmptyDetail}>选择左侧节点查看详情、任务与证据。</div> : null
          ) : (
            <div className={css.detailWrap}>
              <nav className={css.crumb} aria-label="资产路径">
                {detail.path.map((node, index) => (
                  <span key={node.id} className={css.crumbItem}>
                    {index > 0 ? <span className={css.crumbSep} aria-hidden="true">/</span> : null}
                    <button type="button" className={css.crumbButton} onClick={() =>{  setSelected(node.id) }}>
                      {node.canonical_key}
                    </button>
                  </span>
                ))}
              </nav>
              <header className={css.detailHead}>
                <h3 className={css.detailName}>{detail.asset.canonical_key}</h3>
                <Tag tone="info">{ASSET_TYPE_LABEL[detail.asset.asset_type] ?? detail.asset.asset_type}</Tag>
                <span className={css.detailId}>{detail.asset.id}</span>
              </header>
              {detail.redirected_from ? (
                <div className={css.detailNote}>该节点已合并到当前保留节点（原编号 {detail.redirected_from}）。</div>
              ) : null}
              {detail.asset.original_input && detail.asset.original_input !== detail.asset.canonical_key ? (
                <div className={css.detailNote}>首次登记写法：{detail.asset.original_input}</div>
              ) : null}
              {detail.migration_review ? (
                <div className={css.detailWarn}>
                  父节点待核对：{detail.migration_review.reason}
                  {detail.migration_review.candidate_ids.length > 0 ? `（候选：${detail.migration_review.candidate_ids.join('、')}）` : ''}
                </div>
              ) : null}

              {(detail.facts ?? []).length > 0 ? (
                <section className={css.detailSection}>
                  <h4 className={css.detailSectionTitle}>追加事实（{detail.facts?.length ?? 0}）</h4>
                  {(detail.facts ?? []).map(fact => (
                    <article key={fact.id} className={css.miniCard}>
                      <div className={css.miniCardMeta}>
                        {ASSET_FACT_LABEL[fact.fact_kind] ?? '事实'}{fact.source_ref ? ` · 来源 ${fact.source_ref}` : ''} · {shortTime(fact.created_at)}
                      </div>
                      <div className={css.miniCardBody}>{fact.fact_value}</div>
                    </article>
                  ))}
                </section>
              ) : null}

              <section className={css.detailSection}>
                <h4 className={css.detailSectionTitle}>分支（{detail.children.length}）</h4>
                {(() => {
                  const DETAIL_CHIP_LIMIT = 12
                  const isSourceRef = (child: { asset_type: string; canonical_key: string }): boolean => {
                    if (!['component', 'technology'].includes(child.asset_type)) return false
                    const text = child.canonical_key.trim()
                    return /^[a-z0-9_.-]+\/[a-z0-9_.-]+\s+/i.test(text)
                      || /github\.com|gitlab\.com|gitee\.com|gh-proxy|\brepo\b|源码|仓库|镜像.*(?:凭据|密钥)|反向代理通道/i.test(text)
                      || /\.(?:php|pem|py|java|go|js|ts|sql|yml|yaml|conf|ini)\b/i.test(splitAssetLabel(text).name)
                  }
                  const rows: Array<{ key: string; label: string; items: typeof detail.children; isEntry?: boolean }> = []
                  const versions = detail.children.filter(c => c.asset_type === 'version')
                  const products = detail.children.filter(c => c.asset_type === 'product')
                  const onlineTechs = detail.children.filter(c => ['component', 'technology'].includes(c.asset_type) && !isSourceRef(c))
                  const sourceRefs = detail.children.filter(c => ['component', 'technology'].includes(c.asset_type) && isSourceRef(c))
                  const entries = detail.children.filter(c => c.asset_type === 'entry')
                  const others = detail.children.filter(c => !['version', 'product', 'component', 'technology', 'entry'].includes(c.asset_type))

                  if (versions.length > 0) rows.push({ key: 'versions', label: '版本', items: versions })
                  if (products.length > 0) rows.push({ key: 'products', label: '产品', items: products })
                  if (onlineTechs.length > 0) rows.push({ key: 'onlineTechs', label: '线上技术栈', items: onlineTechs })
                  if (entries.length > 10) {
                    const byDir = new Map<string, typeof detail.children>()
                    for (const entry of entries) {
                      const dir = entryDirectoryGroup(entry.canonical_key)
                      const bucket = byDir.get(dir)
                      if (bucket) bucket.push(entry)
                      else byDir.set(dir, [entry])
                    }
                    const sortedDirs = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)
                    for (const [dir, list] of sortedDirs) {
                      rows.push({ key: `entry:${dir}`, label: `入口 ${dir}`, items: list, isEntry: true })
                    }
                  } else if (entries.length > 0) {
                    rows.push({ key: 'entries', label: '入口', items: entries, isEntry: true })
                  }
                  if (sourceRefs.length > 0) rows.push({ key: 'sourceRefs', label: '源码参考', items: sourceRefs })
                  if (others.length > 0) rows.push({ key: 'others', label: '相关', items: others })

                  return rows.map((row) => {
                    const expanded = expandedDetailBranches.has(row.key)
                    const visible = expanded ? row.items : row.items.slice(0, DETAIL_CHIP_LIMIT)
                    const hidden = row.items.length - visible.length
                    return (
                      <div key={row.key} className={css.branchRow}>
                        <span className={css.branchLabel} style={{ whiteSpace: 'nowrap' }}>
                          {row.label} ({row.items.length})
                        </span>
                        {visible.map((child) => {
                          const text = row.isEntry
                            ? shortEntryDisplayName(child.canonical_key)
                            : splitAssetLabel(child.canonical_key).name
                          return (
                            <button key={child.id} type="button" className={css.chipButton}
                              title={`${child.id} · ${child.canonical_key}`}
                              onClick={() =>{  setSelected(child.id) }}>
                              {text}
                            </button>
                          )
                        })}
                        {hidden > 0 ? (
                          <button type="button" className={css.moreButton}
                            onClick={() =>{  setExpandedDetailBranches(prev => new Set(prev).add(row.key)) }}>
                            +{hidden} 更多
                          </button>
                        ) : null}
                      </div>
                    )
                  })
                })()}
                {detail.children.length === 0 ? <div className={css.assetEmpty}>没有子节点。</div> : null}
                {detail.aliases.length > 0 ? (
                  <div className={css.aliasNote}>
                    已合并别名：{detail.aliases.map(alias => `${alias.id}(${alias.canonical_key})`).join('、')}
                  </div>
                ) : null}
              </section>

              <section className={css.detailSection}>
                <h4 className={css.detailSectionTitle}>任务（{detail.tasks.length}）</h4>
                {detail.tasks.length === 0
                  ? <div className={css.assetEmpty}>该节点还没有锚定任务；Planner 规划时用 target_asset_ids 指向它。</div>
                  : <>
                    {detail.tasks.slice(0, tasksShown).map(task => (
                      <article key={task.id} className={css.miniCard}>
                        <div className={css.miniCardMeta}>
                          {task.id} · {TASK_STATUS_LABEL[task.status] ?? task.status} · {task.kind}
                        </div>
                        {/* 任务正文常有上千字，详情面板里只留一行摘要；完整内容在「动态/导图」看 */}
                        <div className={css.miniCardBodyClamped}>{task.question}</div>
                      </article>
                    ))}
                    {detail.tasks.length > tasksShown ? (
                      <button type="button" className={css.moreButton} onClick={() =>{  setTasksShown(detail.tasks.length) }}>
                        显示全部 {detail.tasks.length} 条
                      </button>
                    ) : null}
                  </>}
              </section>

              <section className={css.detailSection}>
                <h4 className={css.detailSectionTitle}>相关观察（{detail.evidence_observations.length}）</h4>
                {detail.evidence_observations.length === 0
                  ? <div className={css.assetEmpty}>暂无通过关系边关联的观察。</div>
                  : <>
                    {detail.evidence_observations.slice(0, observationsShown).map(observation => (
                      <article key={observation.id} className={css.miniCard}>
                        <div className={css.miniCardMeta}>
                          {observation.id}{observation.capture_id ? ` · ${observation.capture_id}` : ''} · {shortTime(observation.created_at)}
                        </div>
                        <div className={css.miniCardBodyClamped}>{observation.statement}</div>
                      </article>
                    ))}
                    {detail.evidence_observations.length > observationsShown ? (
                      <button type="button" className={css.moreButton} onClick={() =>{  setObservationsShown(detail.evidence_observations.length) }}>
                        显示全部 {detail.evidence_observations.length} 条
                      </button>
                    ) : null}
                  </>}
              </section>

              <section className={css.detailSection}>
                <h4 className={css.detailSectionTitle}>资源样本（{detail.resources.length}）</h4>
                {detail.resources.length === 0
                  ? <div className={css.assetEmpty}>暂无登记的具体 URL 样本。</div>
                  : detail.resources.slice(0, 20).map(resource => (
                    <div key={resource.id} className={css.monoRow}>
                      {resource.method} {resource.url_exact}
                    </div>
                  ))}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const ACTION_LABEL: Record<string, string> = {
  assign_execution: '派发执行',
  request_planning: '请求规划',
  request_verification: '请求复核',
  revise_intent: '修订意图',
  followup: '追问',
  attach_context: '附加上下文',
  suspend_execution: '暂停执行',
  resume_execution: '恢复执行',
  cancel_execution: '取消执行',
  handle_report: '处理汇报',
}

function shortTime(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function chainItem(key: string, summary: string, body: React.ReactNode): React.ReactElement {
  return (
    <details key={key} style={{ marginTop: 2 }}>
      <summary style={{ cursor: 'pointer', fontSize: 11, opacity: 0.85 }}>{summary}</summary>
      <div style={{ fontSize: 11, opacity: 0.75, whiteSpace: 'pre-wrap', wordBreak: 'break-all', padding: '2px 0 4px 10px' }}>{body}</div>
    </details>
  )
}

/**
 * 整页意图详情。
 *
 * 为什么不再用侧栏：一次意图的正文（含完成条件）+ 任务链四段（交接 / 接收 /
 * 交付 / 复核）+ 每次运行最多 200 条事件轨迹，塞进 380px 宽的 aside 里，
 * 用户只能看到一行行折行的小字，也没法滚动对照。这里是独立路由级的视图：
 * 顶部固定标题与返回，正文整宽排版，任务链展开后每段都有足够横向空间。
 */
function IntentDetailView({ projectId, intentId, onBack }: {
  projectId: string
  intentId: string
  onBack: () => void
}): React.ReactElement {
  const [state, setState] = useState<{
    intent: Record<string, unknown> | null
    chain: IntentChain | null
    loading: boolean
    error: string | null
  }>({ intent: null, chain: null, loading: true, error: null })

  useEffect(() => {
    let cancelled = false
    setState({ intent: null, chain: null, loading: true, error: null })
    void (async () => {
      const query = `project=${encodeURIComponent(projectId)}`
      // 意图正文先到先渲染：任务链要扫全链事件，慢了不该阻塞标题区。
      try {
        const body = await request<{ intent: Record<string, unknown> }>(
          `/intents/${encodeURIComponent(intentId)}?${query}`,
        )
        if (cancelled) return
        setState(current => ({ ...current, intent: body.intent, loading: false }))
      } catch (failure) {
        if (!cancelled) {
          setState({ intent: null, chain: null, loading: false, error: (failure as Error).message })
        }
        return
      }
      try {
        const body = await request<{ chain: IntentChain }>(
          `/intents/${encodeURIComponent(intentId)}/chain?${query}`,
        )
        if (!cancelled) setState(current => ({ ...current, chain: body.chain }))
      } catch {
        // 链是增强信息：读不到不影响意图正文，界面已有「暂不可读」占位。
      }
    })()
    return () => { cancelled = true }
  }, [projectId, intentId])

  const intent = state.intent
  const requirement = state.chain?.requirement ?? null
  const criteria = typeof intent?.success_criteria === 'string' ? intent.success_criteria : ''

  return (
    <div className={css.intentPage}>
      <header className={css.intentPageHeader}>
        <button type="button" className={css.intentBackBtn} onClick={onBack}>
          <span aria-hidden="true">←</span> 返回群聊
        </button>
        <div className={css.intentPageTitle}>
          <span className={css.intentPageKicker}>意图详情</span>
          <code className={css.intentPageId}>{intentId}</code>
        </div>
        {intent ? (
          <div className={css.intentPageMeta}>
            <span className={css.intentStatusPill} data-status={String(intent.status ?? '')}>
              {String(intent.status ?? '—')}
            </span>
            <span>v{String(intent.state_version ?? '—')}</span>
            <span>优先级 {String(intent.priority ?? '—')}</span>
            {state.chain?.counts ? (
              <span>
                交接 {state.chain.counts.handoff} · 接收 {state.chain.counts.attempts}
                {' · '}交付 {state.chain.counts.deliveries} · 复核 {state.chain.counts.verifications}
              </span>
            ) : null}
          </div>
        ) : null}
      </header>

      {state.loading ? <div className={css.intentPageHint}>正在读取意图…</div> : null}
      {state.error !== null ? (
        <div className={css.intentPageError}>
          读取失败：{state.error}
          <button type="button" className={css.intentRetryBtn} onClick={() =>{  setState({
            intent: null, chain: null, loading: true, error: null,
          }) }}>重试</button>
        </div>
      ) : null}

      {intent !== null ? (
        <div className={css.intentPageBody}>
          <section className={css.intentSection}>
            <h2 className={css.intentSectionTitle}>任务内容</h2>
            <p className={css.intentQuestion}>{String(intent.question ?? '（无正文）')}</p>
          </section>

          <section className={css.intentSection}>
            <h2 className={css.intentSectionTitle}>完成条件</h2>
            <p className={css.intentCriteria}>{criteria || '（未声明）'}</p>
          </section>

          {requirement !== null ? (
            <section className={css.intentSection}>
              <h2 className={css.intentSectionTitle}>
                任务依据需求 <code className={css.intentPageId}>{requirement.id}</code> v{requirement.version}
              </h2>
              <dl className={css.intentReqList}>
                <dt>目标</dt><dd>{requirement.goal || '（未填写）'}</dd>
                <dt>范围与约束</dt><dd>{requirement.scope || '（未填写）'}</dd>
                <dt>交付与验收</dt><dd>{requirement.deliverables || '（未填写）'}</dd>
              </dl>
              <div className={css.intentReqHash}>sha256 {requirement.content_sha256.slice(0, 24)}…</div>
            </section>
          ) : state.chain !== null ? (
            <section className={css.intentSection}>
              <h2 className={css.intentSectionTitle}>任务依据需求</h2>
              <p className={css.intentPageHint}>该任务没有关联需求版本（历史项目或未填写需求）。</p>
            </section>
          ) : null}

          <section className={css.intentSection}>
            {state.chain !== null ? (
              <TaskChain chain={state.chain} />
            ) : (
              <p className={css.intentPageHint}>任务链暂不可读（可能尚未派发，或服务端未升级）。</p>
            )}
          </section>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 任务链：交接 → Worker 接收 → 阶段交付 → 复核结果。
 *
 * 三级展开：阶段（受控开关）→ 条目（details）→ 运行事件流 / 复核检查项（details）。
 * 数据来自 `/intents/:id/chain`；事件流是该 Worker 运行的完整转录（最多 200 条/次）。
 */
function TaskChain({ chain }: { chain: IntentChain }): React.ReactElement {
  const [openStages, setOpenStages] = useState<Record<string, boolean>>({ handoff: true, receive: true })
  const toggle = (stage: string): void =>{  setOpenStages(current => ({ ...current, [stage]: !current[stage] })) }
  const stage = (key: string, title: string, count: number, body: React.ReactNode): React.ReactElement => (
    <section style={{ borderTop: '1px solid var(--dsh-border, #e5e5e5)', paddingTop: 6, marginTop: 6 }}>
      <button type="button" onClick={() =>{  toggle(key) }}
        style={{ ...styles.launcher, border: 'none', padding: '2px 0', width: '100%', justifyContent: 'flex-start', fontWeight: 600 }}>
        <span aria-hidden>{openStages[key] ? '▾' : '▸'}</span>
        <span>{title}（{count}）</span>
      </button>
      {openStages[key] ? <div style={{ marginTop: 4 }}>{body}</div> : null}
    </section>
  )
  const hint = (text: string): React.ReactElement => <div style={{ fontSize: 11, opacity: 0.45 }}>{text}</div>

  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>任务链 · 交接 → 接收 → 交付 → 复核</div>
      <div style={{ fontSize: 11, opacity: 0.6 }}>
        交接 {chain.counts.handoff} · 接收 {chain.counts.attempts} · 交付 {chain.counts.deliveries} · 复核 {chain.counts.verifications}
      </div>

      {stage('handoff', '任务交接', chain.handoff.decisions.length,
        chain.handoff.decisions.length === 0 ? hint('尚未记录交接决定') : chain.handoff.decisions.map(decision => (
          <div key={decision.id} style={styles.eventRow}>
            <div style={{ opacity: 0.6 }}>{decision.created_by} · {shortTime(decision.created_at)} · {decision.id}</div>
            <div>{decision.rationale || '（无理由记录）'}</div>
            {decision.actions.map(action => (
              <div key={action.id} style={{ fontSize: 11, opacity: 0.8 }}>
                → {ACTION_LABEL[action.kind] ?? action.kind}
                {action.payload.worker_id ? ` · ${executorLabel(action.payload.worker_id)}` : ''}
                {action.payload.assignment_id ? ` · ${action.payload.assignment_id}` : ''}
                <span style={{ opacity: 0.6 }}>（{action.status}）</span>
              </div>
            ))}
          </div>
        )))}

      {stage('receive', 'Worker 接收', chain.attempts.length,
        chain.attempts.length === 0 ? hint('任务尚未被 Worker 接收') : chain.attempts.map(attempt => (
          <div key={attempt.id} style={styles.eventRow}>
            <div>
              <strong>{executorLabel(attempt.worker_id)}</strong>
              {' · '}
              {attempt.status} · 租约至 {shortTime(attempt.lease_expires_at)} · {attempt.id}
            </div>
            <div style={{ opacity: 0.6 }}>
              {attempt.assignment_id} · fencing {attempt.fencing_token}
              {attempt.recovery_note ? ` · ${attempt.recovery_note}` : ''}
            </div>
            {attempt.runs.length === 0 ? hint('尚无运行记录') : attempt.runs.map(run => (
              <div key={run.id} style={{ marginTop: 4 }}>
                <div style={{ opacity: 0.7 }}>
                  运行 {run.id} · {run.status} · {shortTime(run.started_at)} → {shortTime(run.ended_at)}
                  {run.end_reason ? `（${run.end_reason}）` : ''}
                </div>
                {run.envelope ? (() => {
                  const received = run.envelope.requirement_version_id
                  const taskRequirement = typeof chain.intent.requirement_version_id === 'string'
                    ? chain.intent.requirement_version_id : null
                  const mismatch = received !== null && taskRequirement !== null && received !== taskRequirement
                  return (
                    <div style={{ fontSize: 10, opacity: 0.75, color: mismatch ? '#b45309' : 'inherit' }}>
                      Worker 收到需求 {received ?? '（无版本）'}
                      {received !== null && taskRequirement !== null
                        ? (mismatch ? '（与任务卡不一致）' : '（与任务卡一致）')
                        : ''}
                    </div>
                  )
                })() : null}
                <details>
                  <summary style={{ cursor: 'pointer', fontSize: 11, opacity: 0.85 }}>
                    完整执行轨迹（{run.event_count} 事件）
                  </summary>
                  {run.events_error ? <div style={{ color: '#b91c1c', fontSize: 11 }}>事件读取失败：{run.events_error}</div> : null}
                  {run.events.length === 0 ? hint('（暂无事件）') : run.events.map(event => (
                    <div key={`${event.seq}-${event.type}`} style={{ ...styles.eventRow, fontSize: 11 }}>
                      <div style={{ opacity: 0.55 }}>#{event.seq} {event.type}</div>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{summarizeEvent(event)}</div>
                    </div>
                  ))}
                </details>
              </div>
            ))}
            {attempt.tool_calls.length > 0 ? (
              <details style={{ marginTop: 2 }}>
                <summary style={{ cursor: 'pointer', fontSize: 11, opacity: 0.85 }}>工具调用（{attempt.tool_calls.length}）</summary>
                {attempt.tool_calls.map(call => (
                  <div key={call.id} style={{ fontSize: 11, opacity: 0.75 }}>
                    {call.tool_name} · {call.status} · {shortTime(call.started_at)} → {shortTime(call.ended_at)}
                  </div>
                ))}
              </details>
            ) : null}
          </div>
        )))}

      {stage('delivery', '阶段交付', chain.counts.deliveries,
        chain.attempts.every(attempt => attempt.deliverables.submissions.length === 0
          && attempt.deliverables.observations.length === 0
          && attempt.deliverables.captures.length === 0
          && attempt.deliverables.extractions.length === 0
          && attempt.deliverables.reports.length === 0)
          ? hint('尚无交付记录')
          : chain.attempts.map((attempt) => {
            const { submissions, observations, captures, extractions, reports } = attempt.deliverables
            if (submissions.length + observations.length + captures.length + extractions.length + reports.length === 0) return null
            return (
              <div key={attempt.id} style={styles.eventRow}>
                <div style={{ opacity: 0.6 }}>{executorLabel(attempt.worker_id)} · {attempt.id}</div>
                {submissions.map(submission => chainItem(
                  submission.id,
                  `提交 ${submission.id} · ${submission.record_ids.length} 项记录`,
                  <>
                    <div>commit_seq {submission.commit_seq} · {shortTime(submission.created_at)}</div>
                    <div>{submission.record_ids.join('、') || '（无编号）'}</div>
                  </>,
                ))}
                {observations.map(observation => chainItem(
                  observation.id,
                  `观察 ${observation.id} · ${observation.statement}`,
                  <>
                    <div>{observation.statement}</div>
                    <div>提交者 {observation.created_by} · {shortTime(observation.created_at)}</div>
                    {observation.capture_id ? <div>采集 {observation.capture_id}</div> : null}
                  </>,
                ))}
                {captures.map(capture => chainItem(
                  capture.id,
                  `证据 ${capture.id} · ${capture.method} ${capture.request_url_exact}`,
                  <>
                    <div>完整性 {capture.integrity_status}</div>
                    <div>观测 {shortTime(capture.observed_at)} · 记录 {shortTime(capture.recorded_at)}</div>
                  </>,
                ))}
                {extractions.map(extraction => chainItem(
                  extraction.id,
                  `提取 ${extraction.id} · ${extraction.extractor_name} v${extraction.extractor_version} · ${extraction.item_count} 条`,
                  <>
                    <div>状态 {extraction.status} · {shortTime(extraction.created_at)}</div>
                    <div>分类 {JSON.stringify(extraction.category_counts ?? {})}</div>
                  </>,
                ))}
                {reports.map(report => chainItem(
                  report.id,
                  `汇报 ${report.id} · ${report.kind} · ${report.handling_status}`,
                  <>
                    <div>{report.actual_outcome || '（无摘要）'}</div>
                    <div>执行状态 {report.execution_status} · {shortTime(report.created_at)}</div>
                  </>,
                ))}
              </div>
            )
          }))}

      {stage('verification', '复核结果', chain.verification.length,
        chain.verification.length === 0 ? hint('尚无复核结果（任务可能仍在执行）') : chain.verification.map(({ job, result }) => {
          const checks = Array.isArray(result?.checks) ? result.checks as Array<{ name?: string; passed?: boolean; note?: string }> : []
          return (
            <div key={String(job.id)} style={styles.eventRow}>
              <div>{String(job.id)} · {String(job.status)} · {String(job.subject_kind)} {String(job.subject_id)}</div>
              {result ? (
                <>
                  <div style={{ marginTop: 2 }}>
                    结论 <strong>{String(result.outcome)}</strong> · 已应用 {result.applied === 1 ? '是' : '否'}
                  </div>
                  <div style={{ opacity: 0.75 }}>
                    检查项：{checks.length === 0 ? '—' : checks.map(check => `${check.name ?? '检查'}:${check.passed ? '通过' : '未通过'}`).join('，')}
                  </div>
                  <div style={{ opacity: 0.75 }}>限制：{String(result.limitations || '（无）')}</div>
                  <details style={{ marginTop: 2 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 11, opacity: 0.8 }}>复核依据</summary>
                    <div style={{ fontSize: 11, opacity: 0.7 }}>
                      策略 {String(job.policy_id)}@{String(job.policy_version)} · {shortTime(job.created_at)}
                      <br />Manifest {String(job.evidence_manifest_id ?? '（未生成）')}
                      <br />审阅证据版本 {String(result.reviewed_evidence_revision ?? '—')} · {String(result.verifier_kind ?? '')}
                    </div>
                  </details>
                </>
              ) : hint('尚无复核结果（任务待处理或进行中）')}
            </div>
          )
        }))}

      <details style={{ marginTop: 8 }}>
        <summary style={{ cursor: 'pointer', fontSize: 11, opacity: 0.7 }}>时间线（{chain.timeline.length}）</summary>
        {chain.timeline.map((entry, index) => (
          <div key={`${entry.at}-${index}`} style={{ fontSize: 11, opacity: 0.75 }}>
            {shortTime(entry.at)} · {entry.stage} · {entry.label}
          </div>
        ))}
      </details>
    </div>
  )
}

function detailTitle(detail: Detail): string {
  switch (detail.kind) {
    case 'run': return '运行详情'
    case 'evidence':
      if (detail.id.startsWith('O-')) return '观察记录'
      if (detail.id.startsWith('H-')) return '假设记录'
      return '证据详情'
    case 'verification': return '复核详情'
    default: return '详情'
  }
}


/** 事件摘要：消息类取正文，工具类取名称与状态，其余取前两个字段。 */
function summarizeEvent(event: RunEvent): string {
  const data = event.data ?? {}
  const message = (data as { message?: { content?: Array<{ text?: string }>; isError?: boolean } }).message
  if (message?.content) {
    const text = message.content.map(part => part.text ?? '').join('')
    return (message.isError ? '[错误] ' : '') + text.slice(0, 500)
  }
  if (typeof data.name === 'string') return `${data.name}${typeof data.callId === 'string' ? ` · ${data.callId}` : ''}`
  const keys = Object.keys(data).slice(0, 2)
  return keys.length === 0 ? event.type : keys.map(key => `${key}=${JSON.stringify((data)[key])}`).join('  ')
}

/** 窄屏判定（<900px 单栏 + 下拉，报告 §7.1）。 */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined
    const query = matchMedia('(max-width: 900px)')
    const listener = (): void =>{  setNarrow(query.matches) }
    query.addEventListener('change', listener)
    return () =>{  query.removeEventListener('change', listener) }
  }, [])
  return narrow
}

/** Display a role without exposing internal driver or worker identifiers. */
/**
 * 条目归属哪个角色。
 *
 * feed 投影在很多 kind 上没写 author_role（实测 decision.recorded 705 条全为空），
 * 直接回退「系统」会把角色的实际产出说成系统事件——左侧明明列着五个角色成员，
 * 中间却说「系统」，读起来像没有来源的流水。这里按 kind 补一层归属。
 */
function inferRole(entry: FeedEntry): string | null {
  const declared = entry.author_role
  if (declared !== null && declared !== undefined && declared !== '') return declared
  if (entry.kind === 'user.message' || entry.kind === 'vulnerability.lifecycle') return 'user'
  if (entry.kind === 'decision.recorded') return 'planner'
  if (entry.kind === 'observation.appended' || entry.kind === 'asset.discovered') return 'worker'
  if (entry.kind === 'verification.result' || entry.kind === 'report.published') return 'reporter'
  if (entry.kind === 'message.handled') return 'main'
  return null
}

/** Display a role without exposing internal driver or worker identifiers. */
function roleLabel(role: string | null, t: ProjectTranslate): string {
  const keys: Record<string, Parameters<ProjectTranslate>[0]> = {
    goals: 'workspace.author.goals', planner: 'workspace.author.planner', orchestrator: 'workspace.author.orchestrator',
    worker: 'workspace.author.worker', verifier: 'workspace.author.verifier',
    main: 'workspace.author.main', reporter: 'workspace.author.reporter',
  }
  const key = role === null ? undefined : keys[role]
  return key ? t(key) : t('workspace.author.system')
}

function authorLabel(entry: FeedEntry, t: ProjectTranslate): string {
  // 与 entryTone 保持一致：先按事件本身推导的角色归属，缺失时再回退到关联 attempt 的 worker，
  // 避免「规划者提交协调决定」因关联了某条 attempt 而出现「规头像 + 规划徽章 + 执行者名字」的错位。
  const inferred = inferRole(entry)
  if (inferred !== null) return roleLabel(inferred, t)
  if (entry.attempt?.worker_id) return t('workspace.author.worker')
  return t('workspace.author.system')
}

/** 会话头像：每个角色一个字母 + 专属配色，和左侧成员列表保持一致。 */
const ROLE_GLYPH: Record<string, string> = {
  user: '你', main: '主', goals: '标', planner: '规', worker: '执', reporter: '报',
  orchestrator: '协', verifier: '复', system: '·',
}
const ROLE_AVATAR_CLASS: Record<string, string> = {
  user: css.memberMain ?? '',
  main: css.memberMain ?? '',
  goals: css.memberGoals ?? '',
  planner: css.memberPlanner ?? '',
  worker: css.memberWorker ?? '',
  reporter: css.memberReporter ?? '',
  orchestrator: css.memberPlanner ?? '',
  verifier: css.memberReporter ?? '',
  system: css.memberMain ?? '',
}

/** 角色头衔（参考实现里每个气泡头部都带一枚职能徽章）。 */
const ROLE_DUTY: Record<string, string> = {
  user: '需求发起人',
  main: '人机接口 · 总控',
  goals: '目标拆解',
  planner: '意图路由 · 规划',
  worker: '任务执行',
  reporter: '报告撰写',
  orchestrator: '协调',
  verifier: '复核',
  system: '系统',
}

/** 徽章配色：与头像同色系但更淡，避免和正文抢注意力。 */
const ROLE_BADGE_CLASS: Record<string, string> = {
  user: css.badgeUser ?? '',
  main: css.badgeMain ?? '',
  goals: css.badgeGoals ?? '',
  planner: css.badgePlanner ?? '',
  worker: css.badgeWorker ?? '',
  reporter: css.badgeReporter ?? '',
  orchestrator: css.badgePlanner ?? '',
  verifier: css.badgeReporter ?? '',
  system: css.badgeMain ?? '',
}

/** 气泡左侧描边颜色：让不同角色一眼可分（参考实现用整块底色，我们用描边更克制）。 */
const ROLE_BUBBLE_CLASS: Record<string, string> = {
  main: css.bubbleMain ?? '',
  goals: css.bubbleGoals ?? '',
  planner: css.bubblePlanner ?? '',
  worker: css.bubbleWorker ?? '',
  reporter: css.bubbleReporter ?? '',
  orchestrator: css.bubblePlanner ?? '',
  verifier: css.bubbleReporter ?? '',
}

function entryTone(entry: FeedEntry): string {
  // 用 inferRole 而不是裸 author_role：feed 里 decision.recorded 的 author_role
  // 全为空，直接读会让头像、徽章、气泡色条一起退化成「系统」。
  const role = inferRole(entry)
  if (role === 'user') return 'user'
  if (role === 'planner') return 'planner'
  if (role === 'main') return 'main'
  if (role === 'goals') return 'goals'
  if (role === 'reporter' || role === 'verifier') return 'reporter'
  if (role === 'worker' || entry.attempt) return 'worker'
  if (role === 'orchestrator') return 'planner'
  return 'system'
}

const STATUS_RUN_LABEL = {
  'role-activity': 'workspace.feed.roleActivity',
  'status-update': 'workspace.feed.statusUpdate',
  'message-handled': 'workspace.feed.messageHandled',
} as const satisfies Record<string, Parameters<ProjectTranslate>[0]>

/** 执行者显示名：内部编号（worker-1 / WORKER-<哈希> / *-driver）转中文短标签。 */
function executorLabel(id: string): string {
  const lower = id.toLowerCase()
  if (lower === 'planner-driver') return '规划师'
  if (lower === 'orchestrator-driver') return '协调器'
  if (lower === 'executor-driver') return '执行者'
  if (lower === 'worker-default') return '执行者·默认'
  const match = /^(?:worker|executor)[-_](.+)$/.exec(lower)
  const suffix = match?.[1]
  if (suffix !== undefined && suffix !== '') {
    return /^[0-9a-f]{8,}$/.test(suffix) ? `执行者 ${suffix.slice(0, 6)}` : `执行者 ${suffix}`
  }
  return id.length > 14 ? `${id.slice(0, 12)}…` : id
}

/** 任务摘要：卡片只放一行，完整任务在任务详情里看。 */
function shortTask(question: string, max = 48): string {
  const text = question.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Translate persisted intent status values without changing their stored identities. */
function taskStatusLabel(status: string, t: ProjectTranslate): string {
  const keys: Record<string, Parameters<ProjectTranslate>[0]> = {
    proposed: 'workspace.task.status.proposed', queued: 'workspace.task.status.queued',
    running: 'workspace.task.status.running', in_flight: 'workspace.task.status.running',
    awaiting_review: 'workspace.task.status.awaitingReview', blocked: 'workspace.task.status.blocked',
    deferred: 'workspace.task.status.deferred', obsolete: 'workspace.task.status.obsolete',
    resolved: 'workspace.task.status.resolved', cancelled: 'workspace.task.status.cancelled',
    suspended: 'workspace.task.status.suspended',
  }
  const key = keys[status]
  return key ? t(key) : t('workspace.task.status.other')
}

function statusTone(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (['resolved', 'completed', 'supported', 'done'].includes(status)) return 'success'
  if (['blocked', 'suspended', 'inconclusive', 'awaiting_review', 'pending_review', 'deferred'].includes(status)) return 'warning'
  if (['failed', 'cancelled', 'obsolete', 'falsified', 'conflicting'].includes(status)) return 'danger'
  if (['queued', 'proposed', 'running', 'in_flight'].includes(status)) return 'info'
  return 'neutral'
}

/**
 * 群聊气泡里「这个角色说的一句话」。
 *
 * 日志式展示会把 planner 的 hundreds-字 rationale 直接灌进气泡，读起来是文档不是聊天。
 * 群聊的口吻是「我做了什么 / 我发现了什么」一句话，细节收进下方的可展开卡片。
 * 这里按 kind 生成一句话，绝不截断长文充数——长文走 expandable detail。
 */
function speakLine(entry: FeedEntry, t: ProjectTranslate): string {
  const payload = entry.payload ?? {}
  const text = (key: string): string => (typeof payload[key] === 'string' ? String(payload[key]) : '')
  const role = inferRole(entry)
  const subject = entry.intent?.question ? shortTask(entry.intent.question, 34) : null

  if (entry.kind === 'user.message') return text('content') || t('workspace.event.userMessage')
  if (entry.kind === 'decision.recorded') {
    return subject ? `已处理「${subject}」，决定已记录` : '已提交一轮协调决定'
  }
  if (entry.kind === 'observation.appended') {
    const tools = entry.attempt?.tool_total ?? 0
    return subject
      ? `完成了「${subject}」，写回一条观察${tools > 0 ? `（${tools} 次工具调用）` : ''}`
      : `写回一条观察${tools > 0 ? `（${tools} 次工具调用）` : ''}`
  }
  if (entry.kind === 'report.published') {
    const category = typeof payload.category === 'string' && payload.category ? `「${payload.category}」` : ''
    const bytes = typeof payload.bytes === 'number' ? `（${payload.bytes} 字）` : ''
    return `已完成漏洞${category}的详细报告${bytes}`
  }
  if (entry.kind === 'vulnerability.lifecycle') {
    const to = text('lifecycle_to')
    const label = LIFECYCLE_LABEL[to] ?? to
    const vuln = typeof payload.vulnerability_id === 'string' ? payload.vulnerability_id : ''
    return vuln ? `把 ${vuln} 的处置状态改为「${label}」` : `处置状态改为「${label}」`
  }
  if (entry.kind === 'asset.discovered') {
    // 只讲「摸到了什么」，不铺开 facts —— 细节在资产页。
    const key = typeof payload.canonical_key === 'string' ? payload.canonical_key : ''
    const type = typeof payload.asset_type === 'string' ? payload.asset_type : ''
    const typeLabel = ASSET_TYPE_LABEL[type] ?? ''
    if (!key) return '发现一个新资产'
    const name = splitAssetLabel(key).name
    return typeLabel ? `发现${typeLabel}：${name}` : `发现：${name}`
  }
  if (entry.kind === 'verification.result') return '复核已完成'
  if (entry.kind === 'message.handled') return '处理完一条指令'
  return role === null ? t('workspace.author.system') : renderPayload(entry, t)
}

/** Work status is derived from a persisted event, never from connection state. */
function workStatusOf(entry: FeedEntry, t: ProjectTranslate): string | null {
  const payloadKind = typeof entry.payload?.kind === 'string' ? entry.payload.kind : null
  if (entry.kind === 'run.started' && (entry.author_role === 'worker' || entry.attempt)) return t('workspace.task.status.running')
  if (entry.kind === 'state.changed' && payloadKind === 'attempt_leased') return t('workspace.event.dispatched')
  if (entry.kind === 'state.changed' && (payloadKind === 'lease_expired' || payloadKind === 'execution_revoked')) {
    return t('workspace.event.interrupted')
  }
  if (entry.kind === 'run.cancelled') return t('workspace.event.interrupted')
  if (entry.kind === 'run.pending_verification') return t('workspace.event.pendingReview')
  if (entry.kind === 'observation.appended' || entry.kind === 'evidence.captured' || entry.kind === 'extraction.batch') {
    return t('workspace.event.delivered')
  }
  if (entry.kind === 'verification.result') return t('workspace.event.reviewComplete')
  if (entry.kind === 'decision.recorded') return t('workspace.event.handoff')
  return null
}

/** Main-feed summaries omit durable IDs; full fields remain available in the record detail. */
function renderPayload(entry: FeedEntry, t: ProjectTranslate): string {
  const payload = entry.payload ?? {}
  const str = (key: string): string | null => (typeof payload[key] === 'string' && String(payload[key]).trim() !== '' ? String(payload[key]) : null)
  const role = roleLabel(str('role'), t)

  switch (entry.kind) {
    case 'user.message':
      return str('content') ?? t('workspace.event.userMessage')
    case 'message.handled':
      return str('content') ?? t('workspace.event.messageHandled')
    case 'decision.recorded': {
      const rationale = str('rationale') ?? str('summary') ?? t('workspace.event.handoff')
      const actions = Array.isArray(payload.actions) ? payload.actions.length : 0
      return actions > 0
        ? t('workspace.event.decisionActions', { summary: rationale, count: actions })
        : t('workspace.event.decision', { summary: rationale })
    }
    case 'run.started':
      return t('workspace.event.runStarted', { role })
    case 'run.ended':
    case 'run.cancelled':
      return t('workspace.event.runEnded', { role })
    case 'run.pending_verification':
      return t('workspace.event.pendingReview')
    case 'evidence.captured':
      return t('workspace.event.evidenceSaved', {
        size: typeof payload.byte_size === 'number' ? t('workspace.event.bytes', { count: payload.byte_size }) : '',
      })
    case 'extraction.batch':
      return t('workspace.event.extractionSaved', {
        count: typeof payload.item_count === 'number' ? t('workspace.event.itemCount', { count: payload.item_count }) : '',
      })
    case 'plan.received': {
      const created = Array.isArray(payload.created) ? payload.created.length : 0
      return t('workspace.event.planReceived', { count: created > 0 ? t('workspace.event.createdCount', { count: created }) : '' })
    }
    case 'report.published': {
      // 气泡只说一句话；胶囊展开时显示报告全文（而不是只有 160 字摘要——
      // 那样会出现「气泡说 13382 字、胶囊只有 187 字」的自相矛盾）。
      const summary = str('summary') ?? ''
      const vuln = str('vulnerability_id') ?? ''
      const category = str('category') ?? ''
      const bytes = typeof payload.bytes === 'number' ? payload.bytes : null
      return [
        vuln ? `漏洞：${vuln}` : '',
        category ? `类别：${category}` : '',
        bytes !== null ? `报告长度：${bytes} 字` : '',
        summary,
      ].filter(Boolean).join('\n')
    }
    case 'observation.appended':
      return t('workspace.event.observation', {
        statement: str('statement') ?? t('workspace.event.progress'),
        capture: str('capture_id') ? t('workspace.event.withEvidence') : '',
      })
    case 'verification.result': {
      const outcome = str('outcome') ?? ''
      const outcomeKey = outcome === 'supported' ? 'workspace.event.outcome.supported'
        : outcome === 'falsified' ? 'workspace.event.outcome.falsified'
          : outcome === 'insufficient' ? 'workspace.event.outcome.insufficient'
            : outcome === 'conflicting' ? 'workspace.event.outcome.conflicting' : null
      return t('workspace.event.verification', {
        outcome: outcomeKey ? t(outcomeKey) : t('workspace.event.reviewComplete'),
        applied: payload.applied === 1 || payload.applied === true ? t('workspace.event.applied') : '',
      })
    }
    case 'scope.revised':
      return str('summary') ?? t('workspace.event.scopeRevised')
    case 'state.changed': {
      const kind = str('kind')
      if (kind === 'attempt_leased') return t('workspace.event.dispatched')
      if (kind === 'lease_expired' || kind === 'execution_revoked') return t('workspace.event.interrupted')
      return t('workspace.event.stateChanged')
    }
    default: {
      const statement = str('statement')
      if (statement) return t('workspace.event.observation', { statement, capture: '' })
      const content = str('content')
      if (content) return content
      const question = str('question')
      if (question) return t('workspace.event.intentSummary', { question })
      return t('workspace.event.progress')
    }
  }
}
