import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildTopologyGraph,
  collectLineageIds,
  computeEdgePath,
  eventsForNode,
  navigateGraphKey,
  resolveDefaultSelection,
  resolveFocusSelection,
  shortModelName
} from './model.ts'
import type { TopologySnapshot } from './protocol.ts'
import * as main from './worker.ts'
import { matchFocus } from './agents.ts'

// Even a mock host runs the worker's own Node code. Never consult a real profile in tests.
process.env.ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB = '1'

const READ_ONLY_CAPABILITIES = ['workspace:read', 'agent:read', 'history:read', 'storage:own']

function buildSampleHost() {
  return mockHost({
    capabilities: READ_ONLY_CAPABILITIES,
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-a',
        branch: 'feat/cache',
        displayName: 'fix-cache',
        terminals: [{ id: 'term-1', title: 'Codex' }]
      },
      'project.list': {
        projects: [
          {
            id: 'proj-demo',
            name: 'demo-app',
            kind: 'git',
            hostId: 'local',
            path: 'fixtures/demo-app'
          },
          {
            id: 'proj-chat',
            name: 'chat',
            kind: 'folder',
            hostId: 'local',
            path: 'fixtures/chat'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-a',
            kind: 'worktree',
            name: 'fix-cache',
            project: 'demo-app',
            projectId: 'proj-demo',
            path: 'fixtures/trees/demo-app/fix-cache',
            branch: 'feat/cache',
            hostId: 'local',
            status: {
              state: 'working',
              unread: false,
              terminalCount: 1,
              lastActivityAt: 1_700_000_010_000
            }
          },
          {
            id: 'ws-b',
            kind: 'folder',
            name: 'chat',
            project: 'chat',
            projectId: 'proj-chat',
            path: 'fixtures/chat',
            branch: null,
            hostId: 'local',
            status: {
              state: 'inactive',
              unread: false,
              terminalCount: 0,
              lastActivityAt: null
            }
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-1',
            title: '示例任务 A',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 1_700_000_000_000,
            sessionId: 'sess-1',
            task: { title: '验证示例结果' }
          }
        ]
      },
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'sess-1',
            agent: 'codex',
            title: '示例任务 A',
            workspaceId: 'ws-a',
            hostId: 'local',
            branch: 'feat/cache',
            createdAt: 1_699_999_500_000,
            updatedAt: 1_700_000_005_000,
            messageCount: 12,
            totalTokens: 42_500,
            running: true
          },
          {
            sessionId: 'sess-old',
            agent: 'claude',
            title: '示例历史会话',
            workspaceId: 'ws-a',
            hostId: 'local',
            branch: 'main',
            createdAt: 1_699_900_000_000,
            updatedAt: 1_699_950_000_000,
            messageCount: 6,
            totalTokens: 8_100,
            running: false
          }
        ],
        truncated: false
      }
    }
  })
}

test('worker builds read-only topology snapshot with zero host refusals', async () => {
  const host = buildSampleHost()
  const worker = await mountWorker(main, { host })

  const snapshot = await worker.request('topology.snapshot')
  assert.equal(snapshot.focusedWorkspaceId, 'ws-a')
  assert.equal(snapshot.projects.length, 2)
  assert.equal(snapshot.workspaces.length, 2)
  assert.equal(snapshot.counts.working, 1)
  assert.equal(snapshot.counts.history, 1)

  const liveAgent = snapshot.agents.find((agent) => agent.sessionId === 'sess-1')
  assert.ok(liveAgent)
  assert.equal(liveAgent.agentKind, 'codex')
  assert.equal(liveAgent.messageCount, 12)
  assert.equal(liveAgent.totalTokens, 42_500)
  assert.equal(liveAgent.taskTitle, '验证示例结果')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker records status transitions, computes duration, and persists timeline', async () => {
  const host = buildSampleHost()
  const worker = await mountWorker(main, { host })
  await worker.request('topology.snapshot')

  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-a',
    workspaceListId: 'ws-a',
    paneKey: 'pane-1',
    terminalId: 'term-1',
    sessionId: 'sess-1',
    title: '示例任务 A',
    state: 'working',
    receivedAt: 1_700_000_000_000
  })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-a',
    workspaceListId: 'ws-a',
    paneKey: 'pane-1',
    terminalId: 'term-1',
    sessionId: 'sess-1',
    title: '示例任务 A',
    state: 'waiting',
    receivedAt: 1_700_000_030_000
  })

  const snapshot = await worker.request('topology.snapshot')
  assert.equal(snapshot.agents.find(a => a.sessionId === 'sess-1')?.state, 'attention')
  assert.equal(snapshot.timeline.length, 2)
  assert.equal(snapshot.timeline[1]?.state, 'attention')
  assert.equal(snapshot.timeline[1]?.previousState, 'working')
  assert.equal(snapshot.timeline[1]?.durationMs, 30_000)
  assert.equal(snapshot.timeline[1]?.projectId, 'proj-demo')

  await worker.deactivate()

  // Re-activating on the same storage restores persisted timeline events.
  const secondWorker = await mountWorker(main, { host })
  const restored = await secondWorker.request('topology.snapshot')
  assert.equal(restored.timeline.length, 2)
  assert.deepEqual(secondWorker.refusals, [])
  await secondWorker.deactivate()
})

