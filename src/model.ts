import type {
  AgentRecord,
  NodeKind,
  SubagentRecord,
  ProjectRecord,
  RawAgentState,
  RawWorkspaceState,
  TimelineEvent,
  TopologySnapshot,
  VisualState,
  WorkspaceRecord
} from './protocol.ts'

export type NodeFilter = 'all' | 'working' | 'attention' | 'done'
export interface BuildOptions {
  execution?: boolean
  filter: NodeFilter
  activeOnly: boolean
  includeHistory: boolean
}

export interface NodeSummaryCounts {
  working: number
  attention: number
  done: number
  history: number
}

export interface TopologyNode {
  id: string
  kind: NodeKind
  parentId: string | null
  layer: 0 | 1 | 2 | 3
  title: string
  subtitle: string | null
  state: VisualState
  rawState: RawAgentState | RawWorkspaceState | null
  focused: boolean
  isFocusedSession: boolean
  unread: boolean
  isHistoryOnly: boolean
  roleLabel: string
  engineLabel: string | null
  modelLabel: string | null
  branch: string | null
  path: string | null
  hostBadge: string | null
  sharedRepoCount: number
  counts: NodeSummaryCounts
  updatedAt: number | null
  project?: ProjectRecord
  workspace?: WorkspaceRecord
  agent?: AgentRecord
  child?: SubagentRecord
}

export interface TopologyEdge {
  fromId: string
  toId: string
  kind: 'project-workspace' | 'workspace-agent' | 'project-agent'
  isHistory: boolean
}

export interface TopologyGraph {
  execution?: boolean
  nodes: TopologyNode[]
  nodeById: Map<string, TopologyNode>
  childrenById: Map<string, TopologyNode[]>
  columns: [TopologyNode[], TopologyNode[], TopologyNode[], TopologyNode[]]
  edges: TopologyEdge[]
  hiddenWorkspaceCount: number
}

export interface RectBox {
  x: number
  y: number
  w: number
  h: number
}

export function normalizeAgentState(raw: RawAgentState): VisualState {
  if (raw === 'blocked' || raw === 'waiting') return 'attention'
  if (raw === 'working') return 'working'
  return 'done'
}

export function normalizeWorkspaceState(raw: RawWorkspaceState): VisualState {
  if (raw === 'permission') return 'attention'
  if (raw === 'working') return 'working'
  if (raw === 'done') return 'done'
  return 'idle'
}

const STATE_PRIORITY: Record<VisualState, number> = {
  attention: 4,
  working: 3,
  done: 2,
  idle: 1,
  history: 0
}

export function pickHigherState(a: VisualState, b: VisualState): VisualState {
  return STATE_PRIORITY[a] >= STATE_PRIORITY[b] ? a : b
}

export function stateLabel(state: VisualState, rawState?: RawAgentState | RawWorkspaceState | null): string {
  if (state === 'attention') {
    if (rawState === 'blocked') return '阻塞待确认'
    if (rawState === 'waiting') return '等待你输入'
    return '等你处理'
  }
  if (state === 'working') return '运行中'
  if (state === 'done') return '已结束'
  if (state === 'history') return '历史会话'
  return '空闲'
}

export function outcomeLabel(outcome: string | null): string | null {
  switch (outcome) {
    case 'success':
      return '成功'
    case 'failure':
      return '失败'
    case 'cancellation':
      return '已取消'
    case 'superseded':
      return '已被覆盖'
    case 'interruption':
      return '已中断'
    case 'unconfirmed':
      return '结果未确认'
    default:
      return outcome ? outcome : null
  }
}

export function formatAgentKind(kind: string | null): string | null {
  if (!kind) return null
  const normalized = kind.trim().toLowerCase()
  const known: Record<string, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    gemini: 'Gemini CLI',
    antigravity: 'Antigravity',
    opencode: 'OpenCode',
    opencode2: 'OpenCode',
    cursor: 'Cursor',
    copilot: 'Copilot',
    codebuddy: 'CodeBuddy',
    qoder: 'Qoder',
    'qoder-cn': 'Qoder',
    'qwen-code': 'Qwen Code',
    kimi: 'Kimi',
    devin: 'Devin',
    droid: 'Droid',
    grok: 'Grok',
    pi: 'Pi',
    omp: 'OMP',
    kiro: 'Kiro',
    hermes: 'Hermes'
  }
  return known[normalized] ?? kind
}

