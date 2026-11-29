/** Pure timeline projection: group persisted feed events by their existing intent identity. */
export interface TimelineIntentRef {
  id: string
  question: string
  status: string
  requirement_version_id: string | null
}

export interface TimelineAttemptRef {
  id: string
  worker_id: string
  status: string
  intent_id: string
}

export interface TimelineEntry {
  id: string
  feed_seq: number
  occurred_at: string
  kind: string
  author_role: string | null
  important?: boolean
  intent?: TimelineIntentRef | null
  attempt?: TimelineAttemptRef | null
}

export interface TimelineGroup<T extends TimelineEntry> {
  key: string
  intent_id: string | null
  entries: readonly T[]
  latest: T
  /** Present when this group is a collapsed run of low-signal status events. */
  collapsed?: StatusRunCategory
}

export type StatusRunCategory = 'role-activity' | 'status-update' | 'message-handled'

/** Group task events without changing their stored order or discarding source records. */
export function groupTimelineEntries<T extends TimelineEntry>(entries: readonly T[]): TimelineGroup<T>[] {
  const grouped = new Map<string, T[]>()
  for (const entry of entries) {
    const intentId = entry.intent?.id ?? entry.attempt?.intent_id ?? null
    const key = intentId === null ? `event:${entry.id}` : `intent:${intentId}`
    const group = grouped.get(key) ?? []
    group.push(entry)
    grouped.set(key, group)
  }

  const groups: TimelineGroup<T>[] = []
  for (const [key, rows] of grouped) {
    const ordered = rows.toSorted((left, right) => left.feed_seq - right.feed_seq)
    const latest = ordered.at(-1)
    if (latest === undefined) continue
    groups.push({
      key,
      intent_id: key.startsWith('intent:') ? key.slice('intent:'.length) : null,
      entries: ordered,
      latest,
    })
  }
  return groups.sort((left, right) => left.latest.feed_seq - right.latest.feed_seq)
}

/** Low-signal kinds that read as churn when several fire in sequence. */
function statusRunCategory(entry: TimelineEntry): StatusRunCategory | null {
  if (entry.intent || entry.attempt) return null
  if (entry.important) return null
  switch (entry.kind) {
    case 'run.started':
    case 'run.ended':
    case 'run.cancelled':
      return 'role-activity'
    case 'state.changed':
      return 'status-update'
    case 'message.handled':
      return 'message-handled'
    default:
      return null
  }
}

/**
 * Collapse consecutive low-signal status groups into one expandable run.
 * Source entries are retained inside the run; nothing is dropped or reordered.
 */
export function collapseStatusRuns<T extends TimelineEntry>(groups: readonly TimelineGroup<T>[]): TimelineGroup<T>[] {
  const output: TimelineGroup<T>[] = []
  let category: StatusRunCategory | null = null
  let runKey = ''
  let buffer: T[] = []

  const flush = (): void => {
    if (category === null || buffer.length === 0) {
      category = null
      buffer = []
      return
    }
    const latest = buffer.at(-1)
    if (latest === undefined) {
      category = null
      buffer = []
      return
    }
    output.push(
      buffer.length >= 2
        ? { key: runKey, intent_id: null, entries: buffer, latest, collapsed: category }
        : { key: runKey, intent_id: null, entries: buffer, latest },
    )
    category = null
    buffer = []
  }

  for (const group of groups) {
    const groupCategory = group.intent_id === null && group.entries.length === 1
      ? statusRunCategory(group.latest)
      : null
    if (groupCategory === null) {
      flush()
      output.push(group)
      continue
    }
    if (category !== groupCategory) flush()
    if (buffer.length === 0) runKey = `collapsed:${groupCategory}:${group.key}`
    buffer = [...buffer, ...group.entries]
    category = groupCategory
  }
  flush()
  return output
}

/**
 * 主活动流只展示「群内角色的发言与工作产出」。
 *
 * 判定采用白名单：不在名单内的一律不进入主活动流（数据仍完整保留在库、
 * 详情与资产页）。被排除的是纯技术流水：保存证据、登记资源、系统内部事件。
 */
const FEED_KINDS = new Set([
  'user.message',         // 人说的话
  'observation.appended', // 角色的观察结论
  'verification.result',  // 复核结论
  'decision.recorded',    // 角色的决定
  'message.handled',      // 角色处理消息
  'report.published',     // 报告角色的产出：漏洞报告写完
  'vulnerability.lifecycle', // 用户手动改处置状态
  'asset.discovered',     // 刚摸到的新资产（worker register_asset 的直接产物）
  // run.started/ended 不进主活动流：worker 租约到期重拉会产生数千条
  // 「开始/结束」状态抖动（实测一夜 7000+ 条），不是发言也不是工作产出。
  //
  // plan.received 同样排除：它只有「规划已保存」这一句，没有角色、没有问题摘要，
  // planner 每轮都写一条（实测 373 条占当前流近一半），是最典型的噪声。
  // 真正有价值的规划产出体现在后续 decision.recorded 与 observation.appended 上。
])

/** 判定一条事件是否不应进入主活动流（非角色发言/工作产出）。 */
export function isLowValueEntry(entry: TimelineEntry & { kind: string; payload?: Record<string, unknown> }): boolean {
  return !FEED_KINDS.has(entry.kind)
}

/** 过滤主活动流中的低价值事件（不改变原始数据与分组身份）。 */
export function filterLowValueEntries<T extends TimelineEntry & { kind: string; payload?: Record<string, unknown> }>(
  groups: readonly TimelineGroup<T>[],
): TimelineGroup<T>[] {
  return groups.filter(group => !isLowValueEntry(group.latest) || group.entries.some(entry => !isLowValueEntry(entry)))
}