test('topology graph preserves stable card ordering when agent state changes', () => {
  const baseSnapshot: TopologySnapshot = {
    generatedAt: 1_700_000_100_000,
    focusedWorkspaceId: 'ws-1',
    focusedAgentId: 'agent-second',
    projects: [
      { id: 'p-1', name: 'alpha', kind: 'git', hostId: 'local', path: 'fixtures/alpha', hidden: false }
    ],
    workspaces: [
      {
        id: 'ws-1',
        projectId: 'p-1',
        projectName: 'alpha',
        kind: 'worktree',
        name: 'main',
        path: 'fixtures/alpha',
        branch: 'main',
        hostId: 'local',
        focused: true,
        rawState: 'working',
        unread: false,
        terminalCount: 2,
        lastActivityAt: 1_700_000_090_000
      }
    ],
    agents: [
      {
        id: 'agent-first',
        workspaceId: 'ws-1',
        projectId: 'p-1',
        title: 'First Agent',
        agentKind: 'codex',
        modelName: 'example/demo-model-pro',
        effort: 'high',
        latestSummary: '已补完单测',
        terminalId: 't1',
        paneKey: 'pk1',
        sessionId: 's1',
        orcaSessionId: null,
        branch: 'main',
        state: 'done',
        rawState: 'done',
        outcome: 'success',
        stateStartedAt: 1_700_000_010_000,
        updatedAt: 1_700_000_050_000,
        createdAt: 1_700_000_000_000,
        taskTitle: null,
        messageCount: 4,
        totalTokens: 1200,
        isLive: true,
        isHistoryOnly: false,
        isFocusedSession: false,
        firstSeenAt: 1_700_000_000_000
      },
      {
        id: 'agent-second',
        workspaceId: 'ws-1',
        projectId: 'p-1',
        title: 'Second Agent',
        agentKind: 'claude',
        modelName: 'example-model',
        effort: null,
        latestSummary: '正在分析日志',
        terminalId: 't2',
        paneKey: 'pk2',
        sessionId: 's2',
        orcaSessionId: 'orca-s2',
        branch: 'main',
        state: 'working',
        rawState: 'working',
        outcome: null,
        stateStartedAt: 1_700_000_020_000,
        updatedAt: 1_700_000_090_000,
        createdAt: 1_700_000_020_000,
        taskTitle: null,
        messageCount: 8,
        totalTokens: 3200,
        isLive: true,
        isHistoryOnly: false,
        isFocusedSession: true,
        firstSeenAt: 1_700_000_020_000
      }
    ],
    timeline: [
      {
        id: 'e1',
        timestamp: 1_700_000_020_000,
        agentId: 'agent-second',
        agentTitle: 'Second Agent',
        agentKind: 'claude',
        workspaceId: 'ws-1',
        projectId: 'p-1',
        terminalId: 't2',
        paneKey: 'pk2',
        sessionId: 's2',
        state: 'working',
        rawState: 'working',
        previousState: null,
        durationMs: null,
        outcome: null,
        significant: true
      }
    ],
    counts: { working: 1, attention: 0, done: 1, history: 0, projects: 1, workspaces: 1, liveAgents: 2 },
    warnings: []
  }

  const beforeGraph = buildTopologyGraph(baseSnapshot, {
    filter: 'all',
    activeOnly: true,
    includeHistory: false
  })
  const beforeOrder = beforeGraph.columns[2].map((node) => node.id)
  assert.deepEqual(beforeOrder, ['agent:agent-first', 'agent:agent-second'])

  // Flip agent-second to attention and agent-first to working: card order must stay identical.
  const mutated: TopologySnapshot = {
    ...baseSnapshot,
    agents: baseSnapshot.agents.map((agent) =>
      agent.id === 'agent-first'
        ? { ...agent, state: 'working', rawState: 'working' }
        : { ...agent, state: 'attention', rawState: 'blocked' }
    )
  }
  const afterGraph = buildTopologyGraph(mutated, {
    filter: 'all',
    activeOnly: true,
    includeHistory: false
  })
  assert.deepEqual(
    afterGraph.columns[2].map((node) => node.id),
    beforeOrder
  )

  // Filtering keeps ancestor workspace and project as context nodes.
  const filtered = buildTopologyGraph(mutated, {
    filter: 'attention',
    activeOnly: true,
    includeHistory: false
  })
  assert.equal(filtered.columns[2].length, 1)
  assert.deepEqual(filtered.columns[0].map(node => node.id), ['project:p-1'])
  assert.deepEqual(filtered.columns[1].map(node => node.id), ['workspace:ws-1'])
  assert.equal(filtered.columns[1][0]?.counts.working, 0)

  // Lineage, keyboard navigation, timeline lookup and edge path.
  const lineage = collectLineageIds(beforeGraph, 'agent:agent-second')
  assert.ok(lineage.has('project:p-1') && lineage.has('workspace:ws-1') && lineage.has('agent:agent-second'))
  assert.equal(navigateGraphKey(beforeGraph, 'project:p-1', 'ArrowRight'), 'workspace:ws-1')
  assert.equal(navigateGraphKey(beforeGraph, 'workspace:ws-1', 'ArrowRight'), 'agent:agent-first')
  assert.equal(navigateGraphKey(beforeGraph, 'agent:agent-first', 'ArrowDown'), 'agent:agent-second')
  assert.equal(navigateGraphKey(beforeGraph, 'agent:agent-second', 'ArrowLeft'), 'workspace:ws-1')

  const secondNode = beforeGraph.nodeById.get('agent:agent-second')!
  assert.equal(eventsForNode(baseSnapshot, secondNode).length, 1)
  assert.deepEqual([...lineage].sort(), ['agent:agent-second', 'project:p-1', 'workspace:ws-1'])
  assert.equal(beforeGraph.edges.length, 3)
  assert.equal(filtered.edges.length, 2)
  assert.equal(resolveDefaultSelection(filtered, 'agent:agent-first'), 'agent:agent-second')

  // Focus selection tracks the exact focused agent first, then falls back to workspace.
  assert.equal(resolveFocusSelection(beforeGraph, 'ws-1', 'agent-second'), 'agent:agent-second')
  assert.equal(resolveFocusSelection(beforeGraph, 'ws-1', 'missing'), 'agent:agent-second')

  // Short model label.
  assert.equal(shortModelName('example/demo-model-pro'), 'demo-model-pro')
  assert.equal(shortModelName('example-model'), 'example-model')
})

