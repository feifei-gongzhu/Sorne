// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectWorkspaceMain } from '../src/client/WorkspaceV2.tsx'
import { zh, type ProjectTranslate } from '../src/client/locales.ts'

const dictionary: Record<string, string> = zh
const t: ProjectTranslate = (key, params) => (dictionary[key] ?? key).replace(/\{([^}]+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
const longTask = `确认资产与证据归属。${'这段完整任务说明只应出现在详情中。'.repeat(12)}`
const longGoal = `对授权系统进行安全评估。${'项目目标的完整内容保留在需求页。'.repeat(10)}`
const project = { id: 'PRJ-TEST', name: '授权测试项目', status: 'paused', created_at: '2026-01-01T00:00:00Z', channel_id: null }
const requirement = {
  id: 'REQ-PRJ-TEST-0001', project_id: 'PRJ-TEST', version: 1, goal: longGoal,
  scope: '仅测试已授权范围', deliverables: '提供可核对的报告', note: '',
  content_sha256: 'a'.repeat(64), created_at: '2026-01-01T00:00:00Z', created_by: 'user',
}
const intent = { id: 'I-TEST', question: longTask, status: 'running', requirement_version_id: requirement.id }
const entries = [
  {
    id: 'FE-1', feed_seq: 1, kind: 'state.changed', author_role: 'worker', author_actor_id: 'WORKER-aabbccddeeff',
    occurred_at: '2026-01-01T00:01:00Z', payload: { kind: 'attempt_leased' }, important: true,
    intent, attempt: { id: 'ATT-1', worker_id: 'WORKER-aabbccddeeff', status: 'running', intent_id: intent.id },
    links: [{ kind: 'intent', id: intent.id }],
  },
  {
    id: 'FE-2', feed_seq: 2, kind: 'observation.appended', author_role: 'worker', author_actor_id: 'WORKER-aabbccddeeff',
    occurred_at: '2026-01-01T00:02:00Z', payload: { statement: '已保存一条观察' }, important: true,
    intent, attempt: { id: 'ATT-1', worker_id: 'WORKER-aabbccddeeff', status: 'running', intent_id: intent.id },
    links: [{ kind: 'intent', id: intent.id }],
  },
  {
    id: 'FE-3', feed_seq: 3, kind: 'user.message', author_role: 'user', author_actor_id: null,
    occurred_at: '2026-01-01T00:03:00Z', payload: { content: '请保留证据来源' }, important: true,
    links: [],
  },
]

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubRequests(feedEntries: readonly unknown[] = entries): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    if (url === '/api/exploration/projects') return json({ projects: [project] })
    if (url === '/api/exploration/settings') return json({ models: { default: { model: 'demo' }, roles: {} }, runtime: { dataDir: null, autoRun: false } })
    if (url === '/api/exploration/settings/diagnostics') return json({ runs: {}, tools: {}, projection: {}, provider: {} })
    if (url === '/api/exploration/projects/PRJ-TEST') return json({ project, requirement })
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/feed?')) {
      const after = new URL(url, 'http://local.test').searchParams.get('after')
      return json({ entries: after === '0' ? feedEntries : [], scanned_through: feedEntries.length, has_more: false })
    }
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/read?')) return json({ unread: 0 })
    if (url === '/api/exploration/projects/PRJ-TEST/requirements') return json({ requirements: [requirement] })
    if (url.startsWith('/api/exploration/intents/I-TEST/chain?')) return json({ chain: null })
    if (url.startsWith('/api/exploration/intents/I-TEST?')) return json({ intent: { ...intent, kind: 'investigate', priority: 1, success_criteria: '保留证据' } })
    throw new Error(`Unexpected mocked request: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('exploration.projectId', project.id)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('project workbench activity', () => {
  it('groups task events into a compact card and keeps the full task in details', async () => {
    stubRequests()
    render(<ProjectWorkspaceMain t={t} />)

    const openTask = await screen.findByRole('button', { name: '查看任务详情' })
    expect(screen.queryByText(longTask)).toBeNull()
    expect(screen.queryByText(longGoal)).toBeNull()
    expect(screen.queryByText(/WORKER-aabbccddeeff/)).toBeNull()
    expect(screen.queryByLabelText('Worker 名单')).toBeNull()
    // 同角色连续进展被合并：不再逐条显示「2 条进展」，改为可展开的步骤条
    expect(screen.getAllByRole('button', { name: /内部已连续推进 2 步|2 条进展/ }).length).toBeGreaterThan(0)
    expect(screen.getAllByText('请保留证据来源').length).toBeGreaterThan(0)

    fireEvent.click(openTask)
    // 意图详情现在走整页视图：正文（含很长的任务描述）与「返回群聊」都在页面上，
    // 不再缩在 380px 侧栏里只露一小块。
    expect(await screen.findByText(longTask)).toBeTruthy()
    expect(screen.getByRole('button', { name: /返回群聊/ })).toBeTruthy()
    expect(screen.getByText('任务内容')).toBeTruthy()
    expect(screen.getByText('完成条件')).toBeTruthy()
  })

  it('keeps the create form empty and does not submit Enter during IME composition', async () => {
    const fetchMock = stubRequests()
    render(<ProjectWorkspaceMain t={t} />)
    await screen.findAllByText('授权测试项目')
    fireEvent.click(screen.getByRole('button', { name: '补充要求' }))
    const composer = screen.getByPlaceholderText('补充测试要求、范围说明或验收标准')
    fireEvent.change(composer, { target: { value: '补充说明' } })
    fireEvent.keyDown(composer, { key: 'Enter', isComposing: true })
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/messages') && init?.method === 'POST')).toBe(false)

    act(() => { window.dispatchEvent(new CustomEvent('exploration:create')) })
    expect(await screen.findByText('新建渗透测试项目')).toBeTruthy()
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('填写目标系统、测试目的和期望解决的问题').value).toBe('')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('填写获准的域名、IP、端口和环境；列明明确禁止的操作').value).toBe('')
    await waitFor(() =>{  expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/messages') && init?.method === 'POST')).toBe(false) })
  })
})

it('keeps group chat in chronological order (oldest on top, newest at the bottom)', async () => {
  stubRequests()
  render(<ProjectWorkspaceMain t={t} />)

  // IM 正序：不提供「最新在前」切换，最早的消息在上、最新的在下。
  const articles = await screen.findAllByRole('article')
  expect(articles.length).toBeGreaterThan(0)
  const times = articles
    .map(node => /\d{2}:\d{2}:\d{2}/.exec(node.textContent ?? '')?.[0] ?? null)
    .filter((value): value is string => value !== null)
  const sorted = [...times].sort()
  expect(times).toEqual(sorted)
  expect(screen.queryByRole('button', { name: '最新在前' })).toBeNull()
})

it('drops run lifecycle noise from the feed instead of collapsing it into a card', async () => {
  // V2 起 run.started/ended 这类生命周期事件整体不再展示（用户要求只留角色发言与产出），
  // 所以这里断言的是「噪声被过滤」，而不是旧实现里的「折成一张可展开卡片」。
  const noise = [1, 2, 3].map(index => ({
    id: `FE-N${index}`, feed_seq: index, kind: index < 3 ? 'run.started' : 'run.ended',
    author_role: 'orchestrator', author_actor_id: null,
    occurred_at: `2026-01-01T00:0${index}:00Z`, payload: { role: 'orchestrator' }, important: false, links: [],
  }))
  const latest = {
    id: 'FE-U2', feed_seq: 4, kind: 'user.message', author_role: 'user', author_actor_id: null,
    occurred_at: '2026-01-01T00:04:00Z', payload: { content: '最新一条用户消息' }, important: true, links: [],
  }
  stubRequests([...noise, latest])
  render(<ProjectWorkspaceMain t={t} />)

  const articles = await screen.findAllByRole('article')
  expect(articles).toHaveLength(1)
  expect(articles[0]?.textContent).toContain('最新一条用户消息')
  // 生命周期噪声不出现在 feed 卡片里，也没有「同类记录」折叠卡
  const feedArticles = screen.getAllByRole('article')
  expect(feedArticles.some(article => article.textContent?.includes('协调者已开始工作'))).toBe(false)
  expect(screen.queryAllByText(/条同类记录/)).toHaveLength(0)
})

it('renders feed entries as role chat bubbles with an avatar and author name', async () => {
  const speaker = {
    id: 'FE-C1', feed_seq: 1, kind: 'decision.recorded', author_role: null,
    author_actor_id: null, occurred_at: '2026-01-01T00:01:00Z',
    payload: { rationale: '采纳 WR-0928：证据扎实，结该意图。核对：判据一重锚——CAP-42595 携 SID 7kce5r7aqbajrfltjhntfo28f5 GET /general/system/user/ 返回 200/5349B/sha ed3e38d1，title=用户管理，左侧九项菜单齐全。' }, important: false, links: [],
  }
  const workerLine = {
    id: 'FE-C2', feed_seq: 2, kind: 'observation.appended', author_role: 'worker',
    author_actor_id: null, occurred_at: '2026-01-01T00:02:00Z',
    payload: { statement: '匿名取数成功，返回 19 条会议记录' }, important: false, links: [],
  }
  const mine = {
    id: 'FE-C3', feed_seq: 3, kind: 'user.message', author_role: 'user',
    author_actor_id: null, occurred_at: '2026-01-01T00:03:00Z',
    payload: { content: '查一下技术栈漏洞' }, important: true, links: [],
  }
  stubRequests([speaker, workerLine, mine])
  render(<ProjectWorkspaceMain t={t} />)

  // 三条发言各自一张会话卡（article），且都带头像
  const rows = await screen.findAllByRole('article')
  expect(rows.length).toBeGreaterThanOrEqual(3)
  // 作者名按角色推导：decision.recorded 归属规划者，不是「系统」
  expect(screen.getAllByText('规划者').length).toBeGreaterThan(0)
  expect(screen.getAllByText('执行者').length).toBeGreaterThan(0)
  expect(screen.getAllByText('你').length).toBeGreaterThan(0)
  // 正文气泡在会话卡内
  // 群聊式：气泡只说一句话，不把决定全文灌进来
  // 长决定不应直接铺在气泡里：只在「展开详细内容」后才可见。
  // （右侧检视面板的"最近动态"仍会显示摘要，所以断言限定在 article 内。）
  const feedTexts = screen.getAllByRole('article').map(node => node.textContent ?? '')
  expect(feedTexts.some(text => text.includes('CAP-42595'))).toBe(false)
  // 胶囊附件卡：收起态带「点击展开」提示
  expect(screen.getAllByRole('button', { name: /点击展开/ }).length).toBeGreaterThan(0)
  expect(screen.getAllByText(/已处理|已提交一轮协调决定/).length).toBeGreaterThan(0)
  expect(screen.getByText(/写回一条观察/)).toBeTruthy()
})

it('keeps long content behind a compact attachment pill that expands on click', async () => {
  const long = 'LONG_BODY_MARKER_' + 'x'.repeat(200)
  stubRequests([{
    id: 'FE-P1', feed_seq: 1, kind: 'decision.recorded', author_role: null,
    author_actor_id: null, occurred_at: '2026-01-01T00:01:00Z',
    payload: { rationale: `采纳 WR-0928：证据扎实。${long}` }, important: false, links: [],
  }])
  render(<ProjectWorkspaceMain t={t} />)

  const pill = await screen.findByRole('button', { name: /点击展开/ })
  expect(pill.getAttribute('aria-expanded')).toBe('false')
  // 收起态：正文不在胶囊展开区里（右侧检视面板的摘要另算）
  const bodyText = () => Array.from(document.querySelectorAll('pre')).map(node => node.textContent ?? '').join('')
  expect(bodyText()).not.toContain('LONG_BODY_MARKER_')

  fireEvent.click(pill)
  // 展开态：出现复制/收起按钮与正文
  expect(await screen.findByRole('button', { name: '复制内容' })).toBeTruthy()
  expect(bodyText()).toContain('LONG_BODY_MARKER_')
  const collapse = screen.getAllByRole('button', { name: /收起/ })
  fireEvent.click(collapse[collapse.length - 1] as HTMLElement)
  await waitFor(() =>{  expect(bodyText()).not.toContain('LONG_BODY_MARKER_') })
})

it('shows group and role panels only on the activity view', async () => {
  vi.stubGlobal('fetch', stubRequests())
  render(<ProjectWorkspaceMain t={t} />)

  // 动态视图：群组 + 群内角色成员 + 右侧角色拓扑都在
  expect(await screen.findByText('协同群组')).toBeTruthy()
  expect(screen.getByText('群内角色成员')).toBeTruthy()
  expect(screen.getByText('角色拓扑')).toBeTruthy()

  // 切到资产：两条协调侧栏应当整体消失，把宽度让给资产树
  fireEvent.click(screen.getByRole('button', { name: '资产' }))
  await waitFor(() =>{  expect(screen.queryByText('协同群组')).toBeNull() })
  expect(screen.queryByText('群内角色成员')).toBeNull()
  expect(screen.queryByText('角色拓扑')).toBeNull()

  // 回到动态：侧栏恢复
  fireEvent.click(screen.getByRole('button', { name: '动态' }))
  expect(await screen.findByText('协同群组')).toBeTruthy()
})

it('renders the redesigned asset tree with selectable rows and detail cards', async () => {
  const treeRoot = {
    id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn', parent_asset_id: null,
    original_input: null, path: [], depth: 0, groups: {},
    children: [{ id: 'A-0005', asset_type: 'product', canonical_key: '通达OA', parent_asset_id: 'A-0002', original_input: null, path: [], depth: 1, groups: {}, children: [], tasks: [], counts: { children: 0, open_tasks: 0, tasks: 0, resources: 0, relations: 0 }, aliases: [] }],
    tasks: [], counts: { children: 1, open_tasks: 1, tasks: 1, resources: 0, relations: 0 }, aliases: [],
  }
  const detail = {
    asset: { id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn', original_input: null, created_at: '2026-01-01T00:00:00Z' },
    path: [{ id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn' }],
    children: [{ id: 'A-0005', asset_type: 'product', canonical_key: '通达OA' }],
    aliases: [], resources: [], relations: [],
    facts: [{ id: 'F-1', fact_kind: 'alias', fact_value: 'oa.jou.edu.cn:80', source_ref: 'O-0001', created_at: '2026-01-01T00:00:00Z' }],
    tasks: [{ id: 'I-1', question: '核对入口', kind: 'investigate', status: 'proposed', priority: 1, open: true }],
    evidence_observations: [], migration_review: null,
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url === '/api/exploration/projects') return json({ projects: [project] })
    if (url === '/api/exploration/settings') return json({ models: { default: { model: 'demo' }, roles: {} }, runtime: { dataDir: null, autoRun: false } })
    if (url === '/api/exploration/settings/diagnostics') return json({ runs: {}, tools: {}, projection: {}, provider: {} })
    if (url === '/api/exploration/projects/PRJ-TEST') return json({ project, requirement })
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/feed?')) return json({ entries: [], scanned_through: 0, has_more: false })
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/read?')) return json({ unread: 0 })
    if (url === '/api/exploration/projects/PRJ-TEST/requirements') return json({ requirements: [requirement] })
    if (url === '/api/exploration/projects/PRJ-TEST/asset-tree') {
      return json({ project: { id: 'PRJ-TEST', name: project.name, status: project.status }, stats: { nodes: 2, merged: 0, roots: 1, open_tasks: 1 }, truncated: false, roots: [treeRoot] })
    }
    if (url === '/api/exploration/projects/PRJ-TEST/assets/A-0002') return json(detail)
    throw new Error(`Unexpected mocked request: ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<ProjectWorkspaceMain t={t} />)

  fireEvent.click(await screen.findByRole('button', { name: '资产' }))
  expect((await screen.findAllByText('http://oa.jou.edu.cn')).length).toBeGreaterThan(0)
  expect(screen.getAllByText('主机').length).toBeGreaterThan(0)
  // V2 的徽标只显示数字（任务数），文案由 title/上下文承载
  expect(screen.getAllByText('1').length).toBeGreaterThan(0)

  fireEvent.click(screen.getAllByText('http://oa.jou.edu.cn', { selector: 'span' })[0]!)
  expect(await screen.findByText('追加事实（1）')).toBeTruthy()
  expect(screen.getByText('oa.jou.edu.cn:80')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: '通达OA' }).length).toBeGreaterThan(0)
})


