import test from 'node:test'
import assert from 'node:assert/strict'

import { collapseStatusRuns, filterLowValueEntries, groupTimelineEntries } from '../src/client/timeline.ts'

function statusEntry(id, feedSeq, kind, important = false) {
  return {
    id,
    feed_seq: feedSeq,
    occurred_at: new Date(feedSeq * 1000).toISOString(),
    kind,
    author_role: 'orchestrator',
    important,
  }
}

function entry(id, feedSeq, intentId = null, attemptIntentId = null) {
  return {
    id,
    feed_seq: feedSeq,
    occurred_at: new Date(feedSeq * 1000).toISOString(),
    kind: 'observation.appended',
    author_role: 'worker',
    ...(intentId === null ? {} : { intent: { id: intentId, question: `full task ${intentId}`, status: 'running', requirement_version_id: null } }),
    ...(attemptIntentId === null ? {} : { attempt: { id: `ATT-${id}`, worker_id: 'worker-1', status: 'running', intent_id: attemptIntentId } }),
  }
}

test('timeline groups repeated task events but keeps every source event', () => {
  const rows = [entry('E1', 1, 'I1'), entry('E2', 2, 'I2'), entry('E3', 3, null, 'I1')]
  const groups = groupTimelineEntries(rows)
  assert.deepEqual(groups.map((group) => [group.key, group.entries.map((row) => row.id)]), [
    ['intent:I2', ['E2']],
    ['intent:I1', ['E1', 'E3']],
  ])
  assert.equal(groups[1].latest.id, 'E3')
  assert.deepEqual(rows.map((row) => row.id), ['E1', 'E2', 'E3'], 'projection does not reorder the source array')
})

test('unanchored feed events remain independent cards', () => {
  const groups = groupTimelineEntries([entry('E1', 1), entry('E2', 2)])
  assert.deepEqual(groups.map((group) => group.key), ['event:E1', 'event:E2'])
  assert.ok(groups.every((group) => group.intent_id === null && group.entries.length === 1))
})

test('collapseStatusRuns merges consecutive low-signal status events', () => {
  const groups = collapseStatusRuns(groupTimelineEntries([
    statusEntry('S1', 1, 'run.started'),
    statusEntry('S2', 2, 'run.ended'),
    entry('D1', 3),
    statusEntry('S3', 4, 'run.started'),
  ]))
  assert.deepEqual(groups.map((group) => group.collapsed ?? null), ['role-activity', null, null])
  assert.deepEqual(groups[0].entries.map((row) => row.id), ['S1', 'S2'])
  assert.equal(groups[0].latest.id, 'S2')
})

test('collapseStatusRuns keeps important or isolated status events as normal cards', () => {
  const groups = collapseStatusRuns(groupTimelineEntries([
    statusEntry('S1', 1, 'state.changed', true),
    statusEntry('S2', 2, 'state.changed', true),
    statusEntry('S3', 3, 'message.handled'),
  ]))
  assert.equal(groups.length, 3)
  assert.ok(groups.every((group) => group.collapsed === undefined))
})

test('filterLowValueEntries keeps only role speech and work output', () => {
  const row = (id, seq, kind) => ({
    id, feed_seq: seq, occurred_at: new Date(seq * 1000).toISOString(),
    kind, author_role: 'worker', payload: {},
  })
  const groups = groupTimelineEntries([
    row('E1', 1, 'evidence.captured'),   // 技术流水：隐藏
    row('E2', 2, 'resource.changed'),    // 技术流水：隐藏
    row('E3', 3, 'observation.appended'), // 角色产出：保留
    row('E4', 4, 'run.started'),          // 状态抖动：隐藏
    row('E5', 5, 'system.event'),         // 系统内部：隐藏
  ])
  const kept = filterLowValueEntries(groups)
  assert.deepEqual(kept.map((group) => group.latest.id), ['E3'])
})

test('plan.received is treated as noise (no role, no content, one per planner round)', () => {
  const row = (id, seq, kind) => ({
    id, feed_seq: seq, occurred_at: new Date(seq * 1000).toISOString(),
    kind, author_role: null, payload: {},
  })
  const groups = groupTimelineEntries([
    row('P1', 1, 'plan.received'),
    row('P2', 2, 'plan.received'),
    row('D1', 3, 'decision.recorded'), // 真正的规划产出：保留
  ])
  const kept = filterLowValueEntries(groups)
  assert.deepEqual(kept.map((group) => group.latest.id), ['D1'], '规划已保存不应进入主活动流')
})