test('adjacent columns use a shared trunk, pointing at the centre of each child', () => {
  const parent = { x: 10, y: 130, w: 108, h: 70 }
  const child = { x: 144, y: 130, w: 130, h: 70 }
  assert.equal(computeEdgePath(parent, child), 'M 118 165 H 144')
  assert.equal(
    computeEdgePath(parent, { ...child, y: 20 }),
    'M 118 165 H 124 Q 131 165 131 158 V 62 Q 131 55 138 55 H 144'
  )
  assert.equal(
    computeEdgePath(parent, { ...child, y: 2150 }),
    'M 118 165 H 124 Q 131 165 131 172 V 2178 Q 131 2185 138 2185 H 144'
  )
  assert.equal(
    computeEdgePath(parent, { ...child, y: 131 }),
    'M 118 165 H 130.5 Q 131 165 131 165.5 V 165.5 Q 131 166 131.5 166 H 144'
  )
})

test('compact project edges leave the bottom port and turn into workspace cards from the left', () => {
  const project = { x: 0, y: 0, w: 260, h: 36 }
  const workspace = { x: 26, y: 48, w: 90, h: 70 }
  assert.equal(computeEdgePath(project, workspace, true), 'M 10 36 V 76 Q 10 83 17 83 H 26')
  assert.equal(
    computeEdgePath({ ...project, y: 100 }, workspace, true),
    'M 10 136 V 90 Q 10 83 17 83 H 26'
  )
})

