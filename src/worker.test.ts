import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildTopologyGraph,
  collectLineageIds,
  computeEdgePath,
  eventsForNode,
  groupSessionTimeline,
  navigateGraphKey,
  resolveFocusSelection,
  shortModelName
} from './model.ts'
import type { SessionTimelineItem, TopologySnapshot } from './protocol.ts'
import * as main from './worker.ts'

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
            path: '/Users/dev/demo-app'
          },
          {
            id: 'proj-chat',
            name: 'chat',
            kind: 'folder',
            hostId: 'local',
            path: '/Users/dev/chat'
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
            path: '/Users/dev/orca/demo-app/fix-cache',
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
            path: '/Users/dev/chat',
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
            title: '修复缓存击穿',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 1_700_000_000_000,
            sessionId: 'sess-1',
            task: { title: '补回归测试并核对 QPS' }
          }
        ]
      },
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'sess-1',
            agent: 'codex',
            title: '修复缓存击穿',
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
            title: '历史排查记录',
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
  assert.equal(liveAgent.taskTitle, '补回归测试并核对 QPS')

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
    title: '修复缓存击穿',
    state: 'working',
    receivedAt: 1_700_000_000_000
  })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-a',
    workspaceListId: 'ws-a',
    paneKey: 'pane-1',
    terminalId: 'term-1',
    sessionId: 'sess-1',
    title: '修复缓存击穿',
    state: 'waiting',
    receivedAt: 1_700_000_030_000
  })

  const snapshot = await worker.request('topology.snapshot')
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
      { id: 'p-1', name: 'alpha', kind: 'git', hostId: 'local', path: '/tmp/alpha', hidden: false }
    ],
    workspaces: [
      {
        id: 'ws-1',
        projectId: 'p-1',
        projectName: 'alpha',
        kind: 'worktree',
        name: 'main',
        path: '/tmp/alpha',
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
        modelName: 'acme/demo-model-pro',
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
        modelName: 'claude-4.5-sonnet',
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
  const beforeOrder = beforeGraph.columns[2][0]!.nodes.map((node) => node.id)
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
    afterGraph.columns[2][0]!.nodes.map((node) => node.id),
    beforeOrder
  )

  // Filtering keeps ancestor workspace and project as context nodes.
  const filtered = buildTopologyGraph(mutated, {
    filter: 'attention',
    activeOnly: true,
    includeHistory: false
  })
  assert.equal(filtered.columns[2][0]!.nodes.length, 1)
  assert.ok(filtered.contextIds.has('project:p-1'))
  assert.ok(filtered.contextIds.has('workspace:ws-1'))

  // Lineage, keyboard navigation, timeline lookup and edge path.
  const lineage = collectLineageIds(beforeGraph, 'agent:agent-second')
  assert.ok(lineage.has('project:p-1') && lineage.has('workspace:ws-1') && lineage.has('agent:agent-second'))
  assert.equal(navigateGraphKey(beforeGraph, 'project:p-1', 'ArrowRight'), 'workspace:ws-1')
  assert.equal(navigateGraphKey(beforeGraph, 'workspace:ws-1', 'ArrowRight'), 'agent:agent-first')
  assert.equal(navigateGraphKey(beforeGraph, 'agent:agent-first', 'ArrowDown'), 'agent:agent-second')
  assert.equal(navigateGraphKey(beforeGraph, 'agent:agent-second', 'ArrowLeft'), 'workspace:ws-1')

  const secondNode = beforeGraph.nodeById.get('agent:agent-second')!
  assert.equal(eventsForNode(baseSnapshot, secondNode, 'brief').length, 1)
  const d = computeEdgePath({ x: 0, y: 0, w: 160, h: 60 }, { x: 200, y: 80, w: 160, h: 60 })
  assert.ok(d.startsWith('M 160.0 30.0 C '))

  // Focus selection tracks the exact focused agent first, then falls back to workspace.
  assert.equal(resolveFocusSelection(beforeGraph, 'ws-1', 'agent-second'), 'agent:agent-second')
  assert.equal(resolveFocusSelection(beforeGraph, 'ws-1', 'missing'), 'agent:agent-second')

  // Short model label and rich session timeline grouping.
  assert.equal(shortModelName('acme/demo-model-pro'), 'demo-model-pro')
  assert.equal(shortModelName('claude-4.5-sonnet'), 'claude-4.5-sonnet')
  const sampleItems: SessionTimelineItem[] = [
    {
      id: 'u1',
      timestamp: 1000,
      kind: 'user',
      title: '你',
      text: '帮我查下报错',
      toolName: null,
      status: null,
      durationMs: null,
      exitCode: null,
      filePath: null
    },
    {
      id: 't1',
      timestamp: 1100,
      kind: 'tool',
      title: '读取 src/worker.ts',
      text: '/tmp/src/worker.ts',
      toolName: 'read_file',
      status: 'completed',
      durationMs: 120,
      exitCode: null,
      filePath: '/tmp/src/worker.ts'
    },
    {
      id: 't2',
      timestamp: 1200,
      kind: 'diff',
      title: '修改 src/worker.ts',
      text: '/tmp/src/worker.ts',
      toolName: 'diff',
      status: 'completed',
      durationMs: null,
      exitCode: null,
      filePath: '/tmp/src/worker.ts'
    },
    {
      id: 'a1',
      timestamp: 1500,
      kind: 'assistant',
      title: '分身',
      text: '已经修好了。',
      toolName: null,
      status: null,
      durationMs: null,
      exitCode: null,
      filePath: null
    }
  ]
  const briefGrouped = groupSessionTimeline(sampleItems, 'brief')
  assert.equal(briefGrouped.length, 3)
  assert.equal(briefGrouped[1]?.kind, 'step-group')
  if (briefGrouped[1]?.kind === 'step-group') {
    assert.equal(briefGrouped[1].steps.length, 2)
    assert.ok(briefGrouped[1].summary.startsWith('已完成 2 步：'))
  }
  const runningGrouped = groupSessionTimeline(
    [
      sampleItems[1]!,
      { ...sampleItems[2]!, id: 't3', status: 'running', title: '运行 npm test' }
    ],
    'brief'
  )
  assert.equal(runningGrouped[0]?.kind, 'step-group')
  if (runningGrouped[0]?.kind === 'step-group') {
    assert.ok(runningGrouped[0].summary.includes('正在执行（第 2 步）：运行 npm test'))
  }
  assert.equal(groupSessionTimeline(sampleItems, 'steps').length, 4)
  assert.equal(groupSessionTimeline(sampleItems, 'chat').length, 2)
})
