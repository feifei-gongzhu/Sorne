/**
 * 探索导图（移植 ARTEX exploration-graph.tsx 的布局与交互）。
 *
 * 核心算法（对齐 ARTEX computeLayout）：
 *   1. DFS 检测并打断回边（cycle-safe）
 *   2. 最长路径分层（拓扑序 + layer = max(前驱层 + 1)）
 *   3. barycenter 双向扫描 4 轮，减少跨列交叉
 *   4. 列内按中线垂直居中
 * 渲染用 SVG（不引入 React Flow），保留缩放/平移/小地图等必要交互。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import css from './ExplorationGraph.module.css'

export interface GraphNode {
  id: string
  kind: 'intent' | 'observation' | 'vulnerability'
  label: string
  status: string
  meta?: Record<string, unknown>
}

export interface GraphEdge {
  from: string
  to: string
  type: string
}

export interface ExplorationGraphProps {
  nodes: readonly GraphNode[]
  edges: readonly GraphEdge[]
  truncated?: boolean
  onOpen?: (node: GraphNode) => void
  /**
   * 显式高度（如 '420px'）。嵌在固定高度容器里时必填：
   * 导图根是 flex:1 1 auto + min-height:0，作为 flex 子项时 flex-basis:auto
   * 会把内容高度算成 0，表现为「工具栏有节点计数、下方画布一片空白」。
   */
  height?: string
  /** 是否响应画布滚轮缩放（内嵌在可滚动详情页时设为 false，避免劫持页面滚动）。 */
  wheelZoom?: boolean
}

const MIN_SCALE = 0.15
const MAX_SCALE = 3
const COL_W = 380
const ROW_H = 132
const NODE_W = 252
const NODE_H = 108

const KIND_META: Record<string, { label: string; color: string; cls: string }> = {
  intent: { label: '意图', color: '#3b82f6', cls: 'kIntent' },
  observation: { label: '观察', color: '#f59e0b', cls: 'kObservation' },
  vulnerability: { label: '漏洞', color: '#f43f5e', cls: 'kVulnerability' },
}

const EDGE_META: Record<string, { label: string; color: string }> = {
  derived_from: { label: '催生意图', color: '#6366f1' },
  produced: { label: '产出', color: '#0ea5e9' },
  targets: { label: '指向', color: '#10b981' },
  supports: { label: '支撑', color: '#f59e0b' },
  contradicts: { label: '反对', color: '#ef4444' },
}

/**
 * Render the exploration graph.
 * @param props - Nodes, edges, truncation flag and the optional open callback.
 * @returns The pannable/zoomable graph canvas.
 */