test('history, focus and keyboard navigation follow visible branches across workspaces', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  const live = snapshot.agents.find(a => a.isLive)!
  const second = { ...live, workspaceId: 'ws-b', projectId: 'proj-chat', id: 'other', isFocusedSession: false }
  snapshot.agents.push(second)
  const graph = buildTopologyGraph(snapshot, { filter: 'all', includeHistory: true, activeOnly: true })
  const history = graph.edges.find(edge => edge.isHistory)!
  assert.equal(history.fromId, 'workspace:ws-a')
  assert.deepEqual([...collectLineageIds(graph, 'agent:other')], [
    'agent:other', 'workspace:ws-b', 'project:proj-chat'
  ])
  assert.deepEqual([...collectLineageIds(graph, 'workspace:ws-a')].sort(), [
    'project:proj-demo', 'workspace:ws-a', history.toId, 'agent:' + live.id
  ].sort())
  assert.equal(navigateGraphKey(graph, 'agent:other', 'ArrowDown'), 'agent:' + live.id)
  assert.equal(navigateGraphKey(graph, history.toId, 'Home'), 'agent:other')
  assert.equal(navigateGraphKey(graph, 'agent:other', 'End'), history.toId)
  assert.equal(navigateGraphKey(graph, 'agent:other', 'ArrowUp'), null)
  const filtered = buildTopologyGraph(snapshot, { filter: 'working', includeHistory: true, activeOnly: true })
  assert.equal(filtered.edges.some(edge => edge.isHistory), false)
  assert.equal(resolveDefaultSelection(filtered, history.toId, 'ws-b', 'other'), 'agent:other')
  const empty = buildTopologyGraph(snapshot, { filter: 'attention', includeHistory: true, activeOnly: true })
  assert.equal(empty.edges.length, 0)
  assert.equal(resolveDefaultSelection(empty, 'agent:other'), null)
  assert.equal(navigateGraphKey(empty, null, 'Home'), null)
})

const change = {
  workspaceId: 'ws-a',
  paneKey: 'tab:pane',
  terminalId: 't1',
  sessionId: 'original',
  title: 'First',
  state: 'working',
  receivedAt: 1000
} as const

test('events arriving while storage is loading survive startup and shutdown', async () => {
  const host = buildSampleHost()
  let finish!: (result: { value: never[] }) => void
  host.respond('storage.get', () => new Promise(resolve => { finish = resolve }))
  const worker = await mountWorker(main, { host })
  const event = worker.emit('agent.status.changed', change)
  finish({ value: [] })
  await event
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(snapshot.timeline.length, 1)
  assert.equal(snapshot.timeline[0]?.sessionId, 'original')
})

test('partial events retain one identity; pane reuse starts a fresh timeline', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  await worker.request('topology.snapshot')
  await worker.emit('agent.status.changed', change)
  const pane = { workspaceId: 'ws-a', paneKey: change.paneKey, terminalId: 't1' }
  await worker.emit('agent.status.changed', { ...pane, state: 'waiting', receivedAt: 4000 })
  await worker.emit('agent.status.changed', { ...pane, sessionId: 'next', state: 'done', receivedAt: 5000 })
  const { timeline } = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(timeline[2]?.previousState, null)
  assert.equal(timeline[2]?.durationMs, null)
  assert.notEqual(timeline[2]?.agentTitle, 'First')
  assert.equal(timeline[0]?.agentId, timeline[1]?.agentId)
})

test('a reused terminal cannot transfer a failed outcome to a different session', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  await worker.emit('agent.status.changed', {
    ...change, terminalId: 'term-1', mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 1000 }
  })
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  const listed = agents.find(agent => agent.sessionId === 'sess-1')!
  assert.equal(listed.outcome, null)
  assert.equal(listed.paneKey, null)
})

test('two anonymous listings do not collapse into the first observation in their workspace', async () => {
  const host = buildSampleHost()
  const item = { terminalId: null, title: 'A', agent: 'codex', state: 'working', stateStartedAt: 1000 }
  host.respond('agents.list', { agents: [item, { ...item, title: 'B' }] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.deepEqual(agents.filter(a => a.title === 'A' || a.title === 'B').map(a => a.title), ['A', 'B'])
})

test('closed sessions become history instead of remaining live from a stale event', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', { agents: [] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', { ...change, sessionId: 'sess-old' })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(snapshot.agents.find(agent => agent.sessionId === 'sess-old')?.isHistoryOnly, true)
})

