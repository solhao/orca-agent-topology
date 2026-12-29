import { assert, test } from 'orca/testing'
import type { SessionDetailResponse, TopologySnapshot } from '../protocol.ts'
import { createDetailFeed, createSnapshotFeed } from './refresh.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function snapshot(generatedAt: number, focusedAgentId: string): TopologySnapshot {
  return {
    generatedAt, focusedAgentId, focusedWorkspaceId: null,
    projects: [], workspaces: [], agents: [], warnings: [], timeline: [],
    counts: { projects: 0, workspaces: 0, liveAgents: 0, history: 0, done: 0, working: 0, attention: 0 }
  }
}

test('initial read, pushes and pending selection share one snapshot order', async () => {
  let pending = deferred<TopologySnapshot>()
  let selecting = true
  const applied: (TopologySnapshot | Error)[] = []
  const busy: boolean[] = []
  const feed = createSnapshotFeed(
    () => pending.promise, next => applied.push(next), () => selecting, value => busy.push(value)
  )
  const initial = feed.refresh()
  await feed.refresh()
  feed.push(snapshot(2, 'first'))
  const latest = snapshot(2, 'second')
  feed.push(latest)
  feed.push(snapshot(1, 'older'))
  pending.resolve(snapshot(2, 'before pushes'))
  await initial
  assert.deepEqual(busy, [true, false])
  assert.deepEqual(applied, [])
  selecting = false
  assert.equal(feed.flush(), true)
  assert.deepEqual(applied, [latest])

  pending = deferred<TopologySnapshot>()
  const refreshing = feed.refresh()
  selecting = true
  feed.push(snapshot(3, 'deferred'))
  selecting = false
  const current = snapshot(4, 'delivered before selectionchange')
  feed.push(current)
  pending.reject(new Error('old request'))
  await refreshing
  assert.equal(feed.flush(), false)
  assert.deepEqual(applied, [latest, current])
})

const agent = { id: 'a', sessionId: 'native-a', orcaSessionId: 'orca-a' }

function detail(text: string): SessionDetailResponse {
  return {
    agentId: agent.id, sessionId: agent.sessionId, orcaSessionId: agent.orcaSessionId,
    modelName: null, effort: null, source: 'journal',
    items: [{ id: 'item', kind: 'assistant', timestamp: 1, text, truncated: false }]
  }
}

test('a burst of pushes delivers the in-flight result and queues just one trailing read', async () => {
  const first = deferred<SessionDetailResponse>()
  const second = deferred<SessionDetailResponse>()
  const updates: string[] = []
  let reads = 0
  const feed = createDetailFeed(
    () => ++reads === 1 ? first.promise : second.promise,
    () => updates.push(feed.current!.detail!.items[0]!.text),
    () => true
  )
  feed.select(agent)
  const loading = feed.refresh()
  for (let i = 0; i < 8; i++) {
    assert.equal(feed.select({ ...agent }), false)
    await feed.refresh(true)
  }
  assert.equal(reads, 1)
  first.resolve(detail('first'))
  await first.promise
  assert.deepEqual(updates, ['first'])
  await feed.refresh() // a periodic poll must not queue another read
  second.resolve(detail('other'))
  await loading
  assert.equal(reads, 2)
  assert.deepEqual(updates, ['first', 'other'])
})

test('switching A → B → A discards stale successes, failures and queued reads', async () => {
  const first = deferred<SessionDetailResponse>()
  const second = deferred<SessionDetailResponse>()
  let reads = 0
  let updates = 0
  const feed = createDetailFeed(
    () => [first.promise, second.promise, Promise.resolve(detail('current'))][reads++]!,
    () => { updates++ },
    () => true
  )
  feed.select(agent)
  const a = feed.refresh()
  await feed.refresh(true)
  feed.select({ ...agent, orcaSessionId: 'orca-b' })
  const b = feed.refresh()
  feed.select(agent)
  await feed.refresh()
  first.resolve(detail('stale'))
  second.reject(new Error('stale'))
  await Promise.all([a, b])
  assert.equal(reads, 3)
  assert.equal(updates, 1)
  assert.equal(feed.current?.failed, false)
  assert.deepEqual(feed.current?.detail, detail('current'))
})

test('failed refresh preserves messages; recovery clears the warning even with identical content', async () => {
  let fail = false
  let updates = 0
  const feed = createDetailFeed(async () => {
    if (fail) throw new Error('offline')
    return detail('cached')
  }, () => { updates++ }, () => true)
  feed.select(agent)
  await feed.refresh()
  await feed.refresh()
  fail = true
  await feed.refresh()
  assert.equal(feed.current?.failed, true)
  assert.deepEqual(feed.current?.detail, detail('cached'))
  fail = false
  await feed.refresh()
  assert.equal(feed.current?.failed, false)
  assert.equal(updates, 3)
})

test('a click during startup queues one fresh scan and overrides a stale text selection', async () => {
  const first = deferred<TopologySnapshot>()
  const applied: (TopologySnapshot | Error)[] = []
  const busy: boolean[] = []
  let calls = 0
  const current = snapshot(3, 'current')
  const feed = createSnapshotFeed(async () => ++calls === 1 ? first.promise : current,
    change => applied.push(change), () => true, value => busy.push(value))
  const initial = feed.refresh()
  for (let i = 0; i < 6; i++) await feed.refresh(true)
  feed.push(snapshot(2, 'pending'))
  first.resolve(snapshot(1, 'old'))
  await initial
  assert.equal(calls, 2)
  assert.deepEqual(busy, [true, false])
  assert.deepEqual(applied, [current])
  assert.equal(feed.flush(), false)
})

test('a missed push is recovered and a late sync cannot undo a manual refresh', async () => {
  const slow = deferred<TopologySnapshot>()
  const applied: (TopologySnapshot | Error)[] = []
  const current = snapshot(4, 'manual')
  const feed = createSnapshotFeed(async () => current, change => applied.push(change), () => false, () => {})
  const missed = snapshot(2, 'missed')
  await feed.reconcile(async since => since === 0 ? missed : null)
  const sync = feed.reconcile(since => {
    assert.equal(since, 2)
    return slow.promise
  })
  await feed.refresh(true)
  slow.resolve(snapshot(3, 'stale'))
  await sync
  assert.deepEqual(applied, [missed, current])
})

test('a late child read cannot land in its sibling or parent; paging survives a live tail update', async () => {
  const slow = deferred<SessionDetailResponse>()
  const feed = createDetailFeed(async input => {
    if (input.child?.id === 'a') return slow.promise
    if (!input.child) return detail('parent')
    if (input.before) return { ...detail('older'), items: [{ ...detail('older').items[0]!, id: 'older' }] }
    return { ...detail('sibling'), before: 3 }
  }, () => {}, () => true)
  feed.select(agent, { id: 'a', epoch: '1' })
  const first = feed.refresh()
  feed.select(agent, { id: 'b', epoch: '1' })
  await feed.refresh()
  await feed.refresh(false, true)
  await feed.refresh()
  assert.deepEqual(feed.current?.detail?.items.map(i => i.text), ['older', 'sibling'])
  feed.select(agent)
  await feed.refresh()
  slow.resolve(detail('late child'))
  await first
  assert.deepEqual(feed.current?.detail?.items.map(i => i.text), ['parent'])
})