export function shortModelName(model: string | null): string | null {
  if (!model) return null
  const trimmed = model.trim()
  if (!trimmed) return null
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed
}

export function hostLabel(hostId: string | null): string | null {
  if (!hostId || hostId === 'local') return null
  if (hostId.startsWith('ssh:')) return `SSH · ${hostId.slice(4)}`
  if (hostId.startsWith('runtime:')) return `远程 · ${hostId.slice(8)}`
  return hostId
}

export function shortenPath(filePath: string | null): string {
  if (!filePath) return ''
  return filePath.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')
}

export function pathBasename(filePath: string | null): string {
  if (!filePath) return ''
  const cleaned = filePath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

export function formatRelativeTime(timestamp: number | null, now: number): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return '—'
  const diffMs = Math.max(0, now - timestamp)
  const sec = Math.floor(diffMs / 1000)
  if (sec < 10) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  const date = new Date(timestamp)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return '<1 秒'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`
}

export function formatTokens(tokens: number | null): string | null {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

function compareStrings(a: string, b: string): number {
  const la = a.toLowerCase()
  const lb = b.toLowerCase()
  if (la < lb) return -1
  if (la > lb) return 1
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function emptyCounts(): NodeSummaryCounts {
  return { working: 0, attention: 0, done: 0, history: 0 }
}

function addAgentToCounts(counts: NodeSummaryCounts, agent: AgentRecord): void {
  if (agent.isHistoryOnly) {
    counts.history += 1
    return
  }
  if (agent.state === 'working') counts.working += 1
  else if (agent.state === 'attention') counts.attention += 1
  else if (agent.state === 'done') counts.done += 1
}

function summarizeCounts(counts: NodeSummaryCounts): string | null {
  const parts: string[] = []
  if (counts.attention > 0) parts.push(`${counts.attention} 等你`)
  if (counts.working > 0) parts.push(`${counts.working} 在跑`)
  if (counts.done > 0) parts.push(`${counts.done} 已结束`)
  if (parts.length === 0 && counts.history > 0) parts.push(`${counts.history} 历史`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function buildTopologyGraph(snapshot: TopologySnapshot, options: BuildOptions): TopologyGraph {
  // Filter the leaves first. Counts, state and navigation then describe the
  // same visible branches; an empty workspace can never impersonate an agent.
  const filtering = options.filter !== 'all'
  // This switch belongs to topology only. A settled turn is a result;
  // an idle chat without work is not. Orca supplies unread at workspace
  // granularity, so keep the possible owners until it has been read.
  const hideIdle = options.activeOnly && !options.execution && !filtering
  const unread = new Set(snapshot.workspaces.filter(ws => ws.unread).map(ws => ws.id))
  const agentsByWorkspace = new Map<string, AgentRecord[]>()
  for (const agent of snapshot.agents) {
    // A resumed chat may reach the history index before the live agent list.
    if (filtering && (agent.isHistoryOnly || agent.state !== options.filter)) continue
    const keep = agent.isFocusedSession || agent.id === snapshot.focusedAgentId || agent.subagents?.some(childActive)
    if (agent.isHistoryOnly && !options.includeHistory && !keep) continue
    if (hideIdle && agent.state === 'idle' && !keep && !unread.has(agent.workspaceId)) continue
    const list = agentsByWorkspace.get(agent.workspaceId)
    if (list) list.push(agent)
    else agentsByWorkspace.set(agent.workspaceId, [agent])
  }
  for (const list of agentsByWorkspace.values()) {
    list.sort((a, b) => {
      if (a.isHistoryOnly !== b.isHistoryOnly) return a.isHistoryOnly ? 1 : -1
      if (a.firstSeenAt !== b.firstSeenAt) return a.firstSeenAt - b.firstSeenAt
      return compareStrings(a.id, b.id)
    })
  }

  const candidates = snapshot.workspaces.filter(ws => !ws.historyOnly || agentsByWorkspace.has(ws.id))
  const retainedWorkspaces = hideIdle ? candidates.filter(ws =>
    agentsByWorkspace.has(ws.id) || ws.focused || ws.unread ||
    ws.rawState === 'working' || ws.rawState === 'permission'
  ) : candidates
  const hiddenWorkspaceCount = candidates.length - retainedWorkspaces.length

  const workspacesByProject = new Map<string, WorkspaceRecord[]>()
  for (const ws of retainedWorkspaces) {
    if (filtering && !agentsByWorkspace.has(ws.id)) continue
    const list = workspacesByProject.get(ws.projectId)
    if (list) list.push(ws)
    else workspacesByProject.set(ws.projectId, [ws])
  }
  for (const list of workspacesByProject.values()) {
    list.sort((a, b) => {
      const kindA = a.kind === 'worktree' ? 0 : 1
      const kindB = b.kind === 'worktree' ? 0 : 1
      if (kindA !== kindB) return kindA - kindB
      const byName = compareStrings(a.name, b.name)
      return byName !== 0 ? byName : compareStrings(a.id, b.id)
    })
  }

  const projectMap = new Map<string, ProjectRecord>()
  for (const project of snapshot.projects) {
    projectMap.set(project.id, project)
  }
  for (const ws of retainedWorkspaces) {
    if (!projectMap.has(ws.projectId)) {
      projectMap.set(ws.projectId, {
        id: ws.projectId,
        threadGroup: ws.threadHome,
        name: ws.projectName || pathBasename(ws.path) || '未归属项目',
        kind: ws.kind === 'worktree' ? 'git' : 'folder',
        hostId: ws.hostId,
        path: ws.threadHome ? '' : ws.path,
        hidden: false
      })
    }
  }

  const sortedProjects = [...projectMap.values()]
    .filter((project) => {
      const children = workspacesByProject.get(project.id) ?? []
      if (children.length > 0) return true
      return !filtering && !options.activeOnly && !project.hidden
    })
    .sort((a, b) => {
      const byName = compareStrings(a.name, b.name)
      return byName !== 0 ? byName : compareStrings(a.id, b.id)
    })

  const nodes: TopologyNode[] = []
  const columns: TopologyGraph['columns'] = [[], [], [], []]
  const edges: TopologyEdge[] = []
  const nodeById = new Map<string, TopologyNode>()
  const childrenById = new Map<string, TopologyNode[]>()

  const pushNode = (node: TopologyNode): void => {
    nodes.push(node)
    columns[node.layer].push(node)
    nodeById.set(node.id, node)
    if (node.parentId) {
      // Only mounted children (or their fold) get edges in the panel.
      if (!node.child) edges.push({
        fromId: node.parentId,
        toId: node.id,
        kind: node.layer === 1 ? 'project-workspace' : nodeById.get(node.parentId)?.project ? 'project-agent' : 'workspace-agent',
        isHistory: node.isHistoryOnly
      })
      const siblings = childrenById.get(node.parentId)
      if (siblings) siblings.push(node)
      else childrenById.set(node.parentId, [node])
    }
  }

  for (const project of sortedProjects) {
    const projectNodeId = `project:${project.id}`
    const childWorkspaces = workspacesByProject.get(project.id) ?? []
    const projectCounts = emptyCounts()
    let projectState: VisualState = 'idle'
    let projectFocused = false
    let projectUnread = false
    let projectUpdatedAt: number | null = null
    let activeSiblingCount = 0

    for (const ws of childWorkspaces) {
      const wsAgents = agentsByWorkspace.get(ws.id) ?? []
      if (wsAgents.some((agent) => !agent.isHistoryOnly)) {
        activeSiblingCount += 1
      }
    }

    const descendants: TopologyNode[] = []

    for (const ws of childWorkspaces) {
      const wsNodeId = `workspace:${ws.id}`
      const wsAgents = agentsByWorkspace.get(ws.id) ?? []
      const wsCounts = emptyCounts()
      let wsState: VisualState = filtering ? 'idle' : normalizeWorkspaceState(ws.rawState)
      let wsUpdatedAt = ws.lastActivityAt
      const builtAgents: TopologyNode[] = []

      for (const agent of wsAgents) {
        addAgentToCounts(wsCounts, agent)
        addAgentToCounts(projectCounts, agent)
        if (!agent.isHistoryOnly) {
          wsState = pickHigherState(wsState, agent.state)
        }
        const agentTs = agent.updatedAt ?? agent.stateStartedAt
        if (agentTs !== null && (wsUpdatedAt === null || agentTs > wsUpdatedAt)) {
          wsUpdatedAt = agentTs
        }

        builtAgents.push({
          id: `agent:${agent.id}`,
          kind: 'agent',
          parentId: ws.threadHome ? projectNodeId : wsNodeId,
          layer: 2,
          title: agent.title,
          subtitle: distinctTask(agent) ?? agent.latestSummary ?? (agent.isHistoryOnly ? '历史会话' : null),
          state: agent.state,
          rawState: agent.rawState,
          focused: ws.focused && agent.isLive,
          isFocusedSession: agent.isFocusedSession,
          unread: false,
          isHistoryOnly: agent.isHistoryOnly,
          roleLabel: agent.isHistoryOnly ? '历史' : 'agent',
          engineLabel: formatAgentKind(agent.agentKind),
          modelLabel: shortModelName(agent.modelName),
          branch: agent.branch ?? ws.branch,
          path: ws.threadHome ? null : ws.path,
          hostBadge: hostLabel(ws.hostId),
          sharedRepoCount: 0,
          counts: emptyCounts(),
          updatedAt: agentTs,
          agent
        })
      }

      if (ws.focused) projectFocused = true
      if (ws.unread) projectUnread = true
      projectState = pickHigherState(projectState, wsState)
      if (wsUpdatedAt !== null && (projectUpdatedAt === null || wsUpdatedAt > projectUpdatedAt)) {
        projectUpdatedAt = wsUpdatedAt
      }

      const wsSummary = summarizeCounts(wsCounts)
      const terminalText = ws.terminalCount > 0 ? `${ws.terminalCount} 终端` : null
      const wsSubtitle = wsSummary ?? terminalText ?? (ws.focused ? '当前焦点工作区' : null)

      if (!ws.threadHome) descendants.push({
        id: wsNodeId,
        kind: 'workspace',
        parentId: projectNodeId,
        layer: 1,
        title: ws.name,
        subtitle: wsSubtitle,
        state: ws.historyOnly ? 'history' : wsState,
        rawState: ws.rawState,
        focused: ws.focused,
        isFocusedSession: false,
        unread: ws.unread,
        isHistoryOnly: ws.historyOnly === true,
        roleLabel: ws.historyOnly ? '历史工作区' : ws.kind === 'worktree' ? '工作树' : '文件夹',
        engineLabel: null,
        modelLabel: null,
        branch: ws.branch,
        path: ws.path,
        hostBadge: hostLabel(ws.hostId),
        sharedRepoCount: activeSiblingCount > 1 ? activeSiblingCount : 0,
        counts: wsCounts,
        updatedAt: wsUpdatedAt,
        workspace: ws
      })
      for (const parent of builtAgents) {
        descendants.push(parent)
        for (const child of parent.agent?.subagents ?? []) {
          const state = childVisualState[child.state]
          descendants.push({
            ...parent, kind: 'subagent', layer: 3, parentId: parent.id,
            id: 'child:' + JSON.stringify([parent.id, parent.agent!.orcaSessionId, child.epoch, child.id]),
            child, title: child.label, roleLabel: 'subagent', subtitle: null, state,
            rawState: null, focused: false, isFocusedSession: false, isHistoryOnly: false,
            modelLabel: shortModelName(child.model), updatedAt: child.settledAt ?? child.startedAt
          })
        }
      }
    }

    const projectSummary = summarizeCounts(projectCounts)
    const projectSubtitle =
      projectSummary ?? (childWorkspaces.length > 0 ? `${childWorkspaces.length} 个工作区` : '无活跃工作区')

    pushNode({
      id: projectNodeId,
      kind: 'project',
      parentId: null,
      layer: 0,
      title: project.name,
      subtitle: projectSubtitle,
      state: projectState,
      rawState: null,
      focused: projectFocused,
      isFocusedSession: false,
      unread: projectUnread,
      isHistoryOnly: false,
      roleLabel: project.threadGroup ? '会话分组' : project.kind === 'git' ? 'Git 项目' : '本地目录',
      engineLabel: null,
      modelLabel: null,
      branch: null,
      path: project.path,
      hostBadge: hostLabel(project.hostId),
      sharedRepoCount: activeSiblingCount > 1 ? activeSiblingCount : 0,
      counts: projectCounts,
      updatedAt: projectUpdatedAt,
      project
    })

    for (const node of descendants) pushNode(node)
  }

  if (options.execution) {
    // Keep the original nodes and ancestry for details, but make keyboard
    // traversal follow the visible priority groups rather than project order.
    columns[2].sort((a, b) => priorities.indexOf(a.state) - priorities.indexOf(b.state) ||
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || compareStrings(a.id, b.id))
    columns[3] = columns[2].flatMap(node => childrenById.get(node.id) ?? [])
  }
  return { nodes, nodeById, childrenById, columns, edges, hiddenWorkspaceCount,
    execution: options.execution }
}

const priorities = ['attention', 'working', 'done', 'idle', 'history'] as const

// UI grouping does not change the outcome recorded by the journal.
const childVisualState: Record<SubagentRecord['state'], VisualState> = {
  working: 'working', waiting: 'attention', blocked: 'attention', failed: 'attention',
  completed: 'done', stopped: 'done', idle: 'idle', unverifiable: 'idle'
}

export function childStateLabel(state: SubagentRecord['state']): string {
  return { working: '运行中', blocked: '需处理', waiting: '等待中', completed: '已完成',
    idle: '已空闲', failed: '失败', stopped: '已停止', unverifiable: '状态未知' }[state]
}

export function nodeIcon(node: TopologyNode) {
  const child = node.child?.state
  if (child === 'stopped' || child === 'unverifiable') return child
  return nodeStatus(node) === '失败' ? 'attention' : node.state
}

export function distinctTask(agent: AgentRecord): string | null {
  const task = agent.taskTitle?.trim()
  return task && task.replace(/\s+/g, ' ') !== agent.title.trim().replace(/\s+/g, ' ') ? task : null
}

export function nodeStatus(node: TopologyNode): string {
  if (node.workspace?.historyOnly) return '历史工作区'
  if (node.child) return childStateLabel(node.child.state)
  if (node.agent && node.state === 'done') {
    const outcome = node.agent.outcome ?? node.agent.turn?.outcome
    if (outcome && outcome !== 'success') return outcomeLabel(outcome) ?? '已结束'
  }
  return stateLabel(node.state, node.rawState)
}

// Count open intervals, not CPU time. A finish and start at the same
// millisecond do not overlap. With incomplete timestamps omit the peak.
export function summarizeChildren(children: readonly SubagentRecord[]) {
  let working = 0, waiting = 0, failed = 0, ended = 0, idle = 0, unknown = 0
  let complete = true
  const changes: [number, number][] = []
  for (const c of children) {
    if (c.state === 'working') working++
    else if (childActive(c)) waiting++
    else if (c.state === 'failed') failed++
    else if (c.state === 'unverifiable') unknown++
    else if (c.state === 'idle') idle++
    else ended++
    if (!c.startedAt || c.state === 'unverifiable' ||
        (!childActive(c) && (c.settledAt === null || c.settledAt < c.startedAt))) {
      complete = false
      continue
    }
    if (c.settledAt === c.startedAt) continue
    changes.push([c.startedAt, 1])
    if (c.settledAt !== null) changes.push([c.settledAt, -1])
  }
  let open = 0, peak = 0
  if (complete) for (const [_, change] of changes.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    open += change
    peak = Math.max(peak, open)
  }
  return { working, waiting, failed, ended, idle, unknown, peak: complete ? peak : null }
}

export function childActive(child: SubagentRecord): boolean {
  return child.state === 'working' || child.state === 'blocked' || child.state === 'waiting'
}

// A heading can survive status changes and reordering, but not a new session
// in the same pane or a reset journal. Never key a fold on its first member.
export function childKeys(agent: AgentRecord) {
  const scope = JSON.stringify([agent.id, agent.orcaSessionId, agent.subagents?.[0]?.epoch])
  return { branch: 'children:' + scope, ended: 'ended:' + scope, other: 'other:' + scope }
}

// Keep launch order within each section. Interleaved runs must not split
// the finished group; lack of a verified outcome is not a completion.
export function childSections(children: readonly TopologyNode[]) {
  const active: TopologyNode[] = []
  const ended: TopologyNode[] = []
  const other: TopologyNode[] = []
  for (const node of children) {
    if (!node.child) continue
    if (childActive(node.child)) active.push(node)
    else if (node.child.state === 'idle' || node.child.state === 'unverifiable') other.push(node)
    else ended.push(node)
  }
  return { active, ended, other }
}

export function resolveFocusSelection(
  graph: TopologyGraph,
  focusedWorkspaceId: string | null,
  focusedAgentId: string | null
): string | null {
  if (focusedAgentId) {
    const agentNodeId = `agent:${focusedAgentId}`
    if (graph.nodeById.has(agentNodeId)) return agentNodeId
  }
  const focusedSessionNode = graph.nodes.find((node) => node.kind === 'agent' && node.isFocusedSession)
  if (focusedSessionNode) return focusedSessionNode.id
  if (focusedWorkspaceId && !graph.execution) {
    const wsNodeId = `workspace:${focusedWorkspaceId}`
    // Activity and ordering do not prove which tab is focused.
    if (graph.nodeById.has(wsNodeId)) return wsNodeId
    const group = graph.columns[0].find(n => n.project?.threadGroup && n.focused)
    if (group) return group.id
  }
  return null
}

export function resolveDefaultSelection(
  graph: TopologyGraph,
  previousId: string | null,
  focusedWorkspaceId: string | null = null,
  focusedAgentId: string | null = null
): string | null {
  if (previousId && graph.nodeById.has(previousId) && (!graph.execution || graph.nodeById.get(previousId)?.agent)) {
    return previousId
  }
  const focusedTarget = resolveFocusSelection(graph, focusedWorkspaceId, focusedAgentId)
  if (focusedTarget) return focusedTarget
  if (graph.execution) return graph.columns[2][0]?.id ?? null
  const focusedAttention = graph.nodes.find(
    (node) => node.kind === 'agent' && node.focused && !node.isHistoryOnly && node.state === 'attention'
  )
  if (focusedAttention) return focusedAttention.id
  const focusedWorking = graph.nodes.find(
    (node) => node.kind === 'agent' && node.focused && !node.isHistoryOnly && node.state === 'working'
  )
  if (focusedWorking) return focusedWorking.id
  const attentionAgent = graph.nodes.find((node) => node.kind === 'agent' && node.state === 'attention')
  if (attentionAgent) return attentionAgent.id
  const workingAgent = graph.nodes.find((node) => node.kind === 'agent' && node.state === 'working')
  if (workingAgent) return workingAgent.id
  const focusedAgent = graph.nodes.find((node) => node.kind === 'agent' && node.focused && !node.isHistoryOnly)
  if (focusedAgent) return focusedAgent.id
  const anyLiveAgent = graph.nodes.find((node) => node.kind === 'agent' && !node.isHistoryOnly)
  if (anyLiveAgent) return anyLiveAgent.id
  const focusedWorkspace = graph.nodes.find((node) => node.kind === 'workspace' && node.focused)
  if (focusedWorkspace) return focusedWorkspace.id
  return graph.nodes[0]?.id ?? null
}

export function collectLineageIds(graph: TopologyGraph, selectedId: string | null, descendants = true): Set<string> {
  const ids = new Set<string>()
  if (!selectedId || !graph.nodeById.has(selectedId)) return ids
  ids.add(selectedId)

  let parent = graph.nodeById.get(selectedId)?.parentId ?? null
  while (parent) {
    ids.add(parent)
    parent = graph.nodeById.get(parent)?.parentId ?? null
  }

  if (!descendants) return ids
  const stack = [...(graph.childrenById.get(selectedId) ?? [])]
  while (stack.length > 0) {
    const next = stack.pop()!
    ids.add(next.id)
    for (const child of graph.childrenById.get(next.id) ?? []) {
      stack.push(child)
    }
  }
  return ids
}

export function breadcrumbPath(graph: TopologyGraph, selectedId: string | null): TopologyNode[] {
  const chain: TopologyNode[] = []
  let cursor = selectedId ? graph.nodeById.get(selectedId) : undefined
  while (cursor) {
    chain.unshift(cursor)
    cursor = cursor.parentId ? graph.nodeById.get(cursor.parentId) : undefined
  }
  return chain
}

// Siblings share a vertical trunk inside the gap, even across hundreds of rows.
// In compact graphs the project sits above both columns and feeds a left-hand trunk.
export function computeEdgePath(from: RectBox, to: RectBox, stacked = false, arrow = true): string {
  const x = stacked ? from.x + 10 : from.x + from.w
  const y = stacked ? from.y + from.h : from.y + from.h / 2
  const end = to.y + to.h / 2
  const mid = stacked ? x : (x + to.x) / 2
  const r = Math.min(7, Math.abs(end - y) / 2, Math.max(0, to.x - mid - (arrow ? 6 : 1)))
  const dy = Math.sign(end - y) * r
  const start = `M ${x} ${y}`
  if (end === y) return `${start} H ${to.x}`
  if (r === 0) return `${start} L ${to.x} ${end}`
  const bend = stacked ? '' : ` H ${mid - r} Q ${mid} ${y} ${mid} ${y + dy}`
  return `${start}${bend} V ${end - dy} Q ${mid} ${end} ${mid + r} ${end} H ${to.x}`
}

export function navigateGraphKey(
  graph: TopologyGraph, currentId: string | null, key: string, openStates?: ReadonlySet<VisualState>,
  renderedChildren: readonly TopologyNode[] = graph.columns[3]
): string | null {
  if (graph.nodes.length === 0) return null
  // A child belongs to its parent's status group, regardless of its own state.
  const visible = (node: TopologyNode) =>
    !graph.execution || !openStates || (!!node.agent && openStates.has(node.agent.state))
  const current = currentId ? graph.nodeById.get(currentId) : undefined
  if (!current && !graph.execution) return graph.nodes[0]?.id ?? null
  if (!current || !visible(current)) {
    const list = graph.columns[2].filter(visible)
    return (key === 'End' || key === 'ArrowUp' ? list.at(-1) : list[0])?.id ?? null
  }

  const level = current.child ? renderedChildren : graph.columns[current.layer]
  const layerNodes = graph.execution ? level.filter(visible) : level
  const indexInLayer = layerNodes.findIndex((node) => node.id === current.id)

  if (key === 'ArrowDown') {
    if (indexInLayer >= 0 && indexInLayer < layerNodes.length - 1) {
      return layerNodes[indexInLayer + 1]!.id
    }
    return null
  }
  if (key === 'ArrowUp') {
    if (indexInLayer > 0) {
      return layerNodes[indexInLayer - 1]!.id
    }
    return null
  }
  if (key === 'ArrowLeft') {
    return graph.execution && current.kind === 'agent' ? null : current.parentId
  }
  if (key === 'ArrowRight') {
    if (current.kind === 'agent') return renderedChildren.find(child => child.parentId === current.id)?.id ?? null
    return graph.childrenById.get(current.id)?.[0]?.id ?? null
  }
  if (key === 'Home') {
    return layerNodes[0]?.id ?? null
  }
  if (key === 'End') {
    return layerNodes[layerNodes.length - 1]?.id ?? null
  }
  return null
}

export function eventsForNode(snapshot: TopologySnapshot, node: TopologyNode): TimelineEvent[] {
  // Only use a session match when ownership was absent from the event.
  // Terminal and pane identifiers can be recycled by another workspace.
  const workspaceIds = new Set(
    snapshot.workspaces.filter(ws => ws.projectId === node.project?.id).map(ws => ws.id)
  )
  const sessionIds = new Set(snapshot.agents
    .filter(agent => node.project ? agent.projectId === node.project.id : agent.workspaceId === node.workspace?.id)
    .map(agent => agent.sessionId))

  return snapshot.timeline.filter(event => {
    if (!event.significant) return false
    if (node.project) {
      if (event.projectId) return event.projectId === node.project.id
      if (event.workspaceId) return workspaceIds.has(event.workspaceId)
    } else if (node.workspace) {
      if (event.projectId && event.projectId !== node.workspace.projectId) return false
      if (event.workspaceId) return event.workspaceId === node.workspace.id
    } else if (node.agent) {
      if (event.workspaceId && event.workspaceId !== node.agent.workspaceId) return false
      if (event.sessionId) return event.sessionId === node.agent.sessionId
      return event.agentId === node.agent.id
    }
    return Boolean(event.sessionId && sessionIds.has(event.sessionId))
  }).sort((a, b) => a.timestamp - b.timestamp || compareStrings(a.id, b.id))
}