test('a sessionless listing on a reused terminal does not expose the previous journal', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', { agents: [
    { terminalId: 'shared', title: 'New', agent: 'codex', state: 'working', stateStartedAt: 3000 }
  ] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', {
    ...change, terminalId: 'shared', sessionId: 'sess-old', state: 'done'
  })
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  const current = agents.find(agent => agent.title === 'New')!
  assert.equal(current.sessionId, null)
  assert.equal(current.orcaSessionId, null)
  assert.equal(agents.find(agent => agent.sessionId === 'sess-old')?.isHistoryOnly, true)
})

test('a remote agent cannot address a local journal even with an identical native id', async () => {
  const host = buildSampleHost()
  host.respond('workspace.list', { workspaces: [{
    id: 'ws-a', name: 'remote', projectId: 'proj-demo', kind: 'worktree', path: 'fixtures/demo',
    branch: 'main', hostId: 'ssh:example'
  }], truncated: false })
  const worker = await mountWorker(main, { host })
  try {
    const { agents } = await worker.request('topology.snapshot')
    const remote = agents.find(agent => agent.terminalId === 'term-1')!
    assert.equal(remote.sessionId, null)
    assert.equal(remote.orcaSessionId, null)
    assert.equal(remote.totalTokens, null)
    assert.equal(agents.length, 1)
    await assert.rejects(worker.request('session.detail', {
      agentId: remote.id, sessionId: 'sess-1', orcaSessionId: null
    }))
  } finally {
    await worker.deactivate()
  }
})

test('detail reads require the exact agent/session pair from the latest snapshot', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  const { agents } = await worker.request('topology.snapshot')
  const agent = agents.find(a => a.sessionId === 'sess-1')!
  const query = { agentId: agent.id, sessionId: agent.sessionId, orcaSessionId: agent.orcaSessionId }
  const result = await worker.request('session.detail', query)
  try {
    await assert.rejects(worker.request('session.detail', { ...query, sessionId: 'sess-old' }))
    await assert.rejects(worker.request('session.detail', { ...query, orcaSessionId: 'other' }))
    await assert.rejects(worker.request('session.detail', { ...query, child: { id: 'unknown', epoch: 'current' } }))
  } finally {
    await worker.deactivate()
  }
  assert.deepEqual(result.items, [])
})

test('workspace ownership beats reused terminal and pane ids in the activity feed', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  await worker.request('topology.snapshot')
  await worker.emit('agent.status.changed', { ...change, terminalId: 'term-1', workspaceId: 'ws-b' })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  const graph = buildTopologyGraph(snapshot, { activeOnly: false, includeHistory: false, filter: 'all' })
  assert.equal(snapshot.timeline.length, 1)
  for (const id of ['workspace:ws-a', 'project:proj-demo']) {
    assert.equal(eventsForNode(snapshot, graph.nodeById.get(id)!).length, 0)
  }
})

test('empty workspaces do not count as matching agents in a state filter', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  snapshot.workspaces[1]!.rawState = 'permission'
  const graph = buildTopologyGraph(snapshot, { activeOnly: true, includeHistory: false, filter: 'attention' })
  assert.equal(snapshot.counts.attention, 0)
  assert.equal(graph.nodes.length, 0)
})

test('a focused workspace beyond the scan limit is read and the partial coverage is reported', async () => {
  const host = buildSampleHost()
  const workspaces = Array.from({ length: 50 }, (_, index) => ({
    id: 'w' + index, name: 'w' + index, projectId: 'p', kind: 'worktree', path: 'fixtures/w' + index,
    branch: 'main', hostId: 'local',
    status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: null }
  }))
  host.respond('workspace.readContext', { workspaceId: 'w49', displayName: 'w49', branch: 'main', terminals: [] })
  host.respond('workspace.list', { workspaces, truncated: false })
  host.respond('agents.list', { agents: [] })
  const worker = await mountWorker(main, { host })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(host.callsOf('agents.list').length, 48)
  assert.ok(host.callsOf('agents.list').some(params => (params as { workspaceId: string }).workspaceId === 'w49'))
  assert.ok(snapshot.warnings.length > 0)
})