export function ExplorationGraph({
  nodes,
  edges,
  truncated = false,
  onOpen,
  height,
  wheelZoom = true,
}: ExplorationGraphProps): React.ReactElement {
  const [selected, setSelected] = useState<GraphNode | null>(null)
  const [hiddenKinds, setHiddenKinds] = useState<Set<string>>(new Set())
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)

  // 单类节点上限：观察动辄数百条，全画会让画布高达数万像素（实测 300 条 → 24672px）。
  // 优先保留「参与了关系边」的节点（它们承载结构信息），再按 id 倒序补最近记录。
  const visibleNodes = useMemo(() => {
    const kept = nodes.filter(node => !hiddenKinds.has(node.kind))
    const linked = new Set<string>()
    for (const edge of edges) { linked.add(edge.from); linked.add(edge.to) }
    const perKindLimit = 100
    const byKind = new Map<string, GraphNode[]>()
    for (const node of kept) {
      const list = byKind.get(node.kind)
      if (list) list.push(node)
      else byKind.set(node.kind, [node])
    }
    const out: GraphNode[] = []
    for (const list of byKind.values()) {
      const withEdges = list.filter(node => linked.has(node.id))
      const withoutEdges = list.filter(node => !linked.has(node.id))
        .sort((left, right) => right.id.localeCompare(left.id))
      out.push(...withEdges.slice(0, perKindLimit), ...withoutEdges.slice(0, Math.max(0, perKindLimit - withEdges.length)))
    }
    return out
  }, [nodes, edges, hiddenKinds])
  const visibleIds = useMemo(() => new Set(visibleNodes.map(node => node.id)), [visibleNodes])
  const visibleEdges = useMemo(
    () => edges.filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to)),
    [edges, visibleIds],
  )
  const layout = useMemo(() => computeLayout(visibleNodes, visibleEdges), [visibleNodes, visibleEdges])

  /**
   * 首次渲染 / 数据变化时自动适配视口：把整张图缩放进可视区域。
   * 图动辄 1800×7000（纵向远超视口），固定 100% 只能看到左上角一小块。
   * 只做一次（每次 layout 变化），用户后续手动缩放不被覆盖。
   */
  const fittedRef = useRef<string>('')
  useEffect(() => {
    const element = canvasRef.current
    if (element === null) return
    const signature = `${layout.width}x${layout.height}`
    if (fittedRef.current === signature) return
    const vw = element.clientWidth
    const vh = element.clientHeight
    if (vw <= 0 || vh <= 0) return
    const pad = 32
    const fit = Math.min((vw - pad) / layout.width, (vh - pad) / layout.height, 1)
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, fit))
    fittedRef.current = signature
    setScale(next)
    // 水平居中；纵向贴顶（长图从最上面开始读更自然）
    setOffset({ x: Math.max(0, (vw - layout.width * next) / 2), y: pad / 2 })
  }, [layout.width, layout.height, MIN_SCALE, MAX_SCALE])

  const toggleKind = (kind: string): void => {
    setHiddenKinds((previous) => {
      const next = new Set(previous)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }

  const resetView = useCallback((): void => { setScale(1); setOffset({ x: 0, y: 0 }) }, [])

  /**
   * 以画布内某点（视口坐标）为中心缩放：让该点下的内容保持不动。
   *
   * 关键：世界层是 translate(offset) scale(scale)，且画布可滚动（overflow:auto）。
   * 视口坐标系里，某点 p 对应的世界坐标是 (p - offset) / scale。
   * 缩放后要让同一个世界点仍落在 p 上：
   *     p = offset' + world * scale'
   *   ⇒ offset' = p - (p - offset) * (scale'/scale)
   * 这里 p 用「相对画布可视区域左上角」的坐标（已扣除 scrollLeft/scrollTop），
   * 否则在有滚动偏移时缩放中心会偏。
   */
  const zoomAt = useCallback((factor: number, anchor?: { x: number; y: number }): void => {
    setScale((currentScale) => {
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, currentScale * factor))
      if (next === currentScale) return currentScale
      const ratio = next / currentScale
      if (anchor === undefined) {
        // 没有锚点时以视口中心为准（按钮缩放），而不是左上角
        const element = canvasRef.current
        const centerX = element ? element.clientWidth / 2 : 0
        const centerY = element ? element.clientHeight / 2 : 0
        setOffset(current => ({
          x: centerX - (centerX - current.x) * ratio,
          y: centerY - (centerY - current.y) * ratio,
        }))
        return next
      }
      setOffset(current => ({
        x: anchor.x - (anchor.x - current.x) * ratio,
        y: anchor.y - (anchor.y - current.y) * ratio,
      }))
      return next
    })
  }, [])

  const zoomBy = useCallback((factor: number): void => { zoomAt(factor) }, [zoomAt])

  /**
   * 滚轮缩放：按 deltaY 连续换算倍率，而不是每次固定乘 1.14。
   *
   * 固定倍率的问题是触控板一次滑动会连发几十个 wheel 事件，
   * 每个都 ×1.14 → 瞬间从 100% 冲到 300%，根本没法细调。
   * 这里用指数映射：factor = e^(-deltaY * k)，并夹住单次幅度，
   * 让「滚一格」约等于 4~6% 的变化，滑得慢就不会过冲。
   */
  useEffect(() => {
    if (!wheelZoom) return
    const element = canvasRef.current
    if (element === null) return
    // k=0.0015：deltaY≈100（一格鼠标滚轮）≈ 0.86（-14%），触控板 deltaY≈3-10 → 1~1.5%
    const K = 0.0015
    const MAX_STEP = 0.12      // 单次最多 12%，防止高频事件叠加成跳变
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const raw = Math.exp(-event.deltaY * K)
      const factor = Math.min(1 + MAX_STEP, Math.max(1 - MAX_STEP, raw))
      if (Math.abs(factor - 1) < 0.0005) return
      zoomAt(factor, anchor)
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () =>{  element.removeEventListener('wheel', onWheel) }
  }, [zoomAt, wheelZoom])

  const detailMeta = selected === null
    ? { label: '', color: 'var(--wb-ink-faint)' }
    : KIND_META[selected.kind] ?? { label: selected.kind, color: '#81858c', cls: 'kDefault' }

  return (
    <div className={css.root} style={height === undefined ? undefined : { height, flex: '0 0 auto', minHeight: 0 }}>
      <header className={css.toolbar}>
        <span className={css.title}>探索导图</span>
        <div className={css.legend}>
          {Object.entries(KIND_META).map(([kind, meta]) => (
            <button key={kind} type="button"
              className={`${css.legendChip} ${hiddenKinds.has(kind) ? css.legendOff : ''}`}
              aria-pressed={!hiddenKinds.has(kind)}
              onClick={() =>{  toggleKind(kind) }}>
              <span className={css.legendDot} style={{ background: meta.color }} aria-hidden="true" />
              {meta.label}
            </button>
          ))}
        </div>
        <div className={css.edgeLegend}>
          {Object.entries(EDGE_META).map(([type, meta]) => (
            <span key={type} className={css.edgeChip}>
              <span className={css.edgeLine} style={{ background: meta.color }} aria-hidden="true" />
              {meta.label}
            </span>
          ))}
        </div>
        <span className={css.counts}>{visibleNodes.length} 节点 · {visibleEdges.length} 关系</span>
        <div className={css.zoomGroup} role="group" aria-label="缩放">
          <button type="button" className={css.zoomButton} onClick={() =>{  zoomBy(1 / 1.25) }}
            disabled={scale <= MIN_SCALE + 0.001} aria-label="缩小" title="缩小 25%">−</button>
          <button type="button" className={css.zoomValue} onClick={resetView} title="点击恢复 100%">
            {Math.round(scale * 100)}%
          </button>
          <button type="button" className={css.zoomButton} onClick={() =>{  zoomBy(1.25) }}
            disabled={scale >= MAX_SCALE - 0.001} aria-label="放大" title="放大 25%">+</button>
        </div>
        <button type="button" className={css.resetButton} onClick={resetView}>重置视图</button>
      </header>

      {truncated ? <p className={css.truncated}>数据量较大，图中只展示最近的一部分节点。</p> : null}

      <div
        ref={canvasRef}
        className={css.canvas}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current
          if (drag === null) return
          setOffset({ x: drag.ox + (event.clientX - drag.x), y: drag.oy + (event.clientY - drag.y) })
        }}
        onPointerUp={() => { dragRef.current = null }}
        onPointerCancel={() => { dragRef.current = null }}
      >
        <div
          className={css.world}
          style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
        >
          <svg className={css.edges} width={layout.width} height={layout.height} aria-hidden="true">
            <defs>
              {/* 每种边型一个箭头：颜色跟线一致，方向指向目标节点。 */}
              {Object.entries(EDGE_META).map(([type, meta]) => (
                <marker key={type} id={`arrow-${type}`} viewBox="0 0 10 10" refX="9" refY="5"
                  markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill={meta.color} />
                </marker>
              ))}
              <marker id="arrow-default" viewBox="0 0 10 10" refX="9" refY="5"
                markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
              </marker>
            </defs>
            {visibleEdges.map((edge, index) => {
              const from = layout.positions.get(edge.from)
              const to = layout.positions.get(edge.to)
              if (!from || !to) return null
              // 边从「源节点右侧中点」出发，进入「目标节点左侧中点」。
              // 分三种情况画，避免控制点反向导致曲线折回、看起来像断线：
              //   1) 目标在右侧（正常前向）：水平出、水平入
              //   2) 目标在同一列（x 相同）：走节点之间的垂直通道
              //   3) 目标在左侧（回边/跨层）：绕到节点上方再折回
              const x1 = from.x + NODE_W
              const y1 = from.y + NODE_H / 2
              const x2 = to.x
              const y2 = to.y + NODE_H / 2
              const color = EDGE_META[edge.type]?.color ?? 'currentColor'
              const gap = x2 - x1
              let d
              if (gap > 8) {
                // 前向边：控制点距离取间距的 45%，但不超过 120，保证两端都留出直线段
                const dx = Math.max(24, Math.min(gap * 0.45, 120))
                d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
              } else if (Math.abs(gap) <= 8) {
                // 同列：从右侧出去，向下（或上）绕一个半圆回到目标左侧
                const bulge = 46
                d = `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x1 + bulge} ${y2}, ${x2} ${y2}`
              } else {
                // 回边（目标在左侧）：先向右伸出一段，垂直跨越，再从目标左侧进入
                const out = 40
                d = `M ${x1} ${y1} C ${x1 + out} ${y1}, ${x2 - out} ${y2}, ${x2} ${y2}`
              }
              return (
                <path
                  key={`${edge.from}-${edge.to}-${edge.type}-${index}`}
                  className={css.edgePath}
                  stroke={color}
                  markerEnd={`url(#arrow-${EDGE_META[edge.type] ? edge.type : 'default'})`}
                  d={d}
                />
              )
            })}
          </svg>

          {visibleNodes.map((node) => {
            const position = layout.positions.get(node.id)
            if (!position) return null
            const meta = KIND_META[node.kind]
              ?? { label: node.kind, color: '#81858c', cls: 'kDefault' }
            return (
              <button
                key={node.id}
                type="button"
                className={`${css.node} ${selected?.id === node.id ? css.nodeSelected : ''}`}
                style={{ left: position.x, top: position.y, width: NODE_W, height: NODE_H, borderTopColor: meta.color }}
                onClick={() =>{  setSelected(node) }}
                onDoubleClick={() => onOpen?.(node)}
              >
                <span className={css.nodeHead}>
                  <span className={css.nodeKind} style={{ background: `${meta.color}22`, color: meta.color }}>
                    {meta.label}
                  </span>
                  <span className={css.nodeId}>{node.id}</span>
                </span>
                <span className={css.nodeLabel}>{node.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {selected !== null ? (
        <aside className={css.detail} aria-label="节点详情">
          <div className={css.detailHead}>
            <span className={css.nodeKind} style={{
              background: `${detailMeta.color}22`,
              color: detailMeta.color,
            }}>
              {detailMeta.label}
            </span>
            <span className={css.nodeId}>{selected.id}</span>
            <button type="button" className={css.detailClose} onClick={() =>{  setSelected(null) }} aria-label="关闭">×</button>
          </div>
          <div className={css.detailBody}>{selected.label}</div>
          <div className={css.detailMeta}>
            <span>状态</span><span>{selected.status}</span>
            {Object.entries(selected.meta ?? {}).map(([key, value]) => (
              <><span key={`${key}-k`}>{key}</span><span key={`${key}-v`}>{String(value ?? '—')}</span></>
            ))}
          </div>
        </aside>
      ) : null}
    </div>
  )
}

/**
 * 分层布局（移植 ARTEX computeLayout）：
 * DFS 打断回边 → 最长路径分层 → barycenter 排序 → 列内居中。
 */
function computeLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): { positions: Map<string, { x: number; y: number }>; width: number; height: number } {
  const order = nodes.map(node => node.id)
  const idset = new Set(order)
  const valid = edges.filter(edge => idset.has(edge.from) && idset.has(edge.to))
  const key = (from: string, to: string): string => `${from}->${to}`

  const push = (map: Map<string, string[]>, k: string, v: string): void => {
    const list = map.get(k)
    if (list) list.push(v)
    else map.set(k, [v])
  }

  const out = new Map<string, string[]>()
  for (const edge of valid) push(out, edge.from, edge.to)

  // 1) DFS 检测回边
  const seen = new Map<string, 0 | 1 | 2>()
  const back = new Set<string>()
  for (const root of order) {
    if ((seen.get(root) ?? 0) !== 0) continue
    const stack: Array<{ u: string; i: number }> = [{ u: root, i: 0 }]
    seen.set(root, 1)
    while (stack.length > 0) {
      const top = stack.at(-1)
      if (top === undefined) break
      const neighbors = out.get(top.u) ?? []
      if (top.i >= neighbors.length) { seen.set(top.u, 2); stack.pop(); continue }
      const next = neighbors[top.i++]
      if (next === undefined) continue
      const state = seen.get(next) ?? 0
      if (state === 1) back.add(key(top.u, next))
      else if (state === 0) { seen.set(next, 1); stack.push({ u: next, i: 0 }) }
    }
  }

  // 2) 最长路径分层
  const dagSucc = new Map<string, string[]>()
  const indeg = new Map<string, number>(order.map(id => [id, 0]))
  for (const edge of valid) {
    if (back.has(key(edge.from, edge.to))) continue
    push(dagSucc, edge.from, edge.to)
    indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1)
  }
  const layer = new Map<string, number>(order.map(id => [id, 0]))
  const queue = order.filter(id => (indeg.get(id) ?? 0) === 0)
  for (let qi = 0; qi < queue.length; qi += 1) {
    const u = queue[qi]
    if (u === undefined) continue
    for (const v of dagSucc.get(u) ?? []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, (layer.get(u) ?? 0) + 1))
      const d = (indeg.get(v) ?? 0) - 1
      indeg.set(v, d)
      if (d === 0) queue.push(v)
    }
  }

  // 孤立节点（无任何入边/出边）不参与分层：它们会把 layer 0 撑成几百个节点，
  // 使画布高度达数万像素（实测 300 个观察节点 → 36336px）。
  // 按类型分到追加列：意图 → 观察 → 漏洞，保持可读的列宽。
  const connected = new Set<string>()
  for (const edge of valid) { connected.add(edge.from); connected.add(edge.to) }
  const kindOf = new Map(nodes.map(node => [node.id, node.kind]))
  const isolatedByKind = new Map<string, string[]>()
  for (const id of order) {
    if (connected.has(id)) continue
    const kind = kindOf.get(id) ?? 'observation'
    const list = isolatedByKind.get(kind)
    if (list) list.push(id)
    else isolatedByKind.set(kind, [id])
  }

  let maxLayer = Math.max(0, ...layer.values())
  const columns: string[][] = Array.from({ length: maxLayer + 1 }, () => [])
  for (const id of order) {
    if (!connected.has(id)) continue
    columns[layer.get(id) ?? 0]?.push(id)
  }
  for (const kind of ['intent', 'observation', 'vulnerability']) {
    const list = isolatedByKind.get(kind)
    if (!list || list.length === 0) continue
    maxLayer += 1
    columns.push(list)
  }

  /**
   * 分列拆分：某一层节点过多时（实测有一次 30+ 个意图挤在同一列，
   * 该列高 3960px，其它列只有 2~3 个节点），把溢出部分推到新增的「附加列」。
   * 这样整张图接近方形而不是一条竖线，跨列连线也变短、不再糊成一片。
   */
  const MAX_PER_COLUMN = 7
  for (let c = 0; c < columns.length; c += 1) {
    const ids = columns[c]
    if (ids === undefined || ids.length <= MAX_PER_COLUMN) continue
    const overflow = ids.splice(MAX_PER_COLUMN)
    // 附加列插到当前列后面，保持原有层序（先看本层，再看溢出）
    columns.splice(c + 1, 0, overflow)
    c += 1
  }

  // 3) barycenter 双向扫描
  const colIndexOf = new Map<string, number>()
  columns.forEach((ids, c) =>{  ids.forEach(id => colIndexOf.set(id, c)) })
  const neighbors = new Map<string, string[]>()
  for (const edge of valid) {
    const cs = colIndexOf.get(edge.from)
    const cd = colIndexOf.get(edge.to)
    if (cs === undefined || cd === undefined || Math.abs(cs - cd) !== 1) continue
    push(neighbors, edge.from, edge.to)
    push(neighbors, edge.to, edge.from)
  }
  const sweep = (dir: 1 | -1): void => {
    const start = dir === 1 ? 1 : columns.length - 2
    const end = dir === 1 ? columns.length : -1
    for (let c = start; c !== end; c += dir) {
      const ref = c - dir
      const refColumn = columns[ref]
      if (refColumn === undefined) continue
      const refIndex = new Map(refColumn.map((id, i) => [id, i]))
      const scored = (columns[c] ?? []).map((id, i) => {
        const mapped = (neighbors.get(id) ?? [])
          .map(nid => refIndex.get(nid))
          .filter((value): value is number => value !== undefined)
        const bary = mapped.length > 0 ? mapped.reduce((a, b) => a + b, 0) / mapped.length : i
        return { id, bary, i }
      })
      scored.sort((a, b) => a.bary - b.bary || a.i - b.i)
      columns[c] = scored.map(entry => entry.id)
    }
  }
  for (let iter = 0; iter < 4; iter += 1) { sweep(1); sweep(-1) }

  // 4) 列内垂直居中
  const maxCount = Math.max(1, ...columns.map(column => column.length))
  const midline = ((maxCount - 1) * ROW_H) / 2
  const positions = new Map<string, { x: number; y: number }>()
  columns.forEach((ids, c) => {
    const startY = midline - ((ids.length - 1) * ROW_H) / 2
    ids.forEach((id, i) => positions.set(id, { x: c * COL_W + 24, y: startY + i * ROW_H + 24 }))
  })
  const width = Math.max(1, columns.length) * COL_W + 48
  const height = Math.max(1, maxCount) * ROW_H + 48
  return { positions, width, height }
}