it('keeps the first feed page visible instead of resetting it after project selection', async () => {
  const fetchMock = stubRequests()
  render(<ProjectWorkspaceMain t={t} />)

  // 首次拉取即应有内容且不会被随后的项目隔离 effect 清空。
  expect((await screen.findAllByText('请保留证据来源')).length).toBeGreaterThan(0)
  // 等待若干轮轮询周期后再确认仍可见（竞态通常发生在首帧）。
  await new Promise(resolve => setTimeout(resolve, 120))
  expect(screen.getAllByText('请保留证据来源').length).toBeGreaterThan(0)
  expect(screen.queryByText(/暂无进展/)).toBeNull()
  expect(fetchMock).toHaveBeenCalled()
})

it('splits an observation-length asset key into name plus a short note', async () => {
  // 复刻真实数据形态：worker 把整段观察结论写进了 canonical_key。
  const longKey = 'http://oa.jou.edu.cn/inc/attach.php (通达OA 附件下载端点: 匿名请求恒在读取参数前 session 短路→200/2481B 「用户未登录」页, ATTACHMENT_ID/ATTACHMENT_NAME 等 7 种参数形态均零偏离)'
  const treeRoot = {
    id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn', parent_asset_id: null,
    original_input: null, path: [], depth: 0, groups: {},
    children: [
      { id: 'A-0395', asset_type: 'entry', canonical_key: 'http://oa.jou.edu.cn/inc/zip.php', parent_asset_id: 'A-0002', original_input: null, path: [], depth: 1, groups: {}, children: [], tasks: [], counts: { children: 0, open_tasks: 0, tasks: 0, resources: 0, relations: 0 }, aliases: [] },
      { id: 'A-0396', asset_type: 'entry', canonical_key: longKey, parent_asset_id: 'A-0002', original_input: null, path: [], depth: 1, groups: {}, children: [], tasks: [], counts: { children: 0, open_tasks: 0, tasks: 0, resources: 0, relations: 0 }, aliases: [] },
    ],
    tasks: [], counts: { children: 2, open_tasks: 0, tasks: 0, resources: 0, relations: 0 }, aliases: [],
  }
  const detail = {
    asset: { id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn', original_input: null, created_at: '2026-01-01T00:00:00Z' },
    path: [{ id: 'A-0002', asset_type: 'host', canonical_key: 'http://oa.jou.edu.cn' }],
    children: [], aliases: [], resources: [], relations: [], facts: [],
    tasks: [], evidence_observations: [], migration_review: null,
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url === '/api/exploration/projects') return json({ projects: [project] })
    if (url === '/api/exploration/settings') return json({ models: { default: { model: 'demo' }, roles: {} }, runtime: { dataDir: null, autoRun: false } })
    if (url === '/api/exploration/settings/diagnostics') return json({ runs: {}, tools: {}, projection: {}, provider: {} })
    if (url === '/api/exploration/projects/PRJ-TEST') return json({ project, requirement })
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/feed?')) return json({ entries: [], scanned_through: 0, has_more: false })
    if (url.startsWith('/api/exploration/projects/PRJ-TEST/read?')) return json({ unread: 0 })
    if (url === '/api/exploration/projects/PRJ-TEST/requirements') return json({ requirements: [requirement] })
    if (url === '/api/exploration/projects/PRJ-TEST/asset-tree') {
      return json({ project: { id: 'PRJ-TEST', name: project.name, status: project.status }, stats: { nodes: 3, merged: 0, roots: 1, open_tasks: 0 }, truncated: false, roots: [treeRoot] })
    }
    if (url === '/api/exploration/projects/PRJ-TEST/assets/A-0002') return json(detail)
    throw new Error(`Unexpected mocked request: ${url}`)
  }))
  render(<ProjectWorkspaceMain t={t} />)

  fireEvent.click(await screen.findByRole('button', { name: '资产' }))
  // 根节点默认展开；确认两个入口子节点可见
  await screen.findAllByText('http://oa.jou.edu.cn')
  // 树行只展示干净短路径（不重复协议主机、不把长段括号备注铺成文字墙），完整串保留在 title 中。
  const plainPieces = Array.from(document.querySelectorAll('span')).filter(el => el.children.length === 0)
  const pathPiece = plainPieces.find(el => el.textContent === '/inc/attach.php')
  expect(pathPiece).toBeTruthy()
  // 关键：整段带括号的长串不会再作为一个元素出现在树里
  expect(plainPieces.some(el => (el.textContent ?? '').includes('attach.php (通达OA'))).toBe(false)
  // 概览卡把技术栈/入口压成标签
  expect(screen.getAllByText('入口', { selector: 'span' }).length).toBeGreaterThan(0)
})