test('a listed terminal and a running history row are one agent when events supply the session ID', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', { agents: [
    { terminalId: 'term-1', title: 'listed', agent: 'codex', state: 'working', stateStartedAt: 500 }
  ] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', { ...change, terminalId: 'term-1', sessionId: 'sess-1' })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(snapshot.counts.liveAgents, 1)
  assert.equal(snapshot.agents.find(agent => agent.terminalId === 'term-1')?.sessionId, 'sess-1')
})

test('an event during a slow scan schedules fresh data', async () => {
  const host = buildSampleHost()
  let release!: () => void
  let started!: () => void
  const scanning = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  host.respond('workspace.list', async () => {
    calls++
    const name = calls === 1 ? 'before' : 'after'
    started()
    await blocked
    return { workspaces: [{ id: 'ws-a', kind: 'worktree', name, path: 'fixtures/w', branch: 'main', hostId: 'local' }], truncated: false }
  })
  const worker = await mountWorker(main, { host })
  const initial = worker.request('topology.snapshot')
  await scanning
  const emission = worker.emit('workspace.changed', { context: null })
  await new Promise(resolve => setTimeout(resolve, 230))
  release()
  await Promise.all([initial, emission])
  await new Promise(resolve => setTimeout(resolve, 230))
  await worker.deactivate()
  assert.equal(calls, 2)
  const post = worker.posts.at(-1)?.payload as { snapshot: TopologySnapshot }
  assert.equal(post.snapshot.workspaces[0]?.name, 'after')
})

test('focus requires consistent identifiers in the correct workspace, even with duplicate labels', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  const first = agents.find(agent => agent.isLive)!
  const focus = {
    activeTabId: null, tabLabel: first.title, worktreeId: 'ws-a',
    terminalId: null, nativeSessionId: null, orcaSessionId: 'absent'
  }
  assert.equal(matchFocus(agents, 'ws-a', focus), null)
  assert.equal(matchFocus(agents, 'ws-a', { ...focus, orcaSessionId: first.sessionId }), first)
  assert.equal(matchFocus(agents, 'ws-b', { ...focus, nativeSessionId: first.sessionId }), null)
  const duplicate = { ...first, sessionId: 'duplicate', id: 'duplicate' }
  assert.equal(matchFocus([...agents, duplicate], 'ws-a', { ...focus, orcaSessionId: null }), null)
})

test('a missing session id never picks one of multiple active panes in the same terminal', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', { agents: [
    { terminalId: 'shared', title: 'Unknown', agent: 'codex', state: 'working', stateStartedAt: 500 }
  ] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', { ...change, terminalId: 'shared' })
  await worker.emit('agent.status.changed', { ...change, paneKey: 'tab:second', sessionId: 'another', terminalId: 'shared' })
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  const unknown = agents.find(a => a.title === 'Unknown')!
  assert.equal(unknown.sessionId, null)
  assert.equal(unknown.paneKey, null)
})

test('a failed storage write is retried on shutdown', async () => {
  const host = buildSampleHost()
  let attempts = 0
  host.respond('storage.set', () => {
    if (++attempts === 1) throw new Error('transient')
    return { ok: true }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  await new Promise(resolve => setTimeout(resolve, 550))
  await worker.deactivate()
  assert.equal(attempts, 2)
})

test('an unreadable store is never overwritten with a partial timeline', async () => {
  const host = buildSampleHost()
  host.respond('storage.get', () => { throw new Error('unavailable') })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.equal(snapshot.timeline.length, 1)
  assert.equal(host.callsOf('storage.set').length, 0)
})

test('a missed workspace scan does not revive observations in a deleted workspace', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', { agents: [] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  await worker.emit('workspace.removed', { workspaceId: 'ws-a', kind: 'worktree', path: 'fixtures/ws-a' })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.ok(!snapshot.agents.some(a => a.sessionId === change.sessionId))
  assert.equal(snapshot.timeline.length, 1)
})

test('valid timeline.v1 records survive migration, invalid states cannot enter the graph', async () => {
  const host = buildSampleHost()
  const stored = {
    id: 'old', agentId: 'session:sess-1', sessionId: 'sess-1', timestamp: 123,
    state: 'done', rawState: 'done', agentTitle: 'Existing', workspaceId: 'ws-a'
  }
  host.respond('storage.get', { value: [stored, { ...stored, rawState: 'unknown' }] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  assert.deepEqual(snapshot.timeline.map(evt => evt.agentTitle), ['Existing', 'First'])
  assert.equal(snapshot.agents.find(agent => agent.sessionId === 'sess-1')?.firstSeenAt, 123)
  assert.equal(snapshot.timeline[0]?.projectId, 'proj-demo')
})

test('shutdown drains an in-flight write before persisting a newer immutable snapshot', async () => {
  const host = buildSampleHost()
  const completed: number[] = []
  let release!: () => void
  let started!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  host.respond('storage.set', async ({ value }: { value: unknown[] }) => {
    if (value.length === 1) {
      started()
      await blocked
    }
    completed.push(value.length)
    return { ok: true }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', change)
  await writing
  const emitted = worker.emit('agent.status.changed', { ...change, state: 'waiting', receivedAt: 4000 })
  await new Promise(resolve => setTimeout(resolve, 0))
  const shutdown = worker.deactivate()
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  await Promise.all([emitted, shutdown])
  assert.deepEqual(completed, [1, 2])
})

test('two sessionless rows in one terminal stay distinct and cannot consume one pane twice', async () => {
  const host = buildSampleHost()
  const item = { terminalId: 'shared', title: 'A', agent: 'codex', state: 'working', stateStartedAt: 500 }
  host.respond('agents.list', { agents: [item, { ...item, title: 'B' }] })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', { ...change, terminalId: 'shared' })
  const { agents } = await worker.request('topology.snapshot')
  await worker.deactivate()
  const rows = agents.filter(agent => agent.terminalId === 'shared')
  assert.equal(rows.length, 2)
  assert.ok(rows.every(agent => !agent.sessionId))
})

test('deactivation suppresses late publication of an already-started refresh', async () => {
  const host = buildSampleHost()
  let release!: () => void
  let started!: () => void
  const pending = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  host.respond('workspace.list', async () => {
    started()
    await blocked
    return { workspaces: [], truncated: false }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('workspace.changed', { context: null })
  await pending
  const shutdown = worker.deactivate()
  release()
  await shutdown
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(worker.posts.length, 0)
})

test('manual snapshots requested during a scan share a single post-click scan', async () => {
  const host = buildSampleHost()
  let start!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  host.respond('agents.list', async () => {
    const title = ++calls === 1 ? 'before' : 'after'
    start()
    await blocked
    return { agents: [{ terminalId: 'term-1', sessionId: 'sess-1', title, agent: 'codex', state: 'working', stateStartedAt: 1 }] }
  })
  const worker = await mountWorker(main, { host })
  const initial = worker.request('topology.snapshot')
  await started
  const one = worker.request('topology.snapshot')
  const two = worker.request('topology.snapshot')
  release()
  assert.equal((await initial).agents[0]?.title, 'before')
  const after = await one
  assert.equal(after.agents[0]?.title, 'after')
  assert.deepEqual(await two, after)
  assert.equal(calls, 2)
  assert.equal(await worker.request('topology.sync', { since: after.generatedAt }), null)
  assert.deepEqual(await worker.request('topology.sync', { since: 0 }), after)
  assert.equal(calls, 2)
  await worker.deactivate()
})

test('same-workspace switches bypass history, and a slow scan rechecks focus before commit', async () => {
  const host = buildSampleHost()
  let active = 'sess-1'
  let scans = 0
  let duringScan = false
  host.respond('agents.list', () => {
    scans++
    if (duringScan) active = 'sess-1'
    return { agents: ['sess-1', 'second'].map(sessionId => ({
      terminalId: null, sessionId, title: 'Duplicate', state: 'done' as const, agent: 'codex', stateStartedAt: 1
    })) }
  })
  const worker = await mountWorker({
    ...main,
    default: orca => main.activateWithFocus(orca, async () => ({
      worktreeId: 'ws-a', activeTabId: active, orcaSessionId: null, nativeSessionId: active,
      terminalId: null, tabLabel: 'Duplicate'
    }))
  }, { host })
  const initial = await worker.request('topology.snapshot')
  active = 'second'
  const current = await worker.request('topology.sync', { since: initial.generatedAt })
  assert.equal(current?.agents.find(a => a.isFocusedSession)?.sessionId, 'second')
  assert.equal(scans, 1)
  duringScan = true
  const after = await worker.request('topology.snapshot')
  assert.equal(after.focusedAgentId, initial.focusedAgentId)
  assert.equal(after.agents.filter(a => a.isFocusedSession).length, 1)
  assert.ok(after.generatedAt > current!.generatedAt)
  await worker.deactivate()
})

test('an open local chat missing from live listings is not hidden as history', async () => {
  const worker = await mountWorker({
    ...main,
    default: orca => main.activateWithFocus(orca, async () => ({
      worktreeId: 'ws-a', activeTabId: 'tab', orcaSessionId: 'orca-old', nativeSessionId: 'sess-old',
      terminalId: null, tabLabel: 'Resumed', chat: { provider: 'codex', state: 'done', at: 121 }
    }))
  }, { host: buildSampleHost() })
  const snapshot = await worker.request('topology.snapshot')
  const matches = snapshot.agents.filter(a => a.sessionId === 'sess-old')
  assert.equal(matches.length, 1)
  assert.equal(matches[0]?.isLive, true)
  assert.equal(snapshot.focusedAgentId, matches[0]?.id)
  const graph = buildTopologyGraph(snapshot, { filter: 'all', activeOnly: true, includeHistory: false })
  assert.ok(graph.nodeById.has('agent:' + snapshot.focusedAgentId))
  await worker.deactivate()
})

test('a stale orphan event expires even when another terminal remains open', async () => {
  const worker = await mountWorker(main, { host: buildSampleHost() })
  await worker.emit('agent.status.changed', { ...change, receivedAt: Date.now() - 10_000 })
  const snapshot = await worker.request('topology.snapshot')
  assert.equal(snapshot.agents.some(a => a.sessionId === change.sessionId), false)
  assert.equal(snapshot.timeline.length, 1)
  await worker.deactivate()
})

test('a live workspace change wins over a previous workspace still in profile storage', async () => {
  const worker = await mountWorker({
    ...main,
    default: orca => main.activateWithFocus(orca, async () => ({
      worktreeId: 'ws-b', activeTabId: 'old', orcaSessionId: 'old', nativeSessionId: 'sess-old',
      terminalId: null, tabLabel: 'Old chat'
    }))
  }, { host: buildSampleHost() })
  const snapshot = await worker.request('topology.snapshot')
  assert.equal(snapshot.focusedWorkspaceId, 'ws-a')
  assert.equal(snapshot.focusedAgentId, null)
  await worker.deactivate()
})

test('large pushes signal the panel to retrieve the latest complete snapshot', async () => {
  const host = buildSampleHost()
  host.respond('storage.get', { value: Array.from({ length: 240 }, (_, i) => ({
    id: String(i), agentId: 'a', timestamp: i, agentTitle: '图'.repeat(285), rawState: 'done'
  })) })
  const worker = await mountWorker(main, { host })
  await worker.emit('workspace.changed', { context: null })
  await new Promise(resolve => setTimeout(resolve, 240))
  assert.equal(worker.posts.at(-1)?.event, 'topology.invalidated')
  const snapshot = await worker.request('topology.sync', { since: 0 })
  assert.equal(snapshot?.timeline.length, 240)
  await worker.deactivate()
})

test('an inactive workspace with an open chat is scanned even with no terminal or history', async () => {
  const host = buildSampleHost()
  host.respond('agents.list', ({ workspaceId }: { workspaceId?: string }) => ({ agents: workspaceId === 'ws-b' ? [{
    title: 'Open', agent: 'codex', terminalId: null, sessionId: 'open', state: 'done', stateStartedAt: 2
  }] : [] }))
  const worker = await mountWorker({
    ...main,
    default: orca => main.activateWithFocus(orca, async () => null, async () => ['ws-a', 'ws-b'])
  }, { host })
  const snapshot = await worker.request('topology.snapshot')
  assert.equal(snapshot.agents.find(a => a.sessionId === 'open')?.workspaceId, 'ws-b')
  assert.equal(host.callsOf('agents.list').length, 2)
  await worker.deactivate()
})

test('worker diagnostics use public codes, never raw host messages or unknown codes', async () => {
  const host = buildSampleHost()
  const fail = () => { throw Object.assign(new Error('example detail'), { code: 'sample_private_value' }) }
  host.respond('storage.get', fail)
  host.respond('project.list', fail)
  const worker = await mountWorker(main, { host })
  const snapshot = await worker.request('topology.snapshot')
  await worker.deactivate()
  const diagnostics = [...worker.logs, ...snapshot.warnings].join(' ')
  assert.ok(diagnostics.includes('action_failed'))
  assert.ok(!diagnostics.includes('sample_private_value'))
  assert.ok(!diagnostics.includes('example detail'))
})
